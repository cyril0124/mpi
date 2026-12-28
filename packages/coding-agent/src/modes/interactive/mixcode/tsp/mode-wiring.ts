/**
 * Thin runtime binding between an `InteractiveMode` instance and
 * {@link InteractiveModeTspHost}.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	type Component,
	type Container,
	type EditorComponent,
	isTspRenderable,
	type TUI,
	type TuiAltScreen,
	type TuiMainScreen,
	type TuiTspRenderer,
} from "@earendil-works/pi-tui";
import {
	type AgentSession,
	type AgentSessionEvent,
	resolveTreeNavigationTarget,
} from "../../../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../../../core/agent-session-runtime.ts";
import { calculateContextTokens } from "../../../../core/compaction/index.ts";
import type { ReadonlyFooterDataProvider } from "../../../../core/footer-data-provider.ts";
import type { FollowUpQueueState } from "../../../../core/mixcode/follow-up/runtime-follow-up-queue.ts";
import {
	type HomeSelectionState,
	isAgentsSurfaceActive,
	isHomeLauncherActive,
} from "../../../../core/mixcode/home/home-state.ts";
import type { AgentTab, TabManager } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { TAB_COLOR_NAMES } from "../../../../core/mixcode/multi-tab/types.ts";
import { trashDir } from "../../../../core/mixcode/session-trash.ts";
import { pushToast, type ToastHost } from "../../../../core/mixcode/toast/toast.ts";
import { resolveModelScopeFromModels } from "../../../../core/model-resolver.ts";
import { SessionManager } from "../../../../core/session-manager.ts";
import { stripAnsi } from "../../../../utils/ansi.ts";
import { copyToClipboard } from "../../../../utils/clipboard.ts";
import type { BashExecutionComponent } from "../../components/bash-execution.ts";
import { type HomeLauncherModel, PACKAGE_UPDATE_COMMAND } from "../../components/mixcode/home/home-launcher-view.ts";
import {
	formatContextUsage,
	formatElapsed,
	HOME_MESSAGE_LIMIT,
	homePreviewOf,
} from "../../components/mixcode/home/home-model.ts";
import type { HomeAction, HomeViewModel } from "../../components/mixcode/home/home-view.ts";
import type { InlineWidgetTabState } from "../../components/mixcode/inline-widgets/inline-widgets.ts";
import { MixcodePromptEditor } from "../../components/mixcode/input-dock/prompt-editor.ts";
import { formatSecondCount } from "../../components/mixcode/layout-text.ts";
import { TAB_BAR_MORE_ID, type TabBarModel } from "../../components/mixcode/multi-tab/tab-bar.ts";
import type { WidgetPanelTabState } from "../../components/mixcode/widget-panel/widget-panel.ts";
import { BranchSummaryStatusIndicator, type StatusIndicator } from "../../components/status-indicator.ts";
import { ToolExecutionComponent } from "../../components/tool-execution.ts";
import { UserMessageComponent } from "../../components/user-message.ts";
import { refreshModelCatalogs } from "../../model-catalog-refresh.ts";
import type { ExtensionUiController } from "../extensions/extension-ui-controller.ts";
import { SINGLE_SESSION_TAB_ID } from "../interactive-helpers.ts";
import type { ActiveToolSnapshot, NestedToolEditSnapshot } from "./chat-projector.ts";
import type { DockQueueItem } from "./dock-projector.ts";
import { InteractiveModeTspHost } from "./interactive-host.ts";

/** Internal reflection contract over `InteractiveMode` private slots. */
interface InteractiveModeInternal {
	renderer: TuiMainScreen | TuiAltScreen | TuiTspRenderer;
	ui: TUI;
	session: AgentSession;
	runtimeHost: AgentSessionRuntime;
	footerDataProvider: ReadonlyFooterDataProvider;
	tabManager?: TabManager;
	extensionUiController?: ExtensionUiController;
	activeTabIdForUi: string | undefined;
	editor: EditorComponent;
	editorContainer: Container;
	chatEditorSlot: Container;
	chatContainer: Container;
	streamingMessage: AssistantMessage | undefined;
	pendingTools: ReadonlyMap<string, Component & Record<string, unknown>>;
	pendingBashComponents?: ReadonlyMap<string, BashExecutionComponent[]>;
	followUpStates?: ReadonlyMap<string, FollowUpQueueState>;
	activeStatusIndicator?: StatusIndicator;
	workingVisible?: boolean;
	toolOutputExpanded: boolean;
	hideThinkingBlock: boolean;
	extensionWidgetsAbove: ReadonlyMap<string, Component>;
	extensionWidgetsBelow: ReadonlyMap<string, Component>;
	homeSelection: HomeSelectionState;
	version: string;
	tabsWorkdir: string;
	options: { readonly terminal?: unknown };
	settingsManager: {
		getShowHardwareCursor(): boolean;
		getBranchSummarySkipPrompt(): boolean;
		getDefaultThinkingLevel(): ThinkingLevel | undefined;
		getDefaultProvider(): string | undefined;
		getDefaultModel(): string | undefined;
		getEnabledModels(): string[] | undefined;
		setEnabledModels(patterns: string[] | undefined): void;
	};
	footer: { invalidate(): void };
	getTabBarModel(): TabBarModel;
	displayOverride?(field: "model" | "workdir" | "thinking"): string | undefined;
	getHomeViewModel(): HomeViewModel;
	getHomeLauncherModel?(): HomeLauncherModel;
	openWorkdirPicker(): void;
	widgetPanelState(): WidgetPanelTabState | undefined;
	inlineWidgetState?(): InlineWidgetTabState | undefined;
	toggleWidgetPanel?(): void;
	leaveVimMode?(): void;
	handleDequeue?(): void;
	handleOpenExternalEditor?(): Promise<boolean>;
	activateTabById(id: string): Promise<void>;
	activateAgents(): Promise<void>;
	runHomeAction(action: HomeAction): Promise<void>;
	handleHomeSelect?(delta: number): boolean;
	handleHomeToggleNonIdle?(): boolean;
	handleTabJumpShortcut?(): void;
	showTabJump?(options?: { focusHidden?: boolean }): void;
	handleResumeIntoTab(sessionPath: string): Promise<void>;
	restoreTrashedSession(trashPath: string): Promise<string | undefined>;
	editorText(): string;
	enqueueTabSwitch(fn: () => Promise<void>): Promise<void>;
	switchActiveTab(tab: AgentTab): Promise<void>;
	dropContextLimitOverride(): void;
	updateAvailableProviderCount(): void;
	updateEditorBorderColor(): void;
	maybeWarnAboutAnthropicSubscriptionAuth(model: Model<Api>): Promise<void>;
	renderInitialMessages(): void;
	showSelector(create: (done: () => void) => { component: Component; focus: Component; dispose?: () => void }): void;
	showModelSelector(initialSearchInput?: string): void;
	showThinkingSelector(): void;
	showTreeSelector(initialSelectedId?: string): void;
	selectThinkingLevel(level: ThinkingLevel, persist: boolean): void;
	mixcodeCurrentThinkingLevel(): ThinkingLevel;
	mixcodeThinkingLevels(): ThinkingLevel[];
	disposeActiveSelector(): void;
	restoreQueuedMessagesToEditor(options?: { abort?: boolean; currentText?: string }): number;
	flushCompactionQueue(options?: { willRetry?: boolean; tabId?: string }): Promise<void>;
	showStatusIndicator(indicator: StatusIndicator): void;
	clearSummaryStatusIndicator(kind: "compaction" | "branchSummary"): void;
	showExtensionSelector(title: string, items: string[], opts?: unknown, owner?: string): Promise<string | undefined>;
	showExtensionEditor(title: string, prefill?: string, owner?: string): Promise<string | undefined>;
	showStatus(msg: string): void;
	showError(msg: string): void;
	isShuttingDown?: boolean;
	programResume?: { reportAgain(): void };
	homeController?: {
		trySelectLaunchModel(model: Model<Api>, persist: boolean, onDone?: () => void): boolean;
		resolvedLaunchModel?: () => Model<Api> | undefined;
		submitLauncherFromTsp?: (text?: string) => boolean;
		runLauncherButton?: (action: "agents" | "resume" | "new-session") => void;
		handleJumpToEdge?: (edge: "start" | "end") => boolean;
	};
}

