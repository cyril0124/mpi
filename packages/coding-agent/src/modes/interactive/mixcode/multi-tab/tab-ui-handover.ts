import type { AssistantMessage } from "@earendil-works/pi-ai/compat";
import { type Component, Container, isTspRenderer, type TUI } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../../../core/agent-session-runtime.ts";
import type { ExtensionRunner } from "../../../../core/extensions/index.ts";
import type { AgentTab, TabManager } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { applySessionCopiedSettings, reloadSettingsIfChanged } from "../../../../core/mixcode/settings-tab-sync.ts";
import type { SessionEntry } from "../../../../core/session-manager.ts";
import type { AssistantMessageComponent } from "../../components/assistant-message.ts";
import type { ScrollAnchor } from "../../components/mixcode/windowed-chat/windowed-transcript.ts";
import type { ToolExecutionComponent } from "../../components/tool-execution.ts";
import { setRegisteredThemes } from "../../theme/theme.ts";
import type { ExtensionUiController } from "../extensions/extension-ui-controller.ts";
import type { DeferredTranscriptSnapshot } from "./deferred-transcript-history.ts";
import { chronologicalTranscriptEntries } from "./transcript-entries.ts";

/** Maximum parked idle tab component trees retained in memory (LRU). */
export const MAX_CACHED_TRANSCRIPTS = 5;

/** Session and subscription replacements are read through these live ports. */
export interface TabUiRuntimePort {
	current: AgentSessionRuntime;
	unsubscribe: (() => void) | undefined;
	applySettings(): void;
	subscribe(): void;
}

/** Shared transcript surfaces; rendering and queue projection remain host responsibilities. */
export interface TabUiTranscriptPort {
	readonly chat: Container;
	readonly loaded: Container;
	readonly pending: Container;
	readonly pendingTools: Map<string, ToolExecutionComponent>;
	streamingComponent: AssistantMessageComponent | undefined;
	streamingMessage: AssistantMessage | undefined;
	beforeCapture(): void;
	rebuild(): void;
	syncEditorHistory?(): void;
	showCompactionHistory(): void;
	renderEntries(entries: SessionEntry[], options: { updateFooter: false; deferHistory?: boolean }): void;
	resyncQueues(): void;
	updatePending(): void;
	/** The row the mounted transcript's viewport top sits on, or undefined at its end. */
	scrollAnchor(): ScrollAnchor | undefined;
	/** Put the mounted transcript's viewport back on a remembered row. */
	restoreScrollAnchor(anchor: ScrollAnchor | undefined): void;
	/** Capture unmaterialized earlier-history state for the mounted transcript. */
	snapshotDeferredHistory?(): DeferredTranscriptSnapshot | undefined;
	/** Restore unmaterialized earlier-history state when mounting a cached transcript. */
	restoreDeferredHistory?(snapshot: DeferredTranscriptSnapshot | undefined): void;
}

/** A switch drops the previous session's interrupt window and visible-run markers. */
export interface TabUiTurnPort {
	endInterruptArm(): void;
	resetRunMarkers(): void;
}

/** Extension chrome has one authoritative mounted id, owned by its existing controller. */
export interface TabUiExtensionPort {
	readonly controller: Pick<
		ExtensionUiController,
		"activeTabIdForUi" | "tabUi" | "detachTabUi" | "attachTabUi" | "focusTabInteractions"
	>;
	bind(runtime: AgentSessionRuntime, backgroundTabId: string): Promise<void>;
	setupShortcuts(runner: ExtensionRunner): void;
	showResources(): void;
}

/** Live composer and chrome actions that complete the incoming tab's frame. */
export interface TabUiViewPort {
	readonly ui: TUI;
	readonly homeActive: boolean;
	hiddenThinkingLabel: string | undefined;
	toolOutputExpanded: boolean;
	leaveHome(): void;
	showWorking(): void;
	showCompaction(reason: "manual" | "threshold" | "overflow"): void;
	clearWorking(): void;
	setDraft(text: string): void;
	updateProviderCount(): void;
	updateBorder(): void;
	updateTitle(): void;
	syncToast(): void;
	hidePreview(): void;
	/** Optional TSP notification when switching active tabs. */
	onTspTabSwitched?(outgoingTabId: string | undefined, incomingTabId: string): void;
	showError(message: string): void;
}

