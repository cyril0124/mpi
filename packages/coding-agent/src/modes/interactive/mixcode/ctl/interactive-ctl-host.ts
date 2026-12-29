import * as fsSync from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { CtlTabMutationResult } from "../../../../cli/mixcode/ctl.ts";
import type { AgentSession } from "../../../../core/agent-session.ts";
import {
	type CtlServerHost,
	type CtlTabHandle,
	type InstanceCtlServer,
	startInstanceCtlServer,
} from "../../../../core/mixcode/ctl/instance-ctl-server.ts";
import {
	cleanupInstanceRegistry,
	INSTANCE_HEARTBEAT_INTERVAL_MS,
	type InstanceRegistryTabSnapshot,
	instanceCtlSocketFile,
	removeInstanceSnapshotSync,
	writeCurrentInstanceSnapshot,
} from "../../../../core/mixcode/ctl/instance-registry.ts";
import { HOME_TAB_ID } from "../../../../core/mixcode/home/home-state.ts";
import { mixcodeRootStateDir } from "../../../../core/mixcode/multi-tab/mixcode-state.ts";
import { type AgentTab, tabSessionId, tabWorkdir } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { SessionManager } from "../../../../core/session-manager.ts";
import { TabCompactor } from "./ctl-compact.ts";
import { type CtlDumpAdapter, dumpTabSurface } from "./ctl-dump.ts";
import { type CtlSubmitAdapter, submitCtlPrompt } from "./ctl-submit.ts";

export interface InteractiveCtlAdapter extends CtlDumpAdapter, CtlSubmitAdapter {
	readonly workdir: string;
	getActiveSurfaceId(): string;
	listTabs(): readonly AgentTab[];
	focusSurface(sessionId: string): Promise<void>;
	injectInput(data: string): void;
	waitingInteractionCount(tabId: string): number;
	hasLiveCapturingOverlay(): boolean;
	dispatchTabOverlayKeys(tabId: string, data: string): boolean;
	screenWidth(): number;
	renderLiveTui(width: number): string[];
	renderLiveOverlays(width: number): string[];
	renderTabOverlays(tabId: string, width: number): string[];
	onCompactionClaimed?(tab: AgentTab, session: AgentSession, modelRef?: string): void;
	onCompactionReleased?(tab: AgentTab, session: AgentSession): void;
	createTab?(options: {
		title?: string;
		workdir?: string;
		focus?: boolean;
		afterSessionId?: string;
	}): Promise<CtlTabMutationResult>;
	closeTab?(tab: AgentTab): Promise<CtlTabMutationResult>;
	cloneTab?(
		source: AgentTab,
		options: {
			title?: string;
			workdir?: string;
			focus?: boolean;
			afterSessionId?: string;
		},
	): Promise<CtlTabMutationResult>;
	setTabColor?(tab: AgentTab, color: string): Promise<CtlTabMutationResult>;
	renameTab?(tab: AgentTab, title: string): Promise<CtlTabMutationResult>;
	abortTab?(tab: AgentTab): Promise<void>;
	showWarning(message: string): void;
}

function getBranchMessages(session: AgentSession): AgentMessage[] {
	const messages: AgentMessage[] = [];
	for (const entry of session.sessionManager.getBranch()) {
		if (entry.type === "message") {
			messages.push(entry.message);
		}
	}
	return messages;
}

function getTabBranchMessages(tab: AgentTab): AgentMessage[] {
	if (tab.runtime) return getBranchMessages(tab.runtime.session);
	const sessionPath = tab.deferred?.sessionPath;
	if (!sessionPath || !fsSync.existsSync(sessionPath)) return [];
	try {
		const sm = SessionManager.open(sessionPath, undefined, tab.deferred?.workdir);
		const messages: AgentMessage[] = [];
		for (const entry of sm.getBranch()) {
			if (entry.type === "message") messages.push(entry.message);
		}
		return messages;
	} catch {
		return [];
	}
}