export interface InteractiveModeTspCallbacks {
	readonly getLogDirectory: () => string;
	readonly getToastHost: () => ToastHost | undefined;
	readonly onHomeSelect: (idx: number) => void;
	readonly onHomeAttach: (idx: number) => void;
}

const BUILT_IN_TSP_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"bash",
	"powershell",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
]);

const liveToolStartedAt = new WeakMap<Component, number>();
const MAX_RECENT_TOOLS_PER_SESSION = 64;
const MAX_CHAT_TAIL_TOOL_SCAN = 48;
const MAX_NESTED_EDIT_PARENTS_PER_SESSION = 64;
const MAX_NESTED_EDITS_PER_PARENT = 64;

function hasCustomExtensionToolRenderer(toolName: string, comp: Component, rawToolDefinition: unknown): boolean {
	if (isTspRenderable(comp)) return true;
	// TSP owns the complete built-in tool surface. Renderer extensions such as mpi-tool-display
	// remain available to regular TUI, but their compact rows would duplicate these nodes here.
	if (BUILT_IN_TSP_TOOLS.has(toolName)) return false;
	const def = rawToolDefinition as { renderCall?: unknown; renderResult?: unknown } | undefined;
	if (!def || (!def.renderCall && !def.renderResult)) return false;
	return true;
}

function snapshotToolComponent(callId: string, comp: Component & Record<string, unknown>): ActiveToolSnapshot {
	const raw = comp as Record<string, unknown>;
	const toolName = typeof raw.toolName === "string" ? raw.toolName : "tool";
	const result = raw.result as
		| {
				content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
				isError?: boolean;
				details?: Record<string, unknown>;
				durationMs?: number;
		  }
		| undefined;
	const textParts = result?.content?.filter((b) => b.type === "text" && b.text).map((b) => b.text!) ?? [];
	// Preserve the original content block objects so TspChatProjector's WeakMap blob cache hits by identity.
	const images =
		result?.content?.filter(
			(b): b is { type: "image"; data: string; mimeType: string } =>
				b.type === "image" && Boolean(b.data && b.mimeType),
		) ?? [];
	const rendererState = raw.rendererState as { startedAt?: unknown } | undefined;
	let startedAtMs =
		typeof rendererState?.startedAt === "number" && Number.isFinite(rendererState.startedAt)
			? rendererState.startedAt
			: liveToolStartedAt.get(comp);
	if (startedAtMs === undefined && raw.executionStarted !== false) {
		startedAtMs = Date.now();
		liveToolStartedAt.set(comp, startedAtMs);
	}
	const hasCustomRenderer = hasCustomExtensionToolRenderer(toolName, comp, raw.toolDefinition);
	return {
		toolCallId: callId,
		toolName,
		args: raw.args,
		isPartial: raw.isPartial !== false,
		isError: Boolean(result?.isError),
		startedAtMs,
		durationMs: typeof result?.durationMs === "number" ? result.durationMs : undefined,
		resultText: textParts.length > 0 ? textParts.join("\n") : undefined,
		images: images.length > 0 ? images : undefined,
		details: result?.details,
		...(hasCustomRenderer ? { customComponent: comp } : {}),
	};
}