/** Grouped live collaborators, with no dependency on the InteractiveMode host class. */
export interface TabUiHandoverPorts {
	readonly tabs: { readonly manager: Pick<TabManager, "get" | "list" | "markLoaded"> | undefined };
	readonly runtime: TabUiRuntimePort;
	readonly transcript: TabUiTranscriptPort;
	readonly turn: TabUiTurnPort;
	readonly extensions: TabUiExtensionPort;
	readonly view: TabUiViewPort;
}

interface CachedTranscript {
	readonly session: AgentSession;
	readonly signature: string;
	readonly chat: readonly Component[];
	readonly loaded: readonly Component[];
	readonly deferred: DeferredTranscriptSnapshot | undefined;
}

/** Own transcript reuse, serialized tab transitions and session-scoped background binding. */
export class TabUiHandover {
	private readonly ports: TabUiHandoverPorts;
	private readonly maxCachedTranscripts: number;
	private readonly transcripts = new Map<string, CachedTranscript>();
	/** The row each parked tab was showing, so its next visit resumes there instead of inheriting. */
	private readonly scrollAnchors = new Map<string, ScrollAnchor>();
	private readonly pendingNotices = new WeakMap<AgentSession, Array<() => void>>();
	private mountingTab = false;
	readonly boundSessions = new WeakSet<AgentSession>();
	private readonly bindingSessions = new Map<AgentSession, Promise<void>>();
	private readonly pendingTabBinds = new Map<AgentSession, AgentTab>();
	/** Tabs whose startup resources block is still to be painted on their next focus. */
	private readonly pendingResourceBlocks = new Set<string>();
	/** Sessions already left once, so their compaction history is not reported again. */
	private readonly departedSessions = new Set<string>();
	private bindWorkerRunning = false;
	private switchQueue: Promise<void> = Promise.resolve();

	constructor(ports: TabUiHandoverPorts, maxCachedTranscripts = MAX_CACHED_TRANSCRIPTS) {
		this.ports = ports;
		this.maxCachedTranscripts = Math.max(1, Math.floor(maxCachedTranscripts));
	}

	/** Serialize surface changes and report failures without poisoning the next transition. */
	enqueueTabSwitch(run: () => Promise<void>): Promise<void> {
		const next = this.switchQueue.then(run, run).catch((error: unknown) => {
			this.ports.view.showError(`Tab switch failed: ${error instanceof Error ? error.message : String(error)}`);
		});
		this.switchQueue = next;
		return next;
	}

