/**
 * Runtime-aware multi-tab manager.
 *
 * Holds one `AgentSessionRuntime` per open tab so several agent sessions run
 * concurrently in one interactive instance.
 *
 * The active tab's session is rendered by `InteractiveMode`; every tab,
 * including background ones, is subscribed here so the tab bar keeps showing
 * live status and unread completions.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { unlink } from "node:fs/promises";
import type { AgentSession, AgentSessionEvent } from "../../agent-session.ts";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
} from "../../agent-session-runtime.ts";
import type { ProjectTrustContext } from "../../extensions/index.ts";
import { assertSessionCwdExists } from "../../session-cwd.ts";
import { getDefaultSessionDirPath, SessionManager } from "../../session-manager.ts";
import { type ContextLimitOverride, reconcileContextLimit } from "../context-limit.ts";
import { unregisterExtensionEventBus } from "../extension-event-bus.ts";
import { deleteSessionFile } from "../session-delete.ts";
import type { ToastNotification } from "../toast/toast.ts";
import { createVimTabState, transferVimMode, type VimTabState } from "../vim/vim-mode.ts";
import { registerSessionBashActivityListener } from "./bash-activity.ts";
import { SessionDirIndex } from "./startup-restore-plan.ts";
import { setTabStatus } from "./tab-state.ts";
import {
	isWorkingStatus,
	nextAvailableAgentTitle,
	TAB_COLOR_NAMES,
	type TabColorName,
	type TabLoadingPhase,
	type TabStatus,
	uniquifyTitle,
} from "./types.ts";

/**
 * How many recently focused tabs the manager remembers. Past this depth the bar
 * paints every tab the same, so a longer list would only cost lookups.
 */
const RECENT_TAB_MEMORY = 8;

/** Backing metadata for a restored tab whose runtime is created on first access. */
export interface DeferredTabSpec {
	readonly sessionId: string;
	readonly workdir: string;
	readonly sessionPath?: string;
}

export interface AgentTab {
	readonly id: string;
	title: string;
	/** True while `title` is a generated `Agent-NN`; cleared once a caller picks a name. */
	autoTitle?: boolean;
	/** True when a batch request owns the title across session replacement events. */
	titleLocked?: boolean;
	color?: TabColorName;
	keepAlive?: boolean;
	status: TabStatus;
	/** Reason for the live compaction, retained while its tab is parked. */
	compactionReason?: Extract<AgentSessionEvent, { type: "compaction_start" }>["reason"];
	/** True when a background tab finished a turn the user has not viewed yet. */
	unread: boolean;
	/** Distinguishes a local read from an unchanged badge when a turn finishes and is read within one debounce window. */
	readRevision?: number;
	/**
	 * True from the moment the tab exists until its runtime is bound and it can run a
	 * turn. The chip shows a spinner while it holds, and `status` is left untouched.
	 */
	loading: boolean;
	/** What the tab is still doing while `loading` holds; drives the Home chip label. */
	loadingPhase?: TabLoadingPhase;
	/** Cached session activity timestamp; not persisted. */
	lastActivityAt?: number;
	/** Session id paired with `lastActivityEntryCount` to invalidate across session replacements. */
	lastActivitySessionId?: string;
	/** Entry count used to invalidate the loaded-session activity cache. */
	lastActivityEntryCount?: number;
	/** Session file mtime used to invalidate the deferred-session activity cache. */
	lastActivityFileMtime?: number;
	/** Non-persisted: when this tab last took focus, starting its title shimmer. */
	activatedAt?: number;
	workingStartedAt?: string;
	lastWorkedDurationSeconds?: number;
	/** When the tab last left a working status; drives the Home card's relative age. */
	lastWorkedAt?: string;
	/** Editor text preserved for this tab while another tab is focused. */
	draftInput: string;
	/** Vim-mode modal state; at most one tab is active at a time. */
	vim: VimTabState;
	/**
	 * Zen focus mode: the tab bar hides and only its separator stays, and it
	 * follows focus like vim. Feature note: at most one tab owns it and it is
	 * never persisted, so it never reaches the tab layout on disk.
	 */
	zenMode: boolean;
	/** Transient toast shown over this tab's transcript; at most one at a time. */
	toast?: ToastNotification;
	/** Live `/context-limit` override, or undefined when the model's own window applies. */
	contextLimit?: ContextLimitOverride;

	runtime: AgentSessionRuntime | undefined;
	/** Present while the tab is a lightweight deferred placeholder awaiting first access. */
	deferred?: DeferredTabSpec;
	unsubscribe: () => void;
}

export type MaterializedAgentTab = AgentTab & { readonly runtime: AgentSessionRuntime };

export interface MaterializeTabResult {
	readonly tab: MaterializedAgentTab;
	readonly recordedSessionId: string;
	readonly actualSessionId: string;
}

/** Narrow a tab whose `AgentSessionRuntime` has been constructed. */
export function isTabLoaded(tab: AgentTab): tab is MaterializedAgentTab {
	return tab.runtime !== undefined;
}

/** Canonical session id of a loaded or deferred tab. */
export function tabSessionId(tab: AgentTab): string {
	if (tab.runtime) {
		const session = tab.runtime.session;
		return session.sessionManager?.getSessionId ? session.sessionManager.getSessionId() : session.sessionId;
	}
	return tab.deferred?.sessionId ?? tab.id;
}

/** Working directory of a loaded or deferred tab. */
export function tabWorkdir(tab: AgentTab): string {
	if (tab.runtime) return tab.runtime.cwd;
	return tab.deferred?.workdir ?? process.cwd();
}

const DEFERRED_ACTIVITY_TAIL_BYTES = 256 * 1024;
const DEFERRED_ACTIVITY_HEAD_BYTES = 4 * 1024;

function parseMessageActivityLine(line: string): number | undefined {
	if (!line.includes('"type":"message"') && !line.includes('"type": "message"')) return undefined;
	try {
		const entry = JSON.parse(line) as {
			type?: string;
			timestamp?: string;
			message?: { role?: string; timestamp?: number };
		};
		if (entry.type !== "message") return undefined;
		const role = entry.message?.role;
		if (role !== "user" && role !== "assistant") return undefined;
		const time =
			typeof entry.message?.timestamp === "number" ? entry.message.timestamp : Date.parse(entry.timestamp ?? "");
		return Number.isFinite(time) ? time : undefined;
	} catch {
		return undefined;
	}
}