function recordRecentTool(
	recentBySession: WeakMap<AgentSession, Map<string, Component & Record<string, unknown>>>,
	session: AgentSession,
	callId: string,
	comp: Component & Record<string, unknown>,
): void {
	let map = recentBySession.get(session);
	if (!map) {
		map = new Map();
		recentBySession.set(session, map);
	}
	map.set(callId, comp);
	while (map.size > MAX_RECENT_TOOLS_PER_SESSION) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

interface SessionNestedEditStore {
	readonly pending: Map<string, { readonly rootParentId: string; readonly args: unknown }>;
	readonly editsByParent: Map<string, NestedToolEditSnapshot[]>;
}

function extractNestedDiffDetails(
	toolName: string,
	args: unknown,
	details: unknown,
): Record<string, unknown> | undefined {
	const rec = details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
	const patch = typeof rec?.patch === "string" && rec.patch.length > 0 ? rec.patch : undefined;
	const diff = typeof rec?.diff === "string" && rec.diff.length > 0 ? rec.diff : undefined;
	if (patch || diff) {
		return { ...(patch ? { patch } : {}), ...(diff ? { diff } : {}) };
	}
	if (toolName === "write" && args && typeof args === "object") {
		const argRec = args as Record<string, unknown>;
		const hasPath = typeof argRec.path === "string" || typeof argRec.file_path === "string";
		if (hasPath && typeof argRec.content === "string") return {};
	}
	return undefined;
}

function ensureNestedEditTracker(
	storesBySession: WeakMap<AgentSession, SessionNestedEditStore>,
	session: AgentSession,
): SessionNestedEditStore {
	const existing = storesBySession.get(session);
	if (existing) return existing;
	const store: SessionNestedEditStore = {
		pending: new Map(),
		editsByParent: new Map(),
	};
	storesBySession.set(session, store);
	if (typeof session.subscribe === "function") {
		session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "agent_end") {
				store.pending.clear();
				return;
			}
			if (event.type === "tool_execution_start" && event.parentToolCallId) {
				const parentPending = store.pending.get(event.parentToolCallId);
				store.pending.set(event.toolCallId, {
					rootParentId: parentPending ? parentPending.rootParentId : event.parentToolCallId,
					args: event.args,
				});
				return;
			}
			if (event.type === "tool_execution_end" && event.parentToolCallId) {
				const pending = store.pending.get(event.toolCallId);
				store.pending.delete(event.toolCallId);
				if (event.isError || !pending) return;
				const diffDetails = extractNestedDiffDetails(event.toolName, pending.args, event.result?.details);
				if (!diffDetails) return;
				const rootParentId = pending.rootParentId;
				const prev = store.editsByParent.get(rootParentId) ?? [];
				if (prev.length >= MAX_NESTED_EDITS_PER_PARENT) return;
				const next: NestedToolEditSnapshot[] = [
					...prev,
					{
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						args: pending.args,
						durationMs: event.durationMs,
						details: diffDetails,
					},
				];
				store.editsByParent.set(rootParentId, next);
				while (store.editsByParent.size > MAX_NESTED_EDIT_PARENTS_PER_SESSION) {
					const oldest = store.editsByParent.keys().next().value;
					if (oldest === undefined) break;
					store.editsByParent.delete(oldest);
				}
			}
		});
	}
	return store;
}

/** Extract live tool snapshots (including custom extension renderers) from `pendingTools`. */
function snapshotPendingTools(
	pendingTools: ReadonlyMap<string, Component & Record<string, unknown>> | undefined,
	recentBySession?: WeakMap<AgentSession, Map<string, Component & Record<string, unknown>>>,
	session?: AgentSession,
): Map<string, ActiveToolSnapshot> | undefined {
	if (!pendingTools || pendingTools.size === 0) return undefined;
	const out = new Map<string, ActiveToolSnapshot>();
	for (const [callId, comp] of pendingTools) {
		if (recentBySession && session) recordRecentTool(recentBySession, session, callId, comp);
		out.set(callId, snapshotToolComponent(callId, comp));
	}
	return out;
}

function readWorkingStatusText(mode: InteractiveModeInternal): string | undefined {
	if (mode.workingVisible === false) return undefined;
	const indicator = mode.activeStatusIndicator;
	if (indicator) {
		const rendered = stripAnsi(indicator.renderInBorder(80))
			.replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒✦✧*·•\s]+/, "")
			.trim();
		if (rendered.length > 0) return rendered;
	}
	if (mode.session.isBashRunning) return "Running shell command…";
	if (mode.session.isCompacting) return "Compacting…";
	if (mode.session.isRetrying) return "Retrying…";
	if (mode.session.isStreaming) return "Working…";
	return undefined;
}

function readPendingQueueMessages(mode: InteractiveModeInternal): DockQueueItem[] {
	const tabId = mode.activeTabIdForUi ?? SINGLE_SESSION_TAB_ID;
	const state = mode.followUpStates?.get(tabId);
	const queued = state && (state.pendingSteer.length || state.pendingFollowUps.length) ? state : undefined;
	const items: DockQueueItem[] = [];
	for (const text of queued?.pendingSteer ?? mode.session.getSteeringMessages()) {
		items.push({ kind: "steer", text });
	}
	for (const text of queued?.pendingFollowUps ?? mode.session.getFollowUpMessages()) {
		items.push({ kind: queued?.followUpsPaused ? "paused" : "follow-up", text });
	}
	return items;
}

function isTrackedExtensionInteraction(mode: InteractiveModeInternal, component: Component | undefined): boolean {
	if (!component) return false;
	const interactions = mode.extensionUiController?.tabInteractions;
	if (!interactions) return false;
	for (const list of interactions.values()) {
		for (const item of list) {
			if (item.component === component) return true;
		}
	}
	return false;
}

/** Deliver Escape to an active modal/selector component before forcing teardown so extension Promises resolve. */
function sendEscapeToComponent(comp: Component | undefined): void {
	if (!comp) return;
	const handler = (comp as { handleInput?: (data: string) => void }).handleInput;
	if (typeof handler === "function") {
		try {
			handler.call(comp, "\x1b");
		} catch {
			// Best-effort cancellation before fallback teardown.
		}
	}
}

interface PreviewTail {
	readonly length: number;
	readonly newest: AgentSession["messages"][number];
	readonly recentUser?: string;
	readonly tokens: number | null;
}