	/** Swap a tab's UI in the host's existing queue, painting before any first bind begins. */
	async switchActiveTab(tab: AgentTab, homeBehind = false): Promise<void> {
		const { runtime, transcript, turn, extensions, view } = this.ports;
		const controller = extensions.controller;
		// A surface change from Home does not read the outgoing tab's rows: Home took the scroll
		// view after the tab behind it had already parked its own anchor.
		const leftHome = homeBehind || view.homeActive;
		view.leaveHome();
		const outgoingId = controller.activeTabIdForUi;
		// A command that re-enters the tab that is already mounted (`/close-all-sessions`,
		// `/delete-all-sessions`) changes no surface, so nothing of another tab is captured here.
		const surfaceSwapped = outgoingId !== tab.id;
		if (outgoingId && surfaceSwapped) {
			this.departedSessions.add(runtime.current.session.sessionManager.getSessionId());
			if (!leftHome) this.captureScroll(outgoingId);
			this.captureTranscript(outgoingId);
			controller.detachTabUi(outgoingId);
		}
		if (!tab.runtime) return;
		const tabRuntime = tab.runtime;
		runtime.unsubscribe?.();
		runtime.unsubscribe = undefined;
		runtime.current = tabRuntime;
		controller.activeTabIdForUi = tab.id;
		// Plain writes avoid invalidating every thinking block on a quiet cache restore.
		view.hiddenThinkingLabel = controller.tabUi.get(tab.id)?.hiddenThinkingLabel;

		this.mountingTab = true;
		try {
			await reloadSettingsIfChanged(runtime.current.session, runtime.current.services?.agentDir);
			applySessionCopiedSettings(runtime.current.session);
			runtime.applySettings();
			// Replay reads this field before extension chrome mounts. Cached blocks keep their own state.
			if (surfaceSwapped) view.toolOutputExpanded = controller.tabUi.get(tab.id)?.toolsExpanded ?? false;
			if (!this.restoreTranscript(tab.id)) {
				if (isTspRenderer(view.ui)) {
					// TSP projects directly from `SessionManager` + live state; building 200 TUI
					// transcript components on a cold tab switch adds pure host latency without
					// changing anything Tern renders.
					transcript.chat.clear();
					transcript.loaded.clear();
					transcript.pending.clear();
					transcript.pendingTools.clear();
					transcript.restoreDeferredHistory?.(undefined);
					const streaming = tabRuntime.session.agent.state.streamingMessage;
					transcript.streamingComponent = undefined;
					transcript.streamingMessage = streaming?.role === "assistant" ? streaming : undefined;
					transcript.syncEditorHistory?.();
					transcript.resyncQueues();
					transcript.updatePending();
				} else {
					transcript.rebuild();
				}
			}
		} finally {
			this.mountingTab = false;
		}
		// The transcript now holds the incoming tab's blocks, so its remembered row resolves. A tab
		// that was never left keeps the row the reader is on: the anchor remembered for its last
		// departure is older than the live viewport, and putting it back would move the reader.
		if (surfaceSwapped) this.restoreScroll(tab.id);
		// A tab's first view reports its compaction history; coming back to one does not.
		if (!this.departedSessions.has(tabRuntime.session.sessionManager.getSessionId())) {
			transcript.showCompactionHistory();
		}
		turn.endInterruptArm();
		turn.resetRunMarkers();
		runtime.subscribe();
		controller.attachTabUi(tab.id);
		if (this.pendingResourceBlocks.delete(tab.id)) {
			setRegisteredThemes(tabRuntime.session.resourceLoader.getThemes().themes);
			extensions.showResources();
		}

		const session = runtime.current.session;
		if (session.isCompacting && tab.compactionReason) view.showCompaction(tab.compactionReason);
		else if (session.isStreaming || session.isCompacting) view.showWorking();
		else view.clearWorking();
		view.setDraft(tab.draftInput);
		view.updateProviderCount();
		view.updateBorder();
		view.updateTitle();
		view.syncToast();
		view.hidePreview();
		controller.focusTabInteractions(tab.id);
		if (surfaceSwapped) view.onTspTabSwitched?.(outgoingId, tab.id);
		view.ui.requestRender(isTspRenderer(view.ui));
		this.ensureSessionBound(tab);
	}

	/** Paint a session's notice only after its transcript is mounted. */
	showWhenMounted(session: AgentSession, show: () => void): void {
		if (!this.mountingTab && !this.ports.view.homeActive && this.ports.runtime.current.session === session) {
			show();
			return;
		}
		const pending = this.pendingNotices.get(session);
		if (pending) pending.push(show);
		else this.pendingNotices.set(session, [show]);
	}

	/** Deliver notices deferred while this session's transcript was parked. */
	showPendingNotices(session: AgentSession): void {
		const pending = this.pendingNotices.get(session);
		if (!pending) return;
		this.pendingNotices.delete(session);
		for (const show of pending) show();
	}