const SNAPSHOT_LAST_TOOL_MAX_CHARS = 72;

function formatToolLabel(label: string): string {
	if (label.length <= SNAPSHOT_LAST_TOOL_MAX_CHARS) return label;
	return `${label.slice(0, SNAPSHOT_LAST_TOOL_MAX_CHARS - 1)}…`;
}

function summarizeTabLastTool(session: AgentSession): string | undefined {
	const branch = session.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type !== "message") continue;
		const message = entry.message;
		switch (message.role) {
			case "assistant": {
				const call = message.content.findLast((block) => block.type === "toolCall");
				if (!call) continue;
				return formatToolLabel(call.name);
			}
			case "bashExecution":
				return "bash";
			case "toolResult":
				return formatToolLabel(message.toolName || "tool");
		}
	}
	return undefined;
}

function collectTabTelemetry(
	tab: AgentTab,
): Pick<InstanceRegistryTabSnapshot, "lastTool" | "tokensTotal" | "cost" | "contextPercent"> {
	const session = tab.runtime?.session;
	if (!session) return {};
	try {
		const stats = session.getSessionStats();
		const lastTool = summarizeTabLastTool(session);
		const tokensTotal = stats.tokens.total;
		const cost = Number(stats.cost.toFixed(6));
		const percent = stats.contextUsage?.percent;
		const contextPercent = percent != null && Number.isFinite(percent) ? Math.round(percent * 10) / 10 : undefined;
		return {
			...(lastTool !== undefined ? { lastTool } : {}),
			...(tokensTotal > 0 ? { tokensTotal } : {}),
			...(cost > 0 ? { cost } : {}),
			...(contextPercent !== undefined ? { contextPercent } : {}),
		};
	} catch {
		return {};
	}
}

function toCtlTabHandle(tab: AgentTab): CtlTabHandle {
	return {
		get id() {
			return tab.id;
		},
		get sessionId() {
			return tabSessionId(tab);
		},
		get title() {
			return tab.title;
		},
		get status() {
			if (tab.loading) return "Not Ready";
			if (tab.runtime?.session.isCompacting) return "running";
			return tab.status;
		},
		get draftInput() {
			return tab.draftInput;
		},
		set draftInput(value: string) {
			tab.draftInput = value;
		},
		getMessages: () => getTabBranchMessages(tab),
	};
}

/**
 * Own the live instance registry heartbeat, stale-entry cleanup, and self-healing
 * Unix domain socket server for one interactive MixCode process.
 */
export class InteractiveCtlHost {
	private readonly adapter: InteractiveCtlAdapter;
	private readonly compactor: TabCompactor;
	private readonly rootStateDir: string;
	private readonly createdAt: string;
	private server: InstanceCtlServer | undefined;
	private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	private activeWrite: Promise<void> | undefined;
	private writePending = false;
	private snapshotGeneration = 0;
	private flushedGeneration = 0;
	private socketFailed = false;
	private socketWarned = false;
	private disposed = false;

	constructor(adapter: InteractiveCtlAdapter, rootStateDir = mixcodeRootStateDir()) {
		this.adapter = adapter;
		this.rootStateDir = rootStateDir;
		this.createdAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
		this.compactor = new TabCompactor({
			findTabById: (tabId) => adapter.listTabs().find((candidate) => candidate.id === tabId),
			ensureSessionBound: (tab) => adapter.ensureSessionBound(tab),
			onCompactionClaimed: (tab, session, modelRef) => adapter.onCompactionClaimed?.(tab, session, modelRef),
			onCompactionReleased: (tab, session) => adapter.onCompactionReleased?.(tab, session),
			showTabToast: (tab, type, message) => adapter.showTabToast(tab, type, message),
			onSnapshotChanged: () => this.scheduleSnapshotWrite(),
			requestRender: () => adapter.requestRender(),
		});
	}

	/** Drain queued ctl work (such as deferred `compact`) once `tabId` settles. */
	drainTabIdle(tabId: string): void {
		this.compactor.drainIfIdle(tabId);
	}