// Use the live message tail, never a branch projection or a deferred session file.
function tabPreviewTail(
	messages: AgentSession["messages"],
	cache: WeakMap<AgentSession["messages"], PreviewTail>,
): PreviewTail | undefined {
	if (!messages?.length) return undefined;
	const newest = messages[messages.length - 1]!;
	const cached = cache.get(messages);
	if (cached && cached.length === messages.length && cached.newest === newest) return cached;

	let recentUser: string | undefined;
	let tokens: number | null = null;
	const start = Math.max(0, messages.length - HOME_MESSAGE_LIMIT);
	for (let index = messages.length - 1; index >= start; index--) {
		const message = messages[index]!;
		if (message.role === "compactionSummary") break;
		if (!recentUser && message.role === "user") recentUser = homePreviewOf(message)?.text;
		if (
			tokens === null &&
			message.role === "assistant" &&
			message.stopReason !== "aborted" &&
			message.stopReason !== "error"
		) {
			tokens = calculateContextTokens(message.usage) || null;
		}
		if (recentUser && tokens !== null) break;
	}
	const result = { length: messages.length, newest, recentUser, tokens };
	cache.set(messages, result);
	return result;
}

export function bindInteractiveModeTsp(
	modeObj: unknown,
	callbacks: InteractiveModeTspCallbacks,
): InteractiveModeTspHost {
	const mode = modeObj as InteractiveModeInternal;
	const previewTails = new WeakMap<AgentSession["messages"], PreviewTail>();
	const recentToolsBySession = new WeakMap<AgentSession, Map<string, Component & Record<string, unknown>>>();
	const nestedEditsBySession = new WeakMap<AgentSession, SessionNestedEditStore>();

	const trackAllLiveSessions = (): void => {
		if (mode.session) ensureNestedEditTracker(nestedEditsBySession, mode.session);
		for (const tab of mode.tabManager?.list?.() ?? []) {
			if (tab.runtime?.session) ensureNestedEditTracker(nestedEditsBySession, tab.runtime.session);
		}
	};
	trackAllLiveSessions();

	const findRecentToolComponent = (callId: string): (Component & Record<string, unknown>) | undefined => {
		const session = mode.session;
		const recent = recentToolsBySession.get(session);
		const cached = recent?.get(callId);
		if (cached) return cached;
		const children = mode.chatContainer?.children;
		if (!children || children.length === 0) return undefined;
		const stopAt = Math.max(0, children.length - MAX_CHAT_TAIL_TOOL_SCAN);
		for (let i = children.length - 1; i >= stopAt; i--) {
			const child = children[i]!;
			if (child instanceof UserMessageComponent) break;
			if (!(child instanceof ToolExecutionComponent)) continue;
			const raw = child as unknown as Component & Record<string, unknown>;
			const id = raw.toolCallId;
			if (typeof id === "string" && id.length > 0) {
				recordRecentTool(recentToolsBySession, session, id, raw);
				if (id === callId) return raw;
			}
		}
		return undefined;
	};

	return new InteractiveModeTspHost({
		getRenderer: () => mode.renderer,
		setRenderer: (next) => {
			mode.renderer = next;
		},
		getUi: () => mode.ui,
		getSession: () => mode.session,
		getFooterData: () => mode.footerDataProvider,
		getActiveTabId: () => mode.activeTabIdForUi ?? SINGLE_SESSION_TAB_ID,
		getTabBarModel: () => mode.getTabBarModel(),
		getTabPreview: (id) => {
			const tab = mode.tabManager?.get(id);
			if (!tab) return undefined;
			const session = tab.runtime?.session;
			const model = session?.model?.provider === "unknown" ? undefined : session?.model;
			const tail = session ? tabPreviewTail(session.messages, previewTails) : undefined;
			let elapsed: string | undefined;
			if (tab.workingStartedAt) {
				elapsed = formatElapsed(tab.workingStartedAt, Date.now());
			} else if (tab.lastWorkedDurationSeconds !== undefined) {
				elapsed = formatSecondCount(tab.lastWorkedDurationSeconds);
			}
			return {
				workdir: mode.displayOverride?.("workdir") ?? tab.runtime?.cwd ?? tab.deferred?.workdir,
				model: mode.displayOverride?.("model") ?? model?.id,
				thinking: mode.displayOverride?.("thinking") ?? (model ? session?.thinkingLevel : undefined),
				elapsed,
				context:
					model && model.contextWindow > 0
						? formatContextUsage(tail?.tokens ?? null, model.contextWindow)
						: undefined,
				recentUser: tail?.recentUser,
			};
		},
		getEditor: () => mode.editor,
		getEditorContainerChildren: () => mode.editorContainer?.children ?? [],
		getChatContainerChildren: () => mode.chatContainer?.children ?? [],
		getPendingBashComponents: () => {
			const tabId = mode.activeTabIdForUi ?? SINGLE_SESSION_TAB_ID;
			return mode.pendingBashComponents?.get(tabId) ?? [];
		},
		getStreamingMessage: () => mode.streamingMessage,
		getActiveTools: () => {
			trackAllLiveSessions();
			return snapshotPendingTools(mode.pendingTools, recentToolsBySession, mode.session);
		},
		resolveFinishedTool: (callId) => {
			const comp = findRecentToolComponent(callId);
			if (!comp || comp.isPartial !== false || comp.result === undefined) return undefined;
			return snapshotToolComponent(callId, comp);
		},
		resolveCustomToolComponent: (callId) => {
			const comp = findRecentToolComponent(callId);
			if (!comp || comp.isPartial !== false) return undefined;
			const toolName = typeof comp.toolName === "string" ? comp.toolName : "tool";
			return hasCustomExtensionToolRenderer(toolName, comp, comp.toolDefinition) ? comp : undefined;
		},
		resolveNestedToolEdits: (callId) => {
			trackAllLiveSessions();
			const session = mode.session;
			return session ? ensureNestedEditTracker(nestedEditsBySession, session).editsByParent.get(callId) : undefined;
		},
		getToolOutputExpanded: () => mode.toolOutputExpanded,
		getHideThinkingBlock: () => mode.hideThinkingBlock,
		getWorkingMessage: () => readWorkingStatusText(mode),
		getWorkingStartedAtMs: () => {
			const tabId = mode.activeTabIdForUi;
			if (tabId === undefined) return undefined;
			const iso = mode.tabManager?.get(tabId)?.workingStartedAt;
			if (!iso) return undefined;
			const parsed = Date.parse(iso);
			return Number.isFinite(parsed) ? parsed : undefined;
		},
		getPendingMessages: () => readPendingQueueMessages(mode),
		getExtensionWidgetsAbove: () => mode.extensionWidgetsAbove,
		getExtensionWidgetsBelow: () => mode.extensionWidgetsBelow,
		getWidgetPanelState: () => mode.widgetPanelState(),
		getInlineWidgetState: () => mode.inlineWidgetState?.(),
		onToggleInlineWidget: (key, collapsed) => {
			const state = mode.inlineWidgetState?.();
			if (!state) return;
			state.collapsed.set(key, collapsed);
			state.autoCollapsed.delete(key);
		},
		getToastHost: callbacks.getToastHost,
		getHomeSelection: () => mode.homeSelection,
		getHomeLauncherModel: () => mode.getHomeLauncherModel?.(),
		getVersion: () => mode.version,
		getWorkdir: () => mode.tabsWorkdir,
		getHomeViewModel: () => mode.getHomeViewModel(),
		getShowHardwareCursor: () => mode.settingsManager.getShowHardwareCursor(),
		getLogDirectory: callbacks.getLogDirectory,
		getProvidedTerminal: () => mode.options.terminal,
		onSelectTab: (tabId) => {
			if (tabId === TAB_BAR_MORE_ID) {
				if (mode.showTabJump) mode.showTabJump({ focusHidden: true });
				else mode.handleTabJumpShortcut?.();
				return;
			}
			void mode.activateTabById(tabId);
		},
		onSetTabKeepAlive: (tabId, enabled) => {
			const manager = mode.tabManager;
			if (!manager?.get(tabId)) return;
			const error = manager.setKeepAlive(tabId, enabled);
			if (error) mode.showError(error);
		},
		onOpenTabJump: (options) => {
			if (mode.showTabJump) mode.showTabJump(options);
			else mode.handleTabJumpShortcut?.();
		},
		onSendPrompt: (text) => {
			if ((mode.editor as { disableSubmit?: boolean }).disableSubmit) return;
			if (isHomeLauncherActive(mode.homeSelection) && mode.homeController?.submitLauncherFromTsp) {
				mode.homeController.submitLauncherFromTsp(text);
				return;
			}
			if (mode.editor instanceof MixcodePromptEditor) {
				mode.editor.handleTspSubmit(text);
				return;
			}
			mode.editor.setText("");
			mode.editor.onSubmit?.(text);
		},
		onOpenWorkdirPicker: () => mode.openWorkdirPicker(),
		onOpenModelPicker: () => {
			mode.showModelSelector();
		},
		onOpenThinkingPicker: () => {
			mode.showThinkingSelector();
		},
		onStopTurn: () => {
			if (mode.session.isBashRunning) {
				mode.session.abortBash();
			} else if (mode.session.isCompacting) {
				mode.session.abortCompaction();
				mode.session.abortBranchSummary();
			} else if (mode.session.isRetrying) {
				mode.session.abortRetry();
			} else {
				void mode.session.abort();
			}
		},
		onToggleWidgetDrawer: () => {
			mode.toggleWidgetPanel?.();
		},
		onEditQueue: () => {
			mode.handleDequeue?.();
		},
		onOpenExternalEditor: () => {
			void mode.handleOpenExternalEditor?.();
		},
		onExitVimMode: () => {
			mode.leaveVimMode?.();
		},
		onHomeSelectAgent: callbacks.onHomeSelect,
		onHomeAttachAgent: callbacks.onHomeAttach,
		onHomeMove: (delta) => {
			mode.handleHomeSelect?.(delta);
		},
		onHomeJumpToEdge: (edge) => {
			mode.homeController?.handleJumpToEdge?.(edge);
		},
		onHomeToggleNonIdle: () => {
			mode.handleHomeToggleNonIdle?.();
		},
		onHomeAction: (action) => {
			void mode.runHomeAction(action);
		},
		onHomeLauncherAction: (action) => {
			if (mode.homeController?.runLauncherButton) {
				mode.homeController.runLauncherButton(action);
				return;
			}
			if (action === "agents") {
				void mode.activateAgents();
			} else {
				void mode.runHomeAction(action);
			}
		},
		onHomePackageUpdates: (packages) => {
			const detail = packages.length > 0 ? ` (${packages.length} outdated)` : "";
			const notify = (type: "info" | "error", message: string) => {
				const toastHost = callbacks.getToastHost();
				if (toastHost) {
					pushToast(toastHost, { type, message });
				} else if (type === "error") {
					mode.showError(message);
				} else {
					mode.showStatus(message);
				}
				mode.ui.requestRender();
			};
			void copyToClipboard(PACKAGE_UPDATE_COMMAND).then(
				() => notify("info", `Copied: ${PACKAGE_UPDATE_COMMAND}${detail}`),
				(err: unknown) => notify("error", `Copy failed: ${err instanceof Error ? err.message : String(err)}`),
			);
		},
		onHomeCycleAgentColor: (tabId) => {
			const tab = mode.tabManager?.get(tabId);
			if (!tab || !mode.tabManager) return;
			const currentIdx = tab.color ? TAB_COLOR_NAMES.indexOf(tab.color) : -1;
			const nextColor = TAB_COLOR_NAMES[(currentIdx + 1) % TAB_COLOR_NAMES.length]!;
			mode.tabManager.setColor(tabId, nextColor);
			const toastHost = callbacks.getToastHost();
			if (toastHost) {
				pushToast(toastHost, { type: "info", message: `Tab color: ${nextColor}` });
			}
			mode.ui.requestRender();
		},
		onCopyText: (text, label) => {
			const notify = (type: "info" | "error", message: string) => {
				const toastHost = callbacks.getToastHost();
				if (toastHost) {
					pushToast(toastHost, { type, message });
				} else if (type === "error") {
					mode.showError(message);
				} else {
					mode.showStatus(message);
				}
				mode.ui.requestRender();
			};
			void copyToClipboard(text).then(
				() => notify("info", `Copied ${label}`),
				(err: unknown) => notify("error", `Copy failed: ${err instanceof Error ? err.message : String(err)}`),
			);
		},
		onDismissTopOverlay: (target?: Component) => {
			const focused = mode.renderer.getFocusedComponent();
			const dismissTarget = target ?? focused ?? undefined;
			if (!dismissTarget) return;
			sendEscapeToComponent(dismissTarget);
			// Only fall back to `hideOverlay()` when the exact targeted capturing overlay is still
			// the focused top stack entry and is not a tracked extension interaction (popping an
			// extension overlay directly would orphan its Promise, and popping blindly could remove
			// a different stacked overlay or a non-capturing toast).
			const stillFocused = mode.renderer.getFocusedComponent() === dismissTarget;
			if (stillFocused && mode.ui.hasCapturingOverlay() && !isTrackedExtensionInteraction(mode, dismissTarget)) {
				const stack = (
					mode.renderer as unknown as {
						overlayStack?: ReadonlyArray<{ component: Component; options?: { nonCapturing?: boolean } }>;
					}
				).overlayStack;
				const topEntry = stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
				const canSafePop = topEntry
					? topEntry.component === dismissTarget && topEntry.options?.nonCapturing !== true
					: true;
				if (canSafePop) {
					mode.ui.hideOverlay();
				}
			}
			mode.ui.requestRender();
		},
		onDismissActiveSelector: () => {
			const children = mode.editorContainer?.children ?? [];
			const selectorComp = children.find((c) => c !== mode.editor);
			if (!selectorComp) return;
			const focused = mode.renderer.getFocusedComponent();
			sendEscapeToComponent(focused ?? selectorComp);
			const stillMounted = (mode.editorContainer?.children ?? []).includes(selectorComp);
			if (stillMounted && !isTrackedExtensionInteraction(mode, selectorComp)) {
				mode.disposeActiveSelector();
				mode.editorContainer.clear();
				mode.editorContainer.addChild(mode.editor);
				if (isAgentsSurfaceActive(mode.homeSelection)) {
					mode.chatEditorSlot?.clear();
				}
				mode.ui.setFocus(mode.editor);
			}
			mode.ui.requestRender();
		},
		isShuttingDown: () => mode.isShuttingDown === true,
		onAfterResume: () => mode.programResume?.reportAgain(),
		onError: (msg) => mode.showError(msg),
		openSelectorComponent: (create) => {
			mode.showSelector(create);
		},
	});
}