	/** Signature follows the active branch and rejects partially streamed transcripts. */
	transcriptSignature(session: AgentSession = this.ports.runtime.current.session): string {
		const branch = session.sessionManager.getBranch();
		const last = branch[branch.length - 1]?.id ?? "";
		return `${branch.length}:${last}:${session.isStreaming ? "s" : ""}`;
	}

	/** Park component instances without disposing their rendered rows. */
	captureTranscript(tabId: string): void {
		const { transcript } = this.ports;
		const session = this.ports.runtime.current.session;
		transcript.beforeCapture();
		// Streaming tabs always miss restoreTranscript() and cachedTranscriptComponents();
		// skip caching their volatile trees so they neither bloat memory nor evict idle tabs.
		if (session.isStreaming) {
			this.transcripts.delete(tabId);
			this.scrollAnchors.delete(tabId);
		} else {
			this.transcripts.delete(tabId);
			this.transcripts.set(tabId, {
				session,
				signature: this.transcriptSignature(),
				chat: [...transcript.chat.children],
				loaded: [...transcript.loaded.children],
				deferred: transcript.snapshotDeferredHistory?.(),
			});
			while (this.transcripts.size > this.maxCachedTranscripts) {
				const oldestTabId = this.transcripts.keys().next().value;
				if (oldestTabId === undefined) break;
				this.transcripts.delete(oldestTabId);
				this.scrollAnchors.delete(oldestTabId);
			}
		}
		transcript.chat.clear();
		transcript.loaded.clear();
		transcript.restoreDeferredHistory?.(undefined);
	}

	/** Restore a current, idle transcript and resync queues consumed while it was backgrounded. */
	restoreTranscript(tabId: string): boolean {
		const session = this.ports.runtime.current.session;
		const cached = this.transcripts.get(tabId);
		if (session.isStreaming || cached?.session !== session || cached.signature !== this.transcriptSignature()) {
			if (cached) this.transcripts.delete(tabId);
			return false;
		}
		// Touch LRU order so recently visited tabs stay warm.
		this.transcripts.delete(tabId);
		this.transcripts.set(tabId, cached);
		const { transcript } = this.ports;
		transcript.chat.clear();
		for (const child of cached.chat) transcript.chat.addChild(child);
		transcript.loaded.clear();
		for (const child of cached.loaded) transcript.loaded.addChild(child);
		transcript.restoreDeferredHistory?.(cached.deferred);
		transcript.pending.clear();
		transcript.pendingTools.clear();
		transcript.streamingComponent = undefined;
		transcript.streamingMessage = undefined;
		transcript.resyncQueues();
		transcript.updatePending();
		return true;
	}

	/** Warm a background tab while Home covers the mounted transcript. */
	warmTabTranscript(tab: AgentTab): void {
		if (!tab.runtime || tab.runtime.session.isStreaming) return;
		const { runtime, transcript, extensions, view } = this.ports;
		if (!view.homeActive || isTspRenderer(view.ui)) return;
		const controller = extensions.controller;
		const previousId = controller.activeTabIdForUi;
		if (previousId === tab.id) return;
		const previousRuntime = runtime.current;
		const previousLabel = view.hiddenThinkingLabel;
		const previousExpansion = view.toolOutputExpanded;
		const previousChat = transcript.chat.children;
		const previousLoaded = transcript.loaded.children;
		const previousPendingTools = [...transcript.pendingTools];
		const previousDeferred = transcript.snapshotDeferredHistory?.();
		try {
			// While Home is visible, these blocks still belong to the mounted tab.
			transcript.chat.clear();
			transcript.loaded.clear();
			transcript.restoreDeferredHistory?.(undefined);
			runtime.current = tab.runtime;
			controller.activeTabIdForUi = tab.id;
			const target = controller.tabUi.get(tab.id);
			view.hiddenThinkingLabel = target?.hiddenThinkingLabel;
			view.toolOutputExpanded = target?.toolsExpanded ?? false;
			const manager = runtime.current.session.sessionManager;
			transcript.renderEntries(chronologicalTranscriptEntries(manager.buildContextEntries(), manager.getBranch()), {
				updateFooter: false,
				deferHistory: true,
			});
			// Pre-render only the tail viewport; WindowedTranscript renders older blocks on demand.
			const width = Math.max(1, view.ui.terminal.columns);
			const warmBlocks = Math.max(16, view.ui.terminal.rows || 0);
			const warmStart = Math.max(0, transcript.chat.children.length - warmBlocks);
			for (let i = warmStart; i < transcript.chat.children.length; i += 1) {
				transcript.chat.children[i]!.render(width);
			}
			this.captureTranscript(tab.id);
		} catch {
			// Warming is best effort; focus rebuilds a transcript that could not be prepared.
		} finally {
			runtime.current = previousRuntime;
			controller.activeTabIdForUi = previousId;
			view.hiddenThinkingLabel = previousLabel;
			view.toolOutputExpanded = previousExpansion;
			transcript.chat.children = previousChat;
			transcript.loaded.children = previousLoaded;
			transcript.restoreDeferredHistory?.(previousDeferred);
			transcript.pendingTools.clear();
			for (const [id, tool] of previousPendingTools) transcript.pendingTools.set(id, tool);
		}
	}