	/** Drop queued ctl work belonging to a closed tab. */
	cancelTabWork(tabId: string): void {
		this.compactor.cancel(tabId);
	}

	/** Start the ctl socket server, schedule stale cleanup, and begin 5s heartbeats. */
	start(): void {
		if (this.disposed || this.heartbeatTimer) return;
		this.startServer();
		void cleanupInstanceRegistry(this.rootStateDir).catch(() => {
			// Best-effort cleanup; never block interactive startup.
		});
		this.scheduleSnapshotWrite();
		this.heartbeatTimer = setInterval(() => {
			this.ensureServerHealthy();
			this.scheduleSnapshotWrite();
		}, INSTANCE_HEARTBEAT_INTERVAL_MS);
		this.heartbeatTimer.unref?.();
	}

	/** Stop heartbeats, close the socket, and remove `<pid>.json` / `<pid>.sock`. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = undefined;
		}
		this.server?.dispose();
		this.server = undefined;
		try {
			removeInstanceSnapshotSync(this.rootStateDir);
		} catch {
			// Best-effort teardown on exit.
		}
	}

	private buildServerHost(): CtlServerHost {
		const adapter = this.adapter;
		const resolveTab = (handle: CtlTabHandle): AgentTab => {
			const tab = adapter.listTabs().find((candidate) => candidate.id === handle.id);
			if (!tab) throw new Error(`Tab closed: ${handle.title}`);
			return tab;
		};
		const bindTabMutation = <Args extends unknown[], Result>(
			mutate: ((tab: AgentTab, ...args: Args) => Promise<Result>) | undefined,
		) => {
			if (!mutate) return undefined;
			return async (handle: CtlTabHandle, ...args: Args) => {
				const result = await mutate.call(adapter, resolveTab(handle), ...args);
				await this.flushSnapshot();
				return result;
			};
		};
		const loadExtensions = adapter.loadExtensions;
		const runCompact = (tab: AgentTab, options?: { args?: string; continuePrompt?: string }) =>
			adapter.compactTab ? adapter.compactTab(tab, options) : this.compactor.compact(tab, options);
		const submitAdapter: CtlSubmitAdapter = {
			...adapter,
			compactTab: runCompact,
		};
		return {
			getActiveSurfaceId: () => adapter.getActiveSurfaceId(),
			listTabs: () => adapter.listTabs().map(toCtlTabHandle),
			focusSurface: async (sessionId) => {
				await adapter.focusSurface(sessionId);
				await this.flushSnapshot();
			},
			injectInput: (data) => adapter.injectInput(data),
			submitToTab: async (handle, text, options) => {
				try {
					await submitCtlPrompt(submitAdapter, resolveTab(handle), text, options);
				} finally {
					this.scheduleSnapshotWrite();
				}
			},
			reportSubmitFailure: (handle, message) => {
				const tab = adapter.listTabs().find((candidate) => candidate.id === handle.id);
				if (!tab) return;
				adapter.showTabToast(tab, "error", message);
				adapter.requestRender();
			},
			waitingInteractionCount: (handle) => adapter.waitingInteractionCount(handle.id),
			hasLiveCapturingOverlay: () => adapter.hasLiveCapturingOverlay(),
			dispatchTabOverlayKeys: (handle, data) => adapter.dispatchTabOverlayKeys(handle.id, data),
			screenWidth: () => adapter.screenWidth(),
			renderLiveTui: (width) => adapter.renderLiveTui(width),
			renderLiveOverlays: (width) => adapter.renderLiveOverlays(width),
			dumpTabSurface: (sessionId, width) => dumpTabSurface(adapter, sessionId, width),
			renderTabOverlays: (handle, width) => adapter.renderTabOverlays(handle.id, width),
			loadExtensions: loadExtensions
				? async (handle, paths, options) => {
						try {
							return await loadExtensions(resolveTab(handle), paths, options);
						} finally {
							this.scheduleSnapshotWrite();
						}
					}
				: undefined,
			compactTab: async (handle, options) => {
				try {
					return await runCompact(resolveTab(handle), options);
				} finally {
					this.scheduleSnapshotWrite();
				}
			},
			createTab: adapter.createTab
				? async (options) => {
						const result = await adapter.createTab!(options);
						await this.flushSnapshot();
						return result;
					}
				: undefined,
			closeTab: bindTabMutation(adapter.closeTab),
			cloneTab: bindTabMutation(adapter.cloneTab),
			setTabColor: bindTabMutation(adapter.setTabColor),
			renameTab: bindTabMutation(adapter.renameTab),
			abortTab: bindTabMutation(adapter.abortTab),
			requestRender: () => adapter.requestRender(),
		};
	}

	private startServer(): void {
		this.socketFailed = false;
		try {
			this.server = startInstanceCtlServer({
				rootStateDir: this.rootStateDir,
				host: this.buildServerHost(),
				onListening: () => {
					this.socketWarned = false;
				},
				onError: (error) => {
					this.handleSocketFailure(error);
				},
			});
		} catch (error) {
			this.handleSocketFailure(error instanceof Error ? error : new Error(String(error)));
		}
	}

	private handleSocketFailure(error: Error): void {
		this.socketFailed = true;
		this.server?.dispose();
		this.server = undefined;
		if (!this.socketWarned && !this.disposed) {
			this.socketWarned = true;
			this.adapter.showWarning(`mpi ctl socket unavailable (${error.message}); will retry on next heartbeat.`);
		}
	}

	private ensureServerHealthy(): void {
		if (this.disposed) return;
		const socketPath = instanceCtlSocketFile(this.rootStateDir);
		if (!this.server || this.socketFailed || !fsSync.existsSync(socketPath)) {
			this.server?.dispose();
			this.server = undefined;
			this.startServer();
		}
	}

	private buildSnapshotTabs(): InstanceRegistryTabSnapshot[] {
		return this.adapter.listTabs().map((tab, index) => ({
			index,
			sessionId: tabSessionId(tab),
			title: tab.title,
			workdir: tabWorkdir(tab),
			status: tab.loading ? "Not Ready" : tab.status,
			unreadDone: tab.unread,
			waitingForInputCount: this.adapter.waitingInteractionCount(tab.id),
			...collectTabTelemetry(tab),
		}));
	}

	/** Schedule a coalesced asynchronous `<pid>.json` snapshot write. */
	scheduleSnapshotWrite(): void {
		if (this.disposed) return;
		this.snapshotGeneration++;
		if (this.activeWrite) {
			this.writePending = true;
			return;
		}
		this.startSnapshotWrite();
	}