export function tryOpenTspModelPicker(
	tsp: InteractiveModeTspHost | undefined,
	modeObj: unknown,
	initialSearchInput?: string,
): boolean {
	if (!tsp?.bridge.isActive) return false;
	const mode = modeObj as InteractiveModeInternal;
	const sourceSession = mode.session;
	const models = [...sourceSession.modelRuntime.getAvailableSnapshot()];
	const currentModel = isHomeLauncherActive(mode.homeSelection)
		? mode.homeController?.resolvedLaunchModel?.()
		: sourceSession.model;
	const defaultProvider = mode.settingsManager.getDefaultProvider?.();
	const defaultModelId = mode.settingsManager.getDefaultModel?.();
	const defaultModel =
		defaultProvider && defaultModelId ? { provider: defaultProvider, id: defaultModelId } : undefined;
	const scopedModels = sourceSession.scopedModels.map((s) => s.model);
	const refreshModels = async (): Promise<readonly Model<Api>[]> => {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 15_000);
		try {
			await refreshModelCatalogs(sourceSession.modelRuntime, controller.signal);
		} catch {
			// Fall back to current snapshot on refresh error or timeout.
		} finally {
			clearTimeout(timeout);
		}
		return [...sourceSession.modelRuntime.getAvailableSnapshot()];
	};
	return tsp.bridge.openModelPicker(
		models,
		currentModel,
		initialSearchInput,
		(model, persist) => {
			if (mode.homeController?.trySelectLaunchModel(model, persist)) return;
			void mode.session
				.setModel(model, { persist })
				.then(() => {
					mode.dropContextLimitOverride();
					mode.updateAvailableProviderCount();
					mode.footer.invalidate();
					mode.updateEditorBorderColor();
					mode.showStatus(persist ? `Default model: ${model.provider}/${model.id}` : `Model: ${model.id}`);
					void mode.maybeWarnAboutAnthropicSubscriptionAuth(model);
				})
				.catch((error: unknown) => {
					mode.showError(error instanceof Error ? error.message : String(error));
				});
		},
		{
			defaultModel,
			scopedModels,
			refreshModels,
			onUpdated: () => mode.ui.requestRender(),
		},
	);
}