	/** Record a successful foreground rebind and clear its tab's loading state. */
	markSessionBound(session: AgentSession): void {
		this.boundSessions.add(session);
		this.markTabReady(session);
	}

	/** Query session identity, so a replaced session never inherits another bind's readiness. */
	isSessionBound(session: AgentSession): boolean {
		return this.boundSessions.has(session);
	}

	/** Reapply shortcuts for a ready session, or queue its first background bind. */
	ensureSessionBound(tab: AgentTab): void {
		if (!tab.runtime) return;
		const session = tab.runtime.session;
		if (this.boundSessions.has(session)) {
			this.ports.extensions.setupShortcuts(session.extensionRunner);
			this.markTabReady(session);
			return;
		}
		this.queueTabBind(tab);
	}

	/** Queue each session once; the serial worker skips tabs closed before their bind starts. */
	queueTabBind(tab: AgentTab): void {
		if (!tab.runtime) return;
		const session = tab.runtime.session;
		if (this.boundSessions.has(session) || this.bindingSessions.has(session)) return;
		if (!this.pendingTabBinds.has(session)) this.pendingTabBinds.set(session, tab);
		if (this.bindWorkerRunning) return;
		this.bindWorkerRunning = true;
		void this.runTabBindWorker();
	}

	/** Drain background requests in arrival order without parallel filesystem walks. */
	private async runTabBindWorker(): Promise<void> {
		try {
			for (;;) {
				const next = this.pendingTabBinds.entries().next();
				if (next.done) break;
				const [session, tab] = next.value;
				this.pendingTabBinds.delete(session);
				if (!this.ports.tabs.manager?.get(tab.id)) continue;
				await this.bindTabExtensions(tab);
			}
		} finally {
			this.bindWorkerRunning = false;
		}
	}

	/** Share an in-flight bind; paint the queued frame first and leave failures retryable. */
	bindTabExtensions(tab: AgentTab): Promise<void> {
		if (!tab.runtime) return Promise.resolve();
		const tabRuntime = tab.runtime;
		const session = tabRuntime.session;
		if (this.boundSessions.has(session)) return Promise.resolve();
		const existing = this.bindingSessions.get(session);
		if (existing) return existing;
		const bind = new Promise<void>((resolve) => {
			// TUI renders on nextTick; a timer registered there lets that frame precede the walk.
			process.nextTick(() => setTimeout(resolve, 0));
		})
			.then(() => this.ports.extensions.bind(tabRuntime, tab.id))
			.then(
				() => {
					this.bindingSessions.delete(session);
					this.boundSessions.add(session);
					this.mountBoundTabChrome(tab);
					this.markTabReady(session);
				},
				() => {
					this.bindingSessions.delete(session);
					if (this.ports.tabs.manager?.get(tab.id)) {
						tab.loading = false;
						tab.loadingPhase = undefined;
						tab.status = "error";
						this.ports.view.ui.requestRender();
					}
				},
			);
		this.bindingSessions.set(session, bind);
		return bind;
	}