	/** Commit a fresh `<pid>.json` snapshot to disk and wait until it completes. */
	async flushSnapshot(): Promise<void> {
		if (this.disposed) return;
		const targetGeneration = ++this.snapshotGeneration;
		if (this.activeWrite) {
			this.writePending = true;
		} else {
			this.startSnapshotWrite();
		}
		while (!this.disposed && this.flushedGeneration < targetGeneration && this.activeWrite) {
			await this.activeWrite;
		}
	}

	private startSnapshotWrite(): void {
		const capturingGeneration = this.snapshotGeneration;
		const state = {
			workdir: this.adapter.workdir,
			activeTabId: this.adapter.getActiveSurfaceId() || HOME_TAB_ID,
			tabs: this.buildSnapshotTabs(),
		};
		this.activeWrite = writeCurrentInstanceSnapshot(this.rootStateDir, state, { createdAt: this.createdAt })
			.then(() => {
				this.flushedGeneration = Math.max(this.flushedGeneration, capturingGeneration);
			})
			.catch(() => {
				// Retry on next heartbeat; never crash the interactive TUI.
			})
			.finally(() => {
				this.activeWrite = undefined;
				if (this.writePending && !this.disposed) {
					this.writePending = false;
					this.startSnapshotWrite();
				}
			});
	}
}