export function tryOpenTspThinkingPicker(tsp: InteractiveModeTspHost | undefined, modeObj: unknown): boolean {
	if (!tsp?.bridge.isActive) return false;
	const mode = modeObj as InteractiveModeInternal;
	const levels = mode.mixcodeThinkingLevels();
	const current = mode.mixcodeCurrentThinkingLevel();
	const defaultLevel = mode.settingsManager.getDefaultThinkingLevel();
	return tsp.bridge.openThinkingPicker(levels, current, defaultLevel, (level, persist) => {
		mode.selectThinkingLevel(level, persist);
	});
}

export function tryOpenTspSessionPicker(tsp: InteractiveModeTspHost | undefined, modeObj: unknown): boolean {
	if (!tsp?.bridge.isActive) return false;
	const mode = modeObj as InteractiveModeInternal;
	const sm = mode.session.sessionManager;
	const cwd = sm.getCwd();
	const customSessionDir = sm.getCustomSessionDir();
	const currentSessionFile = sm.getSessionFile();
	return tsp.bridge.openSessionPicker(
		[],
		currentSessionFile,
		(sessionPath) => {
			void mode.handleResumeIntoTab(sessionPath);
		},
		{
			loadCurrentSessions: (onProgress, signal) => SessionManager.list(cwd, customSessionDir, onProgress, signal),
			loadAllSessions: (onProgress, signal) => SessionManager.listAll(customSessionDir, onProgress, signal),
			onUpdated: () => mode.ui.requestRender(),
		},
	);
}