function parseSessionHeaderTimestamp(line: string): number | undefined {
	try {
		const header = JSON.parse(line) as { timestamp?: string };
		const time = Date.parse(header.timestamp ?? "");
		return Number.isFinite(time) ? time : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Read the last user/assistant message timestamp from a deferred JSONL session file
 * (falling back to the session header timestamp) so deferred and hydrated tabs compute
 * the exact same activity age even when metadata writes bump file mtime.
 */
function readDeferredSessionLastActivityAt(sessionPath: string, fileSize: number): number | undefined {
	if (fileSize <= 0) return undefined;
	let fd: number | undefined;
	try {
		fd = openSync(sessionPath, "r");
		const scanTail = (startOffset: number, byteLength: number): number | undefined => {
			const buf = Buffer.allocUnsafe(byteLength);
			const bytesRead = readSync(fd!, buf, 0, byteLength, startOffset);
			if (bytesRead <= 0) return undefined;
			const text = buf.toString("utf8", 0, bytesRead);
			const lines = text.split("\n");
			// Drop the first partial line when reading mid-file.
			const firstIndex = startOffset > 0 ? 1 : 0;
			for (let index = lines.length - 1; index >= firstIndex; index -= 1) {
				const line = lines[index]!.trim();
				if (!line) continue;
				const time = parseMessageActivityLine(line);
				if (time !== undefined) return time;
			}
			return undefined;
		};

		const tailLen = Math.min(fileSize, DEFERRED_ACTIVITY_TAIL_BYTES);
		const tailStart = fileSize - tailLen;
		const fromTail = scanTail(tailStart, tailLen);
		if (fromTail !== undefined) return fromTail;

		// Rare fallback: tail was filled by large tool results or metadata after the last message.
		if (tailStart > 0) {
			const fromWhole = scanTail(0, fileSize);
			if (fromWhole !== undefined) return fromWhole;
		}

		// No user/assistant messages yet: use the session header timestamp from line 1.
		const headLen = Math.min(fileSize, DEFERRED_ACTIVITY_HEAD_BYTES);
		const headBuf = Buffer.allocUnsafe(headLen);
		const headRead = readSync(fd, headBuf, 0, headLen, 0);
		if (headRead > 0) {
			const firstLine = headBuf.toString("utf8", 0, headRead).split("\n", 1)[0]?.trim();
			if (firstLine) return parseSessionHeaderTimestamp(firstLine);
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close errors
			}
		}
	}
}

export function tabSessionLastActivityAt(tab: AgentTab | undefined): number | undefined {
	if (!tab) return undefined;
	if (tab.runtime) {
		const sessionManager = tab.runtime.session.sessionManager;
		const sessionId = sessionManager.getSessionId();
		const entryCount = sessionManager.getEntryCount();
		if (tab.lastActivitySessionId === sessionId && tab.lastActivityEntryCount === entryCount) {
			return tab.lastActivityAt;
		}
		let latest: number | undefined;
		for (const entry of sessionManager.getEntries()) {
			if (entry.type !== "message") continue;
			const message = entry.message as { role?: string; timestamp?: number };
			if (message.role !== "user" && message.role !== "assistant") continue;
			const time = typeof message.timestamp === "number" ? message.timestamp : Date.parse(entry.timestamp);
			if (Number.isFinite(time)) latest = Math.max(latest ?? 0, time);
		}
		const headerTime = Date.parse(sessionManager.getHeader()?.timestamp ?? "");
		const activity = latest ?? (Number.isFinite(headerTime) ? headerTime : undefined);
		tab.lastActivitySessionId = sessionId;
		tab.lastActivityEntryCount = entryCount;
		tab.lastActivityAt = activity;
		return activity;
	}

	const deferred = tab.deferred;
	const sessionPath = deferred?.sessionPath;
	if (!sessionPath || !deferred) return undefined;
	let fileMtime: number;
	let fileSize: number;
	try {
		const stat = statSync(sessionPath);
		fileMtime = stat.mtimeMs;
		fileSize = stat.size;
	} catch {
		return undefined;
	}
	if (tab.lastActivityFileMtime === fileMtime) return tab.lastActivityAt;
	tab.lastActivityFileMtime = fileMtime;
	tab.lastActivityAt = readDeferredSessionLastActivityAt(sessionPath, fileSize) ?? fileMtime;
	return tab.lastActivityAt;
}

/** Session file path of a loaded or deferred tab, when known. */
export function tabSessionFile(tab: AgentTab): string | undefined {
	if (tab.runtime) return tab.runtime.session.sessionFile;
	return tab.deferred?.sessionPath;
}

/**
 * Why a tab must not be torn down while a turn runs, or undefined when it may be: its session file
 * is still being written and its runtime would be torn down mid-turn.
 */
export function tabBusyPhrase(tab: AgentTab): string | undefined {
	if (!tab.runtime) return undefined;
	const session = tab.runtime.session;
	if (session.isStreaming) return "the agent is streaming";
	if (session.isCompacting) return "compaction is running";
	return undefined;
}

/** `<title> (<why>)` for a tab with a running turn, or undefined when no turn runs. */
export function tabBusyReason(tab: AgentTab): string | undefined {
	const phrase = tabBusyPhrase(tab);
	return phrase ? `${tab.title} (${phrase})` : undefined;
}

/**
 * Why a tab's session file must not be moved away right now, or undefined when it can be.
 *
 * A deletion moves the file to the trash while the tab keeps its session, and a running `!`
 * command still appends its result to the old path, which recreates the file without its session
 * header. That is why `/new` and `/reset` refuse a running bash command too.
 */
export function tabDeletionPhrase(tab: AgentTab): string | undefined {
	const busy = tabBusyPhrase(tab);
	if (busy) return busy;
	if (tab.runtime?.session.isBashRunning) return "a bash command is still running";
	return undefined;
}

/** `<title> (<why>)` for a refused deletion, or undefined when the file can move. */
export function tabDeletionReason(tab: AgentTab): string | undefined {
	const phrase = tabDeletionPhrase(tab);
	return phrase ? `${tab.title} (${phrase})` : undefined;
}

/** Refuse a close or delete while the tab is busy: its runtime would be torn down mid-work. */
function assertTabIdle(tab: AgentTab, action: "close" | "delete"): void {
	const phrase = action === "delete" ? tabDeletionPhrase(tab) : tabBusyPhrase(tab);
	if (phrase) throw new Error(`Cannot ${action} a session while ${phrase}`);
}

/** Whether a layout change needs immediate disk publication or can coalesce asynchronously. */
export type LayoutChangeReason = "immediate" | "deferred";

export interface TabManagerOptions {
	initialRuntime: AgentSessionRuntime;
	initialTitle: string;
	/** Optional tab id for the initial runtime (used when booting directly into a persisted tab). */
	initialId?: string;
	createRuntime: CreateAgentSessionRuntimeFactory;
	agentDir: string;
	/** Called after any tab/status mutation so the UI can re-render the bar. */
	onTabsChanged: () => void;
	onKeepAliveChanged?: (tab: AgentTab) => void;
	/** Called only for changes to the layout or persisted tab metadata, not status changes. */
	onLayoutChanged?: (reason: LayoutChangeReason) => void;
	/** Attach host callbacks (rebind/invalidate) to each newly attached runtime. */
	configureRuntime: (runtime: AgentSessionRuntime) => void;
	/** Called after a tab has recorded its deferred output, even when its transcript is parked. */
	onTabSettled?: (tabId: string) => void;
	/** Called when a tab the user is not looking at finishes a turn. */
	onBackgroundCompletion?: () => void;
	/** Called when a tab the user is not looking at ends a failed turn, so its own queued rounds can be paused. */
	onBackgroundRunFailed?: (tabId: string) => void;
	/** Called when a background tab's compaction ends, with its tab id and the retry flag. */
	onCompactionEnd?: (tabId: string, willRetry: boolean) => void;
	/** Called after a tab was removed, with its id and the index it occupied. */
	onTabClosed?: (tabId: string, removedIndex: number) => void;
}

export class TabManager {
	private readonly createRuntime: CreateAgentSessionRuntimeFactory;
	private readonly agentDir: string;
	private readonly customSessionDir: string | undefined;
	private readonly onTabsChanged: () => void;
	private readonly onKeepAliveChanged: ((tab: AgentTab) => void) | undefined;
	private readonly onLayoutChanged: ((reason: LayoutChangeReason) => void) | undefined;
	private readonly configureRuntime: (runtime: AgentSessionRuntime) => void;
	private readonly onTabSettled: ((tabId: string) => void) | undefined;
	private readonly onBackgroundCompletion: (() => void) | undefined;
	private readonly onBackgroundRunFailed: ((tabId: string) => void) | undefined;
	private readonly onCompactionEnd: ((tabId: string, willRetry: boolean) => void) | undefined;
	private readonly onTabClosed: ((tabId: string, removedIndex: number) => void) | undefined;
	private readonly tabs: AgentTab[] = [];
	private readonly boundSessionIds = new WeakMap<AgentTab, string>();
	private readonly materializing = new Map<string, Promise<MaterializeTabResult>>();
	private activeId: string;
	/**
	 * Set while MixCode Home is the surface in front. Home covers every tab, so the focused tab is
	 * not one the user is watching and a run finishing behind it is a completion nobody has seen yet.
	 */
	private homeInFront = false;
	/** Most-recently-activated tab ids (MRU-first, capped). */
	private readonly recentIds: string[] = [];
	/** Tabs whose last assistant message failed, until their run settles. */
	private readonly tabsWithFailedRun = new Set<string>();
	/** Nested `!` / `!!` command brackets currently active per tab. */
	private readonly activeBashCounts = new Map<string, number>();

	constructor(options: TabManagerOptions) {
		this.createRuntime = options.createRuntime;
		this.agentDir = options.agentDir;
		this.customSessionDir = options.initialRuntime.session.sessionManager.getCustomSessionDir();
		this.onTabsChanged = options.onTabsChanged;
		this.onKeepAliveChanged = options.onKeepAliveChanged;
		this.onLayoutChanged = options.onLayoutChanged;
		this.configureRuntime = options.configureRuntime;
		this.onTabSettled = options.onTabSettled;
		this.onBackgroundCompletion = options.onBackgroundCompletion;
		this.onBackgroundRunFailed = options.onBackgroundRunFailed;
		this.onCompactionEnd = options.onCompactionEnd;
		this.onTabClosed = options.onTabClosed;
		const tab = this.attachTab(options.initialTitle, options.initialRuntime, options.initialId);
		this.activeId = tab.id;
		tab.activatedAt = Date.now();
	}

	get size(): number {
		return this.tabs.length;
	}

	list(): readonly AgentTab[] {
		return this.tabs;
	}

	get(id: string): AgentTab | undefined {
		return this.tabs.find((tab) => tab.id === id);
	}

	/**
	 * The focused tab, or undefined when the manager holds no tabs. A periodic
	 * caller takes this read: `dispose` empties the list before its runtimes have
	 * finished tearing down, so the focused tab can be gone between two ticks.
	 */
	activeTab(): AgentTab | undefined {
		return this.get(this.activeId);
	}

	getActive(): AgentTab {
		const tab = this.activeTab();
		if (!tab) throw new Error(`No active tab: ${this.activeId}`);
		return tab;
	}

	/**
	 * Focus a tab, clearing its unread badge and a `done` status. An error status
	 * survives focus so the failure stays visible until the next run. Focus is not a
	 * layout change, so the persisted layout is left to the callers that alter it;
	 * clearing a badge is the exception, because `unread` is persisted state that a
	 * peer poll would otherwise restore from disk.
	 */
	activate(id: string): AgentTab {
		const tab = this.get(id);
		if (!tab) throw new Error(`Unknown tab: ${id}`);
		const wasUnread = tab.unread;
		if (wasUnread) tab.readRevision = (tab.readRevision ?? 0) + 1;
		tab.unread = false;
		if (tab.status === "done") tab.status = "idle";
		const focused = this.focus(tab);
		if (wasUnread) this.notifyLayoutChanged();
		return focused;
	}

	/**
	 * Put focus back on the tab a temporary activation displaced, the way a background
	 * open or a no-focus creation restores it. The tab never left the screen, so its
	 * `done` status and unread badge stay: only a real focus change clears them.
	 */
	restoreFocus(id: string): AgentTab {
		const tab = this.get(id);
		if (!tab) throw new Error(`Unknown tab: ${id}`);
		return this.focus(tab);
	}

	/**
	 * Report whether MixCode Home is the surface in front. It covers every tab, so the focused tab
	 * does not pass for one the user is watching while it is open.
	 */
	setHomeInFront(homeInFront: boolean): void {
		this.homeInFront = homeInFront;
	}

	/** Move focus to a tab and hand it the previous tab's vim/zen mode. */
	private focus(tab: AgentTab): AgentTab {
		const previous = this.get(this.activeId);
		this.setActive(tab);
		// Vim mode is a per-tab modal surface and follows focus to the tab being shown.
		if (previous && previous !== tab) transferVimMode(previous.vim, tab.vim);
		if (previous) this.transferZenMode(previous, tab);
		this.noteRecent(tab.id);
		this.onTabsChanged();
		return tab;
	}

	/** Cycle by `delta` positions (wraps). Returns the newly active tab. */
	next(delta: number): AgentTab {
		const index = this.tabs.findIndex((tab) => tab.id === this.activeId);
		const nextIndex = (index + delta + this.tabs.length) % this.tabs.length;
		return this.activate(this.tabs[nextIndex]!.id);
	}

	/** Fork before a user message into an independent tab without replacing the source. */
	async forkTab(
		sourceId: string,
		entryId: string,
	): Promise<{ cancelled: boolean; tab?: MaterializedAgentTab; selectedText?: string }> {
		const sourceTab = this.get(sourceId);
		if (!sourceTab) throw new Error(`Unknown tab: ${sourceId}`);
		if (!sourceTab.runtime) throw new Error(`Tab is not loaded yet: ${sourceTab.title}`);
		const sourceSession = sourceTab.runtime.session;
		if (await this.branchVetoed(sourceSession, entryId, "before")) return { cancelled: true };

		const sourceManager = sourceSession.sessionManager;
		const selectedEntry = sourceManager.getEntry(entryId);
		if (!selectedEntry || selectedEntry.type !== "message" || selectedEntry.message.role !== "user") {
			throw new Error("Invalid entry ID for forking");
		}

		const selectedText =
			sourceSession.getUserMessagesForForking().find((message) => message.entryId === entryId)?.text ?? "";
		const sourceFile = sourceManager.getSessionFile();
		const cwd = sourceManager.getCwd();
		const priorEntries = selectedEntry.parentId ? sourceManager.getBranch(selectedEntry.parentId) : [];
		const hasPriorConversation = priorEntries.some((entry) => {
			if (entry.type === "custom_message") return entry.display;
			return entry.type === "message" && entry.message.role !== "system";
		});

		let sessionManager: SessionManager;
		if (!hasPriorConversation) {
			sessionManager = sourceManager.isPersisted()
				? SessionManager.create(cwd, sourceManager.getCustomSessionDir(), { parentSession: sourceFile })
				: SessionManager.inMemory(cwd);
		} else {
			if (sourceManager.isPersisted()) {
				if (!sourceFile || !existsSync(sourceFile)) {
					throw new Error(
						"This session has not been saved yet. Wait for the first assistant response before forking it.",
					);
				}
				// Keep the cwd the tab runs in; it differs from the header's after "continue in current cwd".
				sessionManager = SessionManager.open(sourceFile, sourceManager.getCustomSessionDir(), cwd);
			} else {
				const header = sourceManager.getHeader();
				if (!header) throw new Error("Session is missing its header");
				sessionManager = SessionManager.inMemory(cwd, undefined, [header, ...sourceManager.getEntries()]);
			}
			if (!selectedEntry.parentId) throw new Error("Invalid fork target");
			// Forks without assistant messages may not have a file yet; use the populated manager.
			sessionManager.createBranchedSession(selectedEntry.parentId);
		}

		const runtime = await this.createBranchedRuntime(sessionManager, cwd, sourceFile);

		const title = this.resolveTabTitle(`${sourceTab.title}-fork`);
		runtime.session.setSessionName(title);
		const tab = this.addRuntime(runtime, title, sourceTab.id);
		tab.draftInput = selectedText;
		return { cancelled: false, tab, selectedText };
	}

	/**
	 * Copy the source tab's current position into an independent tab titled
	 * `<source>-cloned`, leaving the source tab and its session file untouched.
	 *
	 * The branch point is the source's leaf, so the clone keeps the whole conversation;
	 * `forkTab` rewinds to a user message instead. A branch that holds no assistant
	 * message yet gets its file on the clone's first assistant response.
	 */
	async cloneTab(
		sourceId: string,
		options?: {
			title?: string;
			workdir?: string;
			focus?: boolean;
			afterTabId?: string;
		},
	): Promise<{ cancelled: boolean; tab?: MaterializedAgentTab }> {
		const sourceTab = this.get(sourceId);
		if (!sourceTab) throw new Error(`Unknown tab: ${sourceId}`);
		if (!sourceTab.runtime) throw new Error(`Tab is not loaded yet: ${sourceTab.title}`);
		const sourceSession = sourceTab.runtime.session;
		const sourceManager = sourceSession.sessionManager;
		const leafId = sourceManager.getLeafId();
		if (!leafId) throw new Error("Nothing to clone yet");
		if (await this.branchVetoed(sourceSession, leafId, "at")) return { cancelled: true };

		const sourceFile = sourceManager.getSessionFile();
		const cwd = options?.workdir ?? sourceManager.getCwd();
		let sessionManager: SessionManager;
		if (sourceManager.isPersisted()) {
			if (!sourceFile || !existsSync(sourceFile)) {
				throw new Error(
					"This session has not been saved yet. Wait for the first assistant response before cloning it.",
				);
			}
			// A manager of its own, so branching rewrites the clone's file and not the source's.
			// Keep the cwd the tab runs in; it differs from the header's after "continue in current cwd".
			sessionManager = SessionManager.open(sourceFile, sourceManager.getCustomSessionDir(), cwd);
		} else {
			const header = sourceManager.getHeader();
			if (!header) throw new Error("Session is missing its header");
			sessionManager = SessionManager.inMemory(cwd, undefined, [header, ...sourceManager.getEntries()]);
		}
		sessionManager.createBranchedSession(leafId);

		const runtime = await this.createBranchedRuntime(sessionManager, cwd, sourceFile);
		const title = this.resolveTabTitle(options?.title ?? `${sourceTab.title}-cloned`);
		runtime.session.setSessionName(title);
		const previous = this.getActive();
		const tab = this.attachTab(title, runtime);
		const anchorId = options?.afterTabId ?? sourceTab.id;
		if (anchorId) this.placeTabAfter(tab, anchorId);
		if (options?.focus !== false) {
			this.setActive(tab);
			this.transferZenMode(previous, tab);
		}
		this.notifyLayoutChanged();
		this.onTabsChanged();
		return { cancelled: false, tab };
	}

	/**
	 * True when an extension vetoes a branch from `entryId`. Both `forkTab` and `cloneTab`
	 * ask before they touch the session, so the veto arrives before any file is written.
	 */
	private async branchVetoed(session: AgentSession, entryId: string, position: "before" | "at"): Promise<boolean> {
		const runner = session.extensionRunner;
		if (!runner.hasHandlers("session_before_fork")) return false;
		const result = await runner.emit({ type: "session_before_fork", entryId, position });
		return result?.cancel === true;
	}

	/**
	 * Runtime for a tab branched off `sessionManager`. Startup failure removes the
	 * half-written session file, so a failed fork or clone leaves no orphan behind.
	 */
	private async createBranchedRuntime(
		sessionManager: SessionManager,
		cwd: string,
		previousSessionFile: string | undefined,
	): Promise<AgentSessionRuntime> {
		const branchedSessionFile = sessionManager.getSessionFile();
		try {
			return await createAgentSessionRuntime(this.createRuntime, {
				cwd,
				agentDir: this.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
			});
		} catch (error) {
			if (branchedSessionFile) {
				try {
					await unlink(branchedSessionFile);
				} catch (cleanupError) {
					if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
						throw new AggregateError([error, cleanupError], "Session startup and cleanup failed");
					}
				}
			}
			throw error;
		}
	}

	/**
	 * Create a fresh session in a new tab.
	 *
	 * `id` names the tab up front, which a restore needs: the tab bar lists every
	 * persisted tab before its runtime exists, and the chip has to be the same one
	 * once it does. `sessionId` names the new session itself; a restore of a
	 * recorded tab whose session file is gone passes the recorded id, so the tab's
	 * session id matches the persisted membership instead of appending a second id
	 * that the next start would restore as an extra tab.
	 */
	async createTab(
		options: {
			title?: string;
			workdir?: string;
			id?: string;
			sessionId?: string;
			focus?: boolean;
			afterTabId?: string;
		} = {},
	): Promise<MaterializedAgentTab> {
		const active = this.getActive();
		const cwd = options.workdir ?? tabWorkdir(active);
		const sessionDir = this.customSessionDir;
		const sessionManager = SessionManager.create(cwd, sessionDir, { id: options.sessionId });
		const runtime = await createAgentSessionRuntime(this.createRuntime, {
			cwd,
			agentDir: this.agentDir,
			sessionManager,
			sessionStartEvent: { type: "session_start", reason: "new" },
		});
		const title = this.resolveTabTitle(options.title);
		const tab = this.attachTab(title, runtime, options.id);
		if (options.afterTabId) {
			this.placeTabAfter(tab, options.afterTabId);
		}
		if (options.focus !== false) {
			const previous = this.getActive();
			this.setActive(tab);
			this.transferZenMode(previous, tab);
		}
		this.notifyLayoutChanged();
		this.onTabsChanged();
		return tab;
	}

	/**
	 * Register a persisted tab without building its `AgentSessionRuntime` yet.
	 *
	 * The tab appears immediately in the tab bar, Home roster, and shared layout
	 * using its persisted metadata, and materializes on demand when focused or
	 * targeted by an action that requires a live session.
	 */
	registerDeferredTab(options: {
		id: string;
		sessionId: string;
		workdir: string;
		sessionPath?: string;
		title?: string;
		titleLocked?: boolean;
		color?: TabColorName;
		keepAlive?: boolean;
		unread?: boolean;
	}): AgentTab {
		const wanted = options.title?.trim();
		const title = this.resolveTabTitle(wanted);
		const tab: AgentTab = {
			id: options.id,
			title,
			autoTitle: !wanted,
			titleLocked: options.titleLocked,
			color: options.color,
			keepAlive: options.keepAlive === true ? true : undefined,
			status: "idle",
			unread: options.unread ?? false,
			loading: false,
			draftInput: "",
			vim: createVimTabState(),
			zenMode: false,
			toast: undefined,
			runtime: undefined,
			deferred: {
				sessionId: options.sessionId,
				workdir: options.workdir,
				sessionPath: options.sessionPath,
			},
			unsubscribe: () => {},
		};
		this.tabs.push(tab);
		this.notifyLayoutChanged();
		this.onTabsChanged();
		return tab;
	}

	/** Refresh a deferred tab's session file on demand, not while rendering the tab bar. */
	resolveDeferredFile(tab: AgentTab): string | undefined {
		const spec = tab.deferred;
		if (!spec || tab.runtime) return tabSessionFile(tab);
		if (spec.sessionPath && existsSync(spec.sessionPath)) return spec.sessionPath;
		const index = new SessionDirIndex();
		const sessionPath =
			(this.customSessionDir && index.resolve(this.customSessionDir, spec.sessionId)) ??
			index.resolve(getDefaultSessionDirPath(spec.workdir, this.agentDir), spec.sessionId) ??
			index.resolveElsewhere(spec.sessionId, this.agentDir);
		tab.deferred = { ...spec, sessionPath };
		return sessionPath;
	}

	/**
	 * Build and attach the `AgentSessionRuntime` for a deferred tab. Concurrent
	 * callers share one in-flight creation; already-loaded tabs resolve immediately.
	 */
	materializeTab(
		id: string,
		options: { projectTrustContextFactory?: (cwd: string) => ProjectTrustContext } = {},
	): Promise<MaterializeTabResult> {
		const tab = this.get(id);
		if (!tab) return Promise.reject(new Error(`Unknown tab: ${id}`));
		if (tab.runtime) {
			const actualSessionId = tab.runtime.session.sessionManager.getSessionId();
			return Promise.resolve({
				tab: tab as MaterializedAgentTab,
				recordedSessionId: actualSessionId,
				actualSessionId,
			});
		}
		const pending = this.materializing.get(id);
		if (pending) return pending;

		const spec = tab.deferred;
		if (!spec) return Promise.reject(new Error(`Deferred tab is missing session metadata: ${id}`));
		const task = (async (): Promise<MaterializeTabResult> => {
			tab.loading = true;
			tab.loadingPhase = "session";
			if (tab.status === "error") tab.status = "idle";
			this.onTabsChanged();
			try {
				const sessionPath = this.resolveDeferredFile(tab);
				const sessionManager = sessionPath
					? SessionManager.open(sessionPath, this.customSessionDir, spec.workdir)
					: SessionManager.create(spec.workdir, this.customSessionDir, { id: spec.sessionId });
				assertSessionCwdExists(sessionManager, spec.workdir);
				const runtime = await createAgentSessionRuntime(this.createRuntime, {
					cwd: sessionManager.getCwd(),
					agentDir: this.agentDir,
					sessionManager,
					sessionStartEvent: { type: "session_start", reason: sessionPath ? "resume" : "new" },
					projectTrustContext: options.projectTrustContextFactory?.(sessionManager.getCwd()),
				});
				if (this.get(id) !== tab) {
					unregisterExtensionEventBus(runtime.services);
					await runtime.dispose();
					throw new Error(`Tab closed while loading: ${tab.title}`);
				}
				tab.runtime = runtime;
				tab.deferred = undefined;
				tab.unsubscribe = this.subscribeSession(tab, runtime.session);
				this.configureRuntime(runtime);
				tab.loadingPhase = "resources";
				this.onTabsChanged();
				return {
					tab: tab as MaterializedAgentTab,
					recordedSessionId: spec.sessionId,
					actualSessionId: runtime.session.sessionManager.getSessionId(),
				};
			} catch (error) {
				if (this.get(id) === tab && !tab.runtime) {
					tab.loading = false;
					tab.loadingPhase = undefined;
					tab.status = "error";
					this.onTabsChanged();
				}
				throw error;
			}
		})().finally(() => this.materializing.delete(id));
		this.materializing.set(id, task);
		return task;
	}

	/**
	 * Open an existing session file in a new tab.
	 * `id` as in `createTab`; `projectTrustContextFactory` resolves the trust
	 * decision for the opened session's cwd, the way `switchSession` does.
	 */
	async openSessionTab(
		sessionPath: string,
		options: {
			title?: string;
			workdir?: string;
			id?: string;
			focus?: boolean;
			projectTrustContextFactory?: (cwd: string) => ProjectTrustContext;
		} = {},
	): Promise<MaterializedAgentTab> {
		const active = this.getActive();
		const sessionDir = this.customSessionDir;
		const sessionManager = SessionManager.open(sessionPath, sessionDir, options.workdir);
		// The runtime asserts this again with the session's own cwd as fallback, which is
		// the directory that is missing. Assert first so a caller that catches the error
		// can offer the cwd this tab sits in, the way `switchSession` does.
		assertSessionCwdExists(sessionManager, tabWorkdir(active));
		const runtime = await createAgentSessionRuntime(this.createRuntime, {
			cwd: sessionManager.getCwd(),
			agentDir: this.agentDir,
			sessionManager,
			sessionStartEvent: { type: "session_start", reason: "resume" },
			projectTrustContext: options.projectTrustContextFactory?.(sessionManager.getCwd()),
		});
		const title = this.resolveTabTitle(options.title);
		const tab = this.attachTab(title, runtime, options.id);
		if (options.focus !== false) {
			const previous = this.getActive();
			this.setActive(tab);
			this.transferZenMode(previous, tab);
		}
		this.notifyLayoutChanged();
		this.onTabsChanged();
		return tab;
	}

	/** Attach a new runtime, optionally placing it after an existing tab. */
	private addRuntime(
		runtime: AgentSessionRuntime,
		title: string | undefined,
		afterTabId?: string,
	): MaterializedAgentTab {
		const previous = this.getActive();
		const resolved = this.resolveTabTitle(title);
		const tab = this.attachTab(resolved, runtime);
		if (afterTabId) {
			this.placeTabAfter(tab, afterTabId);
		}
		this.setActive(tab);
		this.transferZenMode(previous, tab);
		this.notifyLayoutChanged();
		this.onTabsChanged();
		return tab;
	}

	/** Move an attached tab immediately to the right of `afterTabId` when that anchor still exists. */
	private placeTabAfter(tab: AgentTab, afterTabId: string): void {
		const sourceIndex = this.tabs.findIndex((item) => item.id === afterTabId);
		const attachedIndex = this.tabs.indexOf(tab);
		if (sourceIndex >= 0 && attachedIndex >= 0 && attachedIndex !== sourceIndex + 1) {
			this.tabs.splice(attachedIndex, 1);
			this.tabs.splice(attachedIndex < sourceIndex ? sourceIndex : sourceIndex + 1, 0, tab);
		}
	}

	/**
	 * Title for a new tab: the caller's title made unique, or the next free
	 * `Agent-NN` when the caller has none.
	 */
	private resolveTabTitle(title: string | undefined): string {
		const used = this.tabs.map((tab) => tab.title);
		const wanted = title?.trim();
		return wanted ? uniquifyTitle(wanted, used) : nextAvailableAgentTitle(used);
	}

	/**
	 * Close a tab and dispose its runtime. Refuses to close the last remaining
	 * tab; returns false in that case.
	 */
	async closeTab(id: string): Promise<boolean> {
		if (this.tabs.length <= 1) return false;
		const index = this.tabs.findIndex((tab) => tab.id === id);
		if (index < 0) throw new Error(`Unknown tab: ${id}`);
		assertTabIdle(this.tabs[index]!, "close");
		const [tab] = this.tabs.splice(index, 1);
		tab!.unsubscribe();
		this.tabsWithFailedRun.delete(id);
		this.activeBashCounts.delete(id);
		this.forgetRecent(id);
		this.onTabClosed?.(id, index);
		const wasActive = this.activeId === id;
		if (wasActive) this.setActive(this.tabs[Math.min(index, this.tabs.length - 1)]!);
		this.notifyLayoutChanged();
		this.onTabsChanged();
		// Drop the bus before the runtime goes: a dispose that throws must not leave
		// a closed tab's `pi.events` subscribed to the process-wide broadcasts.
		if (tab!.runtime) {
			unregisterExtensionEventBus(tab!.runtime.services);
			await tab!.runtime.dispose();
		}
		return true;
	}

	/**
	 * Close a tab and permanently delete its session file. Refuses the last tab.
	 */
	async deleteTab(id: string): Promise<{ ok: boolean; removed: boolean; path?: string; error?: string }> {
		const tab = this.get(id);
		if (!tab) throw new Error(`Unknown tab: ${id}`);
		assertTabIdle(tab, "delete");
		const sessionPath = tabSessionFile(tab);
		const closed = await this.closeTab(id);
		if (!closed) return { ok: false, removed: false, error: "Cannot delete the last tab." };
		if (!sessionPath) return { ok: true, removed: false };
		const result = await deleteSessionFile(sessionPath, { title: tab.title });
		return { ok: result.ok, removed: result.removed, path: sessionPath, error: result.error };
	}

	rename(id: string, title: string): void {
		const tab = this.get(id);
		if (!tab) throw new Error(`Unknown tab: ${id}`);
		const clean = title.trim();
		if (!clean) throw new Error("Tab title cannot be empty");
		if (this.tabs.some((item) => item.id !== id && item.title === clean)) {
			throw new Error(`Tab title already in use: ${clean}`);
		}
		tab.title = clean;
		tab.autoTitle = false;
		this.notifyLayoutChanged();
		this.onTabsChanged();
	}

	/** Mark a title as owned by a batch request across session replacement events. */
	lockTitle(id: string, title: string): void {
		this.rename(id, title);
		const tab = this.get(id);
		if (tab) tab.titleLocked = true;
	}
	/**
	 * Stash a tab's editor text. An unknown id is ignored: a draft save can race
	 * a tab closing, and losing the draft of a gone tab is harmless.
	 */
	setDraft(id: string, text: string): void {
		const tab = this.get(id);
		if (tab) tab.draftInput = text;
	}

	/** Set or clear (`undefined`) a tab's color chip. */
	setColor(id: string, color: TabColorName | undefined): void {
		const tab = this.get(id);
		if (!tab) throw new Error(`Unknown tab: ${id}`);
		if (tab.color === color) return;
		tab.color = color;
		this.notifyLayoutChanged();
		this.onTabsChanged();
	}

	setKeepAlive(id: string, enabled: boolean): string | undefined {
		const tab = this.get(id);
		if (!tab) throw new Error(`Unknown tab: ${id}`);
		if (enabled && tab.runtime && !tab.runtime.session.sessionManager.isPersisted()) {
			return "Keep alive requires a persistent session. Restart without --no-session.";
		}
		const keepAlive = enabled || undefined;
		if (tab.keepAlive === keepAlive) return;
		tab.keepAlive = keepAlive;
		this.notifyLayoutChanged();
		this.onTabsChanged();
		this.onKeepAliveChanged?.(tab);
		return undefined;
	}

	/** Apply a shared tab order, leaving tabs the order does not name at the end. */
	reorder(orderedIds: readonly string[]): void {
		const ordered = orderedIds.flatMap((id) => {
			const tab = this.get(id);
			return tab ? [tab] : [];
		});
		const unique = [...new Set(ordered)];
		const next = [...unique, ...this.tabs.filter((tab) => !unique.includes(tab))];
		if (next.every((tab, index) => tab === this.tabs[index])) return;
		this.tabs.splice(0, this.tabs.length, ...next);
		this.notifyLayoutChanged();
		this.onTabsChanged();
	}

	/** Move the active tab without changing focus. Returns whether it moved. */
	moveActiveTab(target: -1 | 1 | "head" | "tail"): boolean {
		const index = this.tabs.findIndex((tab) => tab.id === this.activeId);
		const tab = this.tabs[index];
		if (!tab) return false;

		if (target === "head" || target === "tail") {
			const destination = target === "head" ? 0 : this.tabs.length - 1;
			if (index === destination) return false;
			this.tabs.splice(index, 1);
			this.tabs.splice(destination, 0, tab);
		} else {
			const neighborIndex = index + target;
			const neighbor = this.tabs[neighborIndex];
			if (!neighbor) return false;
			this.tabs[index] = neighbor;
			this.tabs[neighborIndex] = tab;
		}
		this.notifyLayoutChanged();
		this.onTabsChanged();
		return true;
	}

	/** Reorder by color: colored tabs first in palette order, then uncolored; stable. */
	groupByColor(): void {
		const rank = (tab: AgentTab) => (tab.color ? TAB_COLOR_NAMES.indexOf(tab.color) : TAB_COLOR_NAMES.length);
		this.tabs.sort((a, b) => rank(a) - rank(b));
		this.notifyLayoutChanged();
		this.onTabsChanged();
	}

	/** Flip a tab's zen focus mode and repaint. Returns the new value. */
	toggleZenMode(id: string): boolean {
		const tab = this.get(id);
		if (!tab) throw new Error(`Unknown tab: ${id}`);
		const enabled = !tab.zenMode;
		// At most one tab holds zen, whatever tab the caller names.
		for (const other of this.tabs) other.zenMode = false;
		tab.zenMode = enabled;
		this.onTabsChanged();
		return tab.zenMode;
	}

	/** Flag a tab as finished: `done` status plus the unread badge. */
	markDone(id: string): void {
		const tab = this.get(id);
		if (!tab) throw new Error(`Unknown tab: ${id}`);
		if (tab.loading) {
			throw new Error("Tab is still loading; /mark-done is only allowed once it is ready");
		}
		if (isWorkingStatus(tab.status)) {
			throw new Error("Agent is still working; /mark-done is only allowed when idle");
		}
		setTabStatus(tab, "done");
		tab.unread = true;
		this.notifyLayoutChanged();
		this.onTabsChanged();
	}

	/**
	 * Force a tab's exact title, bypassing the duplicate check (restore
	 * normalization). Passing `autoTitle` re-marks the title as generated rather
	 * than chosen. An unknown id is ignored: the restore pass also names tabs
	 * that have since closed.
	 */
	restoreTitle(id: string, title: string, options: { autoTitle?: boolean; titleLocked?: boolean } = {}): void {
		const tab = this.get(id);
		if (!tab) return;
		const clean = title.trim();
		if (!clean) return;
		tab.autoTitle = options.autoTitle ?? false;
		tab.titleLocked = options.titleLocked ?? false;
		if (clean === tab.title) return;
		tab.title = clean;
		this.notifyLayoutChanged();
		this.onTabsChanged();
	}

	/**
	 * Set the unread completion badge (restored from persisted state). An unknown
	 * id is ignored: badges restore from state written before some tabs closed.
	 */
	setUnread(id: string, unread: boolean): void {
		const tab = this.get(id);
		if (!tab || tab.unread === unread) return;
		tab.unread = unread;
		this.onTabsChanged();
	}

	/**
	 * Clear a tab's loading state once its runtime is bound, so its chip shows the
	 * real status again. Returns whether it changed.
	 */
	markLoaded(id: string): boolean {
		const tab = this.get(id);
		if (!tab?.loading) return false;
		tab.loading = false;
		tab.loadingPhase = undefined;
		this.onTabsChanged();
		return true;
	}

	/** MRU rank of an open tab (0 = most recent), or -1 when not recently used. */
	recentRank(id: string): number {
		return this.liveRecentIds().indexOf(id);
	}

	/** Dispose every tab runtime. */
	async dispose(): Promise<void> {
		const tabs = [...this.tabs];
		this.tabs.length = 0;
		for (const tab of tabs) {
			tab.unsubscribe();
			if (tab.runtime) {
				unregisterExtensionEventBus(tab.runtime.services);
				await tab.runtime.dispose();
			}
		}
	}

	/** Point focus at `tab` and restart its title shimmer. */
	private setActive(tab: AgentTab): void {
		this.activeId = tab.id;
		tab.activatedAt = Date.now();
	}

	/**
	 * Move zen from the tab being left to the tab now in front. `activate`,
	 * `createTab` and `openSessionTab` call it; `closeTab` deliberately does not,
	 * so closing the holder ends zen instead of handing it to the successor.
	 */
	private transferZenMode(previous: AgentTab, next: AgentTab): void {
		if (previous === next || !previous.zenMode) return;
		previous.zenMode = false;
		next.zenMode = true;
	}

	private noteRecent(id: string): void {
		const index = this.recentIds.indexOf(id);
		if (index >= 0) this.recentIds.splice(index, 1);
		this.recentIds.unshift(id);
		if (this.recentIds.length > RECENT_TAB_MEMORY) this.recentIds.length = RECENT_TAB_MEMORY;
	}

	private forgetRecent(id: string): void {
		const index = this.recentIds.indexOf(id);
		if (index >= 0) this.recentIds.splice(index, 1);
	}

	/** Recent ids that still name an open tab, so a closed tab cannot keep a rank. */
	private liveRecentIds(): string[] {
		return this.recentIds.filter((id) => this.tabs.some((tab) => tab.id === id));
	}

	private attachTab(title: string, runtime: AgentSessionRuntime, id?: string): MaterializedAgentTab {
		// A session that already carries a name (resume, `/name`, auto-rename) owns
		// the tab title; otherwise fall back to the caller-provided default.
		const sessionName = runtime.session.sessionManager.getSessionName()?.trim();
		const resolved = uniquifyTitle(
			sessionName || title,
			this.tabs.map((tab) => tab.title),
		);
		const tab: MaterializedAgentTab = {
			id: id ?? crypto.randomUUID(),
			title: resolved,
			autoTitle: !sessionName,
			status: "idle",
			unread: false,
			loading: true,
			draftInput: "",
			vim: createVimTabState(),
			zenMode: false,
			toast: undefined,
			runtime,
			unsubscribe: () => {},
		};
		tab.unsubscribe = this.subscribeSession(tab, runtime.session);
		this.configureRuntime(runtime);
		this.tabs.push(tab);
		return tab;
	}

	/**
	 * Re-subscribe a tab after its runtime replaced its session (e.g. `/new`,
	 * `/workdir`), since the old subscription died with the old session object.
	 * The replacement also drops a `/context-limit` override: it belonged to the
	 * outgoing session's model and settings manager, both now discarded. A custom
	 * title is dropped too: it named the conversation that just went away.
	 */
	rebind(runtime: AgentSessionRuntime): void {
		const tab = this.tabs.find((item) => item.runtime === runtime);
		if (!tab) return;
		tab.contextLimit = undefined;
		this.activeBashCounts.delete(tab.id);
		const sessionChanged = this.boundSessionIds.get(tab) !== tabSessionId(tab);
		tab.unsubscribe();
		tab.unsubscribe = this.subscribeSession(tab, runtime.session);
		if (sessionChanged && tab.keepAlive) this.setKeepAlive(tab.id, false);
		const sessionName = runtime.session.sessionManager.getSessionName()?.trim();
		if (sessionName && !tab.titleLocked) this.applySessionTitle(tab, sessionName);
		else if (!tab.titleLocked) this.resetToGeneratedTitle(tab);
	}

	/** Adopt a session name as the tab title, uniquified against the other tabs. */
	private applySessionTitle(tab: AgentTab, name: string, reason: LayoutChangeReason = "immediate"): void {
		const others = this.tabs.filter((item) => item.id !== tab.id).map((item) => item.title);
		tab.title = uniquifyTitle(name, others);
		tab.autoTitle = false;
		this.notifyLayoutChanged(reason);
		this.onTabsChanged();
	}

	/**
	 * Give a tab back its generated title when the replacement session carries no
	 * name (`/new`, or a `/workdir` move onto a session nobody named). `/rename` keeps the
	 * title and the session name in step, so a kept title would claim a name the
	 * session no longer has. An existing `Agent-NN` stays put.
	 */
	private resetToGeneratedTitle(tab: AgentTab): void {
		if (tab.autoTitle) return;
		const others = this.tabs.filter((item) => item.id !== tab.id).map((item) => item.title);
		tab.title = nextAvailableAgentTitle(others);
		tab.autoTitle = true;
		this.notifyLayoutChanged();
		this.onTabsChanged();
	}

	private notifyLayoutChanged(reason: LayoutChangeReason = "immediate"): void {
		this.onLayoutChanged?.(reason);
	}

	private subscribeSession(tab: AgentTab, session: AgentSession): () => void {
		this.boundSessionIds.set(tab, tabSessionId(tab));
		const unsubscribeEvents = session.subscribe((event) => this.handleTabEvent(tab, event));
		const unsubscribeBash = registerSessionBashActivityListener(session, {
			onStart: () => this.handleBashStart(tab),
			onEnd: () => this.handleBashEnd(tab),
		});
		return () => {
			unsubscribeEvents();
			unsubscribeBash();
		};
	}

	private hasActiveBash(tab: AgentTab): boolean {
		return (this.activeBashCounts.get(tab.id) ?? 0) > 0 || Boolean(tab.runtime?.session.isBashRunning);
	}

	private handleBashStart(tab: AgentTab): void {
		if (!tab.runtime) return;
		const next = (this.activeBashCounts.get(tab.id) ?? 0) + 1;
		this.activeBashCounts.set(tab.id, next);
		if (isWorkingStatus(tab.status)) return;
		setTabStatus(tab, "running", { restart: true });
		this.onTabsChanged();
	}

	private handleBashEnd(tab: AgentTab): void {
		const remaining = (this.activeBashCounts.get(tab.id) ?? 0) - 1;
		if (remaining > 0) {
			this.activeBashCounts.set(tab.id, remaining);
			return;
		}
		this.activeBashCounts.delete(tab.id);
		if (!tab.runtime) return;
		const session = tab.runtime.session;
		// Keep working while another bash command, an agent run, or compaction still owns the session.
		if (session.isBashRunning || session.isStreaming || session.isCompacting) return;
		const isWatched = !this.homeInFront && tab.id === this.activeId;
		if (tab.status !== "error") setTabStatus(tab, isWatched ? "idle" : "done");
		if (!isWatched) {
			this.onBackgroundCompletion?.();
		}
		const wasUnread = tab.unread;
		tab.unread = !isWatched;
		if (tab.unread !== wasUnread) this.notifyLayoutChanged("deferred");
		this.onTabsChanged();
	}

	private handleTabEvent(tab: AgentTab, event: AgentSessionEvent): void {
		if (!tab.runtime) return;
		switch (event.type) {
			case "agent_start":
				// The marker describes the run that is running, not the one before it.
				this.tabsWithFailedRun.delete(tab.id);
				// A settings write or a model swap can invalidate the override between
				// commands; the budgets matter again for the turn that starts here.
				reconcileContextLimit(tab, tab.runtime.session);
				setTabStatus(tab, "running", { restart: true });
				break;
			case "turn_start":
				setTabStatus(tab, "running");
				break;
			case "message_update": {
				// Only flip when the phase actually changes; deltas arrive every token.
				const next = event.assistantMessageEvent.type === "thinking_delta" ? "thinking" : "running";
				if (tab.status === next) return;
				setTabStatus(tab, next);
				break;
			}
			case "message_end":
				if (event.message.role !== "assistant") break;
				// Remember whether this run failed: a tab behind another one never reaches the focused
				// session's turn checkpoints, so `agent_settled` reports the failure from here instead.
				if (event.message.stopReason === "error" || event.message.stopReason === "aborted") {
					this.tabsWithFailedRun.add(tab.id);
				} else {
					this.tabsWithFailedRun.delete(tab.id);
				}
				if (event.message.stopReason === "error") setTabStatus(tab, "error");
				break;
			case "agent_settled": {
				this.onTabSettled?.(tab.id);
				// Home covers every tab, so a run settling behind it is a completion nobody watched.
				const isWatched = !this.homeInFront && tab.id === this.activeId;
				const runFailed = this.tabsWithFailedRun.delete(tab.id);
				// Compaction or a live `!` command can still own the session while the run settles.
				if (tab.runtime.session.isCompacting || this.hasActiveBash(tab)) {
					if (!isWatched && runFailed) this.onBackgroundRunFailed?.(tab.id);
					setTabStatus(tab, "running");
					break;
				}
				// A terminal error survives settling; only a clean finish becomes done/idle.
				if (tab.status !== "error") setTabStatus(tab, isWatched ? "idle" : "done");
				if (!isWatched) {
					if (runFailed) this.onBackgroundRunFailed?.(tab.id);
					this.onBackgroundCompletion?.();
				}
				const wasUnread = tab.unread;
				tab.unread = !isWatched;
				// The badge is persisted state, so report the set the way `markDone` does;
				// otherwise the peer layout sync adopts the stale disk value and drops it.
				if (tab.unread !== wasUnread) this.notifyLayoutChanged("deferred");
				break;
			}
			case "compaction_start":
				tab.compactionReason = event.reason;
				setTabStatus(tab, "running");
				break;
			case "compaction_end": {
				tab.compactionReason = undefined;
				if (tab.runtime.session.isStreaming || event.willRetry || this.hasActiveBash(tab)) {
					setTabStatus(tab, "running");
				} else {
					setTabStatus(tab, event.errorMessage ? "error" : "idle");
				}
				// A message parked during this compaction waits for this tab, which may not
				// be the focused one; the focused tab flushes it from its own event handler.
				if (tab.id !== this.activeId) this.onCompactionEnd?.(tab.id, event.willRetry);
				break;
			}
			case "session_info_changed": {
				if (tab.titleLocked) return;
				const name = event.name?.trim();
				if (!name) return;
				this.applySessionTitle(tab, name, "deferred");
				return;
			}
			default:
				return;
		}
		this.onTabsChanged();
	}
}