	/** Clear loading for the roster entry that holds this exact session. */
	private markTabReady(session: AgentSession): void {
		const manager = this.ports.tabs.manager;
		const tab = manager?.list().find((item) => item.runtime?.session === session);
		if (tab) manager?.markLoaded(tab.id);
	}

	/** Mount a finished bind on its mounted tab; defer background resources until its next switch. */
	mountBoundTabChrome(tab: AgentTab): void {
		if (!tab.runtime) return;
		const { runtime, extensions, view } = this.ports;
		if (view.homeActive || extensions.controller.activeTabIdForUi !== tab.id) {
			this.pendingResourceBlocks.add(tab.id);
			return;
		}
		extensions.controller.attachTabUi(tab.id);
		setRegisteredThemes(tab.runtime.session.resourceLoader.getThemes().themes);
		extensions.setupShortcuts(tab.runtime.session.extensionRunner);
		runtime.applySettings();
		extensions.showResources();
		extensions.controller.focusTabInteractions(tab.id);
		view.ui.requestRender();
	}

	/** Complete a bind mount that finished while Home covered this already-mounted tab. */
	mountPendingTabChrome(tab: AgentTab): void {
		if (!this.pendingResourceBlocks.delete(tab.id)) return;
		this.mountBoundTabChrome(tab);
	}

	/** Defer resource refresh for a background tab whose extensions reloaded offscreen. */
	markTabReloaded(tabId: string): void {
		this.pendingResourceBlocks.add(tabId);
	}

	/** Remember the row the mounted tab is showing so its next visit resumes there. */
	captureScroll(tabId: string): void {
		const anchor = this.ports.transcript.scrollAnchor();
		if (anchor) this.scrollAnchors.set(tabId, anchor);
		else this.scrollAnchors.delete(tabId);
	}

	/**
	 * Put the mounted tab back on its remembered row. A tab that was at its newest output, or was
	 * never visited, lands at the end, which is also where a rebuilt transcript starts.
	 */
	restoreScroll(tabId: string): void {
		this.ports.transcript.restoreScrollAnchor(this.scrollAnchors.get(tabId));
	}

	/** Drop parked transcripts after settings change; their next focus rebuilds them. */
	clearTranscripts(): void {
		this.transcripts.clear();
		this.scrollAnchors.clear();
	}

	/** Invalidate live and parked descendants after deferred syntax grammars become available. */
	flushTranscriptRenderCaches(): void {
		const flush = (component: Component): void => {
			component.invalidate?.();
			if (component instanceof Container) {
				for (const child of component.children) flush(child);
			}
		};
		flush(this.ports.transcript.chat);
		for (const cached of this.transcripts.values()) {
			for (const block of cached.chat) flush(block);
			for (const block of cached.loaded) flush(block);
		}
	}

	/** Forget a closed tab's parked transcript and its owed resources block; a bind already in flight still runs. */
	disposeTabUi(tabId: string): void {
		this.transcripts.delete(tabId);
		this.scrollAnchors.delete(tabId);
		this.pendingResourceBlocks.delete(tabId);
	}

	/** Return cached chat components for a parked tab only while they still match the current idle branch. */
	cachedTranscriptComponents(tabId: string, session: AgentSession): readonly Component[] | undefined {
		// TSP skips `transcript.rebuild()` on cold tab switches, so parked `chatContainer`
		// children only carry post-switch notices and cannot represent the full transcript.
		if (isTspRenderer(this.ports.view.ui)) return undefined;
		const cached = this.transcripts.get(tabId);
		if (
			session.isStreaming ||
			cached?.session !== session ||
			cached.signature !== this.transcriptSignature(session) ||
			cached.deferred !== undefined
		) {
			return undefined;
		}
		return cached.chat;
	}
}