export function tryOpenTspTreePicker(
	tsp: InteractiveModeTspHost | undefined,
	modeObj: unknown,
	initialSelectedId?: string,
): boolean {
	if (!tsp?.bridge.isActive) return false;
	const mode = modeObj as InteractiveModeInternal;
	const sourceSession = mode.session;
	const sourceTabId = mode.activeTabIdForUi;
	const sourceTabIsMounted = () => sourceTabId === undefined || sourceTabId === mode.activeTabIdForUi;
	const sourceTabOwnsSurface = () => sourceTabId === mode.activeTabIdForUi && !mode.homeSelection.active;

	if (sourceSession.isCompacting) {
		mode.showStatus("Wait for compaction to finish before navigating the session tree");
		return true;
	}
	const sm = sourceSession.sessionManager;
	const roots = sm.getTree();
	if (roots.length === 0) return false;
	return tsp.bridge.openTreePicker(roots, sm.getLeafId(), initialSelectedId, (entryId) => {
		void (async () => {
			let showingSummaryIndicator = false;
			try {
				const entry = sm.getEntry(entryId);
				if (entryId === sm.getLeafId() && entry && resolveTreeNavigationTarget(entry).newLeafId === entryId) {
					mode.showStatus("Already at this point");
					return;
				}

				let wantsSummary = false;
				let customInstructions: string | undefined;
				if (!mode.settingsManager.getBranchSummarySkipPrompt()) {
					while (true) {
						const choice = await mode.showExtensionSelector(
							"Summarize branch?",
							["No summary", "Summarize", "Summarize with custom prompt"],
							undefined,
							sourceTabId,
						);
						if (choice === undefined) {
							if (sourceTabIsMounted()) mode.showTreeSelector(entryId);
							return;
						}
						wantsSummary = choice !== "No summary";
						if (choice === "Summarize with custom prompt") {
							customInstructions = await mode.showExtensionEditor(
								"Custom summarization instructions",
								undefined,
								sourceTabId,
							);
							if (customInstructions === undefined) {
								continue;
							}
						}
						break;
					}
				}

				if (sourceSession.isStreaming) {
					if (sourceTabOwnsSurface()) {
						mode.restoreQueuedMessagesToEditor();
					}
					await sourceSession.abort();
				}

				if (sourceSession.isCompacting) {
					mode.showError(
						"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
					);
					return;
				}

				if (wantsSummary && sourceTabIsMounted()) {
					mode.showStatusIndicator(new BranchSummaryStatusIndicator(mode.ui));
					showingSummaryIndicator = true;
					mode.ui.requestRender();
				}

				const result = await sourceSession.navigateTree(entryId, {
					summarize: wantsSummary,
					customInstructions,
				});
				if (result.aborted) {
					mode.showStatus("Branch summarization cancelled");
					if (sourceTabIsMounted()) mode.showTreeSelector(entryId);
					return;
				}
				if (result.cancelled) {
					mode.showStatus("Navigation cancelled");
					return;
				}
				if (sourceTabOwnsSurface()) {
					mode.chatContainer.clear();
					mode.renderInitialMessages();
					if (result.editorText && !mode.editor.getText().trim()) {
						mode.editor.setText(result.editorText);
					}
					mode.showStatus("Navigated to selected point");
				} else if (result.editorText) {
					const sourceTab = sourceTabId === undefined ? undefined : mode.tabManager?.get(sourceTabId);
					if (sourceTab !== undefined && !sourceTab.draftInput.trim()) {
						mode.tabManager?.setDraft(sourceTab.id, result.editorText);
					}
				}
				void mode.flushCompactionQueue({ willRetry: false, tabId: sourceTabId });
			} catch (error: unknown) {
				mode.showError(error instanceof Error ? error.message : String(error));
			} finally {
				if (showingSummaryIndicator) {
					mode.clearSummaryStatusIndicator("branchSummary");
				}
			}
		})();
	});
}

export function tryOpenTspTrashPicker(tsp: InteractiveModeTspHost | undefined, modeObj: unknown): boolean {
	if (!tsp?.bridge.isActive) return false;
	const mode = modeObj as InteractiveModeInternal;
	const cwd = mode.session.sessionManager.getCwd();
	const trashRoot = trashDir();
	const currentSessionFile = mode.session.sessionManager.getSessionFile();
	return tsp.bridge.openSessionPicker(
		[],
		currentSessionFile,
		(trashPath) => {
			void (async () => {
				const restoredPath = await mode.restoreTrashedSession(trashPath);
				if (restoredPath) await mode.handleResumeIntoTab(restoredPath);
				else mode.ui.requestRender();
			})();
		},
		{
			nodeId: "mpi.picker.trash",
			title: "Restore Deleted Session",
			icon: "trash",
			emptyText: "Trash is empty",
			loadingText: "Loading deleted sessions…",
			primaryActionLabel: "Restore",
			subtitleNoun: "in trash",
			loadCurrentSessions: (onProgress, signal) => SessionManager.list(cwd, trashRoot, onProgress, signal),
			loadAllSessions: (onProgress, signal) => SessionManager.listAll(trashRoot, onProgress, signal),
			onUpdated: () => mode.ui.requestRender(),
		},
	);
}

export function tryOpenTspScopedModelsPicker(tsp: InteractiveModeTspHost | undefined, modeObj: unknown): boolean {
	if (!tsp?.bridge.isActive) return false;
	const mode = modeObj as InteractiveModeInternal;
	const sourceSession = mode.session;
	let availableModels = [...sourceSession.modelRuntime.getAvailableSnapshot()];
	let availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
	const configuredPatterns = mode.settingsManager.getEnabledModels();
	const sessionScopedModels = sourceSession.scopedModels;

	const configuredEnabledIds = (models: readonly Model<Api>[]): string[] | null => {
		if (!configuredPatterns?.length) return null;
		const resolved = resolveModelScopeFromModels(configuredPatterns, models);
		const ids = resolved.scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`);
		for (const diagnostic of resolved.diagnostics) {
			if (diagnostic.code === "no-match" && !ids.includes(diagnostic.pattern)) ids.push(diagnostic.pattern);
		}
		return ids;
	};

	const initialEnabledIds =
		sessionScopedModels.length > 0
			? sessionScopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`)
			: configuredEnabledIds(availableModels);

	const updateSessionModels = (enabledIds: string[] | null): void => {
		const hasEnabledAvailableModel = enabledIds?.some((id) => availableModelIds.has(id)) ?? false;
		const allAvailableModelsEnabled =
			enabledIds !== null && [...availableModelIds].every((id) => enabledIds.includes(id));
		if (enabledIds && hasEnabledAvailableModel && !allAvailableModelsEnabled) {
			const newScopedModels = resolveModelScopeFromModels(enabledIds, availableModels).scopedModels;
			sourceSession.setScopedModels(
				newScopedModels.map((scoped) => ({
					model: scoped.model,
					thinkingLevel: scoped.thinkingLevel,
				})),
			);
		} else {
			sourceSession.setScopedModels([]);
		}
		mode.updateAvailableProviderCount();
		mode.ui.requestRender();
	};

	let userChangedSelection = false;

	return tsp.bridge.openScopedModelsPicker({
		allModels: availableModels,
		enabledModelIds: initialEnabledIds,
		refreshStatus: "Refreshing model catalogs…",
		onChange: (enabledIds) => {
			userChangedSelection = true;
			updateSessionModels(enabledIds);
		},
		onPersist: (enabledIds) => {
			const allEnabled =
				enabledIds !== null &&
				enabledIds.length === availableModels.length &&
				enabledIds.every((id) => availableModelIds.has(id));
			const newPatterns = enabledIds === null || allEnabled ? undefined : enabledIds;
			mode.settingsManager.setEnabledModels(newPatterns ? [...newPatterns] : undefined);
			mode.showStatus("Model selection saved to settings");
		},
		onUpdated: () => mode.ui.requestRender(),
		refreshModels: async (signal) => {
			let timedOut = false;
			const controller = new AbortController();
			const onAbort = () => controller.abort();
			signal.addEventListener("abort", onAbort, { once: true });
			const timeout = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, 15_000);
			try {
				const result = await refreshModelCatalogs(sourceSession.modelRuntime, controller.signal);
				if (signal.aborted) return { models: availableModels };
				availableModels = [...sourceSession.modelRuntime.getAvailableSnapshot()];
				availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
				const nextConfigured =
					!userChangedSelection && sessionScopedModels.length === 0
						? configuredEnabledIds(availableModels)
						: undefined;
				if (nextConfigured !== undefined) {
					updateSessionModels(nextConfigured);
				}
				if (result.aborted && timedOut) {
					return {
						models: availableModels,
						enabledModelIds: nextConfigured,
						status: "Refresh timed out (cached)",
					};
				}
				if (result.errors.size > 0) {
					return {
						models: availableModels,
						enabledModelIds: nextConfigured,
						status: `Partial refresh (${[...result.errors.keys()].join(", ")})`,
					};
				}
				return {
					models: availableModels,
					enabledModelIds: nextConfigured,
					status: undefined,
				};
			} catch (error: unknown) {
				return {
					models: availableModels,
					status: timedOut
						? "Refresh timed out (cached)"
						: `Refresh failed: ${error instanceof Error ? error.message : String(error)}`,
				};
			} finally {
				clearTimeout(timeout);
				signal.removeEventListener("abort", onAbort);
			}
		},
	});
}

export function tryOpenTspForkPicker(
	tsp: InteractiveModeTspHost | undefined,
	modeObj: unknown,
	options?: { readonly composerHoldsCommand?: boolean },
): boolean {
	if (!tsp?.bridge.isActive) return false;
	const mode = modeObj as InteractiveModeInternal;
	const userMessages = mode.session.getUserMessagesForForking();
	if (userMessages.length === 0) {
		mode.showStatus("No messages to fork from");
		return true;
	}
	const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;
	const sourceTab = mode.tabManager?.getActive();
	return tsp.bridge.openForkPicker(
		userMessages.map((m) => ({ id: m.entryId, text: m.text })),
		initialSelectedId,
		(entryId) => {
			void (async () => {
				try {
					if (mode.tabManager && sourceTab) {
						if (!options?.composerHoldsCommand && !mode.homeSelection.active) {
							mode.tabManager.setDraft(sourceTab.id, mode.editorText());
						}
						const result = await mode.tabManager.forkTab(sourceTab.id, entryId);
						const tab = result.tab;
						if (tab) {
							await mode.enqueueTabSwitch(() => mode.switchActiveTab(tab));
							mode.showStatus("Forked to new tab");
						}
						mode.ui.requestRender();
						return;
					}
					const result = await mode.runtimeHost.fork(entryId);
					if (result.cancelled) {
						mode.ui.requestRender();
						return;
					}
					mode.editor.setText(result.selectedText ?? "");
					mode.showStatus("Forked to new session");
				} catch (error: unknown) {
					mode.showError(error instanceof Error ? error.message : String(error));
				}
			})();
		},
	);
}
