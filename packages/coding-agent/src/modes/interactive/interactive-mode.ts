/**
 * Interactive mode for the coding agent.
 * Handles TUI rendering and user interaction, delegating business logic to AgentSession.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { format } from "node:util";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import {
	type AssistantMessage,
	type ImageContent,
	isRetryableAssistantError,
	type Message,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai/compat";
import type {
	AutocompleteProvider,
	ClipboardResult,
	EditorComponent,
	Keybinding,
	KeyId,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	ProgramResumeCommand,
	TuiMainScreenRenderState,
	TuiSelectionOptions,
} from "@earendil-works/pi-tui";
import * as TuiLayouts from "@earendil-works/pi-tui";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	countGraphemes,
	type DefaultTextStyle,
	getCapabilities,
	hyperlink,
	Markdown,
	matchesKey,
	Spacer,
	setCapabilityOverrides,
	setKeybindings,
	type Terminal,
	Text,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	type TuiTspRenderer,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { spawn } from "child_process";
import {
	APP_NAME,
	APP_TITLE,
	CONFIG_DIR_NAME,
	detectInstallChange,
	getAgentDir,
	getAuthPath,
	getDebugLogPath,
	getDocsPath,
	usesDefaultAgentDir,
	VERSION,
} from "../../config.ts";
import {
	type AgentSession,
	type AgentSessionEvent,
	parseSkillBlock,
	resolveTreeNavigationTarget,
} from "../../core/agent-session.ts";
import { type AgentSessionRuntime, SessionImportFileNotFoundError } from "../../core/agent-session-runtime.ts";
import type { AgentSessionRuntimeDiagnostic } from "../../core/agent-session-services.ts";
import {
	CACHE_TTL_MS,
	type CacheMiss,
	collectCacheMisses,
	computeCacheWaste,
	detectCacheMiss,
} from "../../core/cache-stats.ts";
import { formatCacheWarmingStatus, formatCacheWarmingUsage } from "../../core/cache-warmer.ts";
import { type CrashRecord, findExtensionStackMatches, recordCrash, takeUnnotifiedCrash } from "../../core/crash-log.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "../../core/defaults.ts";
import type {
	AutocompleteProviderFactory,
	ContextUsage,
	EditorFactory,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	MarkdownTransformer,
	ProjectTrustContext,
	UserBashEventResult,
	WorkingIndicatorOptions,
} from "../../core/extensions/index.ts";
import { FooterDataProvider } from "../../core/footer-data-provider.ts";
import { configureHttpDispatcher, formatHttpIdleTimeoutMs } from "../../core/http-dispatcher.ts";
import { type AppKeybinding, KeybindingsManager } from "../../core/keybindings.ts";
import { createCompactionSummaryMessage, createCustomMessage } from "../../core/messages.ts";
import {
	defaultModelPerProvider,
	findExactModelReferenceMatch,
	resolveModelScopeFromModels,
} from "../../core/model-resolver.ts";
import { CredentialSynchronizationError } from "../../core/model-runtime.ts";
import { DefaultPackageManager } from "../../core/package-manager.ts";
import { compareProviders } from "../../core/preferred-providers.ts";
import { findMatchingProviders } from "../../core/provider-matching.ts";
import { RADIUS_PROVIDER_ID } from "../../core/radius.ts";
import { planRadiusMcpServer } from "../../core/radius-mcp.ts";
import type { ResourceDiagnostic } from "../../core/resource-loader.ts";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdOptions,
	type MissingSessionCwdChoice,
	MissingSessionCwdError,
} from "../../core/session-cwd.ts";
import {
	type SessionEntry,
	SessionManager,
	sessionEntryToContextMessages,
	type UsageEntry,
} from "../../core/session-manager.ts";
import type { FullscreenExitOutput, TuiMode } from "../../core/settings-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";
import { getSourcePackageKey, type SourceInfo } from "../../core/source-info.ts";
import { withBuiltInRenderers } from "../../core/tools/renderers/index.ts";
import type { TruncationResult } from "../../core/tools/truncate.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../core/trust-manager.ts";
import { getUsageCostBreakdown } from "../../core/usage-totals.ts";
import { addMcpServerConfig } from "../../extensions/mcp/config.ts";
import { getChangelogPath, getNewEntries, normalizeChangelogLinks, parseChangelog } from "../../utils/changelog.ts";
import { copyToClipboard, readClipboardFilePaths, readClipboardText } from "../../utils/clipboard.ts";
import { extensionForImageMimeType, readClipboardImage } from "../../utils/clipboard-image.ts";
import { flushStdout } from "../../utils/flush-stdout.ts";
import { parseGitUrl } from "../../utils/git.ts";
import { ensurePngTranscoder } from "../../utils/image-convert.ts";
import { getCwdRelativePath, pathsEqual, resolvePath, shortenHomePath } from "../../utils/paths.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";
import { loadAllHighlightLanguages } from "../../utils/syntax-highlight.ts";
import { stripBom } from "../../utils/text.ts";
import { ensureTool, type ToolStatus } from "../../utils/tools-manager.ts";
import type { LatestPiRelease } from "../../utils/version-check.ts";
import { reportBug } from "./bug-report.ts";
import { createChatViewport } from "./chat-viewport.ts";
import { ArminComponent } from "./components/armin.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { BashExecutionComponent } from "./components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "./components/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "./components/compaction-summary-message.ts";
import { CustomEntryComponent } from "./components/custom-entry.ts";
import { CustomMessageComponent } from "./components/custom-message.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { EarendilAnnouncementComponent } from "./components/earendil-announcement.ts";
import { playArmin3d, playPiLogo3d, playRadius3d } from "./components/easter-egg-3d.lazy.ts";
import { ExtensionSelectorComponent } from "./components/extension-selector.ts";
import { type FooterComponent, formatTokens } from "./components/footer.ts";
import { formatKeyText, keyDisplayText, keyHint, keyText, rawKeyHint } from "./components/keybinding-hints.ts";
import { LoginDialogComponent } from "./components/login-dialog.ts";
import { createMarkdownTransform } from "./components/markdown-transform.ts";
import { createMermaidMarkdownTransformer } from "./components/mermaid.ts";
import { ModelSelectorComponent } from "./components/model-selector.ts";
import {
	type AuthSelectorProvider,
	type AuthSelectorStatus,
	formatAuthSelectorProviderStatus,
	OAuthSelectorComponent,
} from "./components/oauth-selector.ts";
import { piLogoLines, piWordmark, supportsPiLogo } from "./components/pi-logo.ts";
import { createLoginMenuSelector } from "./components/radius-login-selector.ts";
import { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.ts";
import { SessionSelectorComponent } from "./components/session-selector.ts";
import { SettingsSelectorComponent } from "./components/settings-selector.ts";
import { SkillInvocationMessageComponent } from "./components/skill-invocation-message.ts";
import {
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	IdleStatus,
	RetryStatusIndicator,
	type StatusIndicator,
	WorkingStatusIndicator,
} from "./components/status-indicator.ts";
import { ThemedText } from "./components/themed-text.ts";
import { ThinkingSelectorComponent } from "./components/thinking-selector.ts";
import { ToolExecutionComponent } from "./components/tool-execution.ts";
import { TreeSelectorComponent } from "./components/tree-selector.ts";
import { TrustSelectorComponent } from "./components/trust-selector.ts";
import { splitOversizedUserMessage, UserMessageComponent } from "./components/user-message.ts";
import { UserMessageSelectorComponent } from "./components/user-message-selector.ts";
import { type ExternalEditorResult, editInExternalEditor } from "./external-editor.ts";
import {
	type AgentTab,
	activeToast,
	adjustHomeSelectionAfterClose,
	type BatchCommandHost,
	bashAlreadyRunningWarning,
	bindActiveTabShimmerRedraw,
	bindHomeBackdropRedraw,
	bindInteractiveModeTsp,
	bindRuntimeCallbacksImpl,
	bindTabLoadingRedraw,
	bindWorkingIndicatorRedraw,
	type CommandSource,
	type ComposerContext,
	ConsoleNotice,
	chronologicalTranscriptEntries,
	clampHomeSelectedTabIndex,
	clearHomeTabCache,
	clearToast,
	collectSlashCommands,
	composerPlaceholder,
	consoleNoticeOverlayOptions,
	copyConfirmation,
	copyFailure,
	createFollowUpQueueState,
	createHomeSelection,
	createInlineWidgetTabState,
	createMouseSelectionOptions,
	createVimTabState,
	createWidgetPanelTabState,
	DEFAULT_BOXED_HIDDEN_THINKING,
	DEFAULT_HOME_ANIMATION,
	DEFAULT_ICON_MODE,
	DEFAULT_INLINE_WIDGETS,
	DEFAULT_SHOW_RESPONSE_MODEL_NOTICES,
	DeferredTranscriptHistory,
	DockWidgetBudget,
	defaultTabLayoutsDir,
	discardFollowUps,
	dumpTspLiveSurface,
	type ExtensionTerminalInputSubscription,
	ExtensionUiController,
	editorCardChrome,
	enterVimMode,
	FOLLOW_UP_BATCH_FLAG,
	type FollowUpHost,
	type FollowUpQueueState,
	ForkCommands,
	flushSteerQueue,
	formatCompactInlineTabSwitchToast,
	getConsoleHistory,
	HOME_BACKDROP_MIN_HEIGHT,
	HOME_BACKDROP_MIN_WIDTH,
	HOME_TAB_ID,
	type HomeAction,
	HomeController,
	type HomeLauncherAction,
	type HomeLauncherModel,
	HomeLauncherView,
	type HomeRosterEntry,
	type HomeSurface,
	HomeView,
	type HomeViewModel,
	handleLoadTabs,
	handleResumeIntoTabImpl,
	handleSaveTabs,
	handleVimEnterArmKey,
	handleVimKey,
	hasPointerCueAt,
	homeSelectedTab,
	type IconMode,
	INTERRUPT_ARM_WINDOW_MS,
	InlineWidgetsComponent,
	type InlineWidgetTabState,
	type InputMetaData,
	InteractiveCtlHost,
	type InteractiveModeTspHost,
	inlineTabIds,
	inlineTabLimitForColumns,
	interruptArmMessage,
	isAgentsSurfaceActive,
	isAllowedHomeLauncherCommand,
	isContextLimitActive,
	isConversationMessage,
	isHomeCommandInput,
	isHomeLauncherActive,
	isProjectSkillsOnlyEnabled,
	isUserMessageBlock,
	isWorkingStatus,
	type LoadRestoredTabsOptions,
	listSavedTabLayouts,
	listTrash,
	loadMixCodeSettings,
	type MetaAction,
	type MixCodeSettings,
	MixcodeDockFooter,
	type MixcodeInteractiveModeOptions,
	MixcodePromptEditor,
	mixcodeSettingsFilePath,
	nextTabId,
	notifySessionBashEnd,
	notifySessionBashStart,
	OverlayPickerController,
	parseFollowUpArgs,
	pauseFollowUps,
	popQueuedMessage,
	pushToast,
	QUEUE_EDIT_ARM_WINDOW_MS,
	QUIT_CONFIRM_WIDTH,
	type QueueKind,
	QueuePreviewComponent,
	type QueuePreviewData,
	type QueuePreviewHints,
	QuitConfirmComponent,
	queueEditArmMessage,
	type RestoringTabEntry,
	type ResumeTabHost,
	type RuntimeCallbackHost,
	registerTabEnvProvider,
	reloadSettingsAcrossTabs,
	rememberTabPrompt,
	renderOffscreenTabWidgets,
	resetVimTabState,
	resolveOutputEditor,
	responseModelNoticeText,
	restoreFromTrash,
	resumeFollowUps,
	retractableUserMessage,
	runBatchCommand,
	runInTabConsole,
	runStartupBatchScript,
	SETTINGS_PANEL_HEIGHT_PERCENT,
	SETTINGS_PANEL_WIDTH_PERCENT,
	type SessionActionHost,
	type SharedTabLayout,
	SINGLE_SESSION_TAB_ID,
	setMessageClockHidden,
	showSaveLayoutBeforeClosePrompt,
	splitCompactArguments,
	submitFollowUps,
	switchTabSessionImpl,
	syncFollowUpPreview,
	TAB_BAR_MAX_ROWS_SHARE,
	TAB_BAR_MORE_ID,
	type TabArgumentOption,
	TabBar,
	type TabBarItem,
	type TabBarModel,
	TabController,
	TabExtensionLoader,
	type TabExtensionUi,
	type TabInteraction,
	type TabLayoutActionHost,
	type TabLifecycleHost,
	type TabLoadingPhase,
	type TabManager,
	TabRestoreController,
	type TabRuleChrome,
	TabUiHandover,
	type TabUiHandoverPorts,
	type ToastHost,
	type ToastType,
	type TranscriptBlocksCache,
	TurnController,
	tabBusyReason,
	tabSessionFile,
	tabSessionId,
	tabSessionLastActivityAt,
	trashDir,
	tryOpenTspForkPicker,
	tryOpenTspModelPicker,
	tryOpenTspScopedModelsPicker,
	tryOpenTspSessionPicker,
	tryOpenTspThinkingPicker,
	tryOpenTspTrashPicker,
	tryOpenTspTreePicker,
	unwireConsoleSink,
	userMessagePreviewLabel,
	type VimKeyHost,
	type VimTabState,
	WIDGET_PANEL_MIN_TERMINAL_WIDTH,
	WidgetPanelComponent,
	type WidgetPanelTabState,
	WindowedTranscript,
	WorkdirController,
	wireConsoleSink,
	writeBoxedHiddenThinkingSetting,
	writeHomeAnimationSetting,
	writeIconModeSetting,
	writeInlineWidgetsSetting,
	writeShowResponseModelNoticesSetting,
	type ZenStatusMarker,
	zenStatusMarkers,
} from "./mixcode/interactive-imports.ts";
import { refreshModelCatalogs } from "./model-catalog-refresh.ts";
import { ProgramResumeReporter } from "./program-resume-reporter.ts";
import { type BlockedStatus, ProgramStatusReporter } from "./program-status-reporter.ts";
import { shareSession } from "./session-share.ts";
import {
	getAvailableThemes,
	getEditorTheme,
	getMarkdownTheme,
	onThemeChange,
	SYSTEM_THEME_NAME,
	setRegisteredThemes,
	stopThemeWatcher,
	type Theme,
	type ThemeColor,
	theme,
} from "./theme/theme.ts";
import { InteractiveThemeController } from "./theme/theme-controller.ts";
import { createInteractiveTui, createInteractiveTuiReference } from "./tui-renderer.ts";

export { createInteractiveTui, createInteractiveTuiReference } from "./tui-renderer.ts";

/** Interface for components that can be expanded/collapsed */
interface Expandable {
	setExpanded(expanded: boolean): void;
}

interface WorkingStatusEditor extends EditorComponent {
	readonly embedWorkingStatus: boolean;
	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void;
}

function isEmbeddedStatus(editor: EditorComponent): editor is WorkingStatusEditor {
	return (
		"embedWorkingStatus" in editor &&
		editor.embedWorkingStatus === true &&
		"setWorkingStatusIndicator" in editor &&
		typeof editor.setWorkingStatusIndicator === "function"
	);
}

interface AutocompleteEditor extends EditorComponent {
	isShowingAutocomplete(): boolean;
}

/** True while the editor's own command popup owns the keyboard. */
function isShowingAutocomplete(editor: EditorComponent): boolean {
	return (
		"isShowingAutocomplete" in editor &&
		typeof editor.isShowingAutocomplete === "function" &&
		(editor as AutocompleteEditor).isShowingAutocomplete()
	);
}

interface CursorEditor extends EditorComponent {
	getCursor(): { line: number; col: number };
}

function hasCursor(editor: EditorComponent): editor is CursorEditor {
	return typeof (editor as CursorEditor).getCursor === "function";
}

function isExpandable(obj: unknown): obj is Expandable {
	return typeof obj === "object" && obj !== null && "setExpanded" in obj && typeof obj.setExpanded === "function";
}

class ExpandableText extends ThemedText implements Expandable {
	private readonly state: { expanded: boolean };

	constructor(
		getCollapsedText: () => string,
		getExpandedText: () => string,
		expanded = false,
		paddingX = 0,
		paddingY = 0,
	) {
		const state = { expanded };
		super(() => (state.expanded ? getExpandedText() : getCollapsedText()), paddingX, paddingY);
		this.state = state;
	}

	setExpanded(expanded: boolean): void {
		this.state.expanded = expanded;
		this.invalidate();
	}
}

/** The built-in header. Clicking its logo (the first two lines, after one column of padding) plays an easter egg. */
class BuiltInHeader extends ExpandableText {
	onLogoClick: ((column: number, row: number) => void) | undefined;

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.y > 1 || event.x < 1 || event.x > 4 || !this.onLogoClick) return undefined;
		this.onLogoClick(event.screenX - event.x + 1, event.screenY - event.y);
		return { handled: true };
	}
}

type CompactionQueuedMessage = {
	text: string;
	mode: "steer" | "followUp";
};

type CompactionCostNotice = {
	type: "compaction_cost";
	kind: "compaction" | "branch_summary";
	usage: Usage;
};

type RenderSessionItem = AgentMessage | Extract<SessionEntry, { type: "custom" | "usage" }> | CompactionCostNotice;

function isCustomSessionEntry(item: RenderSessionItem): item is Extract<SessionEntry, { type: "custom" }> {
	return "type" in item && item.type === "custom";
}

function isCompactionCostNotice(item: RenderSessionItem): item is CompactionCostNotice {
	return "type" in item && item.type === "compaction_cost";
}

function isUsageSessionEntry(item: RenderSessionItem): item is Extract<SessionEntry, { type: "usage" }> {
	return "type" in item && item.type === "usage";
}

// Error codes on stdin, stdout or stderr that mean the terminal is gone:
// EIO: tty reads/ioctls from an orphaned background process group, or writes after hangup.
// ENOTTY: the tty was revoked (macOS) and stdin is no longer a terminal.
// EPIPE: writes after the reader closed. On Windows this is how a dead console host (conhost,
// OpenConsole) shows up: no signal is sent, every later write fails and input stops.
const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN", "ENOTTY"]);

function isDeadTerminalError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) {
		return false;
	}
	const code = (error as NodeJS.ErrnoException).code;
	return code !== undefined && DEAD_TERMINAL_ERROR_CODES.has(code);
}

// How long session cleanup may run after the terminal is lost. Nobody is left to press Ctrl+C or
// close the window, so a hung session_shutdown handler must not keep a headless pi alive (#4144).
const TERMINAL_LOST_EXIT_TIMEOUT_MS = 5000;

export function formatCrashExtensionHint(extensionMatches: readonly string[] | undefined): string | undefined {
	const matches = Array.isArray(extensionMatches)
		? extensionMatches.filter((match): match is string => typeof match === "string" && match.length > 0)
		: [];
	if (matches.length === 0) return undefined;
	const quoted = matches.map((match) => `\`${match}\``);
	const labels =
		quoted.length === 1
			? quoted[0]
			: quoted.length === 2
				? quoted.join(" and ")
				: `${quoted.slice(0, -1).join(", ")}, and ${quoted[quoted.length - 1]}`;
	const noun = matches.length === 1 ? "extension" : "extensions";
	const pronoun = matches.length === 1 ? "it" : "them";
	return `A stack frame came from loaded ${noun} ${labels}, which may be involved. Try disabling ${pronoun} with \`${APP_NAME} config\`, or run \`${APP_NAME} -ne\` to confirm.`;
}

const ANTHROPIC_SUBSCRIPTION_AUTH_WARNING =
	"Anthropic subscription auth is active. Third-party harness usage draws from extra usage and is billed per token, not your Claude plan limits. Manage extra usage at https://claude.ai/settings/usage. Disable this warning in /settings.";

function isAnthropicSubscriptionAuthKey(apiKey: string | undefined): boolean {
	return typeof apiKey === "string" && apiKey.startsWith("sk-ant-oat");
}

function isUnknownModel(model: Model<any> | undefined): boolean {
	return !!model && model.provider === "unknown" && model.id === "unknown" && model.api === "unknown";
}

function quoteIfNeeded(value: string): string {
	if (value.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(value)) {
		return value;
	}
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Arguments that open the session in a new process, or undefined while the session has no file to open. */
function getResumeArgs(sessionManager: SessionManager): string[] | undefined {
	if (!sessionManager.isPersisted()) return undefined;

	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;

	const args = [APP_NAME];
	if (!usesDefaultAgentDir()) {
		args.push("--agent-dir", resolvePath(getAgentDir()));
	}
	const customSessionDir = sessionManager.getCustomSessionDir();
	if (customSessionDir) {
		args.push("--session-dir", customSessionDir);
	}
	// An ID only finds files in the session directory; a file opened from elsewhere is resumed by its path.
	const inSessionDir = pathsEqual(path.dirname(sessionFile), sessionManager.getSessionDir());
	args.push("--session", inSessionDir ? sessionManager.getSessionId() : sessionFile);
	return args;
}

/** The resume command as shell text for the user to copy. */
export function formatResumeCommand(sessionManager: SessionManager): string | undefined {
	if (!process.stdout.isTTY) return undefined;
	return getResumeArgs(sessionManager)?.map(quoteIfNeeded).join(" ");
}

/**
 * The command a terminal runs to bring this session back (OSC 7577), including the restriction and resource
 * flags from startup. The protocol carries argv and cwd but cannot restore an environment-only skill filter.
 */
export function getProgramResumeCommand(
	sessionManager: SessionManager,
	resumeFlags: readonly string[],
): ProgramResumeCommand | undefined {
	if (isProjectSkillsOnlyEnabled()) return undefined;
	const argv = getResumeArgs(sessionManager);
	if (!argv) return undefined;
	const cwd = sessionManager.getCwd();
	// The process stays in the launch directory. Relative flag arguments would change meaning in another cwd.
	if (resumeFlags.length > 0 && !pathsEqual(cwd, process.cwd())) return undefined;
	return { argv: [...argv, ...resumeFlags], cwd };
}

function hasDefaultModelProvider(providerId: string): providerId is keyof typeof defaultModelPerProvider {
	return providerId in defaultModelPerProvider;
}

function llamaCppPostLoginGuidance(
	actionLabel: string,
	availableModelCount: number,
): { status?: string; error?: string } {
	return availableModelCount === 0
		? {
				error: `${actionLabel}. No llama.cpp models are available. Use /llama to download or load a model, then /model to select it.`,
			}
		: {
				status: `${actionLabel}. Use /model to select a llama.cpp model.`,
			};
}

const RADIUS_LOGIN_INTRO = "Radius is a service crafted for Pi by the builders of Pi, Earendil Works";
// The Pi to Radius intro (easter-egg-radius.ts) is off: it plays neither on startup nor through /radius.
const RADIUS_INTRO_ENABLED = false;

/**
 * Options for InteractiveMode initialization.
 */
export interface InteractiveModeOptions extends MixcodeInteractiveModeOptions {
	/** Providers that were migrated to auth.json (shows warning) */
	migratedProviders?: string[];
	/** Diagnostics collected before the interactive TUI was initialized. */
	startupDiagnostics?: AgentSessionRuntimeDiagnostic[];
	/** Warning message if session model couldn't be restored */
	modelFallbackMessage?: string;
	/** Cwd to trust after reload if it gained a .pi directory during this implicitly trusted session. */
	autoTrustOnReloadCwd?: string;
	/** Initial message to send on startup (can include @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Additional messages to send after the initial message */
	initialMessages?: string[];
	/** Force verbose startup (overrides quietStartup setting) */
	verbose?: boolean;
	/** TUI layout mode. */
	tuiMode?: TuiMode;
	/** Initial interactive theme setting for this invocation. */
	initialThemeSetting?: string;
	/** Terminal implementation. Defaults to the current process terminal. */
	terminal?: Terminal;
	/**
	 * Token the terminal set in `OSC7577_TOKEN`, taken out of the environment before any child process starts.
	 * When set, mpi tells the terminal how to resume the session after the terminal restarts.
	 */
	programResumeToken?: string;
	/** Restriction and resource flags as typed (`Args.resumeFlags`), repeated in the OSC 7577 resume command. */
	programResumeFlags?: readonly string[];
}

interface ExtensionChangelogUpdate {
	name: string;
	version: string;
	markdown: string;
}

interface ReasoningDropDiagnostic {
	provider: string;
	/** Transformation `type` of a withheld block. */
	droppedType: string;
	/** Singular and plural name of a withheld block. */
	noun: [string, string];
}

/** Assistant diagnostics that list reasoning a provider withheld from the model, by diagnostic type. */
const REASONING_DROP_DIAGNOSTICS = new Map<string, ReasoningDropDiagnostic>([
	[
		"anthropic_input_transformations",
		{ provider: "Anthropic", droppedType: "thinking_dropped", noun: ["thinking block", "thinking blocks"] },
	],
	[
		"openai_input_transformations",
		{ provider: "OpenAI", droppedType: "reasoning", noun: ["reasoning item", "reasoning items"] },
	],
]);

interface DroppedReasoning {
	diagnostic: ReasoningDropDiagnostic;
	count: number;
	reasons: string[];
}

/** Count the reasoning blocks a provider reported as withheld from the request that produced `message`. */
function getDroppedReasoning(message: AssistantMessage): DroppedReasoning | undefined {
	for (const diagnostic of message.diagnostics ?? []) {
		const kind = REASONING_DROP_DIAGNOSTICS.get(diagnostic.type);
		if (!kind) continue;
		// Session data: diagnostics details are untyped JSON.
		const transformations = diagnostic.details?.transformations;
		if (!Array.isArray(transformations)) continue;
		const dropped = transformations.filter(
			(transformation): transformation is Record<string, unknown> =>
				typeof transformation === "object" &&
				transformation !== null &&
				(transformation as Record<string, unknown>).type === kind.droppedType,
		);
		if (dropped.length === 0) continue;
		const reasons = new Set<string>();
		for (const transformation of dropped) {
			if (typeof transformation.reason === "string") reasons.add(transformation.reason);
		}
		return { diagnostic: kind, count: dropped.length, reasons: [...reasons] };
	}
	return undefined;
}

export class InteractiveMode {
	private runtimeHost: AgentSessionRuntime;
	private renderer: TuiMainScreen | TuiAltScreen | TuiTspRenderer;
	private ui: TUI;
	private mainScreenRenderState: TuiMainScreenRenderState | undefined;
	private loadedResourcesContainer: Container;
	private chatContainer: Container;
	private documentContainer: Container;
	private transcriptScrollView: TuiLayouts.ScrollView | undefined;
	private fullscreenLayoutRoot: Component | undefined;
	private pendingMessagesContainer: Container;
	private statusContainer: Container;
	private defaultEditor: MixcodePromptEditor;
	private editor: EditorComponent;
	private autocompleteProvider: AutocompleteProvider | undefined;
	private fdPath: string | undefined;
	private editorContainer: Container;
	private activeSelectorToken?: object;
	private activeSelectorDispose?: () => void;
	private footer: FooterComponent;
	private footerContainer: Container;
	private footerDataProvider: FooterDataProvider;
	// Stored so the same manager can be injected into custom editors, selectors, and extension UI.
	private keybindings: KeybindingsManager;
	private version: string;
	private isInitialized = false;
	private onInputCallback?: (text: string) => void;
	private pendingUserInputs: string[] = [];
	private activeStatusIndicator: StatusIndicator | undefined = undefined;
	private activeWorkingIndicatorEmbedded = false;
	private readonly idleStatus = new IdleStatus();
	private workingMessage: string | undefined = undefined;
	private workingVisible = true;
	private workingIndicatorOptions: WorkingIndicatorOptions | undefined = undefined;
	private readonly defaultWorkingMessage = "Working";
	/** Extension label replacing every hidden thinking block; absent by default. */
	private hiddenThinkingLabel: string | undefined = undefined;

	private lastSigintTime = 0;
	private lastEscapeTime = 0;
	private changelogMarkdown: string | undefined = undefined;
	private extensionChangelogUpdates: ExtensionChangelogUpdate[] = [];
	private startupNoticesShown = false;
	/** Last cache-warming notice, extended in place while it is the last chat line. */
	private cacheWarmingNotice: { component: ThemedText; total: { cost: number }; note: string | undefined } | undefined;
	private anthropicSubscriptionWarningShown = false;

	// Status line tracking (for mutating immediately-sequential status updates)
	private lastStatusSpacer: Spacer | undefined = undefined;
	private lastStatusText: Text | undefined = undefined;
	private lastStatusMessage = "";
	private managedToolStatusStarted = false;

	// Streaming message tracking
	private streamingComponent: AssistantMessageComponent | undefined = undefined;
	private readonly entriesRenderedByBoundaryCompaction = new Set<string>();
	private streamingMessage: AssistantMessage | undefined = undefined;

	// Tool execution tracking: toolCallId -> component
	private pendingTools = new Map<string, ToolExecutionComponent>();

	// Tool output expansion state
	private toolOutputExpanded = false;

	// Thinking block visibility state
	private hideThinkingBlock = false;
	private outputPad = 1;
	private readonly mermaidMarkdownTransformer: MarkdownTransformer = createMermaidMarkdownTransformer({
		getMode: () => this.settingsManager.getMermaidRenderingMode(),
		theme,
	});

	// Skill commands: command name -> skill file path
	private skillCommands = new Map<string, string>();

	// Agent subscription unsubscribe function
	private unsubscribe?: () => void;
	private signalCleanupHandlers: Array<() => void> = [];

	// Track if editor is in bash mode (text starts with !)
	private isBashMode = false;

	// Shutdown state
	private shutdownRequested = false;

	/** Reports working, blocked, done, and error states to terminals that support OSC 7501. */
	private readonly programStatus = new ProgramStatusReporter(
		() => this.ui.terminal,
		() => this.sessionManager.getSessionName(),
	);

	/** Reports how to resume the session to terminals that support OSC 7577. Undefined without a token. */
	private programResume: ProgramResumeReporter | undefined;

	/** The `/bug` hint is shown at most once per session so error output stays readable. */
	private bugReportHintShown = false;
	private installChangeWarningShown = false;

	// Header container that holds the built-in or custom header
	private headerContainer: Container;

	// Built-in header (logo + keybinding hints + changelog)
	private builtInHeader: Component | undefined = undefined;
	private options: InteractiveModeOptions;
	private readonly onRightClickPaste = (): void => {
		void this.handleRightClickPaste();
	};
	private autoTrustOnReloadCwd: string | undefined;
	private themeController: InteractiveThemeController;

	// MixCode state and controllers
	private extensionUiController: ExtensionUiController | undefined;
	private tabHandover: TabUiHandover | undefined;
	private readonly deferredHistory = new DeferredTranscriptHistory();
	private turnController: TurnController | undefined;
	private forkCommands: ForkCommands | undefined;
	private homeController: HomeController | undefined;
	private tabRestoreController: TabRestoreController | undefined;
	private overlayPickerController: OverlayPickerController | undefined;
	private workdirController: WorkdirController | undefined;
	private tabExtensionLoader: TabExtensionLoader | undefined;
	private ctlHost: InteractiveCtlHost | undefined;
	private tspHost: InteractiveModeTspHost | undefined;
	private tabManager: TabManager | undefined;
	private readonly tabs: TabController;
	private tabBarContainer: Container | undefined;
	/** Compact UI mode (`/toggle-compact-mode`): hides chrome outside Home. */
	private compactMode = false;
	/** MixCode Home selection and filter; `active` means Home is the rendered surface. */
	private readonly homeSelection = createHomeSelection();
	/** Extension packages the startup check found outdated; Home lists them above the roster. */
	private packageUpdates: string[] = [];
	private homeView: HomeView | undefined;
	private homeLauncherView: HomeLauncherView | undefined;
	private chatEditorSlot: Container;
	/** Last context reading, reused until the active session's messages or model change. */
	private contextUsageCache:
		| {
				session: AgentSession;
				source: readonly AgentMessage[];
				length: number;
				model: AgentSession["state"]["model"];
				value: ContextUsage | undefined;
		  }
		| undefined;
	/** Stopper for the interval that repaints the active tab's title shimmer. */
	private stopTabShimmerRedraw: (() => void) | undefined;
	/** Stopper for the interval that animates the working indicators drawn outside the editor. */
	private stopWorkingIndicatorRedraw: (() => void) | undefined;
	/** Stopper for the interval that repaints a loading chip's spinner. */
	private stopTabLoadingRedraw: (() => void) | undefined;
	/** Stopper for the interval that animates the Home launcher hero shimmer and ambient stars. */
	private stopHomeBackdropRedraw: (() => void) | undefined;
	/** Workdir that scopes the persisted open-tab layout. */
	private readonly tabsWorkdir: string;
	/** Vim-mode state used when no tab manager exists (single-session fallback). */
	private fallbackVimState: VimTabState | undefined;
	/** Set once the startup restore has been attempted; gates layout persistence. */
	private tabsRestoreAttempted = false;
	/** Shared tab layout: owns delta-aware publishing and peer sync. */
	private sharedTabLayout: SharedTabLayout | undefined;
	/** Messages the shared layout already reported, so a repeating sync failure warns once. */
	private readonly sharedLayoutErrorShown = new Set<string>();
	/** Fullscreen transcript: renders only the visible blocks of the chat. */
	private windowedTranscript: WindowedTranscript;
	private transcriptBlocksCache: TranscriptBlocksCache | undefined;
	/** Console notice panel: the box bridged console lines are painted into. */
	private consoleNotice:
		| { component: ConsoleNotice; handle: OverlayHandle; unsubscribe: () => void; width: number }
		| undefined;
	private compactionHistorySpacer: Spacer | undefined = undefined;
	private compactionHistoryText: Text | undefined = undefined;
	// Track pending bash components (shown in pending area, moved to chat on submit), one list per
	// tab: the pending area belongs to the tab that parked the component.
	private readonly pendingBashComponents = new Map<string, BashExecutionComponent[]>();
	/** Parked compaction messages, one queue per tab. */
	private readonly compactionQueues = new Map<string, CompactionQueuedMessage[]>();
	/** Follow-up rounds and steer/follow-up queue bookkeeping (see core/mixcode/follow-up/). */
	private readonly followUpStates = new Map<string, FollowUpQueueState>();
	/** True from the moment a manual compact is requested until compaction_end. */
	private compactionClaimed = false;
	/**
	 * The session whose manual compaction set `compactionClaimed`. Only that session's own
	 * `compaction_end` releases it: the claim is process-wide, and a compaction that ends behind
	 * another tab never reaches this instance's event handler, which is bound to the focused
	 * session.
	 */
	private compactionClaimedSession: AgentSession | undefined;
	/** Manual compaction model labels belong to their originating sessions. */
	private readonly compactionModelRefs = new Map<AgentSession, string>();
	/** Deadline of the armed interrupt confirm; 0 = unarmed. */
	private interruptArmDeadline = 0;
	/** Timer that drops the confirm toast when the arm window ends. */
	private interruptArmTimer: NodeJS.Timeout | undefined;
	/** Prompt painted while the interrupt is armed, so the window clears the toast it showed. */
	private interruptArmMessage: string | undefined;
	/** Deadline of the armed queue-edit choice (s/f) after the dequeue key; 0 = unarmed. */
	private queueEditArmDeadline = 0;
	/** Timer that drops the choice toast when the arm window ends. */
	private queueEditArmTimer: NodeJS.Timeout | undefined;
	/** Prompt painted while the choice is armed, so the window clears the toast it showed. */
	private queueEditArmMessage: string | undefined;
	/** Undefined until startup chooses its surface, null on Home or after close, otherwise the committed tab. */
	private programResumeTabId: string | null | undefined;
	/** A /workdir rebind adopts its cwd before the saved header can be rewritten. */
	private readonly pendingResumeWorkdirs = new WeakMap<AgentSessionRuntime, { file: string; cwd: string }>();
	private dockWidgets!: DockWidgetBudget;
	private widgetPanel!: WidgetPanelComponent;
	/**
	 * Tabs a startup restore still has to build, in persisted order. The tab bar lists
	 * them as loading chips before their runtimes exist, and Home lists the whole
	 * layout from the first frame; `phase` is what the in-flight tab is doing.
	 */
	private restoringTabs: RestoringTabEntry[] = [];
	/** Raw submitted inputs and ctrl+c drafts, per tab id, newest first. */
	private readonly promptHistory = new Map<string, string[]>();
	/** Session-only inline widget mode and collapse state, per tab id. */
	private readonly inlineWidgetTabStates = new Map<string, InlineWidgetTabState>();
	/** Per-tab side-panel state; a new tab starts closed and nothing is persisted. */
	private readonly widgetPanelTabStates = new Map<string, WidgetPanelTabState>();
	private inlineWidgets!: InlineWidgetsComponent;
	/** MixCode settings (`mixcode_settings.json`), with defaults applied. */
	private mixcodeSettings: MixCodeSettings = {
		ui: {
			inlineWidgets: DEFAULT_INLINE_WIDGETS,
			boxedHiddenThinking: DEFAULT_BOXED_HIDDEN_THINKING,
			icons: { mode: DEFAULT_ICON_MODE },
			showResponseModelNotices: DEFAULT_SHOW_RESPONSE_MODEL_NOTICES,
			homeAnimation: DEFAULT_HOME_ANIMATION,
		},
	};
	/** Set when the settings file could not be read; reported once the UI is up. */
	private mixcodeSettingsError: string | undefined;

	// Convenience accessors
	private get session(): AgentSession {
		return this.runtimeHost.session;
	}
	private get agent() {
		return this.session.agent;
	}
	private get sessionManager() {
		return this.session.sessionManager;
	}
	private get settingsManager() {
		return this.session.settingsManager;
	}

	constructor(runtimeHost: AgentSessionRuntime, options: InteractiveModeOptions = {}) {
		this.runtimeHost = runtimeHost;
		setCapabilityOverrides(this.settingsManager.getTerminalCapabilityOverrides());
		const tuiMode = options.tuiMode ?? this.settingsManager.getTuiMode();
		this.options = { ...options, tuiMode };
		this.autoTrustOnReloadCwd = options.autoTrustOnReloadCwd;
		if (options.programResumeToken && !isProjectSkillsOnlyEnabled()) {
			const flags = options.programResumeFlags ?? [];
			this.programResume = new ProgramResumeReporter(
				options.programResumeToken,
				() => this.ui.terminal,
				() => {
					const runtime = this.tabManager
						? this.tabManager.get(this.programResumeTabId ?? "")?.runtime
						: this.runtimeHost;
					if (!runtime) return undefined;
					const manager = runtime.session.sessionManager;
					const move = this.pendingResumeWorkdirs.get(runtime);
					if (move && move.file === manager.getSessionFile() && move.cwd === manager.getCwd()) return undefined;
					return getProgramResumeCommand(manager, flags);
				},
			);
		}
		// Key the persisted tab layout on the startup workdir, so the same value
		// is used for both writing and restoring regardless of the active tab.
		this.tabsWorkdir = options.startupRestore?.workdir ?? runtimeHost.cwd;
		this.tabs = this.createMixcodeTabController(runtimeHost, options);
		this.tabManager = this.tabs.manager;
		this.sharedTabLayout = this.tabs.sharedLayout;
		if (!options.createRuntime) this.bindRuntimeCallbacks(this.runtimeHost);
		this.activeTabIdForUi = this.tabManager?.getActive().id;
		this.version = VERSION;
		this.loadInitialMixcodeSettings();
		this.renderer = createInteractiveTui({
			tuiMode,
			showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
			logDirectory: getAgentDir(),
			terminal: options.terminal,
			onRightClickPaste: this.onRightClickPaste,
			fullscreenCopyOnSelect: this.settingsManager.getFullscreenCopyOnSelect(),
			onCopyResult: (result) => this.notifyCopyResult(result),
			selection: this.mouseSelectionOptions(),
			fullscreenWheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
			shouldDeferPageKeys: () => this.vimTabState().active,
		});
		this.ui = createInteractiveTuiReference(() => this.renderer);
		this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
		this.headerContainer = new Container();
		this.loadedResourcesContainer = new Container();
		this.chatContainer = new Container();
		this.documentContainer = new Container();
		this.inlineWidgets = new InlineWidgetsComponent({
			widgets: () => ({ above: this.extensionWidgetsAbove, below: this.extensionWidgetsBelow }),
			// The side panel owns the widgets while it is visible, so the chat-tail block
			// stands down until it closes again; a panel state left open in a mode or width
			// that cannot show it keeps the tail.
			state: () => (this.widgetPanelVisible() ? undefined : this.inlineWidgetState()),
			viewportRows: () => this.inlineViewportRows(),
		});
		this.buildDocumentChildren();
		// The fullscreen transcript is the same document, but the scroll view's child
		// is windowed: only visible message blocks render, the rest contribute an
		// estimated height so the scroll range still spans the whole conversation.
		this.windowedTranscript = new WindowedTranscript({
			blocks: () => this.transcriptBlocks(),
			earlierTriggerBlock: () => (this.isChatMountedInDocument() ? this.deferredHistory.indicator : undefined),
			onLoadEarlier: () => (this.isChatMountedInDocument() ? this.prependDeferredHistory("batch") : false),
			onLoadAll: () => (this.isChatMountedInDocument() ? this.prependDeferredHistory("all") : false),
		});
		this.pendingMessagesContainer = new Container();
		this.statusContainer = new Container();
		this.dockWidgets = new DockWidgetBudget({
			widgets: () => ({ above: this.extensionWidgetsAbove, below: this.extensionWidgetsBelow }),
			chromeRows: (width) => this.dockChromeRows(width),
			viewportRows: () => this.renderer.terminal.rows,
			widgetsHidden: () => this.dockWidgetRowsHidden(),
		});
		this.widgetPanel = new WidgetPanelComponent({
			widgets: () => ({ above: this.extensionWidgetsAbove, below: this.extensionWidgetsBelow }),
			state: () => this.widgetPanelState(),
			terminalWidth: () => this.ui.terminal.columns,
			viewportHeight: () => this.transcriptScrollView?.viewportHeight ?? 0,
			// A pending extension interaction takes the wheel with the chat.
			interactive: () => !this.extensionUiPending(),
			copySelection: (text) => this.copyWidgetPanelSelection(text),
		});
		this.keybindings = KeybindingsManager.create();
		setKeybindings(this.keybindings);
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor = new MixcodePromptEditor(this.ui, getEditorTheme(), this.keybindings, {
			paddingX: editorPaddingX,
			autocompleteMaxVisible,
			embedWorkingStatus: true,
		});
		this.defaultEditor.getPlaceholder = () => composerPlaceholder(this.composerContext());
		this.defaultEditor.setCardChrome(() => editorCardChrome(this.composerContext()));
		this.editor = this.defaultEditor;
		this.editorContainer = new Container();
		this.editorContainer.addChild(this.editor as Component);
		this.chatEditorSlot = new Container();
		this.chatEditorSlot.addChild(this.editorContainer);
		this.footerDataProvider = new FooterDataProvider(this.sessionManager.getCwd());
		this.footer = new MixcodeDockFooter(
			this.session,
			this.footerDataProvider,
			() => this.dockMetaData(),
			(action) => this.openMetaPicker(action),
			() => this.compactActive(),
		);
		this.footer.setAutoCompactEnabled(this.session.autoCompactionEnabled);
		this.footerContainer = new Container();
		this.footerContainer.addChild(this.footer);

		// Load hide thinking block setting
		this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
		this.outputPad = this.settingsManager.getOutputPad();

		// Register themes from resource loader and initialize
		setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
		this.themeController = new InteractiveThemeController(this.ui, {
			getSettingsManager: () => this.settingsManager,
			showError: (message) => this.showError(message),
			onChanged: () => this.updateEditorBorderColor(),
			initialThemeSetting: options.initialThemeSetting,
		});
	}

	private getAutocompleteSourceTag(sourceInfo?: SourceInfo): string | undefined {
		// Built-in extension commands are untagged, like built-in commands.
		if (!sourceInfo || sourceInfo.source === "builtin") {
			return undefined;
		}

		const scopePrefix = sourceInfo.scope === "user" ? "u" : sourceInfo.scope === "project" ? "p" : "t";
		const source = sourceInfo.source.trim();

		if (source === "auto" || source === "local" || source === "cli") {
			return scopePrefix;
		}

		if (source.startsWith("npm:")) {
			return `${scopePrefix}:${source}`;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			const ref = gitSource.ref ? `@${gitSource.ref}` : "";
			return `${scopePrefix}:git:${gitSource.host}/${gitSource.path}${ref}`;
		}

		return scopePrefix;
	}

	private prefixAutocompleteDescription(description: string | undefined, sourceInfo?: SourceInfo): string | undefined {
		const sourceTag = this.getAutocompleteSourceTag(sourceInfo);
		if (!sourceTag) {
			return description;
		}
		return description ? `[${sourceTag}] ${description}` : `[${sourceTag}]`;
	}

	private getBuiltInCommandConflictDiagnostics(extensionRunner: ExtensionRunner): ResourceDiagnostic[] {
		const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));
		return extensionRunner
			.getRegisteredCommands()
			.filter((command) => builtinNames.has(command.name))
			.map((command) => ({
				type: "warning" as const,
				message:
					command.invocationName === command.name
						? `Extension command '/${command.name}' conflicts with built-in interactive command. Skipping in autocomplete.`
						: `Extension command '/${command.name}' conflicts with built-in interactive command. Available as '/${command.invocationName}'.`,
				path: command.sourceInfo.path,
			}));
	}

	private createBaseAutocompleteProvider(): AutocompleteProvider {
		return new CombinedAutocompleteProvider(
			collectSlashCommands(InteractiveMode.commandSource(this)),
			this.mixcodeAutocompleteCwd(),
			this.fdPath,
		);
	}

	private setupAutocompleteProvider(): void {
		let provider = this.createBaseAutocompleteProvider();
		const triggerCharacters: string[] = [];
		for (const wrapProvider of this.autocompleteProviderWrappers) {
			provider = wrapProvider(provider);
			triggerCharacters.push(...(provider.triggerCharacters ?? []));
		}
		if (triggerCharacters.length > 0) {
			provider.triggerCharacters = [...new Set(triggerCharacters)];
		}

		this.autocompleteProvider = provider;
		this.defaultEditor.setAutocompleteProvider(provider);
		if (this.editor !== this.defaultEditor) {
			this.editor.setAutocompleteProvider?.(provider);
		}
	}

	private showStartupNoticesIfNeeded(): void {
		if (this.startupNoticesShown) {
			return;
		}
		this.startupNoticesShown = true;

		if (!this.changelogMarkdown && this.extensionChangelogUpdates.length === 0) {
			return;
		}

		if (this.chatContainer.children.length > 0) {
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(new DynamicBorder());
		if (this.changelogMarkdown) {
			if (this.settingsManager.getCollapseChangelog()) {
				const versionMatch = this.changelogMarkdown.match(/##\s+\[?(\d+\.\d+\.\d+)\]?/);
				const latestVersion = versionMatch ? versionMatch[1] : this.version;
				const condensedText = `Updated to v${latestVersion}. Use ${theme.bold("/changelog")} to view full changelog.`;
				this.chatContainer.addChild(new Text(condensedText, 1, 0));
			} else {
				this.chatContainer.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "What's New")), 1, 0));
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(this.createChangelogMarkdown(this.changelogMarkdown.trim(), 1, 0));
				this.chatContainer.addChild(new Spacer(1));
			}
		}
		if (this.extensionChangelogUpdates.length > 0) {
			if (this.changelogMarkdown) {
				this.chatContainer.addChild(new Spacer(1));
			}
			if (this.settingsManager.getCollapseChangelog()) {
				const condensedText = this.extensionChangelogUpdates
					.map((update) => `Updated ${update.name} to v${update.version}.`)
					.join("\n");
				this.chatContainer.addChild(new Text(condensedText, 1, 0));
			} else {
				this.chatContainer.addChild(
					new ThemedText(() => theme.bold(theme.fg("accent", "Extension Updates")), 1, 0),
				);
				this.chatContainer.addChild(new Spacer(1));
				const markdown = this.extensionChangelogUpdates.map((update) => update.markdown).join("\n\n");
				this.chatContainer.addChild(this.createChangelogMarkdown(markdown, 1, 0));
				this.chatContainer.addChild(new Spacer(1));
			}
		}
		this.chatContainer.addChild(new DynamicBorder());
	}

	private mountInteractiveTui(
		tui: TuiMainScreen | TuiAltScreen | TuiTspRenderer,
		components: readonly Component[],
	): void {
		for (const component of components) tui.addChild(component);
		if (TuiLayouts.isViewportTUI(tui)) {
			if (!this.fullscreenLayoutRoot) throw new Error("Fullscreen layout is not initialized");
			tui.setLayoutRoot(this.fullscreenLayoutRoot);
		}
	}

	private stopInteractiveTui(fullscreenExitOutput: FullscreenExitOutput): void {
		if (this.renderer.mode === "fullscreen" && fullscreenExitOutput === "transcript") {
			while (this.renderer.hasOverlayEntries) this.renderer.hideOverlay();
			this.switchTuiMode("regular", false, false);
			this.renderer.renderNow();
		}
		this.ui.stop({ preserveScreen: this.renderer.mode === "fullscreen" });
	}

	private switchTuiMode(mode: TuiMode, restoreProgress = true, startRenderer = true): boolean {
		const previousUi = this.renderer;
		if (this.tspHost?.bridge.isActive) return false;
		if (mode === previousUi.mode) return true;
		if (previousUi.hasOverlayEntries) return false;

		const components = [...previousUi.children];
		const focus = previousUi.getFocusedComponent();
		const terminal = previousUi.terminal;
		const showHardwareCursor = previousUi.getShowHardwareCursor();
		const clearOnShrink = previousUi.getClearOnShrink();
		const onDebug = previousUi.onDebug;
		if (previousUi instanceof TuiMainScreen) {
			this.mainScreenRenderState = previousUi.captureRenderState();
		}

		previousUi.stop({ preserveScreen: true });
		previousUi.setFocus(null);
		previousUi.clear();
		if (TuiLayouts.isViewportTUI(previousUi)) previousUi.setLayoutRoot(undefined);

		const nextUi = createInteractiveTui({
			tuiMode: mode,
			showHardwareCursor,
			logDirectory: getAgentDir(),
			terminal,
			onRightClickPaste: this.onRightClickPaste,
			fullscreenCopyOnSelect: this.settingsManager.getFullscreenCopyOnSelect(),
			onCopyResult: (result) => this.notifyCopyResult(result),
			selection: this.mouseSelectionOptions(),
			fullscreenWheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
			shouldDeferPageKeys: () => this.vimTabState().active,
		});
		nextUi.setClearOnShrink(clearOnShrink);
		nextUi.onDebug = onDebug;
		nextUi.setSuspendSignalHandler(() => this.handleCtrlZ());
		if (nextUi instanceof TuiMainScreen && this.mainScreenRenderState) {
			nextUi.restoreRenderState(this.mainScreenRenderState);
		}
		this.renderer = nextUi;
		this.options.tuiMode = mode;
		if (mode === "regular") {
			this.prependDeferredHistory("all");
			this.tabHandover?.clearTranscripts();
		}
		this.mountInteractiveTui(nextUi, components);
		nextUi.invalidate();
		nextUi.setFocus(focus);
		// Leaving fullscreen unmounts the transcript viewport the modal surface drives.
		this.leaveVimModeIfUnavailable();
		if (!startRenderer) return true;
		nextUi.start();
		this.themeController.rebindTui();
		this.rebindExtensionTerminalInputListeners();
		this.registerExtensionDialogShortcutListener();
		if (
			restoreProgress &&
			this.settingsManager.getShowTerminalProgress() &&
			(this.session.isStreaming || this.session.isCompacting)
		) {
			terminal.setProgress(true);
		}
		return true;
	}

	async init(): Promise<void> {
		if (this.isInitialized) return;

		this.registerSignalHandlers();

		// Load changelogs (only show new entries, skip for resumed sessions)
		this.changelogMarkdown = this.getChangelogForDisplay();
		this.extensionChangelogUpdates = this.getExtensionChangelogUpdates();

		// Fullscreen renders on the alternate screen, so text printed to stdout here would stay in the shell
		// after exit. Fullscreen shows the notice in the header instead (#11508).
		if (this.renderer.mode !== "fullscreen") {
			const modelScopeNotice = this.getModelScopeNotice();
			if (modelScopeNotice) console.log(modelScopeNotice);
		}

		// Keep one component tree and remount it when changing renderers.
		// Initialize with the default spacer.
		this.requestWidgetRender();
		const viewport = createChatViewport({
			document: this.windowedTranscript,
			pendingMessages: this.pendingMessagesContainer,
			status: this.statusContainer,
			widgetsAbove: this.dockWidgets.above,
			editor: this.chatEditorSlot,
			// The borderless compact composer is 1 row; a framed editor must keep its 3 rows.
			editorMinSize: () => (this.compactActive() ? 1 : 3),
			widgetsBelow: this.dockWidgets.below,
			footer: this.footerContainer,
			// The side panel splits the transcript rows while it is visible; the
			// composer dock below keeps the full width either way.
			panel: { component: this.widgetPanel, visible: (width) => this.widgetPanel.isOpen(width) },
			scrollbar: this.settingsManager.getFullscreenScrollbar(),
			scrollbarTrackStyle: (text) => theme.fg("scrollbarTrack", text),
			scrollbarThumbStyle: (text) => theme.fg("scrollbarThumb", text),
		});
		this.transcriptScrollView = viewport.transcript;
		this.initMixcodeTabChrome();
		this.fullscreenLayoutRoot = this.buildMixcodeFullscreenRoot(viewport.root);
		this.tspHost = bindInteractiveModeTsp(this, {
			getLogDirectory: () => getAgentDir(),
			getToastHost: () => InteractiveMode.overlayPickerFor(this).toastHost(),
			onHomeSelect: (idx) => InteractiveMode.homeFor(this).handleSelectIndex(idx),
			onHomeAttach: (idx) => InteractiveMode.homeFor(this).handleAttachIndex(idx),
		});
		if (await this.tspHost.maybeUpgradeRendererBeforeStart()) {
			this.defaultEditor.enableTspImages(
				() => (this.homeSelection.active ? this.homeSelection : this.session),
				() =>
					this.homeSelection.active
						? (this.homeController?.getLaunchConfig().workdir ?? this.tabsWorkdir)
						: this.sessionManager.getCwd(),
			);
			this.themeController.rebindTui();
		}
		this.mountInteractiveTui(this.renderer, [
			this.tabBarContainer!,
			this.documentContainer,
			this.pendingMessagesContainer,
			this.statusContainer,
			this.dockWidgets.above,
			this.chatEditorSlot,
			this.dockWidgets.below,
			this.footerContainer,
		]);
		// Accept text while startup completes, but only enable interrupt, exit, and submission feedback.
		this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
		this.defaultEditor.onCtrlD = () => this.handleCtrlD();
		this.defaultEditor.onSubmit = (text) => this.handleStartupSubmit(text);
		this.ui.setFocus(this.editor);

		// An external SIGTSTP (kill -TSTP) restores the terminal like Ctrl+Z (#12272).
		this.ui.setSuspendSignalHandler(() => this.handleCtrlZ());
		// Start the UI before initializing extensions so session_start handlers can use interactive dialogs
		this.ui.start();
		// The TUI can paint console lines from here on: anything an extension logged while
		// it loaded flushes into the notice panel, and later lines go there instead of onto
		// the raw tty.
		wireConsoleSink((line) => this.showConsoleNotice(line));
		this.isInitialized = true;
		const startupTabId = this.activeTabIdForUi;
		// Existing conversations skip layout restore, so they can be resumed even while startup waits on a dialog.
		if (this.programResume && startupTabId && this.session.state.messages.some(isConversationMessage)) {
			this.programResumeTabId = startupTabId;
		}
		this.programStatus.report();
		this.programResume?.report();
		this.startMixcodeRedrawLoops();
		this.ensurePngTranscoder();

		this.themeController.applyFromSettings();
		// The header and startup notices bake theme colors into their text, so build them once the terminal
		// reported its colors. This ends at the terminal's DA1 reply, or after 100 ms if it answers nothing.
		await this.themeController.waitForTerminalColors();

		// Add header with keybindings from config (unless silenced)
		if (this.shouldShowStartupHeader()) {
			const showDetails = this.shouldShowStartupDetails();
			// Built on demand so the header follows theme changes. The logo's first line carries the version,
			// its second line the first line of key hints. Terminals that cannot render the logo get a
			// "Pi vX" line instead, with the key hints below it.
			const showLogo = supportsPiLogo();
			const withLogo = (hints: string) => {
				if (!showLogo) return `${piWordmark()} ${theme.fg("dim", `v${this.version}`)}\n${hints}`;
				const [top, bottom] = piLogoLines();
				return `${top} ${theme.fg("dim", `v${this.version}`)}\n${bottom} ${hints}`;
			};

			// Build startup instructions using keybinding hint helpers
			const hint = (keybinding: AppKeybinding, description: string) => keyHint(keybinding, description);

			const expandedInstructions = () =>
				[
					hint("app.interrupt", "to interrupt"),
					hint("app.clear", "to clear"),
					rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
					hint("app.exit", "to exit (empty)"),
					hint("app.palette", "for the command palette"),
					hint("app.quit", "to quit"),
					hint("app.suspend", "to suspend"),
					keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
					hint("app.thinking.cycle", "to cycle thinking level"),
					rawKeyHint(
						`${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`,
						"to cycle models",
					),
					hint("app.model.select", "to select model"),
					hint("app.tools.expand", "to expand tools"),
					// The thinking-block toggle is not listed: `app.tab.jump` holds its `ctrl+t`
					// default, and a compact hint row must not name a chord that does nothing here.
					// `/hotkeys` still reports it, marked as taken.
					hint("app.tab.jump", "to jump between tabs"),
					hint("app.editor.external", "for external editor"),
					rawKeyHint("/", "for commands"),
					rawKeyHint("!", "to run bash"),
					rawKeyHint("!!", "to run bash (no context)"),
					hint("app.message.followUp", "to queue follow-up"),
					hint("app.message.dequeue", "to edit all queued messages"),
					hint("app.clipboard.pasteImage", "to paste files on macOS, images, or text"),
					rawKeyHint("drop files", "to attach"),
				].join("\n");
			const compactInstructions = () =>
				[
					hint("app.interrupt", "interrupt"),
					rawKeyHint(`${keyText("app.clear")}/${keyText("app.exit")}`, "clear/exit"),
					rawKeyHint("/", "commands"),
					rawKeyHint("!", "bash"),
					hint("app.tools.expand", "more"),
				].join(theme.fg("muted", " · "));
			const compactOnboarding = () =>
				theme.fg(
					"dim",
					`Press ${keyText("app.tools.expand")} to show full startup help${showDetails ? " and loaded resources" : ""}.`,
				);
			const onboarding = () =>
				theme.fg("dim", `Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.`);
			const header = new BuiltInHeader(
				() => `${withLogo(compactInstructions())}\n${compactOnboarding()}\n\n${onboarding()}`,
				() => `${withLogo(expandedInstructions())}\n\n${onboarding()}`,
				this.getStartupExpansionState(),
				1,
				0,
			);
			if (showLogo) header.onLogoClick = (column, row) => playPiLogo3d(this.renderer, column, row);
			this.builtInHeader = header;

			// Setup UI layout
			this.headerContainer.addChild(new Spacer(1));
			this.headerContainer.addChild(this.builtInHeader);
			this.headerContainer.addChild(new Spacer(1));
		} else {
			// Minimal header when silenced
			this.builtInHeader = new Text("", 0, 0);
			this.headerContainer.addChild(this.builtInHeader);
		}
		if (this.renderer.mode === "fullscreen") this.showFullscreenModelScopeNotice();
		this.ui.requestRender();

		// Ensure fd and rg are available after mounting the TUI (downloads if missing, adds to PATH via getBinDir)
		// so slow downloads do not make startup appear frozen.
		// Both are needed: fd for autocomplete, rg for grep tool and bash commands.
		const [fdPath] = await Promise.all([
			ensureTool("fd", (status) => this.showManagedToolStatus(status)),
			ensureTool("rg", (status) => this.showManagedToolStatus(status)),
		]);
		this.fdPath = fdPath;

		// Enable the remaining input handlers only after managed-tool setup completes.
		this.setupKeyHandlers();
		this.setupEditorSubmitHandler();
		this.ui.requestRender();

		// Initialize extensions first so resources are shown before messages
		await this.rebindCurrentSession();

		// Render initial messages AFTER showing loaded resources
		this.renderInitialMessages();

		// Set up theme file watcher
		onThemeChange(() => {
			this.ui.invalidate();
			this.updateEditorBorderColor();
			this.ui.requestRender();
		});

		// Set up git branch watcher (uses provider instead of footer)
		this.footerDataProvider.onBranchChange(() => {
			this.ui.requestRender();
		});

		// Initialize available provider count for footer display
		await this.updateAvailableProviderCount();

		await this.finishMixcodeStartupRestore(startupTabId);

		// Flush the completed startup state before loading the remaining syntax grammars.
		this.ui.renderNow();
		this.startCtlHost();
		// The Pi to Radius morph plays once. It needs fullscreen mode, so other modes leave it for a later start.
		if (RADIUS_INTRO_ENABLED && !this.settingsManager.getRadiusIntroShown() && this.playRadius()) {
			this.settingsManager.setRadiusIntroShown();
		}
		void loadAllHighlightLanguages().then(() => {
			if (!this.isInitialized) return;
			this.flushTranscriptRenderCaches();
			this.ui.requestRender();
		});
	}

	/**
	 * Update terminal title with session name and cwd.
	 */
	private updateTerminalTitle(): void {
		const cwdBasename = path.basename(this.sessionManager.getCwd());
		const sessionName = this.sessionManager.getSessionName();
		if (sessionName) {
			this.ui.terminal.setTitle(`${APP_TITLE} - ${sessionName} - ${cwdBasename}`);
		} else {
			this.ui.terminal.setTitle(`${APP_TITLE} - ${cwdBasename}`);
		}
	}

	/**
	 * Run the interactive mode. This is the main entry point.
	 * Initializes the UI, shows warnings, processes initial messages, and starts the interactive loop.
	 */
	async run(): Promise<void> {
		await this.init();

		if (!process.env.PI_OFFLINE) {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 15_000);
			void refreshModelCatalogs(this.session.modelRuntime, controller.signal)
				.then(() => this.updateAvailableProviderCount())
				.catch(() => {})
				.finally(() => clearTimeout(timeout));
		}

		// Start package update check asynchronously; Home renders the result above the roster.
		this.checkForPackageUpdates()
			.then((updates) => {
				this.packageUpdates = updates;
				if (updates.length > 0) {
					this.ui.requestRender();
				}
			})
			.finally(() => {
				// On Windows, npm can overwrite the shared console title while checking
				// extension package versions. Restore Pi's title after the startup check.
				if (process.platform === "win32" && this.isInitialized) {
					this.updateTerminalTitle();
				}
			});

		// Check tmux keyboard setup asynchronously
		this.checkTmuxKeyboardSetup().then((warning) => {
			if (warning) {
				this.showWarning(warning);
			}
		});

		// Show startup warnings
		const {
			migratedProviders,
			startupDiagnostics,
			modelFallbackMessage,
			initialMessage,
			initialImages,
			initialMessages,
		} = this.options;

		this.showRuntimeDiagnostics(startupDiagnostics ?? []);

		const keybindingsError = this.keybindings.getLoadError();
		if (keybindingsError) {
			this.showWarning(keybindingsError);
		}

		if (migratedProviders && migratedProviders.length > 0) {
			this.showWarning(`Migrated credentials to auth.json: ${migratedProviders.join(", ")}`);
		}

		if (modelFallbackMessage) {
			this.showWarning(modelFallbackMessage);
		}

		const crash = takeUnnotifiedCrash();
		if (crash) {
			const when = new Date(crash.timestamp).toLocaleString();
			this.showWarning(
				crash.kind === "terminal_lost"
					? `${APP_NAME} exited on ${when} because its terminal went away (${crash.message}). Use /resume to continue that session.`
					: `${APP_NAME} crashed on ${when} (${crash.message}). Run /bug to report it; the crash details are attached automatically.`,
			);
		}

		void this.maybeWarnAboutAnthropicSubscriptionAuth();

		if (this.options.initialBatch) {
			const batch = this.options.initialBatch;
			// A script that cannot load or validate fails the whole command, so it must not be reported
			// the way a failure of a running TUI is.
			try {
				await runStartupBatchScript(this.batchCommandHost(), batch.script, batch.args);
			} catch (error) {
				this.abortStartup(error);
			}
		}

		// Process initial messages
		if (initialMessage) {
			try {
				await runInTabConsole(this.tabManager?.getActive(), () =>
					this.session.prompt(initialMessage, { images: initialImages }),
				);
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
		}

		if (initialMessages) {
			for (const message of initialMessages) {
				try {
					await runInTabConsole(this.tabManager?.getActive(), () => this.session.prompt(message));
				} catch (error: unknown) {
					const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
					this.showError(errorMessage);
				}
			}
		}

		// Main interactive loop
		while (true) {
			const userInput = await this.getUserInput();
			try {
				await runInTabConsole(this.tabManager?.getActive(), () => this.session.prompt(userInput));
			} catch (error: unknown) {
				const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
				this.showError(errorMessage);
			}
		}
	}

	private async checkForPackageUpdates(): Promise<string[]> {
		if (process.env.PI_OFFLINE) {
			return [];
		}

		try {
			const packageManager = new DefaultPackageManager({
				cwd: this.sessionManager.getCwd(),
				agentDir: getAgentDir(),
				settingsManager: this.settingsManager,
			});
			const updates = await packageManager.checkForAvailableUpdates();
			return updates.map((update) => update.displayName);
		} catch {
			return [];
		}
	}

	private async checkTmuxKeyboardSetup(): Promise<string | undefined> {
		if (!process.env.TMUX) return undefined;

		const runTmuxShow = (option: string): Promise<string | undefined> => {
			return new Promise((resolve) => {
				const proc = spawn("tmux", ["show", "-gv", option], {
					stdio: ["ignore", "pipe", "ignore"],
				});
				let stdout = "";
				const timer = setTimeout(() => {
					proc.kill();
					resolve(undefined);
				}, 2000);

				proc.stdout?.on("data", (data) => {
					stdout += data.toString();
				});
				proc.on("error", () => {
					clearTimeout(timer);
					resolve(undefined);
				});
				proc.on("close", (code) => {
					clearTimeout(timer);
					resolve(code === 0 ? stdout.trim() : undefined);
				});
			});
		};

		const [extendedKeys, extendedKeysFormat] = await Promise.all([
			runTmuxShow("extended-keys"),
			runTmuxShow("extended-keys-format"),
		]);

		// If we couldn't query tmux (timeout, sandbox, etc.), don't warn
		if (extendedKeys === undefined) return undefined;

		if (extendedKeys !== "on" && extendedKeys !== "always") {
			return "tmux extended-keys is off. Modified Enter keys may not work. Add `set -g extended-keys on` to ~/.tmux.conf and restart tmux.";
		}

		if (extendedKeysFormat === "xterm") {
			return "tmux extended-keys-format is xterm. Pi works best with csi-u. Add `set -g extended-keys-format csi-u` to ~/.tmux.conf and restart tmux.";
		}

		return undefined;
	}

	/**
	 * Get changelog entries to display on startup.
	 * Only shows new entries since last seen version, skips for resumed sessions.
	 */
	private getChangelogForDisplay(): string | undefined {
		// Skip changelog for resumed/continued sessions (already have messages)
		if (this.session.state.messages.length > 0) {
			return undefined;
		}

		const lastVersion = this.settingsManager.getLastChangelogVersion();
		const changelogPath = getChangelogPath();
		const entries = parseChangelog(changelogPath);

		if (!lastVersion) {
			// Fresh install - record the version, don't show changelog
			this.settingsManager.setLastChangelogVersion(VERSION);
			return undefined;
		}

		const newEntries = getNewEntries(entries, lastVersion);
		if (!newEntries) {
			// Unreadable saved version: show nothing and record the current one so later updates compare again
			this.settingsManager.setLastChangelogVersion(VERSION);
			return undefined;
		}
		if (newEntries.length > 0) {
			this.settingsManager.setLastChangelogVersion(VERSION);
			return newEntries.map((e) => normalizeChangelogLinks(e.content, e)).join("\n\n");
		}

		return undefined;
	}

	private getExtensionChangelogUpdates(): ExtensionChangelogUpdate[] {
		// Skip changelog for resumed/continued sessions (already have messages)
		if (this.session.state.messages.length > 0) {
			return [];
		}

		const seenKeys = new Set<string>();
		const updates: ExtensionChangelogUpdate[] = [];
		for (const { sourceInfo } of this.session.resourceLoader.getExtensions().extensions) {
			if (sourceInfo.origin !== "package" || !sourceInfo.baseDir || !sourceInfo.changelogPath) {
				continue;
			}

			const key = getSourcePackageKey(sourceInfo);
			if (seenKeys.has(key)) {
				continue;
			}
			seenKeys.add(key);

			const pkg = this.readPackageJson(sourceInfo.baseDir);
			if (!pkg?.version) {
				continue;
			}

			const lastVersion = this.settingsManager.getExtensionChangelogVersion(key);
			if (!lastVersion) {
				// Fresh install - record the version, don't show changelog
				this.settingsManager.setExtensionChangelogVersion(key, pkg.version);
				continue;
			}

			const newEntries = getNewEntries(parseChangelog(sourceInfo.changelogPath), lastVersion);
			if (!newEntries) {
				// Unreadable saved version: show nothing and record the current one so later updates compare again
				this.settingsManager.setExtensionChangelogVersion(key, pkg.version);
				continue;
			}
			if (newEntries.length > 0) {
				this.settingsManager.setExtensionChangelogVersion(key, pkg.version);
				const name = pkg.name || sourceInfo.source;
				// Prefix each "## [x.y.z]" heading with the package name so entries render like Pi's own.
				const markdown = newEntries
					.map((entry) => entry.content.replace(/^##\s+/, `## ${name} `))
					.join("\n\n")
					.trim();
				updates.push({ name, version: pkg.version, markdown });
			}
		}

		return updates;
	}

	private readPackageJson(packageRoot: string): { name?: string; version?: string } | undefined {
		try {
			const pkg = JSON.parse(stripBom(fs.readFileSync(path.join(packageRoot, "package.json"), "utf-8"))) as {
				name?: unknown;
				version?: unknown;
			};
			return {
				name: typeof pkg.name === "string" ? pkg.name : undefined,
				version: typeof pkg.version === "string" ? pkg.version : undefined,
			};
		} catch {
			return undefined;
		}
	}

	private getMarkdownThemeWithSettings(): MarkdownTheme {
		return {
			...getMarkdownTheme(),
			codeBlockIndent: this.settingsManager.getCodeBlockIndent(),
		};
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	private formatDisplayPath(p: string): string {
		return shortenHomePath(p);
	}

	private formatExtensionDisplayPath(path: string): string {
		let result = this.formatDisplayPath(path);
		result = result.replace(/\/index\.ts$/, "").replace(/\/index\.js$/, "");
		return result;
	}

	private formatContextPath(p: string): string {
		const cwd = path.resolve(this.sessionManager.getCwd());
		const absolutePath = path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
		const relativePath = getCwdRelativePath(absolutePath, cwd);
		if (relativePath !== undefined) {
			return relativePath;
		}

		return this.formatDisplayPath(absolutePath);
	}

	private getStartupExpansionState(): boolean {
		return this.options.verbose || this.toolOutputExpanded;
	}

	/** Startup header (logo, version, key hints). Hidden only by quietStartup: true. */
	private shouldShowStartupHeader(): boolean {
		return this.options.verbose === true || this.settingsManager.getQuietStartup() !== true;
	}

	/** Startup details (model scope, loaded resources). Hidden by quietStartup: true or "header". */
	private getModelScopeNotice(): string | undefined {
		if (this.session.scopedModels.length === 0 || !this.shouldShowStartupDetails()) return undefined;
		const modelList = this.session.scopedModels
			.map((sm) => {
				const thinkingStr = sm.thinkingLevel ? `:${sm.thinkingLevel}` : "";
				return `${sm.model.id}${thinkingStr}`;
			})
			.join(", ");
		const cycleKeys = this.keybindings.getKeys("app.model.cycleForward");
		const cycleHint =
			cycleKeys.length > 0
				? theme.fg("muted", ` (${formatKeyText(cycleKeys.join("/"), { capitalize: true })} to cycle)`)
				: "";
		return theme.fg("dim", `Model scope: ${modelList}${cycleHint}`);
	}

	private showFullscreenModelScopeNotice(): void {
		if (!this.getModelScopeNotice()) return;
		this.headerContainer.addChild(new ThemedText(() => this.getModelScopeNotice() ?? "", 1, 0));
		this.headerContainer.addChild(new Spacer(1));
	}

	private shouldShowStartupDetails(): boolean {
		return this.options.verbose === true || this.settingsManager.getQuietStartup() === false;
	}

	/**
	 * Get a short path relative to the package root for display.
	 */
	private getShortPath(fullPath: string, sourceInfo?: SourceInfo): string {
		const normalizedFullPath = fullPath.replace(/\\/g, "/");
		const baseDir = sourceInfo?.baseDir;
		if (baseDir && this.isPackageSource(sourceInfo)) {
			const normalizedBaseDir = baseDir.replace(/\\/g, "/");
			const npmRootMatch = normalizedBaseDir.match(/^(.*\/node_modules)\/(@?[^/]+(?:\/[^/]+)?)$/);
			// If fullPath is under the same node_modules root as baseDir, preserve that relative topology.
			if (npmRootMatch?.[1] && normalizedFullPath.startsWith(`${npmRootMatch[1]}/`)) {
				return path.posix.relative(normalizedBaseDir, normalizedFullPath);
			}

			const relativePath = path.relative(path.resolve(baseDir), path.resolve(fullPath));
			if (
				relativePath &&
				relativePath !== "." &&
				!relativePath.startsWith("..") &&
				!relativePath.startsWith(`..${path.sep}`) &&
				!path.isAbsolute(relativePath)
			) {
				return relativePath.replace(/\\/g, "/");
			}
		}

		const source = sourceInfo?.source ?? "";
		const npmMatch = normalizedFullPath.match(/node_modules\/(@?[^/]+(?:\/[^/]+)?)\/(.*)/);
		if (npmMatch && source.startsWith("npm:")) {
			return npmMatch[2];
		}

		const gitMatch = normalizedFullPath.match(/git\/[^/]+\/[^/]+\/(.*)/);
		if (gitMatch && source.startsWith("git:")) {
			return gitMatch[1];
		}

		return this.formatDisplayPath(fullPath);
	}

	private getCompactPathLabel(resourcePath: string, sourceInfo?: SourceInfo): string {
		const shortPath = this.getShortPath(resourcePath, sourceInfo);
		const normalizedPath = shortPath.replace(/\\/g, "/");
		const segments = normalizedPath.split("/").filter((segment) => segment.length > 0 && segment !== "~");
		if (segments.length > 0) {
			return segments[segments.length - 1]!;
		}
		return shortPath;
	}

	private getCompactPackageSourceLabel(sourceInfo?: SourceInfo): string {
		const source = sourceInfo?.source ?? "";
		if (source.startsWith("npm:")) {
			return source.slice("npm:".length) || source;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			return gitSource.path || source;
		}

		return source;
	}

	private getCompactExtensionLabel(resourcePath: string, sourceInfo?: SourceInfo): string {
		if (!this.isPackageSource(sourceInfo)) {
			return this.getCompactPathLabel(resourcePath, sourceInfo);
		}

		const sourceLabel = this.getCompactPackageSourceLabel(sourceInfo);
		if (!sourceLabel) {
			return this.getCompactPathLabel(resourcePath, sourceInfo);
		}

		const shortPath = this.getShortPath(resourcePath, sourceInfo).replace(/\\/g, "/");
		const packagePath = shortPath.startsWith("extensions/") ? shortPath.slice("extensions/".length) : shortPath;
		const parsedPath = path.posix.parse(packagePath);

		if (parsedPath.name === "index") {
			return !parsedPath.dir || parsedPath.dir === "." ? sourceLabel : `${sourceLabel}:${parsedPath.dir}`;
		}

		return `${sourceLabel}:${packagePath}`;
	}

	private getCompactDisplayPathSegments(resourcePath: string): string[] {
		return this.formatDisplayPath(resourcePath)
			.replace(/\\/g, "/")
			.split("/")
			.filter((segment) => segment.length > 0 && segment !== "~");
	}

	private getCompactNonPackageExtensionLabel(
		resourcePath: string,
		index: number,
		allPaths: Array<{ path: string; segments: string[] }>,
	): string {
		const segments = allPaths[index]?.segments;
		if (!segments || segments.length === 0) {
			return this.getCompactPathLabel(resourcePath);
		}

		for (let segmentCount = 1; segmentCount <= segments.length; segmentCount += 1) {
			const candidate = segments.slice(-segmentCount).join("/");
			const isUnique = allPaths.every((item, itemIndex) => {
				if (itemIndex === index) {
					return true;
				}
				return item.segments.slice(-segmentCount).join("/") !== candidate;
			});

			if (isUnique) {
				return candidate;
			}
		}

		return segments.join("/");
	}

	private getCompactExtensionLabels(extensions: Array<{ path: string; sourceInfo?: SourceInfo }>): string[] {
		const nonPackageExtensions = extensions
			.map((extension) => {
				const segments = this.getCompactDisplayPathSegments(extension.path);
				const lastSegment = segments[segments.length - 1];
				if (segments.length > 1 && (lastSegment === "index.ts" || lastSegment === "index.js")) {
					segments.pop();
				}
				return {
					path: extension.path,
					sourceInfo: extension.sourceInfo,
					segments,
				};
			})
			.filter((extension) => !this.isPackageSource(extension.sourceInfo));

		return extensions.map((extension) => {
			if (this.isPackageSource(extension.sourceInfo)) {
				return this.getCompactExtensionLabel(extension.path, extension.sourceInfo);
			}

			const nonPackageIndex = nonPackageExtensions.findIndex((item) => item.path === extension.path);
			if (nonPackageIndex === -1) {
				return this.getCompactPathLabel(extension.path, extension.sourceInfo);
			}

			return this.getCompactNonPackageExtensionLabel(extension.path, nonPackageIndex, nonPackageExtensions);
		});
	}

	private getDisplaySourceInfo(sourceInfo?: SourceInfo): {
		label: string;
		scopeLabel?: string;
		color: "accent" | "muted";
	} {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "local") {
			if (scope === "user") {
				return { label: "user", color: "muted" };
			}
			if (scope === "project") {
				return { label: "project", color: "muted" };
			}
			if (scope === "temporary") {
				return { label: "path", scopeLabel: "temp", color: "muted" };
			}
			return { label: "path", color: "muted" };
		}

		if (source === "cli") {
			return { label: "path", scopeLabel: scope === "temporary" ? "temp" : undefined, color: "muted" };
		}

		const scopeLabel =
			scope === "user" ? "user" : scope === "project" ? "project" : scope === "temporary" ? "temp" : undefined;
		return { label: source, scopeLabel, color: "accent" };
	}

	private getScopeGroup(sourceInfo?: SourceInfo): "user" | "project" | "path" {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "cli" || scope === "temporary") return "path";
		if (scope === "user") return "user";
		if (scope === "project") return "project";
		return "path";
	}

	private isPackageSource(sourceInfo?: SourceInfo): boolean {
		const source = sourceInfo?.source ?? "";
		return source.startsWith("npm:") || source.startsWith("git:");
	}

	private buildScopeGroups(items: Array<{ path: string; sourceInfo?: SourceInfo }>): Array<{
		scope: "user" | "project" | "path";
		paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
		packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
	}> {
		const groups: Record<
			"user" | "project" | "path",
			{
				scope: "user" | "project" | "path";
				paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
				packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
			}
		> = {
			user: { scope: "user", paths: [], packages: new Map() },
			project: { scope: "project", paths: [], packages: new Map() },
			path: { scope: "path", paths: [], packages: new Map() },
		};

		for (const item of items) {
			const groupKey = this.getScopeGroup(item.sourceInfo);
			const group = groups[groupKey];
			const source = item.sourceInfo?.source ?? "local";

			if (this.isPackageSource(item.sourceInfo)) {
				const list = group.packages.get(source) ?? [];
				list.push(item);
				group.packages.set(source, list);
			} else {
				group.paths.push(item);
			}
		}

		return [groups.project, groups.user, groups.path].filter(
			(group) => group.paths.length > 0 || group.packages.size > 0,
		);
	}

	private formatScopeGroups(
		groups: Array<{
			scope: "user" | "project" | "path";
			paths: Array<{ path: string; sourceInfo?: SourceInfo }>;
			packages: Map<string, Array<{ path: string; sourceInfo?: SourceInfo }>>;
		}>,
		options: {
			formatPath: (item: { path: string; sourceInfo?: SourceInfo }) => string;
			formatPackagePath: (item: { path: string; sourceInfo?: SourceInfo }, source: string) => string;
		},
	): string {
		const lines: string[] = [];

		for (const group of groups) {
			lines.push(`  ${theme.fg("accent", group.scope)}`);

			const sortedPaths = [...group.paths].sort((a, b) => a.path.localeCompare(b.path));
			for (const item of sortedPaths) {
				lines.push(theme.fg("dim", `    ${options.formatPath(item)}`));
			}

			const sortedPackages = Array.from(group.packages.entries()).sort(([a], [b]) => a.localeCompare(b));
			for (const [source, items] of sortedPackages) {
				lines.push(`    ${theme.fg("mdLink", source)}`);
				const sortedPackagePaths = [...items].sort((a, b) => a.path.localeCompare(b.path));
				for (const item of sortedPackagePaths) {
					lines.push(theme.fg("dim", `      ${options.formatPackagePath(item, source)}`));
				}
			}
		}

		return lines.join("\n");
	}

	private findSourceInfoForPath(p: string, sourceInfos: Map<string, SourceInfo>): SourceInfo | undefined {
		const exact = sourceInfos.get(p);
		if (exact) return exact;

		let current = p;
		while (current.includes("/")) {
			current = current.substring(0, current.lastIndexOf("/"));
			const parent = sourceInfos.get(current);
			if (parent) return parent;
		}

		return undefined;
	}

	private formatPathWithSource(p: string, sourceInfo?: SourceInfo): string {
		if (sourceInfo) {
			const shortPath = this.getShortPath(p, sourceInfo);
			const { label, scopeLabel } = this.getDisplaySourceInfo(sourceInfo);
			const labelText = scopeLabel ? `${label} (${scopeLabel})` : label;
			return `${labelText} ${shortPath}`;
		}
		return this.formatDisplayPath(p);
	}

	private formatDiagnostics(diagnostics: readonly ResourceDiagnostic[], sourceInfos: Map<string, SourceInfo>): string {
		const lines: string[] = [];

		// Group collision diagnostics by name
		const collisions = new Map<string, ResourceDiagnostic[]>();
		const otherDiagnostics: ResourceDiagnostic[] = [];

		for (const d of diagnostics) {
			if (d.type === "collision" && d.collision) {
				const list = collisions.get(d.collision.name) ?? [];
				list.push(d);
				collisions.set(d.collision.name, list);
			} else {
				otherDiagnostics.push(d);
			}
		}

		// Format collision diagnostics grouped by name
		for (const [name, collisionList] of collisions) {
			const first = collisionList[0]?.collision;
			if (!first) continue;
			lines.push(theme.fg("warning", `  "${name}" collision:`));
			lines.push(
				theme.fg(
					"dim",
					`    ${theme.fg("success", "✓")} ${this.formatPathWithSource(first.winnerPath, this.findSourceInfoForPath(first.winnerPath, sourceInfos))}`,
				),
			);
			for (const d of collisionList) {
				if (d.collision) {
					lines.push(
						theme.fg(
							"dim",
							`    ${theme.fg("warning", "✗")} ${this.formatPathWithSource(d.collision.loserPath, this.findSourceInfoForPath(d.collision.loserPath, sourceInfos))} (skipped)`,
						),
					);
				}
			}
		}

		for (const d of otherDiagnostics) {
			if (d.path) {
				const formattedPath = this.formatPathWithSource(d.path, this.findSourceInfoForPath(d.path, sourceInfos));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${formattedPath}`));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `    ${d.message}`));
			} else {
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${d.message}`));
			}
		}

		return lines.join("\n");
	}

	private showLoadedResources(options?: {
		extensions?: Array<{ path: string; sourceInfo?: SourceInfo }>;
		force?: boolean;
		showDiagnosticsWhenQuiet?: boolean;
	}): void {
		// Resource rendering is idempotent; chat clears no longer clear this separate container.
		this.loadedResourcesContainer.clear();

		const showListing = options?.force || this.shouldShowStartupDetails();
		const showDiagnostics = showListing || options?.showDiagnosticsWhenQuiet === true;
		if (!showListing && !showDiagnostics) {
			return;
		}

		const sectionHeader = (name: string, color: ThemeColor = "mdHeading") => theme.fg(color, `[${name}]`);
		const formatCompactList = (items: string[], options?: { sort?: boolean }): string => {
			const labels = items.map((item) => item.trim()).filter((item) => item.length > 0);
			if (options?.sort !== false) {
				labels.sort((a, b) => a.localeCompare(b));
			}
			return theme.fg("dim", `  ${labels.join(", ")}`);
		};
		// Bodies are built on demand so the listing follows theme changes.
		const addLoadedSection = (
			name: string,
			collapsedBody: () => string,
			expandedBody = collapsedBody,
			color: ThemeColor = "mdHeading",
		): void => {
			const section = new ExpandableText(
				() => `${sectionHeader(name, color)}\n${collapsedBody()}`,
				() => `${sectionHeader(name, color)}\n${expandedBody()}`,
				this.getStartupExpansionState(),
				0,
				0,
			);
			this.loadedResourcesContainer.addChild(section);
			this.loadedResourcesContainer.addChild(new Spacer(1));
		};

		const skillsResult = this.session.resourceLoader.getSkills();
		const promptsResult = this.session.resourceLoader.getPrompts();
		const themesResult = this.session.resourceLoader.getThemes();
		const extensions =
			options?.extensions ??
			this.session.resourceLoader
				.getExtensions()
				.extensions.filter((extension) => !extension.hidden)
				.map((extension) => ({
					path: extension.path,
					sourceInfo: extension.sourceInfo,
				}));
		const sourceInfos = new Map<string, SourceInfo>();
		for (const extension of extensions) {
			if (extension.sourceInfo) {
				sourceInfos.set(extension.path, extension.sourceInfo);
			}
		}
		for (const skill of skillsResult.skills) {
			if (skill.sourceInfo) {
				sourceInfos.set(skill.filePath, skill.sourceInfo);
			}
		}
		for (const prompt of promptsResult.prompts) {
			if (prompt.sourceInfo) {
				sourceInfos.set(prompt.filePath, prompt.sourceInfo);
			}
		}
		for (const loadedTheme of themesResult.themes) {
			if (loadedTheme.sourcePath && loadedTheme.sourceInfo) {
				sourceInfos.set(loadedTheme.sourcePath, loadedTheme.sourceInfo);
			}
		}

		if (showListing) {
			const systemPromptSource = this.session.resourceLoader.getSystemPromptSource();
			const contextFiles = [
				...(systemPromptSource ? [systemPromptSource] : []),
				...this.session.resourceLoader.getAppendSystemPromptSources(),
				...this.session.resourceLoader.getAgentsFiles().agentsFiles,
			];
			if (contextFiles.length > 0) {
				this.loadedResourcesContainer.addChild(new Spacer(1));
				const contextList = () =>
					contextFiles.map((f) => theme.fg("dim", `  ${this.formatDisplayPath(f.path)}`)).join("\n");
				const contextCompactList = () =>
					formatCompactList(
						contextFiles.map((contextFile) => this.formatContextPath(contextFile.path)),
						{ sort: false },
					);
				addLoadedSection("Context", contextCompactList, contextList);
			}

			const skills = skillsResult.skills;
			if (skills.length > 0) {
				const groups = this.buildScopeGroups(
					skills.map((skill) => ({ path: skill.filePath, sourceInfo: skill.sourceInfo })),
				);
				const skillList = () =>
					this.formatScopeGroups(groups, {
						formatPath: (item) => this.formatDisplayPath(item.path),
						formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
					});
				const skillCompactList = () => formatCompactList(skills.map((skill) => skill.name));
				addLoadedSection("Skills", skillCompactList, skillList);
			}

			const templates = this.session.promptTemplates;
			if (templates.length > 0) {
				const groups = this.buildScopeGroups(
					templates.map((template) => ({ path: template.filePath, sourceInfo: template.sourceInfo })),
				);
				const templateByPath = new Map(templates.map((t) => [t.filePath, t]));
				const templateList = () =>
					this.formatScopeGroups(groups, {
						formatPath: (item) => {
							const template = templateByPath.get(item.path);
							return template ? `/${template.name}` : this.formatDisplayPath(item.path);
						},
						formatPackagePath: (item) => {
							const template = templateByPath.get(item.path);
							return template ? `/${template.name}` : this.formatDisplayPath(item.path);
						},
					});
				const promptCompactList = () => formatCompactList(templates.map((template) => `/${template.name}`));
				addLoadedSection("Prompts", promptCompactList, templateList);
			}

			if (extensions.length > 0) {
				const groups = this.buildScopeGroups(extensions);
				const extList = () =>
					this.formatScopeGroups(groups, {
						formatPath: (item) => this.formatExtensionDisplayPath(item.path),
						formatPackagePath: (item) =>
							this.formatExtensionDisplayPath(this.getShortPath(item.path, item.sourceInfo)),
					});
				const extensionLabels = this.getCompactExtensionLabels(extensions);
				const extensionCompactList = () => formatCompactList(extensionLabels);
				addLoadedSection("Extensions", extensionCompactList, extList, "mdHeading");
			}
		}

		if (showDiagnostics) {
			const skillDiagnostics = skillsResult.diagnostics;
			if (skillDiagnostics.length > 0) {
				const warningLines = () => this.formatDiagnostics(skillDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new ThemedText(() => `${theme.fg("warning", "[Skill warnings]")}\n${warningLines()}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}

			const promptDiagnostics = promptsResult.diagnostics;
			if (promptDiagnostics.length > 0) {
				const warningLines = () => this.formatDiagnostics(promptDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new ThemedText(() => `${theme.fg("warning", "[Prompt conflicts]")}\n${warningLines()}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}

			const extensionDiagnostics: ResourceDiagnostic[] = [];
			const extensionsResult = this.session.resourceLoader.getExtensions();
			for (const error of extensionsResult.errors) {
				extensionDiagnostics.push({ type: "error", message: error.error, path: error.path });
			}
			for (const warning of extensionsResult.warnings ?? []) {
				extensionDiagnostics.push({ type: "warning", message: warning.warning, path: warning.path });
			}

			const commandDiagnostics = this.session.extensionRunner.getCommandDiagnostics();
			extensionDiagnostics.push(...commandDiagnostics);
			extensionDiagnostics.push(...this.getBuiltInCommandConflictDiagnostics(this.session.extensionRunner));

			const shortcutDiagnostics = this.session.extensionRunner.getShortcutDiagnostics();
			extensionDiagnostics.push(...shortcutDiagnostics);

			if (extensionDiagnostics.length > 0) {
				const warningLines = () => this.formatDiagnostics(extensionDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new ThemedText(() => `${theme.fg("warning", "[Extension issues]")}\n${warningLines()}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}

			const themeDiagnostics = themesResult.diagnostics;
			if (themeDiagnostics.length > 0) {
				const warningLines = () => this.formatDiagnostics(themeDiagnostics, sourceInfos);
				this.loadedResourcesContainer.addChild(
					new ThemedText(() => `${theme.fg("warning", "[Theme conflicts]")}\n${warningLines()}`, 0, 0),
				);
				this.loadedResourcesContainer.addChild(new Spacer(1));
			}
		}
	}

	/**
	 * Initialize the extension system with TUI-based UI context.
	 *
	 * `runtime` is the tab being bound. With `backgroundTabId` the tab is not the
	 * focused one: the chrome its extensions install is recorded for that tab (see
	 * `createTabScopedExtensionUIContext`), and the surfaces that belong to the
	 * focused tab are left alone: the live autocomplete provider, the editor
	 * shortcuts, and the loaded-resources block.
	 */
	private async bindCurrentSessionExtensions(
		options: { runtime?: AgentSessionRuntime; backgroundTabId?: string } = {},
	): Promise<void> {
		const runtime = options.runtime ?? this.runtimeHost;
		const session = runtime.session;
		const backgroundTabId = options.backgroundTabId;
		const uiContext = backgroundTabId
			? this.createTabScopedExtensionUIContext(backgroundTabId)
			: this.createExtensionUIContext(this.tabManager ? () => this.tabIdForRuntime(runtime) : SINGLE_SESSION_TAB_ID);
		await session.bindExtensions({
			uiContext,
			mode: "tui",
			abortHandler: () => this.abortTabFromExtension(session),
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (sessionOptions) => {
					this.clearStatusIndicator();
					try {
						return await runtime.newSession(sessionOptions);
					} catch (error: unknown) {
						return this.handleFatalRuntimeError("Failed to create session", error);
					}
				},
				fork: async (entryId, forkOptions) => {
					try {
						const result = await runtime.fork(entryId, forkOptions);
						if (!result.cancelled) {
							this.editor.setText(result.selectedText ?? "");
							this.showStatus("Forked to new session");
						}
						return { cancelled: result.cancelled };
					} catch (error: unknown) {
						return this.handleFatalRuntimeError("Failed to fork session", error);
					}
				},
				navigateTree: async (targetId, options) => {
					const result = await this.session.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					if (result.cancelled) {
						return { cancelled: true };
					}

					this.chatContainer.clear();
					this.renderInitialMessages();
					if (result.editorText && !this.editor.getText().trim()) {
						this.editor.setText(result.editorText);
					}
					this.showStatus("Navigated to selected point");
					void this.flushCompactionQueue({ willRetry: false });
					return { cancelled: false };
				},
				switchSession: async (sessionPath, options) => {
					return switchTabSessionImpl(
						{
							isMounted: (target) => target === this.runtimeHost,
							resumeForeground: (path, opts) => this.handleResumeSession(path, opts),
							uiContext,
							handleFatalRuntimeError: (prefix, error) => this.handleFatalRuntimeError(prefix, error),
						},
						runtime,
						sessionPath,
						options,
					);
				},
				reload: async () => {
					await this.handleReloadCommand();
				},
			},
			shutdownHandler: () => {
				this.shutdownRequested = true;
				if (session.isIdle) {
					void this.shutdown();
				}
			},
			onError: (error) => {
				InteractiveMode.handoverFor(this).showWhenMounted(session, () =>
					this.showExtensionError(error.extensionPath, error.error, error.stack),
				);
			},
		});
		if (backgroundTabId) return;

		setRegisteredThemes(session.resourceLoader.getThemes().themes);
		this.setupAutocompleteProvider();
		this.setupExtensionShortcuts(session.extensionRunner);
		this.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true });
		this.showStartupNoticesIfNeeded();
	}

	private applyFullscreenScrollbarSetting(): void {
		// Home fits the viewport exactly and never scrolls, so it shows no scrollbar whatever
		// the setting says; the setting is back in force once a transcript is rendered again.
		const mode = this.homeSelection.active ? "hidden" : this.settingsManager.getFullscreenScrollbar();
		this.transcriptScrollView?.setScrollbar(mode);
	}
	/** Lets extension images use the PNG transcoder; tool results register it themselves. */
	private ensurePngTranscoder(): void {
		ensurePngTranscoder(() => {
			this.ui.invalidate();
			this.ui.requestRender();
		});
	}

	private applyRuntimeSettings(): void {
		setCapabilityOverrides(this.settingsManager.getTerminalCapabilityOverrides());
		this.ensurePngTranscoder();
		configureHttpDispatcher(this.settingsManager.getHttpIdleTimeoutMs());
		this.applyFullscreenScrollbarSetting();
		if (this.renderer instanceof TuiAltScreen) {
			this.renderer.setCopyOnSelect(this.settingsManager.getFullscreenCopyOnSelect());
			this.renderer.setWheelScrollLines(this.settingsManager.getFullscreenWheelScrollLines());
		}
		this.footer.setSession(this.session);
		this.footer.setAutoCompactEnabled(this.session.autoCompactionEnabled);
		this.footerDataProvider.setCwd(this.sessionManager.getCwd());
		this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
		this.outputPad = this.settingsManager.getOutputPad();
		this.ui.setShowHardwareCursor(this.settingsManager.getShowHardwareCursor());
		const clearOnShrink = this.settingsManager.getClearOnShrink();
		this.ui.setClearOnShrink(clearOnShrink);
		if (!clearOnShrink && !this.activeStatusIndicator) {
			this.statusContainer.clear();
		}
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor.setPaddingX(editorPaddingX);
		this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
		if (this.editor !== this.defaultEditor) {
			this.editor.setPaddingX?.(editorPaddingX);
			this.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
		}
	}

	private showRuntimeDiagnostics(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void {
		for (const diagnostic of diagnostics) {
			if (diagnostic.type === "error") {
				this.showError(diagnostic.message);
			} else if (diagnostic.type === "warning") {
				this.showWarning(diagnostic.message);
			} else {
				// Diagnostics are separate transcript rows, including consecutive informational entries.
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(new ThemedText(() => theme.fg("dim", diagnostic.message), 1, 0));
				this.ui.requestRender();
			}
		}
	}

	private async rebindCurrentSession(options: { renderBeforeBind?: boolean } = {}): Promise<void> {
		const session = this.session;

		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.programStatus.reset();
		this.programResume?.report();
		this.applyRuntimeSettings();

		if (options.renderBeforeBind) {
			this.renderCurrentSessionState();
			this.subscribeToAgent();
		}

		await this.bindCurrentSessionExtensions();
		if (session) InteractiveMode.handoverFor(this).markSessionBound(session);

		if (this.session !== session) {
			return;
		}
		if (this.activeTabIdForUi) this.tabUi.delete(this.activeTabIdForUi);

		if (options.renderBeforeBind) {
			this.showRuntimeDiagnostics(this.runtimeHost.takeUnreportedDiagnostics());
		} else {
			this.subscribeToAgent();
		}

		await this.updateAvailableProviderCount();
		this.updateEditorBorderColor();
		this.updateTerminalTitle();
	}

	// -----------------------------------------------------------------------
	// MixCode Home surface
	// -----------------------------------------------------------------------

	private async handleFatalRuntimeError(prefix: string, error: unknown): Promise<never> {
		const message = error instanceof Error ? error.message : String(error);
		this.showError(`${prefix}: ${message}`);
		const extensionHint = this.getCrashExtensionHint(error);
		if (extensionHint) {
			this.chatContainer.addChild(new ThemedText(() => theme.fg("warning", extensionHint), this.outputPad, 0));
		}
		if (this.recordCrash("fatal_error", error)) {
			const instructions = this.crashReportInstructions();
			this.chatContainer.addChild(new ThemedText(() => theme.fg("muted", instructions), this.outputPad, 0));
		}
		stopThemeWatcher();
		this.stop("transcript");
		await flushStdout();
		process.exit(1);
	}

	private getCrashExtensionHint(error: unknown): string | undefined {
		try {
			return formatCrashExtensionHint(
				findExtensionStackMatches(
					error instanceof Error ? error.stack : undefined,
					this.session.resourceLoader.getExtensions().extensions,
				),
			);
		} catch {
			return undefined;
		}
	}

	/** Persist a crash (or lost terminal) so the next start can tell the user. Returns false when nothing was written. */
	private recordCrash(kind: CrashRecord["kind"], error: unknown): boolean {
		try {
			return (
				recordCrash({
					kind,
					error,
					sessionFile: this.session.sessionFile,
					cwd: this.session.sessionManager.getCwd(),
				}) !== undefined
			);
		} catch {
			return false;
		}
	}

	private crashReportInstructions(): string {
		const resume = this.session.sessionFile ? `run \`${APP_NAME} -r\` to resume the session, then` : "start pi and";
		return `To report this crash: ${resume} run /bug. The crash details are attached automatically.`;
	}

	private suggestBugReport(): void {
		if (this.bugReportHintShown) return;
		this.bugReportHintShown = true;
		this.chatContainer.addChild(
			new ThemedText(
				() =>
					theme.fg("muted", `If this looks like a ${APP_NAME} bug, use /bug to send a report to the developers.`),
				this.outputPad,
				0,
			),
		);
		this.ui.requestRender();
	}

	private maybeSuggestBugReport(message: AssistantMessage): void {
		if (message.stopReason !== "error" || isRetryableAssistantError(message)) return;
		if (/\b(?:abort(?:ed)?|cancel(?:l?ed)?)\b/i.test(message.errorMessage ?? "")) return;
		if (this.maybeShowInstallChangeWarning()) return;
		this.suggestBugReport();
	}

	/**
	 * After an error, check whether an update replaced or removed this install while the session ran.
	 * Code loaded on demand then fails with missing modules until restart (#10439). Returns true when
	 * the install changed.
	 */
	private maybeShowInstallChangeWarning(): boolean {
		if (this.installChangeWarningShown) return true;
		const change = detectInstallChange();
		if (!change) return false;
		this.installChangeWarningShown = true;
		const cause =
			change.kind === "updated"
				? `${APP_NAME} was updated to ${change.version} while this session was running (${VERSION})`
				: `The ${APP_NAME} installation this session runs from was removed or replaced`;
		const resumeCommand = formatResumeCommand(this.sessionManager);
		const restart = resumeCommand
			? `Restart with \`${resumeCommand}\` to continue this session.`
			: `Restart ${APP_NAME}.`;
		this.showWarning(`${cause}. Features that load code on demand can fail until restart. ${restart}`);
		return true;
	}

	private renderCurrentSessionState(): void {
		this.loadedResourcesContainer.clear();
		this.chatContainer.clear();
		this.pendingMessagesContainer.clear();
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
		this.pendingTools.clear();
		this.renderInitialMessages();
		const streamingMessage = this.session.agent.state.streamingMessage;
		if (streamingMessage?.role === "assistant") {
			this.startStreamingMessage(streamingMessage);
		}
		this.resyncQueuedMessageMirrors();
		// Clearing a transcript also clears the queue boxes above the composer.
		this.updatePendingMessagesDisplay();
	}

	/**
	 * Extension-registered definition, falling back to the built-in one. The renderer components take
	 * whatever this returns, so they never reach into the tool registry themselves.
	 */
	private getRegisteredToolDefinition(toolName: string) {
		return this.session.extensionRunner.resolveToolRenderers(toolName, () =>
			withBuiltInRenderers(toolName, this.session.getToolDefinition(toolName)),
		);
	}

	private getMarkdownTransformers(): MarkdownTransformer[] {
		return [this.mermaidMarkdownTransformer, ...this.session.extensionRunner.getMarkdownTransformers()];
	}

	/** Markdown of a changelog or release note that runs the Markdown transformers of the `changelog` type. */
	private createChangelogMarkdown(
		markdown: string,
		paddingX: number,
		paddingY: number,
		defaultTextStyle?: DefaultTextStyle,
	): Markdown {
		return new Markdown(markdown, paddingX, paddingY, this.getMarkdownThemeWithSettings(), defaultTextStyle, {
			transform: createMarkdownTransform("changelog", () => false, this.getMarkdownTransformers()),
		});
	}

	/**
	 * Set up keyboard shortcuts registered by extensions.
	 */
	private setupExtensionShortcuts(extensionRunner: ExtensionRunner): void {
		const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
		if (shortcuts.size === 0) return;

		// Create a context for shortcut handlers
		const createContext = (): ExtensionContext => ({
			ui: this.createExtensionUIContext(),
			mode: "tui",
			hasUI: true,
			cwd: this.sessionManager.getCwd(),
			sessionManager: this.sessionManager,
			modelRegistry: extensionRunner.getModelRegistry(),
			model: this.session.model,
			scopedModels: this.session.scopedModels,
			thinkingLevel: this.session.thinkingLevel,
			isIdle: () => this.session.isIdle,
			isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
			signal: this.session.agent.signal,
			abort: () => {
				this.restoreQueuedMessagesToEditor({ abort: true });
			},
			hasPendingMessages: () => this.session.pendingMessageCount > 0,
			shutdown: () => {
				this.shutdownRequested = true;
			},
			getContextUsage: () => this.session.getContextUsage(),
			compact: (options) => {
				void (async () => {
					try {
						const result = await runInTabConsole(this.tabManager?.getActive(), () =>
							this.session.compact(options?.customInstructions),
						);
						options?.onComplete?.(result);
					} catch (error) {
						const err = error instanceof Error ? error : new Error(String(error));
						options?.onError?.(err);
					}
				})();
			},
			getSystemPrompt: () => this.session.systemPrompt,
		});

		// Set up the extension shortcut handler on the default editor
		this.defaultEditor.onExtensionShortcut = (data: string) => {
			for (const [shortcutStr, shortcut] of shortcuts) {
				// Cast to KeyId - extension shortcuts use the same format
				if (matchesKey(data, shortcutStr as KeyId)) {
					// Run handler async, don't block input
					Promise.resolve(shortcut.handler(createContext())).catch((err) => {
						this.showError(`Shortcut handler error: ${err instanceof Error ? err.message : String(err)}`);
					});
					return true;
				}
			}
			return false;
		};
	}

	private setEditorWorkingStatusIndicator(indicator: StatusIndicator | undefined): boolean {
		this.defaultEditor.setWorkingStatusIndicator(undefined);
		if (!isEmbeddedStatus(this.editor)) return false;
		this.editor.setWorkingStatusIndicator(indicator);
		return true;
	}

	private showStatusIndicator(indicator: StatusIndicator): void {
		this.activeStatusIndicator?.dispose();
		if (this.tspHost?.bridge.isActive) indicator.setIndicator({ frames: [] });
		this.activeStatusIndicator = indicator;
		this.activeWorkingIndicatorEmbedded = false;
		this.statusContainer.clear();
		this.setEditorWorkingStatusIndicator(undefined);
		// Home paints no working chrome; the indicator waits for the way back.
		if (this.homeSelection.active) return;
		if (this.setEditorWorkingStatusIndicator(indicator)) {
			this.activeWorkingIndicatorEmbedded = true;
			return;
		}
		this.statusContainer.addChild(indicator);
	}

	private clearStatusIndicator(kind?: StatusIndicator["kind"]): void {
		if (kind && this.activeStatusIndicator?.kind !== kind) {
			return;
		}
		const clearedIndicator = this.activeStatusIndicator;
		const clearedIndicatorWasEmbedded = this.activeWorkingIndicatorEmbedded;
		clearedIndicator?.dispose();
		this.activeStatusIndicator = undefined;
		this.activeWorkingIndicatorEmbedded = false;
		this.statusContainer.clear();
		this.setEditorWorkingStatusIndicator(undefined);
		if (
			clearedIndicator &&
			!clearedIndicatorWasEmbedded &&
			!this.homeSelection.active &&
			this.options.tuiMode === "regular" &&
			this.ui.getClearOnShrink()
		) {
			this.statusContainer.addChild(this.idleStatus);
		}
	}

	private showWorkingStatusIndicator(): void {
		const colorFn = isEmbeddedStatus(this.editor)
			? (text: string) =>
					(this.editor.borderColor ?? theme.getThinkingBorderColor(this.session.thinkingLevel || "off"))(text)
			: undefined;
		this.showStatusIndicator(
			new WorkingStatusIndicator(
				this.ui,
				this.workingMessage ?? this.defaultWorkingMessage,
				this.workingIndicatorOptions,
				colorFn,
			),
		);
	}

	private setWorkingVisible(visible: boolean): void {
		this.workingVisible = visible;
		if (!visible) {
			this.clearStatusIndicator("working");
			this.ui.requestRender();
			return;
		}
		if (this.session.isStreaming && this.activeStatusIndicator?.kind !== "working") {
			this.showWorkingStatusIndicator();
		}
		this.ui.requestRender();
	}

	private setWorkingIndicator(options?: WorkingIndicatorOptions): void {
		this.workingIndicatorOptions = options;
		if (this.activeStatusIndicator?.kind === "working") {
			this.activeStatusIndicator.setIndicator(this.tspHost?.bridge.isActive ? { frames: [] } : options);
		}
		this.ui.requestRender();
	}

	private setHiddenThinkingLabel(label?: string): void {
		// Do nothing when the value is unchanged: callers such as resetExtensionUI fire
		// on every tab switch, and calling through would rebuild every AssistantMessage
		// block's content and wipe its render memo even though nothing changed.
		if (this.hiddenThinkingLabel === label) return;
		this.hiddenThinkingLabel = label;
		for (const child of this.chatContainer.children) {
			if (child instanceof AssistantMessageComponent) {
				child.setHiddenThinkingLabel(this.hiddenThinkingLabel);
			}
		}
		if (this.streamingComponent) {
			this.streamingComponent.setHiddenThinkingLabel(this.hiddenThinkingLabel);
		}
		this.windowedTranscript?.resetMeasurements();
		this.ui.requestRender();
	}
	private setExtensionWidget(
		key: string,
		content: string[] | ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined,
		options?: ExtensionWidgetOptions,
	): void {
		InteractiveMode.extensionUiFor(this).setExtensionWidget(key, content, options);
	}
	private resetExtensionUI(tabId?: string): void {
		InteractiveMode.extensionUiFor(this).resetExtensionUI(tabId);
		this.clearExtensionDialogBlock();
	}

	private addExtensionTerminalInputListener(
		tabId: string | undefined,
		handler: (data: string) => { consume?: boolean; data?: string } | undefined,
	): () => void {
		return InteractiveMode.extensionUiFor(this).addExtensionTerminalInputListener(tabId, handler);
	}
	private rebindExtensionTerminalInputListeners(): void {
		InteractiveMode.extensionUiFor(this).rebindExtensionTerminalInputListeners();
	}
	private clearExtensionTerminalInputListeners(tabId?: string): void {
		InteractiveMode.extensionUiFor(this).clearExtensionTerminalInputListeners(tabId);
	}

	/**
	 * Create the ExtensionUIContext for extensions.
	 */
	private createProjectTrustContext(cwd: string): ProjectTrustContext {
		const ui = this.createExtensionUIContext();
		return {
			cwd,
			mode: "tui",
			hasUI: true,
			ui: {
				select: ui.select,
				confirm: ui.confirm,
				input: ui.input,
				notify: ui.notify,
			},
		};
	}
	private createExtensionUIContext(ownerTabId?: string | (() => string | undefined)): ExtensionUIContext {
		return InteractiveMode.extensionUiFor(this).createExtensionUIContext(ownerTabId);
	}

	private showExtensionSelector(
		title: string,
		options: string[],
		opts?: ExtensionUIDialogOptions,
		tabId?: string,
	): Promise<string | undefined> {
		return InteractiveMode.extensionUiFor(this).showExtensionSelector(title, options, opts, tabId);
	}

	/**
	 * Show a confirmation dialog for extensions.
	 */
	private showExtensionConfirm(
		title: string,
		message: string,
		opts?: ExtensionUIDialogOptions,
		tabId?: string,
	): Promise<boolean> {
		return InteractiveMode.extensionUiFor(this).showExtensionConfirm(title, message, opts, tabId);
	}

	private async promptForMissingSessionCwd(
		error: MissingSessionCwdError,
	): Promise<MissingSessionCwdChoice | undefined> {
		const options = getMissingSessionCwdOptions(error.issue);
		const label = await this.showExtensionSelector(
			formatMissingSessionCwdPrompt(error.issue),
			options.map((option) => option.label),
			undefined,
			this.activeTabIdForUi,
		);
		return options.find((option) => option.label === label)?.value;
	}
	private showExtensionInput(
		title: string,
		placeholder?: string,
		opts?: ExtensionUIDialogOptions,
		tabId?: string,
	): Promise<string | undefined> {
		return InteractiveMode.extensionUiFor(this).showExtensionInput(title, placeholder, opts, tabId);
	}

	/**
	 * Show a multi-line editor for extensions (with Ctrl+G support).
	 */
	private showExtensionEditor(title: string, prefill?: string, tabId?: string): Promise<string | undefined> {
		return InteractiveMode.extensionUiFor(this).showExtensionEditor(title, prefill, tabId);
	}

	/**
	 * Set a custom editor component from an extension.
	 * Pass undefined to restore the default editor.
	 */
	setCustomEditorComponent(factory: EditorFactory | undefined): void {
		InteractiveMode.extensionUiFor(this).setCustomEditorComponent(factory);
	}

	/**
	 * Show a notification for extensions.
	 */
	private showExtensionNotify(message: string, type?: "info" | "warning" | "error"): void {
		InteractiveMode.extensionUiFor(this).showExtensionNotify(message, type);
	}
	private async showExtensionCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			onHandle?: (handle: OverlayHandle) => void;
			blocked?: BlockedStatus;
		},
		tabId?: string,
	): Promise<T> {
		return InteractiveMode.extensionUiFor(this).showExtensionCustom(factory, options, tabId);
	}

	/**
	 * Show an extension error in the UI.
	 */
	private showExtensionError(extensionPath: string, error: string, stack?: string): void {
		const errorMsg = `Extension "${extensionPath}" error: ${error}`;
		const errorText = new ThemedText(() => theme.fg("error", errorMsg), 1, 0);
		this.chatContainer.addChild(errorText);
		if (stack) {
			// Show stack trace in dim color, indented
			const stackLines = stack.split("\n").slice(1); // Skip first line (duplicates error message)
			if (stackLines.length > 0) {
				const renderStack = () => stackLines.map((line) => theme.fg("dim", `  ${line.trim()}`)).join("\n");
				this.chatContainer.addChild(new ThemedText(renderStack, 1, 0));
			}
		}
		this.ui.requestRender();
	}

	// =========================================================================
	// Key Handlers
	// =========================================================================

	private setupKeyHandlers(): void {
		InteractiveMode.bindMixcodeEditorKeyHooks(this);

		// Set up handlers on defaultEditor - they use this.editor for text access
		// so they work correctly regardless of which editor is active
		this.defaultEditor.onEscape = () => {
			if (InteractiveMode.handleMixcodeEscapePrefix(this)) return;
			if (this.session.isBashRunning) {
				this.session.abortBash();
			} else if (this.isBashMode) {
				this.editor.setText("");
				this.isBashMode = false;
				this.updateEditorBorderColor();
			} else if (!this.editor.getText().trim()) {
				// Double-escape with empty editor triggers /tree, /fork, or nothing based on setting
				const action = this.settingsManager.getDoubleEscapeAction();
				if (action !== "none") {
					const now = Date.now();
					if (now - this.lastEscapeTime < 500) {
						if (action === "tree") {
							this.showTreeSelector();
						} else {
							this.showUserMessageSelector();
						}
						this.lastEscapeTime = 0;
					} else {
						this.lastEscapeTime = now;
					}
				}
			}
		};

		// The empty-composer Right toggles the widget side panel; it runs before
		// extension shortcuts, which may bind the same key.
		this.defaultEditor.onWidgetPanelKey = () => this.handleWidgetPanelKey();

		// Register app action handlers
		this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
		this.defaultEditor.onCtrlD = () => this.handleCtrlD();
		this.defaultEditor.onAction("app.quit", () => this.showQuitConfirm());
		this.defaultEditor.onAction("app.palette", () => this.handlePaletteShortcut());
		this.defaultEditor.onAction("app.suspend", () => this.handleCtrlZ());
		this.defaultEditor.onAction("app.thinking.cycle", () => this.cycleThinkingLevel());
		this.defaultEditor.onAction("app.model.cycleForward", () => this.cycleModel("forward"));
		this.defaultEditor.onAction("app.model.cycleBackward", () => this.cycleModel("backward"));

		// Global debug handler on TUI (works regardless of focus)
		this.ui.onDebug = () => this.handleDebugCommand();
		this.defaultEditor.onAction("app.model.select", () => this.showModelSelector());
		this.defaultEditor.onAction("app.tools.expand", () => this.toggleToolOutputExpansion());
		// Tab Jump takes ctrl+t; the thinking-block toggle keeps its own ctrl+t default and is
		// declined here by registration order, so the chord reaches this handler first.
		this.defaultEditor.onAction("app.tab.jump", () => this.handleTabJumpShortcut());
		this.defaultEditor.onAction("app.thinking.toggle", () => this.toggleThinkingBlockVisibility());
		this.defaultEditor.onAction("app.editor.external", () => void this.handleOpenExternalEditor());
		this.defaultEditor.onAction("app.message.copy", () => void this.handleCopyCommand({ preferSelection: true }));
		this.defaultEditor.onAction("app.message.followUp", () => this.handleFollowUp());
		this.defaultEditor.onAction("app.message.dequeue", () => this.handleDequeue());
		this.defaultEditor.onAction("app.session.new", () => this.handleClearCommand());
		this.defaultEditor.onAction("app.tab.next", () => this.handleTabCycle(1));
		this.defaultEditor.onAction("app.tab.previous", () => this.handleTabCycle(-1));
		// Home keys decline (return false) off Home so the composer keeps them.
		this.defaultEditor.onAction("app.home.selectPrevious", () => this.handleHomeSelect(-1));
		this.defaultEditor.onAction("app.home.selectNext", () => this.handleHomeSelect(1));
		this.defaultEditor.onAction("app.home.attach", () => this.handleHomeAttach());
		this.defaultEditor.onAction("app.home.send", (data) => this.handleHomeSend(data));
		this.defaultEditor.onAction("app.home.returnHome", () => this.handleHomeReturn());
		this.defaultEditor.onAction("app.home.toggleNonIdle", () => this.handleHomeToggleNonIdle());
		this.defaultEditor.shouldBlockEditorInput = () => isAgentsSurfaceActive(this.homeSelection);
		this.defaultEditor.onAction("app.tab.new", () => void this.handleNewTab());
		this.defaultEditor.onAction("app.tab.close", () => void this.handleCloseTab());
		this.defaultEditor.onAction("app.session.tree", () => this.showTreeSelector());
		this.defaultEditor.onAction("app.session.fork", () => this.showUserMessageSelector());
		this.defaultEditor.onAction("app.session.resume", () => this.showSessionSelector());

		this.defaultEditor.onChange = (text: string) => {
			const wasBashMode = this.isBashMode;
			this.isBashMode = text.trimStart().startsWith("!");
			if (wasBashMode !== this.isBashMode) {
				this.updateEditorBorderColor();
			}
		};

		// Handle clipboard paste (triggered on Ctrl+V). Copied files use their original paths,
		// images are attached via temporary files, and plain text is the final fallback.
		this.defaultEditor.onPasteImage = () => {
			if (
				this.defaultEditor.tspImages &&
				(process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT)
			) {
				this.notifyToast("info", "Use Tern’s Paste command to paste from your local clipboard over SSH.");
				return;
			}
			const draft = this.editor === this.defaultEditor ? this.defaultEditor.tspImages : undefined;
			if (draft)
				void draft
					.pasteClipboard(
						() => this.handleClipboardPaste(),
						() => !this.ui.hasCapturingOverlay() && !this.tspHost?.bridge.hasActiveNativeOverlay,
					)
					.finally(() => this.ui.requestRender());
			else void this.handleClipboardPaste();
		};

		// The app-chrome shortcuts above live on the editor, which a focused extension dialog
		// replaces; this listener keeps them answering while such a dialog is up.
		this.registerExtensionDialogShortcutListener();
	}

	private async handleRightClickPaste(): Promise<void> {
		if (
			isAgentsSurfaceActive(this.homeSelection) &&
			!this.ui.hasOverlay() &&
			this.activeSelectorToken === undefined
		) {
			return;
		}
		const target = this.renderer.getFocusedComponent();
		const handleInput = target?.handleInput;
		if (!target || !handleInput) return;
		try {
			const text = await readClipboardText();
			if (!text || this.renderer.getFocusedComponent() !== target) return;
			handleInput.call(target, `\x1b[200~${text}\x1b[201~`);
			this.ui.requestRender();
		} catch {
			// Silently ignore clipboard errors (may not have permission, etc.)
		}
	}

	private async handleClipboardPaste(): Promise<void> {
		const draft = this.editor === this.defaultEditor && !this.isBashMode ? this.defaultEditor.tspImages : undefined;
		const stale = () =>
			draft &&
			(this.editor !== this.defaultEditor ||
				draft !== this.defaultEditor.tspImages ||
				this.ui.hasCapturingOverlay());
		try {
			const filePaths = await readClipboardFilePaths();
			if (stale()) return;
			if (filePaths) {
				if (filePaths.some((filePath) => /\p{Cc}/u.test(filePath))) {
					throw new Error("Clipboard file path contains control characters");
				}
				if (draft?.pastePaths(filePaths.join("\n"))) {
					this.ui.requestRender();
					return;
				}
				const paths = this.isBashMode ? filePaths.map(quoteIfNeeded).join(" ") : filePaths.join("\n");
				const cursor = hasCursor(this.editor) ? this.editor.getCursor() : undefined;
				const currentLine = cursor ? (this.editor.getText().split("\n")[cursor.line] ?? "") : "";
				const characterBeforeCursor = cursor && cursor.col > 0 ? currentLine[cursor.col - 1] : "";
				const characterAfterCursor = cursor ? currentLine[cursor.col] : "";
				const leadingSpace = characterBeforeCursor && !/\s/.test(characterBeforeCursor) ? " " : "";
				const trailingSpace = characterAfterCursor && !/\s/.test(characterAfterCursor) ? " " : "";
				this.editor.insertTextAtCursor?.(`${leadingSpace}${paths}${trailingSpace}`);
				this.ui.requestRender();
				return;
			}

			const image = await readClipboardImage();
			if (stale()) return;
			if (image && draft) {
				if (!draft.insert([image])) this.showWarning("Image attachments exceed the draft limit.");
				this.ui.requestRender();
				return;
			}
			if (image) {
				const tmpDir = os.tmpdir();
				const ext = extensionForImageMimeType(image.mimeType) ?? "png";
				const fileName = `pi-clipboard-${crypto.randomUUID()}.${ext}`;
				const filePath = path.join(tmpDir, fileName);
				fs.writeFileSync(filePath, Buffer.from(image.bytes));

				this.editor.insertTextAtCursor?.(filePath);
				this.ui.requestRender();
				return;
			}

			const text = await readClipboardText();
			if (stale()) return;
			if (text) {
				if (!draft?.pastePaths(text)) this.editor.insertTextAtCursor?.(text);
				this.ui.requestRender();
			}
		} catch (error) {
			this.showError(`Failed to paste from clipboard: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private handleStartupSubmit(text: string): void {
		this.editor.setText(text);
		this.showStatus("Startup is still in progress");
	}

	private setupEditorSubmitHandler(): void {
		this.defaultEditor.onSubmit = async (text: string) => {
			text = text.trim();
			if (!text) return;

			const draft = this.editor === this.defaultEditor ? this.defaultEditor.tspImages : undefined;
			if (draft?.hasImages(text) && (text.startsWith("!") || text.startsWith("/") || this.session.isCompacting)) {
				this.setEditorText(text);
				this.showWarning("Send images as a regular prompt outside compaction.");
				return;
			}
			const images = draft?.take(text);
			const resolved = await InteractiveMode.resolveMixcodeSubmitTarget(this, text);
			if (!resolved) return;
			const { submitTab, submitSession } = resolved;

			// Fork commands own their parsing and explicit behavior overrides. Declining input must
			// stay synchronous: yielding here lets a focus change reroute the submitted message.
			const forkCommand = InteractiveMode.commandsFor(this).dispatch(text);
			if (forkCommand !== false) {
				await forkCommand;
				return;
			}

			// Handle commands
			if (text === "/settings") {
				this.showSettingsSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/model" || text.startsWith("/model ")) {
				const searchTerm = text.startsWith("/model ") ? text.slice(7).trim() : undefined;
				this.editor.setText("");
				await this.handleModelCommand(searchTerm);
				return;
			}
			if (text === "/export" || text.startsWith("/export ")) {
				await this.handleExportCommand(text);
				this.editor.setText("");
				return;
			}
			if (text === "/import" || text.startsWith("/import ")) {
				await this.handleImportCommand(text);
				this.editor.setText("");
				return;
			}
			if (text === "/share") {
				await this.handleShareCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/bug" || text.startsWith("/bug ")) {
				const hint = text.slice("/bug".length).trim();
				this.editor.setText("");
				await this.handleBugCommand(hint ? hint : undefined);
				return;
			}
			if (text === "/copy") {
				await this.handleCopyCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/name" || text.startsWith("/name ")) {
				this.handleNameCommand(text);
				this.editor.setText("");
				return;
			}
			if (text === "/session") {
				this.handleSessionCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/changelog") {
				this.handleChangelogCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/hotkeys") {
				this.handleHotkeysCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/fork") {
				// Explicit fork override: the selector opens a sibling tab and preserves its source draft.
				this.showUserMessageSelector({ composerHoldsCommand: true });
				this.editor.setText("");
				return;
			}
			if (text === "/tree") {
				this.showTreeSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/trust") {
				this.showTrustSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/login" || text.startsWith("/login ")) {
				const providerRef = text.startsWith("/login ") ? text.slice(7).trim() : undefined;
				this.editor.setText("");
				await this.handleLoginCommand(providerRef);
				return;
			}
			if (text === "/logout") {
				this.showOAuthSelector("logout");
				this.editor.setText("");
				return;
			}
			if (text === "/new") {
				this.editor.setText("");
				await this.handleClearCommand();
				return;
			}
			if (text === "/compact" || text.startsWith("/compact ")) {
				const args = text.startsWith("/compact ") ? text.slice(9).trim() : "";
				this.editor.setText("");
				await this.handleCompactCommand(args);
				return;
			}
			if (text === "/reload") {
				this.editor.setText("");
				await this.handleReloadCommand();
				return;
			}
			if (text === "/debug") {
				this.handleDebugCommand();
				this.editor.setText("");
				return;
			}
			if (text === "/arminsayshi") {
				this.handleArminSaysHi();
				this.editor.setText("");
				return;
			}
			if (RADIUS_INTRO_ENABLED && text === "/radius") {
				this.playRadius();
				this.editor.setText("");
				return;
			}
			if (text === "/dementedelves") {
				this.handleDementedDelves();
				this.editor.setText("");
				return;
			}
			if (text === "/resume") {
				// Explicit fork override: the selector resumes into a tab, keeping the current session.
				this.showSessionSelector();
				this.editor.setText("");
				return;
			}
			if (text === "/quit") {
				this.editor.setText("");
				await this.shutdown();
				return;
			}

			// Handle bash command (! for normal, !! for excluded from context)
			if (text.startsWith("!")) {
				const isExcluded = text.startsWith("!!");
				const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
				if (command) {
					if (this.session.isBashRunning) {
						this.showWarning(bashAlreadyRunningWarning());
						this.editor.setText(text);
						return;
					}
					this.recordPromptHistory(text, submitTab);
					await runInTabConsole(submitTab, () => this.handleBashCommand(command, isExcluded));
					this.isBashMode = false;
					this.updateEditorBorderColor();
					return;
				}
			}

			const ownsComposer = !submitTab || (!this.homeSelection.active && this.activeTabIdForUi === submitTab.id);

			// Queue input during compaction (extension commands execute immediately)
			if (submitSession.isCompacting) {
				if (this.isExtensionCommandFor(submitSession, text)) {
					this.recordPromptHistory(text, submitTab);
					if (ownsComposer && this.editor.getText().trim() === text) this.setEditorText("");
					await runInTabConsole(submitTab, () => submitSession.prompt(text));
				} else {
					this.queueCompactionMessage(text, "steer", submitTab);
				}
				return;
			}

			// A steer stays on the submitting session even if its editor is no longer mounted.
			if (submitSession.isStreaming) {
				this.recordPromptHistory(text, submitTab);
				if (ownsComposer && this.editor.getText().trim() === text) this.setEditorText("");
				try {
					await runInTabConsole(submitTab, () =>
						submitSession.prompt(text, { streamingBehavior: "steer", ...(images ? { images } : {}) }),
					);
				} catch (error) {
					this.restoreFailedPrompt(text, submitTab, submitSession, error, images);
				}
				if (!submitTab || (!this.homeSelection.active && this.activeTabIdForUi === submitTab.id)) {
					this.updatePendingMessagesDisplay();
				}
				this.ui.requestRender();
				return;
			}

			if (ownsComposer) this.flushPendingBashComponents();
			this.recordPromptHistory(text, submitTab);

			// Send now; the shared queue below serves only a session without tabs.
			if (submitTab || images) {
				runInTabConsole(submitTab, () =>
					images ? submitSession.prompt(text, { images }) : submitSession.prompt(text),
				).then(
					() => this.ui.requestRender(),
					(error: unknown) => this.restoreFailedPrompt(text, submitTab, submitSession, error, images),
				);
				return;
			}

			if (this.onInputCallback) {
				this.onInputCallback(text);
			} else {
				this.pendingUserInputs.push(text);
			}
		};
	}

	private subscribeToAgent(): void {
		this.unsubscribe = this.session.subscribe(async (event) => {
			await this.handleEvent(event);
		});
	}

	private async handleEvent(event: AgentSessionEvent): Promise<void> {
		if (!this.isInitialized) {
			await this.init();
		}

		this.footer.invalidate();
		this.programStatus.handleEvent(event);
		// The first user message is written immediately after message_end listeners return. Report even if
		// the provider stalls before starting its reply. The reporter resolves the current focus at send time.
		if (this.programResume && event.type === "message_end" && event.message.role === "user") {
			queueMicrotask(() => this.programResume?.reportIfNone());
		}
		if (event.type === "message_start" || event.type === "agent_settled") this.programResume?.reportIfNone();

		switch (event.type) {
			case "agent_start":
				this.pendingTools.clear();
				InteractiveMode.turnFor(this).onAgentStart();
				break;

			case "turn_start":
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(true);
				}
				if (this.workingVisible) {
					if (this.activeStatusIndicator?.kind !== "working") {
						this.showWorkingStatusIndicator();
					}
				} else {
					this.clearStatusIndicator();
				}
				this.ui.requestRender();
				break;

			case "queue_update":
				this.syncQueuedMessageMirrors(event.steering, event.followUp);
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
				break;

			case "entry_appended":
				if (this.entriesRenderedByBoundaryCompaction.delete(event.entry.id)) break;
				if (event.entry.type === "custom") {
					InteractiveMode.turnFor(this).onCustomEntryRendered(this.addCustomEntryToChat(event.entry));
					this.ui.requestRender();
				} else if (event.entry.type === "usage") {
					// Every usage entry changes the footer's totals; only cache warming has a transcript notice.
					if (event.entry.kind === "cache_warm") this.addCacheWarmingUsage(event.entry);
					this.ui.requestRender();
				} else if (event.entry.type === "custom_message" && event.entry.display) {
					InteractiveMode.turnFor(this).onCustomMessageStarting(event.entry.display);
					this.addMessageToChat(
						createCustomMessage(
							event.entry.customType,
							event.entry.content,
							event.entry.display,
							event.entry.details,
							event.entry.timestamp,
						),
					);
					this.ui.requestRender();
				} else if (event.entry.type === "compaction") {
					const entries = this.sessionManager.buildContextEntries();
					if (entries[0]?.id !== event.entry.id) break;
					this.chatContainer.clear();
					const branch = this.sessionManager.getBranch();
					const compactionIndex = branch.findIndex((entry) => entry.id === event.entry.id);
					const entriesAfterCompaction = new Set(branch.slice(compactionIndex + 1).map((entry) => entry.id));
					const retainedEntries = entries.slice(1);
					this.renderSessionEntries(retainedEntries.filter((entry) => !entriesAfterCompaction.has(entry.id)));
					this.addMessageToChat(
						createCompactionSummaryMessage(event.entry.summary, event.entry.tokensBefore, event.entry.timestamp),
					);
					if (event.entry.usage) {
						this.addCompactionCostNotice({
							type: "compaction_cost",
							kind: "compaction",
							usage: event.entry.usage,
						});
					}
					this.renderSessionEntries(retainedEntries.filter((entry) => entriesAfterCompaction.has(entry.id)));
					for (const entryId of entriesAfterCompaction) this.entriesRenderedByBoundaryCompaction.add(entryId);
					this.footer.invalidate();
					this.ui.requestRender();
				}
				break;

			case "session_info_changed":
				this.updateTerminalTitle();
				this.footer.invalidate();
				this.ui.requestRender();
				break;

			case "thinking_level_changed":
				this.footer.invalidate();
				this.updateEditorBorderColor();
				break;

			case "message_start":
				if (event.message.role === "custom") {
					if (event.message.display) InteractiveMode.turnFor(this).onCustomMessageStarting(true);
					this.addMessageToChat(event.message);
					this.ui.requestRender();
				} else if (event.message.role === "user") {
					this.addMessageToChat(event.message);
					// A sent message ends the user's reading: jump to the end and follow again, so the
					// message and the reply below it stay visible instead of arriving off screen.
					this.viewportTui()?.scrollToBottom();
					this.updatePendingMessagesDisplay();
					this.ui.requestRender();
				} else if (event.message.role === "assistant") {
					InteractiveMode.turnFor(this).onAssistantOutput(event.message);
					this.startStreamingMessage(event.message);
					this.ui.requestRender();
				}
				break;

			case "message_update":
				if (this.streamingComponent && event.message.role === "assistant") {
					this.streamingMessage = event.message;
					if (!this.tspHost?.bridge.isActive) {
						this.streamingComponent.updateContent(this.streamingMessage, true);
					}
					InteractiveMode.turnFor(this).onAssistantOutput(this.streamingMessage);

					for (const content of this.streamingMessage.content) {
						if (content.type === "toolCall") {
							if (!this.pendingTools.has(content.id)) {
								const component = new ToolExecutionComponent(
									content.name,
									content.id,
									content.arguments,
									{
										showImages: this.settingsManager.getShowImages(),
										imageWidthCells: this.settingsManager.getImageWidthCells(),
										outputPad: this.outputPad,
									},
									this.getRegisteredToolDefinition(content.name),
									this.ui,
									this.sessionManager.getCwd(),
								);
								component.setExpanded(this.toolOutputExpanded);
								this.chatContainer.addChild(component);
								this.pendingTools.set(content.id, component);
							} else {
								const component = this.pendingTools.get(content.id);
								if (component) {
									component.updateArgs(content.arguments);
								}
							}
						}
					}
					this.ui.requestRender();
				}
				break;

			case "message_end":
				if (event.message.role === "user") break;
				if (this.streamingComponent && event.message.role === "assistant") {
					this.streamingMessage = event.message;
					let errorMessage: string | undefined;
					if (this.streamingMessage.stopReason === "aborted") {
						const retryAttempt = this.session.retryAttempt;
						errorMessage =
							retryAttempt > 0
								? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
								: "Operation aborted";
						this.streamingMessage.errorMessage = errorMessage;
					}
					this.streamingComponent.updateContent(this.streamingMessage, false);
					this.maybeShowResponseModelNotice(this.streamingMessage);

					if (InteractiveMode.turnFor(this).onAssistantMessageFinalized(this.streamingMessage)) {
						if (!errorMessage) {
							errorMessage = this.streamingMessage.errorMessage || "Error";
						}
						for (const [, component] of this.pendingTools.entries()) {
							component.updateResult({
								content: [{ type: "text", text: errorMessage }],
								isError: true,
							});
						}
						this.pendingTools.clear();
						this.maybeSuggestBugReport(this.streamingMessage);
					} else {
						// Args are now complete - trigger diff computation for edit tools
						for (const [, component] of this.pendingTools.entries()) {
							component.setArgsComplete();
						}
						this.maybeShowThinkingDropNotice(this.streamingMessage);
						this.maybeShowCacheMissNotice(this.streamingMessage);
					}
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
					this.footer.invalidate();
				}
				this.ui.requestRender();
				break;

			case "bash_execution_update":
				// The bash execution callback handles TUI output rendering.
				break;

			case "tool_execution_start": {
				// Nested calls (from codemode scripts) are shown inside their parent's row.
				if (event.parentToolCallId) break;
				InteractiveMode.turnFor(this).onToolExecutionStart();
				let component = this.pendingTools.get(event.toolCallId);
				if (!component) {
					component = new ToolExecutionComponent(
						event.toolName,
						event.toolCallId,
						event.args,
						{
							showImages: this.settingsManager.getShowImages(),
							imageWidthCells: this.settingsManager.getImageWidthCells(),
							outputPad: this.outputPad,
						},
						this.getRegisteredToolDefinition(event.toolName),
						this.ui,
						this.sessionManager.getCwd(),
					);
					component.setExpanded(this.toolOutputExpanded);
					this.chatContainer.addChild(component);
					this.pendingTools.set(event.toolCallId, component);
				}
				component.markExecutionStarted();
				this.ui.requestRender();
				break;
			}

			case "tool_execution_update": {
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					component.updateResult({ ...event.partialResult, isError: false }, true);
					this.ui.requestRender();
				}
				break;
			}

			case "tool_execution_end": {
				if (event.isError) this.maybeShowInstallChangeWarning();
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					component.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });
					this.pendingTools.delete(event.toolCallId);
					this.ui.requestRender();
				}
				break;
			}

			case "agent_end":
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(false);
				}
				InteractiveMode.turnFor(this).onAgentEnd();
				this.clearStatusIndicator("working");
				if (this.streamingComponent) {
					this.chatContainer.removeChild(this.streamingComponent);
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
				}
				this.pendingTools.clear();

				this.ui.requestRender();
				break;

			case "agent_settled":
				// The session records deferred user bash results at settle.
				this.flushPendingBashComponents();
				this.ui.requestRender();
				await InteractiveMode.turnFor(this).onAgentSettled();
				break;

			case "compaction_start": {
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(true);
				}
				// Keep editor active; submissions are queued during compaction.
				this.endInterruptArm();
				this.showCompactionStatusIndicator(event.reason);
				this.ui.requestRender();
				break;
			}

			case "compaction_end": {
				// This handler is bound to the focused session, so its end must not release a claim that
				// another tab made.
				InteractiveMode.releaseCompactionClaim(this, this.session);
				this.compactionModelRefs.delete(this.session);
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(false);
				}
				this.clearSummaryStatusIndicator("compaction");
				if (event.aborted) {
					if (event.reason === "manual") {
						this.showError("Compaction cancelled");
					} else {
						this.showStatus("Auto-compaction cancelled");
					}
				} else if (event.result) {
					const entries = this.sessionManager.buildContextEntries();
					if (entries[0]?.type !== "compaction") {
						throw new Error("Completed compaction is missing from the session context");
					}
					this.chatContainer.clear();
					// The latest compaction is prepended for model context; append it below at its chronological position.
					this.renderSessionEntries(entries.slice(1));
					this.addMessageToChat(
						createCompactionSummaryMessage(
							event.result.summary,
							event.result.tokensBefore,
							new Date().toISOString(),
						),
					);
					if (event.result.usage) {
						this.addCompactionCostNotice({
							type: "compaction_cost",
							kind: "compaction",
							usage: event.result.usage,
						});
					}
					this.footer.invalidate();
				} else if (event.errorMessage) {
					InteractiveMode.turnFor(this).onCompactionFailure();
					if (event.reason === "manual") {
						this.showError(event.errorMessage);
					} else {
						this.chatContainer.addChild(new Spacer(1));
						const errorMessage = event.errorMessage;
						this.chatContainer.addChild(new ThemedText(() => theme.fg("error", errorMessage), 1, 0));
					}
				}
				InteractiveMode.turnFor(this).onCompactionOutcomeRendered(event.willRetry);
				this.ui.requestRender();
				break;
			}

			case "auto_retry_start": {
				this.endInterruptArm();
				this.showStatusIndicator(
					new RetryStatusIndicator(this.ui, event.attempt, event.maxAttempts, event.delayMs),
				);
				this.ui.requestRender();
				break;
			}

			case "auto_retry_end": {
				this.clearStatusIndicator("retry");
				InteractiveMode.turnFor(this).onAutoRetryEnd(event.success);
				// Show error only on final failure (success shows normal response)
				if (!event.success) {
					this.showError(`Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`);
				}
				this.ui.requestRender();
				break;
			}

			case "summarization_retry_scheduled": {
				this.showError(event.errorMessage);
				this.showStatusIndicator(
					new RetryStatusIndicator(this.ui, event.attempt, event.maxAttempts, event.delayMs),
				);
				this.ui.requestRender();
				break;
			}

			case "summarization_retry_attempt_start": {
				this.clearStatusIndicator("retry");
				if (event.source === "branchSummary") {
					this.showStatusIndicator(new BranchSummaryStatusIndicator(this.ui));
				} else {
					this.showCompactionStatusIndicator(event.reason);
				}
				this.ui.requestRender();
				break;
			}

			case "summarization_retry_finished": {
				this.clearStatusIndicator("retry");
				this.ui.requestRender();
				break;
			}
		}
	}

	/** Extract text content from a user message */
	private getUserMessageText(message: Message): string {
		if (message.role !== "user") return "";
		const textBlocks =
			typeof message.content === "string"
				? [{ type: "text", text: message.content }]
				: message.content.filter((c: { type: string }) => c.type === "text");
		return textBlocks.map((c) => (c as { text: string }).text).join("");
	}

	/** Show a managed-tool status update in the chat. */
	private showManagedToolStatus(status: ToolStatus): void {
		if (!this.managedToolStatusStarted) {
			this.chatContainer.addChild(new Spacer(1));
			this.managedToolStatusStarted = true;
		}
		const message = status.type === "warning" ? `Warning: ${status.message}` : status.message;
		const color = status.type === "warning" ? "warning" : "dim";
		this.chatContainer.addChild(new ThemedText(() => theme.fg(color, message), 1, 0));
		this.lastStatusSpacer = undefined;
		this.lastStatusText = undefined;
		this.ui.requestRender();
	}

	/**
	 * Show a status message in the chat.
	 *
	 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
	 * we update the previous status line instead of appending new ones to avoid log spam.
	 */
	private showStatus(message: string): void {
		const children = this.chatContainer.children;
		const last = children.length > 0 ? children[children.length - 1] : undefined;
		const secondLast = children.length > 1 ? children[children.length - 2] : undefined;

		if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
			this.lastStatusText.setText(theme.fg("dim", message));
			this.ui.requestRender();
			return;
		}

		const spacer = new Spacer(1);
		this.lastStatusMessage = message;
		const text = new ThemedText(() => theme.fg("dim", this.lastStatusMessage), 1, 0);
		this.chatContainer.addChild(spacer);
		this.chatContainer.addChild(text);
		this.lastStatusSpacer = spacer;
		this.lastStatusText = text;
		this.ui.requestRender();
	}

	/**
	 * Add the entry's rendered component to the transcript, reporting whether
	 * anything rendered: without a renderer, or with nothing to show, the entry has
	 * no component and reports false.
	 */
	private addCustomEntryToChat(entry: Extract<SessionEntry, { type: "custom" }>): boolean {
		const renderer = this.session.extensionRunner.getEntryRenderer(entry.customType);
		if (!renderer) {
			return false;
		}
		const component = new CustomEntryComponent(entry, renderer, this.outputPad);
		component.setExpanded(this.toolOutputExpanded);
		if (!component.hasContent()) {
			return false;
		}

		if (this.streamingComponent) {
			const streamingIndex = this.chatContainer.children.indexOf(this.streamingComponent);
			if (streamingIndex >= 0) {
				this.chatContainer.children.splice(streamingIndex, 0, component);
				return true;
			}
		}

		this.chatContainer.addChild(component);
		return true;
	}

	private addMessageToChat(message: AgentMessage, options?: { messageId?: string; timestamp?: string }): void {
		switch (message.role) {
			case "bashExecution": {
				const component = new BashExecutionComponent(
					message.command,
					this.ui,
					message.excludeFromContext,
					this.outputPad,
				);
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(
					message.exitCode,
					message.cancelled,
					message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
					message.fullOutputPath,
					message.fullOutputError,
				);
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				break;
			}
			case "custom": {
				if (message.display) {
					const renderer = this.session.extensionRunner.getMessageRenderer(message.customType);
					const component = new CustomMessageComponent(
						message,
						renderer,
						this.getMarkdownThemeWithSettings(),
						this.outputPad,
						this.getMarkdownTransformers(),
						options?.messageId,
						options?.timestamp,
					);
					component.setExpanded(this.toolOutputExpanded);
					this.chatContainer.addChild(component);
				}
				break;
			}
			case "compactionSummary": {
				this.chatContainer.addChild(new Spacer(1));
				const component = new CompactionSummaryMessageComponent(
					message,
					this.getMarkdownThemeWithSettings(),
					this.outputPad,
					this.getMarkdownTransformers(),
					options?.messageId,
					options?.timestamp,
				);
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				break;
			}
			case "branchSummary": {
				this.chatContainer.addChild(new Spacer(1));
				const component = new BranchSummaryMessageComponent(
					message,
					this.getMarkdownThemeWithSettings(),
					this.outputPad,
					this.getMarkdownTransformers(),
					options?.messageId,
					options?.timestamp,
				);
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				break;
			}
			case "system":
				break;
			case "user": {
				const textContent = this.getUserMessageText(message);
				if (textContent) {
					if (this.chatContainer.children.length > 0) {
						this.chatContainer.addChild(new Spacer(1));
					}
					const skillBlock = parseSkillBlock(textContent);
					if (skillBlock) {
						// Render skill block (collapsible)
						const component = new SkillInvocationMessageComponent(
							skillBlock,
							this.getMarkdownThemeWithSettings(),
							this.outputPad,
							this.getMarkdownTransformers(),
							options?.messageId,
							options?.timestamp,
						);
						component.setExpanded(this.toolOutputExpanded);
						this.chatContainer.addChild(component);
						// Render user message separately if present
						if (skillBlock.userMessage) {
							this.chatContainer.addChild(new Spacer(1));
							this.addUserMessage(skillBlock.userMessage, message.timestamp, options);
						}
					} else {
						this.addUserMessage(textContent, message.timestamp, options);
					}
				}
				break;
			}
			case "assistant": {
				const assistantComponent = new AssistantMessageComponent(
					message,
					this.hideThinkingBlock,
					this.getMarkdownThemeWithSettings(),
					this.hiddenThinkingLabel,
					this.outputPad,
					this.getMarkdownTransformers(),
					options?.messageId,
					options?.timestamp,
					this.mixcodeSettings.ui.boxedHiddenThinking,
				);
				this.chatContainer.addChild(assistantComponent);
				break;
			}
			case "toolResult": {
				// Tool results are rendered inline with tool calls, handled separately
				break;
			}
			default: {
				const _exhaustive: never = message;
			}
		}
	}

	private renderSessionItems(
		items: readonly RenderSessionItem[],
		messageMeta?: Map<AgentMessage, { id: string; timestamp: string }>,
		options: { updateFooter?: boolean; requestRender?: boolean } = {},
	): void {
		this.pendingTools.clear();
		const renderedPendingTools = new Map<string, ToolExecutionComponent>();
		// Cache misses are not persisted, unlike successful cache-warming usage.
		// Re-derive them and inject them after the assistant messages that paid for them.
		const cacheMisses = this.settingsManager.getNotices().cacheMisses
			? collectCacheMisses(this.sessionManager.getEntries(), this.session.modelRuntime)
			: new Map<AssistantMessage, CacheMiss>();

		if (options.updateFooter) {
			this.footer.invalidate();
			this.updateEditorBorderColor();
		}

		for (const item of items) {
			if (isCustomSessionEntry(item)) {
				this.addCustomEntryToChat(item);
				continue;
			}
			if (isUsageSessionEntry(item)) {
				this.addCacheWarmingUsage(item);
				continue;
			}
			if (isCompactionCostNotice(item)) {
				this.addCompactionCostNotice(item);
				continue;
			}

			const message = item;
			// Assistant messages need special handling for tool calls
			if (message.role === "assistant") {
				const meta = messageMeta?.get(message);
				this.addMessageToChat(message, {
					messageId: meta?.id,
					timestamp: meta?.timestamp,
				});
				// Render tool call components
				for (const content of message.content) {
					if (content.type === "toolCall") {
						const component = new ToolExecutionComponent(
							content.name,
							content.id,
							content.arguments,
							{
								showImages: this.settingsManager.getShowImages(),
								imageWidthCells: this.settingsManager.getImageWidthCells(),
								outputPad: this.outputPad,
							},
							this.getRegisteredToolDefinition(content.name),
							this.ui,
							this.sessionManager.getCwd(),
						);
						component.setExpanded(this.toolOutputExpanded);
						this.chatContainer.addChild(component);

						if (message.stopReason === "aborted" || message.stopReason === "error") {
							let errorMessage: string;
							if (message.stopReason === "aborted") {
								const retryAttempt = this.session.retryAttempt;
								errorMessage =
									retryAttempt > 0
										? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
										: "Operation aborted";
							} else {
								errorMessage = message.errorMessage || "Error";
							}
							component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
						} else {
							renderedPendingTools.set(content.id, component);
						}
					}
				}
				this.maybeShowResponseModelNotice(message);
				if (message.stopReason !== "aborted" && message.stopReason !== "error") {
					const miss = cacheMisses.get(message);
					if (miss) this.addCacheMissNotice(miss);
				}
			} else if (message.role === "toolResult") {
				// Match tool results to pending tool components
				const component = renderedPendingTools.get(message.toolCallId);
				if (component) {
					component.updateResult(message);
					renderedPendingTools.delete(message.toolCallId);
				}
			} else {
				// All other messages use standard rendering
				const meta = messageMeta?.get(message);
				this.addMessageToChat(message, {
					messageId: meta?.id,
					timestamp: meta?.timestamp,
				});
			}
		}

		for (const [toolCallId, component] of renderedPendingTools) {
			this.pendingTools.set(toolCallId, component);
		}
		if (options.requestRender !== false) {
			this.ui.requestRender();
		}
	}

	/**
	 * Render session entries to chat. Used for initial load and rebuild after compaction.
	 * @param entries Compaction-aware session entries to render
	 * @param options.updateFooter Update footer state
	 */
	private renderSessionEntries(
		entries: SessionEntry[],
		options: {
			updateFooter?: boolean;
			populateHistory?: boolean;
			deferHistory?: boolean;
			preserveDeferredHistory?: boolean;
			requestRender?: boolean;
		} = {},
	): void {
		// Selection coordinates point into the transcript being replaced (#9311).
		if (this.renderer instanceof TuiAltScreen) this.renderer.resetTextSelection();
		let visibleEntries = entries;
		if (options.deferHistory && (TuiLayouts.isViewportTUI(this.renderer) || this.tspHost?.bridge.isActive)) {
			visibleEntries = this.deferredHistory.beginRender(entries, this.chatContainer);
		} else if (!options.preserveDeferredHistory) {
			this.deferredHistory.clear();
		}
		const messageMeta = new Map<AgentMessage, { id: string; timestamp: string }>();
		const items = visibleEntries.flatMap((entry): RenderSessionItem[] => {
			if (entry.type === "custom" || (entry.type === "usage" && entry.kind === "cache_warm")) {
				return [entry];
			}
			const messages = sessionEntryToContextMessages(entry);
			for (const msg of messages) {
				messageMeta.set(msg, { id: entry.id, timestamp: entry.timestamp });
			}
			if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage && messages.length > 0) {
				return [...messages, { type: "compaction_cost", kind: entry.type, usage: entry.usage }];
			}
			return messages;
		});
		this.renderSessionItems(items, messageMeta, options);
	}

	private addCacheWarmingUsage(entry: UsageEntry): void {
		if (!this.settingsManager.getNotices().cacheWarming) return;
		// Back-to-back warms collapse into one line with the cumulative cost.
		const previous = this.cacheWarmingNotice;
		if (previous && this.chatContainer.children.at(-1) === previous.component && previous.note === entry.note) {
			previous.total.cost += entry.usage.cost.total;
			previous.component.invalidate();
			return;
		}
		const total = { cost: entry.usage.cost.total };
		const component = new ThemedText(() => theme.fg("dim", formatCacheWarmingUsage(total.cost, entry.note)), 1, 0);
		this.cacheWarmingNotice = { component, total, note: entry.note };
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(component);
	}

	/**
	 * Render billing usage for a compaction or branch summary. The notice is derived
	 * from persisted summary usage and is not stored as a separate session entry.
	 */
	private addCompactionCostNotice(notice: CompactionCostNotice): void {
		if (!this.settingsManager.getNotices().compactionCosts) return;

		const { usage } = notice;
		const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		const cost = usage.cost.total >= 0.01 ? ` (~$${usage.cost.total.toFixed(2)})` : "";
		const label = notice.kind === "compaction" ? "Compaction" : "Branch summary";
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(
			new ThemedText(() => theme.fg("warning", `${label}: ${formatTokens(tokens)} tokens billed${cost}`), 1, 0),
		);
	}

	private maybeShowThinkingDropNotice(message: AssistantMessage): void {
		if (!this.settingsManager.getNotices().reasoningDrops) return;

		const dropped = getDroppedReasoning(message);
		if (!dropped) return;

		// Providers report a withheld block again on every later request that replays it, so only
		// a count above the previous response's means new losses. message_end reaches the UI before
		// the current message is persisted, so the branch's last assistant message is the previous response.
		const branch = this.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry.type === "message" && entry.message.role === "assistant") {
				const previous = getDroppedReasoning(entry.message);
				if (previous?.diagnostic === dropped.diagnostic && dropped.count <= previous.count) return;
				break;
			}
		}

		const { provider, noun: nouns } = dropped.diagnostic;
		const noun = nouns[dropped.count === 1 ? 0 : 1];
		const reasons = dropped.reasons.length > 0 ? `: ${dropped.reasons.join(", ")}` : "";
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(
			new ThemedText(
				() => theme.fg("warning", `${provider} dropped ${dropped.count} ${noun}${reasons} (details in session)`),
				1,
				0,
			),
		);
	}

	/**
	 * Show a transcript notice when a completed assistant message paid for a
	 * significant cache miss. Only states observable facts: the miss itself,
	 * a model switch, or an idle gap past the cache TTL.
	 */
	private maybeShowCacheMissNotice(message: AssistantMessage): void {
		if (!this.settingsManager.getNotices().cacheMisses) return;

		// Entries don't contain `message` yet: message_end fires before persistence.
		const miss = detectCacheMiss(this.sessionManager.getEntries(), message, this.session.modelRuntime);
		if (miss) this.addCacheMissNotice(miss);
	}

	private addCacheMissNotice(miss: CacheMiss): void {
		if (miss.missedTokens < 20_000 && miss.missedCost < 0.1) return;

		const cost = miss.missedCost >= 0.01 ? ` (~$${miss.missedCost.toFixed(2)})` : "";
		const reBilled = `${formatTokens(miss.missedTokens)} tokens re-billed${cost}`;
		let label = "Cache miss";
		if (miss.modelChanged) {
			label = "Cache miss after model switch";
		} else if (miss.idleMs >= CACHE_TTL_MS) {
			label = `Cache miss after ${Math.round(miss.idleMs / 60_000)}m idle`;
		}
		const text = `${label}: ${reBilled}`;
		this.addTranscriptNotice(text);
	}

	renderInitialMessages(): void {
		this.clearCompactionHistoryNotice();
		const entries = this.sessionManager.buildContextEntries();
		this.renderSessionEntries(chronologicalTranscriptEntries(entries, this.sessionManager.getBranch()), {
			updateFooter: true,
			deferHistory: true,
		});
		this.syncEditorHistory();
		this.renderProjectTrustWarningIfNeeded();
		this.showCompactionHistoryNotice();
	}

	private renderProjectTrustWarningIfNeeded(): void {
		if (this.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(this.sessionManager.getCwd())) {
			return;
		}

		if (this.chatContainer.children.length > 0) {
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(
			new ThemedText(
				() =>
					theme.fg(
						"warning",
						`This project is not trusted. Project ${CONFIG_DIR_NAME} resources and packages are ignored. Use /trust to save a trust decision, then restart pi.`,
					),
				1,
				0,
			),
		);
	}

	async getUserInput(): Promise<string> {
		const queuedInput = this.pendingUserInputs.shift();
		if (queuedInput !== undefined) {
			return queuedInput;
		}

		return new Promise((resolve) => {
			this.onInputCallback = (text: string) => {
				this.onInputCallback = undefined;
				resolve(text);
			};
		});
	}

	private rebuildChatFromMessages(): void {
		this.chatContainer.clear();
		this.renderSessionEntries(this.sessionManager.buildContextEntries(), { deferHistory: true });
	}

	// =========================================================================
	// Key handlers
	// =========================================================================

	private handleCtrlC(): void {
		const now = Date.now();
		if (now - this.lastSigintTime < 500) {
			void this.shutdown();
		} else {
			this.stashEditorInput();
			this.clearEditor();
			// Clearing the composer also disarms a pending double-escape.
			this.lastEscapeTime = 0;
			this.lastSigintTime = now;
		}
	}

	private handleCtrlD(): void {
		// Only called when editor is empty (enforced by CustomEditor)
		void this.shutdown();
	}

	/**
	 * Gracefully shutdown the agent.
	 * Stops the TUI before emitting shutdown events so extension UI cleanup cannot
	 * repaint the final frame while the process is exiting.
	 */
	private isShuttingDown = false;
	private terminalLost = false;
	private layoutFlush?: AbortController;

	private async shutdown(options?: { fromSignal?: boolean }): Promise<void> {
		if (this.isShuttingDown) return;
		this.isShuttingDown = true;
		this.layoutFlush = new AbortController();
		// Extension disposal can settle a turn or finish a pending handover. Freeze the last report on exit.
		const programResume = this.programResume;
		this.programResume = undefined;
		// Keep signal handlers registered until terminal cleanup has completed.
		// `signal-exit` checks the listener list during the same SIGTERM/SIGHUP
		// dispatch and re-sends the signal if only its own listeners remain.

		if (options?.fromSignal) {
			// Signal-triggered shutdown (SIGTERM/SIGHUP, SIGBREAK on Windows). Emit extension cleanup
			// (session_shutdown) BEFORE touching the terminal. Extension teardown
			// such as removing sockets does not write to the tty, so it must not be
			// skipped if a later terminal-restore write fails on a dead or stalled
			// terminal. If the terminal is gone, handleTerminalLost stops waiting
			// for layout metadata so session cleanup gets the remaining time.
			this.persistExitLayout();
			this.sharedLayoutErrorShown.clear();
			await this.tabs.dispose(this.runtimeHost, this.layoutFlush.signal);
			this.themeController.disableAutoSync();
			await this.ui.terminal.drainInput(1000);
			this.stop();
			await flushStdout();
			killTrackedDetachedChildren();
			process.exit(0);
		}

		// Interactive quit (Ctrl+D, Ctrl+C, /quit, extension shutdown()). Stop the
		// TUI before emitting shutdown events so extension UI cleanup cannot repaint
		// the final frame while the process is exiting.
		// Drain any in-flight Kitty key release events before stopping.
		// This prevents escape sequences from leaking to the parent shell over slow SSH.
		this.themeController.disableAutoSync();
		await this.ui.terminal.drainInput(1000);
		// The user ended pi, so the terminal must not bring it back. Signal shutdowns above keep the command.
		programResume?.clear();

		// Record the tab the user left on. Focus changes do not write the layout, so
		// the exit path is what keeps the restored focus current.
		this.persistExitLayout();
		this.stop();
		this.sharedLayoutErrorShown.clear();
		await this.tabs.dispose(this.runtimeHost, this.layoutFlush.signal);

		await flushStdout();
		// dispose() only starts killing a running `!` command, which on Windows loses the race with
		// exit. After the last await, so it also catches a shell spawned after the abort.
		killTrackedDetachedChildren();
		process.exit(0);
	}

	/**
	 * Shut down after the terminal went away (see DEAD_TERMINAL_ERROR_CODES). No output can be shown
	 * and no input can arrive anymore, so running on would leave a headless process nobody can reach.
	 * Unix usually sends SIGHUP as well, which starts the signal shutdown; Windows sends no signal when
	 * the console host exits, so this is its only shutdown path (#12317).
	 *
	 * Like the signal shutdown, it settles the session and emits session_shutdown so the aborted turn is
	 * saved and extensions can stop their work, but it writes nothing to the terminal. The error is
	 * recorded instead, so the next start can say why pi disappeared; stderr is the same dead terminal.
	 * A shutdown that is already running (SIGHUP) finishes on its own and records nothing. Either way
	 * the process exits with 129 (128 + SIGHUP) after at most TERMINAL_LOST_EXIT_TIMEOUT_MS.
	 */
	private handleTerminalLost(error: Error): void {
		if (this.terminalLost) return;
		this.terminalLost = true;
		const exit = () => {
			// dispose() only starts killing a running `!` command (see shutdown()).
			killTrackedDetachedChildren();
			process.exit(129);
		};
		setTimeout(exit, TERMINAL_LOST_EXIT_TIMEOUT_MS);
		this.layoutFlush?.abort();
		if (this.isShuttingDown) return;
		this.isShuttingDown = true;
		this.recordCrash("terminal_lost", error);
		killTrackedDetachedChildren();
		try {
			this.persistExitLayout();
		} catch {}
		this.sharedLayoutErrorShown.clear();
		this.ctlHost?.dispose();
		void this.tabs.dispose(this.runtimeHost, AbortSignal.abort()).finally(exit);
	}

	/**
	 * Last-resort handler for uncaught exceptions. The TUI puts stdin into raw
	 * mode and hides the cursor; without this handler, an uncaught throw from
	 * anywhere (e.g. an extension's async `ChildProcess.on("exit")` callback)
	 * tears down the process while leaving the terminal in raw mode with no
	 * cursor, requiring `stty sane && reset` to recover.
	 *
	 * Unlike handleTerminalLost, the terminal is still alive here, so we
	 * call ui.stop() to restore cooked mode, the cursor, and disable bracketed
	 * paste / Kitty / modifyOtherKeys sequences.
	 *
	 * Terminal errors never get here: they are emitted on the std streams,
	 * whose error handler takes them. An uncaught EPIPE or EIO comes from
	 * something else, such as a write to the stdin of an exited child process,
	 * and is a real crash (#12317).
	 */
	private uncaughtCrash(error: Error): never {
		if (this.isShuttingDown) {
			process.exit(1);
		}
		this.isShuttingDown = true;
		try {
			this.unregisterSignalHandlers();
		} catch {}
		try {
			killTrackedDetachedChildren();
		} catch {}
		try {
			this.ui.stop();
		} catch {}
		// Straight to the real stderr: the console bridge would route this into a TUI
		// that stop() has just torn down, so the report would never be rendered.
		process.stderr.write(`${APP_NAME} exiting due to uncaughtException:\n`);
		process.stderr.write(`${format(error)}\n`);
		const extensionHint = this.getCrashExtensionHint(error);
		if (extensionHint) process.stderr.write(`\n${extensionHint}\n`);
		if (this.recordCrash("uncaught_exception", error)) {
			process.stderr.write(`\n${this.crashReportInstructions()}\n`);
		}
		process.exit(1);
	}

	/**
	 * Check if shutdown was requested and perform shutdown if so.
	 */
	private async checkShutdownRequested(): Promise<void> {
		if (!this.shutdownRequested) return;
		await this.shutdown();
	}

	private registerSignalHandlers(): void {
		this.unregisterSignalHandlers();

		const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];
		// Without a listener, a console Ctrl+Break ends the process without running any JavaScript,
		// leaving the alternate screen, mouse reporting and keyboard modes on (#12133). Raw mode does
		// not block it, and a console child calling GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT) on a
		// process that is not a group leader sends it to every process in the console.
		if (process.platform === "win32") signals.push("SIGBREAK");

		for (const signal of signals) {
			const handler = () => {
				// SIGHUP no longer hard-exits: graceful shutdown emits session_shutdown
				// first, then attempts terminal restore. A genuinely dead terminal
				// surfaces as EIO, which the stream error handler turns into a bounded
				// wait for this shutdown (see #4144, #5080).
				killTrackedDetachedChildren();
				void this.shutdown({ fromSignal: true });
			};
			process.prependListener(signal, handler);
			this.signalCleanupHandlers.push(() => process.off(signal, handler));
		}

		const terminalErrorHandler = (error: Error) => {
			if (!isDeadTerminalError(error)) throw error;
			this.handleTerminalLost(error);
		};
		// stdin needs the handler too: once the terminal is gone, reads and setRawMode
		// fail with EIO (orphaned background process group) or ENOTTY (revoked tty).
		// Node emits these as stream errors, which are uncaught without a listener.
		for (const stream of [process.stdin, process.stdout, process.stderr]) {
			stream.on("error", terminalErrorHandler);
			this.signalCleanupHandlers.push(() => stream.off("error", terminalErrorHandler));
		}

		// Restore the terminal before the process dies on any uncaught throw.
		// Without this, an unhandled exception from extension code (or anywhere
		// in pi) leaves the terminal in raw mode with no cursor.
		const uncaughtExceptionHandler = (error: Error) => this.uncaughtCrash(error);
		process.prependListener("uncaughtException", uncaughtExceptionHandler);
		this.signalCleanupHandlers.push(() => process.off("uncaughtException", uncaughtExceptionHandler));
	}

	private unregisterSignalHandlers(): void {
		for (const cleanup of this.signalCleanupHandlers) {
			cleanup();
		}
		this.signalCleanupHandlers = [];
	}

	private handleCtrlZ(): void {
		if (process.platform === "win32") {
			this.showStatus("Suspend to background is not supported on Windows");
			return;
		}
		if (this.tspHost?.handleCtrlZ()) return;

		// Keep the event loop alive while suspended. Without this, stopping the TUI
		// can leave Node with no ref'ed handles, causing the process to exit on fg
		// before the SIGCONT handler gets a chance to restore the terminal.
		const suspendKeepAlive = setInterval(() => {}, 2 ** 30);

		// Ignore SIGINT while suspended so Ctrl+C in the terminal does not
		// kill the backgrounded process. The handler is removed on resume.
		const ignoreSigint = () => {};
		process.on("SIGINT", ignoreSigint);

		// Set up handler to restore TUI when resumed
		process.once("SIGCONT", () => {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			this.ui.start();
			this.programResume?.reportAgain();
			this.ui.requestRender(true);
		});

		try {
			// Stop the TUI (restore terminal to normal mode)
			this.ui.stop();

			// Send SIGTSTP to process group (pid=0 means all processes in group)
			process.kill(0, "SIGTSTP");
		} catch (error) {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			throw error;
		}
	}

	private async handleFollowUp(): Promise<void> {
		try {
			await this.queueFollowUpFromEditor();
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private handleDequeue(): void {
		// Home's composer is ephemeral and addresses the roster's selection, so an entry popped out of
		// another tab's queue would be discarded with it on the next `tab`.
		if (this.homeSelection.active) return;
		const steerCount = this.followUpState.pendingSteer.length;
		const followUpCount = this.followUpState.pendingFollowUps.length;
		if (steerCount > 0 && followUpCount > 0) {
			// Both queues wait on one choice; arm a short window for s/f.
			this.queueEditArmDeadline = Date.now() + QUEUE_EDIT_ARM_WINDOW_MS;
			this.queueEditArmMessage = queueEditArmMessage();
			this.notifyToast("info", this.queueEditArmMessage);
			if (this.queueEditArmTimer) clearTimeout(this.queueEditArmTimer);
			this.queueEditArmTimer = setTimeout(() => this.endQueueEditArm(), QUEUE_EDIT_ARM_WINDOW_MS);
			return;
		}
		if (steerCount > 0) {
			this.popQueuedIntoEditor("steering");
			return;
		}
		if (followUpCount > 0) {
			this.popQueuedIntoEditor("followUp");
			return;
		}
		this.showStatus("No queued messages to restore");
	}

	private updateEditorBorderColor(): void {
		if (this.applyMixcodeEditorBorderColor()) return;
		if (this.vimTabState().active) {
			// Vim mode is a modal transcript surface; frame the locked editor distinctly.
			this.editor.borderColor = (str: string) => theme.fg("borderAccent", str);
		} else if (this.isBashMode) {
			this.editor.borderColor = theme.getBashModeBorderColor();
		} else {
			const level = this.session.thinkingLevel || "off";
			this.editor.borderColor = theme.getThinkingBorderColor(level);
		}
		this.activeStatusIndicator?.invalidate();
		this.ui.requestRender();
	}

	private cycleThinkingLevel(): void {
		if (InteractiveMode.homeFor(this).tryCycleLaunchThinkingLevel()) return;
		const newLevel = this.session.cycleThinkingLevel();
		if (newLevel === undefined) {
			this.showStatus("Current model does not support thinking");
		} else {
			this.footer.invalidate();
			this.updateEditorBorderColor();
			this.showStatus(`Thinking level: ${newLevel}`);
		}
	}

	private async cycleModel(direction: "forward" | "backward"): Promise<void> {
		try {
			const result = await this.session.cycleModel(direction);
			if (result === undefined) {
				const msg = this.session.scopedModels.length > 0 ? "Only one model in scope" : "Only one model available";
				this.showStatus(msg);
			} else {
				this.dropContextLimitOverride();
				this.footer.invalidate();
				this.updateEditorBorderColor();
				const thinkingStr =
					result.model.reasoning && result.thinkingLevel !== "off" ? ` (thinking: ${result.thinkingLevel})` : "";
				this.showStatus(`Switched to ${result.model.name || result.model.id}${thinkingStr}`);
				void this.maybeWarnAboutAnthropicSubscriptionAuth(result.model);
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private toggleToolOutputExpansion(): void {
		this.setToolsExpanded(!this.toolOutputExpanded);
	}

	private setToolsExpanded(expanded: boolean): void {
		if (expanded === this.toolOutputExpanded) return;

		this.toolOutputExpanded = expanded;
		const activeHeader = this.customHeader ?? this.builtInHeader;
		if (isExpandable(activeHeader)) {
			activeHeader.setExpanded(expanded);
		}
		for (const container of [this.loadedResourcesContainer, this.chatContainer, this.pendingMessagesContainer]) {
			for (const child of container.children) {
				if (isExpandable(child)) {
					child.setExpanded(expanded);
				}
			}
		}
		this.windowedTranscript?.resetMeasurements();
		this.showStatus(`Tool output: ${expanded ? "expanded" : "collapsed"}`);
	}

	/** Update rendered assistant messages without rebuilding live tool components. */
	private updateThinkingBlockVisibility(): void {
		for (const child of this.chatContainer.children) {
			if (child instanceof AssistantMessageComponent) {
				child.setHideThinkingBlock(this.hideThinkingBlock);
			}
		}
		this.windowedTranscript?.resetMeasurements();
		this.ui.requestRender();
	}

	private toggleThinkingBlockVisibility(): void {
		this.hideThinkingBlock = !this.hideThinkingBlock;
		this.settingsManager.setHideThinkingBlock(this.hideThinkingBlock);
		this.updateThinkingBlockVisibility();
		this.showStatus(`Thinking blocks: ${this.hideThinkingBlock ? "hidden" : "visible"}`);
	}

	/**
	 * Hand the composer's draft to the configured external editor and take its
	 * result back. A failure reports its status and leaves the draft untouched.
	 */
	private async handleOpenExternalEditor(
		content = this.editor.getExpandedText?.() ?? this.editor.getText(),
	): Promise<boolean> {
		const editorCmd = this.settingsManager.getExternalEditorCommand();
		const result = await this.runExternalEditor(editorCmd, content);
		if (result.status !== "complete") {
			this.showStatus(result.message);
			return false;
		}
		this.editor.setText(result.content);
		return true;
	}

	// =========================================================================
	// UI helpers
	// =========================================================================

	clearEditor(): void {
		this.editor.setText("");
		this.ui.requestRender();
	}

	showError(errorMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new ThemedText(() => theme.fg("error", `Error: ${errorMessage}`), this.outputPad, 0));
		this.ui.requestRender();
	}

	showWarning(warningMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new ThemedText(() => theme.fg("warning", `Warning: ${warningMessage}`), 1, 0));
		this.ui.requestRender();
	}

	showNewVersionNotification(release: LatestPiRelease): void {
		const updateInstruction = () =>
			theme.fg("muted", `New version ${release.version} is available. Run `) +
			theme.fg("accent", `${APP_NAME} update`);
		const changelogUrl = "https://pi.dev/changelog";
		const changelogLine = () => {
			const changelogLink = getCapabilities().hyperlinks
				? hyperlink(theme.fg("accent", changelogUrl), changelogUrl)
				: theme.fg("accent", changelogUrl);
			return theme.fg("muted", "Changelog: ") + changelogLink;
		};
		const note = release.note?.trim();

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.chatContainer.addChild(
			new ThemedText(() => `${theme.bold(theme.fg("warning", "Update Available"))}\n${updateInstruction()}`, 1, 0),
		);
		if (note) {
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(
				this.createChangelogMarkdown(note, 1, 0, { color: (text) => theme.fg("muted", text) }),
			);
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(new ThemedText(changelogLine, 1, 0));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.ui.requestRender();
	}

	showPackageUpdateNotification(packages: string[]): void {
		const updateInstruction = () =>
			theme.fg("muted", "Package updates are available. Run ") +
			theme.fg("accent", `${APP_NAME} update --extensions`);
		const packageLines = packages.map((pkg) => `- ${pkg}`).join("\n");

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.chatContainer.addChild(
			new ThemedText(
				() =>
					`${theme.bold(theme.fg("warning", "Package Updates Available"))}\n${updateInstruction()}\n${theme.fg("muted", "Packages:")}\n${packageLines}`,
				1,
				0,
			),
		);
		this.chatContainer.addChild(new DynamicBorder((text) => theme.fg("warning", text)));
		this.ui.requestRender();
	}

	/**
	 * Clear all queued messages and return their contents.
	 * Clears both session queue and compaction queue.
	 */
	private clearAllQueues(): { steering: string[]; followUp: string[] } {
		const { steering, followUp } = this.session.clearQueue();
		const compactionSteering = this.compactionQueuedMessages
			.filter((msg) => msg.mode === "steer")
			.map((msg) => msg.text);
		const compactionFollowUp = this.compactionQueuedMessages
			.filter((msg) => msg.mode === "followUp")
			.map((msg) => msg.text);
		this.compactionQueuedMessages.length = 0;
		return {
			steering: [...steering, ...compactionSteering],
			followUp: [...followUp, ...compactionFollowUp],
		};
	}

	private updatePendingMessagesDisplay(): void {
		this.pendingMessagesContainer.clear();
		for (const component of this.pendingBashComponents.get(this.pendingBashKey()) ?? []) {
			this.pendingMessagesContainer.addChild(component);
		}
		const steerCount = this.followUpState.pendingSteer.length;
		const followUpCount = this.followUpState.pendingFollowUps.length;
		if (steerCount === 0 && followUpCount === 0 && this.compactionQueuedMessages.length === 0) {
			return;
		}
		this.pendingMessagesContainer.addChild(new Spacer(1));
		this.pendingMessagesContainer.addChild(
			new QueuePreviewComponent(
				(): QueuePreviewData => ({
					// Parked (compaction) texts lead; SDK-mirrored steering texts trail.
					steer: this.followUpState.pendingSteer,
					followUpRounds: this.followUpState.followUpQueue,
					sdkFollowUps: this.followUpState.pendingFollowUps.slice(this.followUpState.followUpQueue.length),
					followUpsPaused: this.followUpState.followUpsPaused,
					compacting: this.session.isCompacting,
				}),
				(): QueuePreviewHints => ({
					dequeue: this.getAppKeyDisplay("app.message.dequeue"),
					sendNow: this.getAppKeyDisplay("app.interrupt"),
				}),
			),
		);
	}

	private restoreQueuedMessagesToEditor(options?: { abort?: boolean; currentText?: string }): number {
		// Aborting stops the run on purpose; queued follow-up rounds wait for an
		// explicit /follow-up instead of firing into the stopped session.
		if (options?.abort) pauseFollowUps(this.followUpState);
		const { steering, followUp } = this.clearAllQueues();
		const allQueued = [...steering, ...followUp];
		if (allQueued.length === 0) {
			this.updatePendingMessagesDisplay();
			if (options?.abort) {
				void this.session.abort();
			}
			return 0;
		}
		const queuedText = allQueued.join("\n\n");
		const currentText = options?.currentText ?? this.editor.getExpandedText?.() ?? this.editor.getText();
		const combinedText = [queuedText, currentText].filter((t) => t.trim()).join("\n\n");
		this.editor.setText(combinedText);
		this.updatePendingMessagesDisplay();
		if (options?.abort) {
			void this.session.abort();
		}
		return allQueued.length;
	}

	/** Park input on its tab until compaction finishes, updating that tab's queue preview. */
	private queueCompactionMessage(text: string, mode: "steer" | "followUp", tab?: AgentTab): void {
		const queue = tab ? this.compactionQueueFor(tab.id) : this.compactionQueuedMessages;
		queue.push({ text, mode });
		if (mode === "steer") {
			// Parked texts lead the SDK-mirrored tail.
			const state = tab ? this.followUpStateFor(tab.id) : this.followUpState;
			state.pendingSteer.splice(state.pendingSteer.length - state.queuedSteerCount, 0, text);
		}
		this.recordPromptHistory(text, tab ?? this.tabManager?.activeTab());
		const ownsComposer = !tab || (!this.homeSelection.active && this.activeTabIdForUi === tab.id);
		if (ownsComposer) {
			if (!tab || this.editor.getText().trim() === text.trim()) this.editor.setText("");
			this.updatePendingMessagesDisplay();
			this.showStatus("Queued message for after compaction");
		}
	}

	private isExtensionCommand(text: string): boolean {
		return this.isExtensionCommandFor(this.session, text);
	}

	/**
	 * Flush the parked compaction messages of one tab into that tab's session.
	 *
	 * A parked message belongs to the tab that queued it, and that tab's compaction can end
	 * while another tab holds focus, so `options.tabId` names the owner: it decides the queue,
	 * the session, the extension table and the preview. Only the tab on screen repaints its
	 * preview; a background tab's copy is rebuilt from the live queues when it is shown again.
	 */
	private async flushCompactionQueue(options?: { willRetry?: boolean; tabId?: string }): Promise<void> {
		const ownerTabId = options?.tabId;
		// Flushing can outlive a tab switch, so the owner and the array this call started with are
		// resolved once, before the first await. Without `tabId` the owner is the focused tab, read
		// from `this`, which is the shape a harness driving this one method on a hand-built `this`
		// uses.
		const ownerTab = ownerTabId === undefined ? this.tabManager?.getActive() : this.tabManager?.get(ownerTabId);
		const ownerSession = ownerTabId === undefined ? this.session : (ownerTab?.runtime?.session ?? this.session);
		const ownerState = ownerTabId === undefined ? this.followUpState : this.followUpStateFor(ownerTabId);
		const parkedQueue =
			ownerTabId === undefined ? this.compactionQueuedMessages : this.compactionQueueFor(ownerTabId);
		const repaintPreview = () =>
			ownerTabId === undefined
				? this.updatePendingMessagesDisplay()
				: this.updatePendingMessagesDisplayFor(ownerTabId);
		const ownsCommand = (text: string) =>
			ownerTabId === undefined ? this.isExtensionCommand(text) : this.isExtensionCommandFor(ownerSession, text);
		// A failure behind another tab reports which tab is holding the messages.
		const ownerLabel =
			ownerTabId !== undefined && ownerTab && ownerTab.id !== this.activeTabIdForUi ? `${ownerTab.title}: ` : "";
		if (parkedQueue.length === 0) {
			if (!options?.willRetry && ownerTab) {
				queueMicrotask(() => this.tabExtensionLoader?.drainIfIdle(ownerTab.id));
			}
			return;
		}

		const queuedMessages = parkedQueue.splice(0, parkedQueue.length);
		// Steer texts parked during compaction leave the preview with the flush;
		// restoreQueue puts them back if the flush fails.
		const parkedSteer = queuedMessages.filter((message) => message.mode === "steer").map((message) => message.text);
		const remainingSteer = [...ownerState.pendingSteer];
		for (const text of parkedSteer) {
			const index = remainingSteer.indexOf(text);
			if (index !== -1) remainingSteer.splice(index, 1);
		}
		ownerState.pendingSteer = remainingSteer;
		repaintPreview();

		const restoreQueue = (error: unknown) => {
			ownerSession.clearQueue();
			parkedQueue.push(...queuedMessages);
			ownerState.pendingSteer = [...parkedSteer, ...ownerState.pendingSteer];
			repaintPreview();
			this.showError(
				`${ownerLabel}Failed to send queued message${queuedMessages.length > 1 ? "s" : ""}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		};

		try {
			if (options?.willRetry) {
				// When retry is pending, queue messages for the retry turn
				for (const message of queuedMessages) {
					if (ownsCommand(message.text)) {
						await runInTabConsole(ownerTab, () => ownerSession.prompt(message.text));
					} else if (message.mode === "followUp") {
						await runInTabConsole(ownerTab, () => ownerSession.followUp(message.text));
					} else {
						await runInTabConsole(ownerTab, () => ownerSession.steer(message.text));
					}
				}
				repaintPreview();
				return;
			}

			// Find first non-extension-command message to use as prompt
			const firstPromptIndex = queuedMessages.findIndex((message) => !ownsCommand(message.text));
			if (firstPromptIndex === -1) {
				// All extension commands - execute them all
				for (const message of queuedMessages) {
					await runInTabConsole(ownerTab, () => ownerSession.prompt(message.text));
				}
				return;
			}

			// Execute any extension commands before the first prompt
			const preCommands = queuedMessages.slice(0, firstPromptIndex);
			const firstPrompt = queuedMessages[firstPromptIndex];
			const rest = queuedMessages.slice(firstPromptIndex + 1);

			for (const message of preCommands) {
				await runInTabConsole(ownerTab, () => ownerSession.prompt(message.text));
			}

			// Start a prompt when idle, or queue it into a run still finishing compaction.
			const promptPromise = runInTabConsole(ownerTab, () =>
				ownerSession.prompt(firstPrompt.text, { streamingBehavior: firstPrompt.mode }),
			).catch((error) => {
				restoreQueue(error);
			});

			// Queue remaining messages
			for (const message of rest) {
				if (ownsCommand(message.text)) {
					await runInTabConsole(ownerTab, () => ownerSession.prompt(message.text));
				} else if (message.mode === "followUp") {
					await runInTabConsole(ownerTab, () => ownerSession.followUp(message.text));
				} else {
					await runInTabConsole(ownerTab, () => ownerSession.steer(message.text));
				}
			}
			repaintPreview();
			void promptPromise;
		} catch (error) {
			restoreQueue(error);
		}
		if (!options?.willRetry && ownerTab) {
			queueMicrotask(() => this.tabExtensionLoader?.drainIfIdle(ownerTab.id));
		}
	}

	/**
	 * Move the mounted tab's parked bash components into its transcript. Another tab's component
	 * belongs to that tab's transcript: it moves when its own tab submits, not into whichever tab is
	 * in front now.
	 */
	private flushPendingBashComponents(): void {
		const key = this.pendingBashKey();
		const parked = this.pendingBashComponents.get(key);
		if (!parked) return;
		this.pendingBashComponents.delete(key);
		for (const component of parked) {
			this.pendingMessagesContainer.removeChild(component);
			this.chatContainer.addChild(component);
		}
	}

	// =========================================================================
	// Selectors
	// =========================================================================

	private disposeActiveSelector(): void {
		const dispose = this.activeSelectorDispose;
		this.activeSelectorToken = undefined;
		this.activeSelectorDispose = undefined;
		dispose?.();
	}

	/**
	 * Shows a selector component in place of the editor.
	 * @param create Factory that receives a `done` callback and returns the component and focus target
	 */
	private showSelector(
		create: (done: () => void) => { component: Component; focus: Component; dispose?: () => void },
	): void {
		const token = {};
		let dispose: (() => void) | undefined;
		const done = () => {
			dispose?.();
			if (this.activeSelectorToken !== token) return;
			this.activeSelectorToken = undefined;
			this.activeSelectorDispose = undefined;
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			if (isAgentsSurfaceActive(this.homeSelection)) {
				this.chatEditorSlot.clear();
			}
			this.ui.setFocus(this.editor);
		};
		const created = create(done);
		dispose = created.dispose;
		this.disposeActiveSelector();
		this.activeSelectorToken = token;
		this.activeSelectorDispose = dispose;
		this.editorContainer.clear();
		this.editorContainer.addChild(created.component);
		if (isAgentsSurfaceActive(this.homeSelection) && !this.chatEditorSlot.children.includes(this.editorContainer)) {
			this.chatEditorSlot.addChild(this.editorContainer);
		}
		this.ui.setFocus(created.focus);
		this.ui.requestRender();
	}

	private showSettingsSelector(): void {
		this.showSettingsPanelOverlay((done) => {
			let selector: SettingsSelectorComponent | undefined;
			const defaultProvider = this.settingsManager.getDefaultProvider();
			const defaultModelId = this.settingsManager.getDefaultModel();
			const defaultModel = defaultProvider && defaultModelId ? `${defaultProvider}/${defaultModelId}` : "not set";
			selector = new SettingsSelectorComponent(
				{
					autoCompact: this.session.autoCompactionEnabled,
					defaultModel,
					currentModel: this.session.model,
					availableDefaultModels: this.session.modelRuntime.getAvailableSnapshot(),
					showImages: this.settingsManager.getShowImages(),
					imageWidthCells: this.settingsManager.getImageWidthCells(),
					autoResizeImages: this.settingsManager.getImageAutoResize(),
					blockImages: this.settingsManager.getBlockImages(),
					enableSkillCommands: this.settingsManager.getEnableSkillCommands(),
					steeringMode: this.session.steeringMode,
					followUpMode: this.session.followUpMode,
					transport: this.settingsManager.getTransport(),
					sessionShareDestination: this.settingsManager.getSessionShareDestination(),
					httpIdleTimeoutMs: this.settingsManager.getHttpIdleTimeoutMs(),
					cacheWarmingMode: this.settingsManager.getCacheWarmingMode(),
					thinkingLevel: this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
					availableThinkingLevels: [...THINKING_LEVEL_OPTIONS],
					modelThinkingLevels: this.settingsManager.getAllModelThinkingLevels(),
					currentTheme: this.themeController.getThemeSelection() || SYSTEM_THEME_NAME,
					terminalTheme: this.themeController.getTerminalTheme(),
					availableThemes: getAvailableThemes(),
					hideThinkingBlock: this.hideThinkingBlock,
					mermaidRenderingMode: this.settingsManager.getMermaidRenderingMode(),
					collapseChangelog: this.settingsManager.getCollapseChangelog(),
					doubleEscapeAction: this.settingsManager.getDoubleEscapeAction(),
					treeFilterMode: this.settingsManager.getTreeFilterMode(),
					showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
					defaultProjectTrust: this.settingsManager.getDefaultProjectTrust(),
					editorPaddingX: this.settingsManager.getEditorPaddingX(),
					outputPad: this.settingsManager.getOutputPad(),
					autocompleteMaxVisible: this.settingsManager.getAutocompleteMaxVisible(),
					quietStartup: this.settingsManager.getQuietStartup(),
					clearOnShrink: this.settingsManager.getClearOnShrink(),
					showTerminalProgress: this.settingsManager.getShowTerminalProgress(),
					tuiMode: this.ui.mode,
					fullscreenExitOutput: this.settingsManager.getFullscreenExitOutput(),
					fullscreenScrollbar: this.settingsManager.getFullscreenScrollbar(),
					fullscreenCopyOnSelect: this.settingsManager.getFullscreenCopyOnSelect(),
					fullscreenWheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
					warnings: this.settingsManager.getWarnings(),
					notices: this.settingsManager.getNotices(),
					inlineWidgets: this.mixcodeSettings.ui.inlineWidgets,
					boxedHiddenThinking: this.mixcodeSettings.ui.boxedHiddenThinking,
					iconMode: this.mixcodeSettings.ui.icons.mode,
					showResponseModelNotices: this.mixcodeSettings.ui.showResponseModelNotices,
					homeAnimation: this.mixcodeSettings.ui.homeAnimation,
				},
				{
					onAutoCompactChange: (enabled) => {
						this.session.setAutoCompactionEnabled(enabled);
						this.footer.setAutoCompactEnabled(enabled);
					},
					onShowImagesChange: (enabled) => {
						this.settingsManager.setShowImages(enabled);
						for (const child of this.chatContainer.children) {
							if (child instanceof ToolExecutionComponent) {
								child.setShowImages(enabled);
							}
						}
						this.windowedTranscript?.resetMeasurements();
					},
					onImageWidthCellsChange: (width) => {
						this.settingsManager.setImageWidthCells(width);
						for (const child of this.chatContainer.children) {
							if (child instanceof ToolExecutionComponent) {
								child.setImageWidthCells(width);
							}
						}
						this.windowedTranscript?.resetMeasurements();
					},
					onAutoResizeImagesChange: (enabled) => {
						this.settingsManager.setImageAutoResize(enabled);
					},
					onBlockImagesChange: (blocked) => {
						this.settingsManager.setBlockImages(blocked);
					},
					onEnableSkillCommandsChange: (enabled) => {
						this.settingsManager.setEnableSkillCommands(enabled);
						this.setupAutocompleteProvider();
					},
					onSteeringModeChange: (mode) => {
						this.session.setSteeringMode(mode);
					},
					onFollowUpModeChange: (mode) => {
						this.session.setFollowUpMode(mode);
					},
					onTransportChange: (transport) => {
						this.settingsManager.setTransport(transport);
						this.session.agent.transport = transport;
					},
					onSessionShareDestinationChange: (destination) => {
						this.settingsManager.setSessionShareDestination(destination);
					},
					onHttpIdleTimeoutMsChange: (timeoutMs) => {
						this.settingsManager.setHttpIdleTimeoutMs(timeoutMs);
						configureHttpDispatcher(timeoutMs);
						this.showStatus(`HTTP idle timeout: ${formatHttpIdleTimeoutMs(timeoutMs)}`);
					},
					onCacheWarmingModeChange: (mode) => {
						this.session.setCacheWarmingMode(mode);
						this.showStatus(`Cache warming: ${mode}`);
					},
					onModelThinkingLevelChange: (provider, modelId, level) => {
						this.settingsManager.setModelThinkingLevel(provider, modelId, level);
						// If the override is for the current model, apply it to the session too
						const current = this.session.model;
						if (current && current.provider === provider && current.id === modelId) {
							this.session.setThinkingLevel(level);
							this.footer.invalidate();
							this.updateEditorBorderColor();
						}
					},
					onModelThinkingLevelRemove: (provider, modelId) => {
						this.settingsManager.removeModelThinkingLevel(provider, modelId);
						// If the override was for the current model, revert to global default
						const current = this.session.model;
						if (current && current.provider === provider && current.id === modelId) {
							const globalDefault = this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
							this.session.setThinkingLevel(globalDefault);
							this.footer.invalidate();
							this.updateEditorBorderColor();
						}
					},
					onThemeChange: (themeSetting) => {
						this.settingsManager.setTheme(themeSetting);
						this.themeController.setThemeSetting(themeSetting);
					},
					onThemePreview: (themeName) => this.themeController.preview(themeName),
					onHideThinkingBlockChange: (hidden) => {
						this.hideThinkingBlock = hidden;
						this.settingsManager.setHideThinkingBlock(hidden);
						this.updateThinkingBlockVisibility();
					},
					onMermaidRenderingModeChange: (mode) => {
						this.settingsManager.setMermaidRenderingMode(mode);
						this.chatContainer.invalidate();
						this.windowedTranscript?.resetMeasurements();
						this.ui.requestRender();
					},
					onCollapseChangelogChange: (collapsed) => {
						this.settingsManager.setCollapseChangelog(collapsed);
					},
					onQuietStartupChange: (quiet) => {
						this.settingsManager.setQuietStartup(quiet);
					},
					onDefaultProjectTrustChange: (defaultProjectTrust) => {
						this.settingsManager.setDefaultProjectTrust(defaultProjectTrust);
					},
					onDoubleEscapeActionChange: (action) => {
						this.settingsManager.setDoubleEscapeAction(action);
					},
					onTreeFilterModeChange: (mode) => {
						this.settingsManager.setTreeFilterMode(mode);
					},
					onShowHardwareCursorChange: (enabled) => {
						this.settingsManager.setShowHardwareCursor(enabled);
						this.ui.setShowHardwareCursor(enabled);
					},
					onEditorPaddingXChange: (padding) => {
						this.settingsManager.setEditorPaddingX(padding);
						this.defaultEditor.setPaddingX(padding);
						if (this.editor !== this.defaultEditor && this.editor.setPaddingX !== undefined) {
							this.editor.setPaddingX(padding);
						}
					},
					onOutputPadChange: (padding) => {
						this.settingsManager.setOutputPad(padding);
						this.outputPad = padding;
						for (const container of [this.chatContainer, this.pendingMessagesContainer]) {
							for (const child of container.children) {
								if ("setOutputPad" in child && typeof child.setOutputPad === "function") {
									child.setOutputPad(padding);
								}
							}
						}
						this.ui.requestRender();
					},
					onAutocompleteMaxVisibleChange: (maxVisible) => {
						this.settingsManager.setAutocompleteMaxVisible(maxVisible);
						this.defaultEditor.setAutocompleteMaxVisible(maxVisible);
						if (this.editor !== this.defaultEditor && this.editor.setAutocompleteMaxVisible !== undefined) {
							this.editor.setAutocompleteMaxVisible(maxVisible);
						}
					},
					onClearOnShrinkChange: (enabled) => {
						this.settingsManager.setClearOnShrink(enabled);
						this.ui.setClearOnShrink(enabled);
						if (!enabled && !this.activeStatusIndicator) {
							this.statusContainer.clear();
						}
					},
					onShowTerminalProgressChange: (enabled) => {
						this.settingsManager.setShowTerminalProgress(enabled);
					},
					onTuiModeChange: (mode) => {
						// The panel is an overlay, and a mode switch refuses while one is open:
						// take the panel down first, then switch.
						done();
						if (!this.switchTuiMode(mode)) {
							selector?.getSettingsList().updateValue("tui-mode", this.ui.mode);
							this.showStatus("Close active overlays before changing TUI mode");
							return;
						}
						this.settingsManager.setTuiMode(mode);
						if (!this.activeStatusIndicator) this.statusContainer.clear();
						this.showStatus(`TUI mode: ${mode}`);
					},
					onFullscreenExitOutputChange: (output) => {
						this.settingsManager.setFullscreenExitOutput(output);
					},
					onFullscreenScrollbarChange: (mode) => {
						this.settingsManager.setFullscreenScrollbar(mode);
						this.applyFullscreenScrollbarSetting();
					},
					onFullscreenCopyOnSelectChange: (enabled) => {
						this.settingsManager.setFullscreenCopyOnSelect(enabled);
						if (this.renderer instanceof TuiAltScreen) this.renderer.setCopyOnSelect(enabled);
					},
					onFullscreenWheelScrollLinesChange: (lines) => {
						this.settingsManager.setFullscreenWheelScrollLines(lines);
						if (this.renderer instanceof TuiAltScreen) this.renderer.setWheelScrollLines(lines);
					},
					onWarningsChange: (warnings) => {
						this.settingsManager.setWarnings(warnings);
					},
					onInlineWidgetsChange: (enabled) => {
						this.setInlineWidgetsGlobal(enabled);
					},
					onBoxedHiddenThinkingChange: (enabled) => {
						this.setBoxedHiddenThinkingGlobal(enabled);
					},
					onIconModeChange: (mode) => {
						this.setIconModeGlobal(mode);
					},
					onShowResponseModelNoticesChange: (enabled) => {
						this.setShowResponseModelNoticesGlobal(enabled);
					},
					onHomeAnimationChange: (enabled) => {
						this.setHomeAnimationGlobal(enabled);
					},
					onNoticeChange: (key, shown) => {
						this.settingsManager.setNotice(key, shown);
						// Cache miss, cache warming and compaction notices are derived when the transcript renders.
						this.rebuildChatFromMessages();
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
					onSettingsChanged: () => this.broadcastSettingsChange(),
				},
			);
			return selector.getSettingsList();
		});
	}

	private handleThinkingCommand(searchTerm?: string): void {
		const availableLevels = this.mixcodeThinkingLevels();
		if (!searchTerm) {
			this.showThinkingSelector();
			return;
		}

		const normalized = searchTerm.trim().toLowerCase();
		const level = availableLevels.find((candidate) => candidate.toLowerCase() === normalized);
		if (!level) {
			this.showError(`Unknown thinking level "${searchTerm}". Available levels: ${availableLevels.join(", ")}.`);
			return;
		}

		this.selectThinkingLevel(level, false);
	}

	private selectThinkingLevel(level: ThinkingLevel, persist: boolean): void {
		if (InteractiveMode.homeFor(this).trySelectLaunchThinkingLevel(level, persist)) return;
		try {
			this.session.setThinkingLevel(level, { persist });
			this.footer.invalidate();
			this.updateEditorBorderColor();
			this.showStatus(persist ? `Default thinking level: ${level}` : `Thinking level: ${level}`);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private showThinkingSelector(): void {
		if (tryOpenTspThinkingPicker(this.tspHost, this)) return;
		this.showSelector((done) => {
			const selectLevel = (level: ThinkingLevel, persist: boolean) => {
				this.selectThinkingLevel(level, persist);
				done();
			};
			const selector = new ThinkingSelectorComponent(
				this.mixcodeCurrentThinkingLevel(),
				this.mixcodeThinkingLevels(),
				(level) => selectLevel(level, false),
				() => {
					done();
					this.ui.requestRender();
				},
				(level) => selectLevel(level, true),
				this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL,
			);
			return { component: selector, focus: selector };
		});
	}

	private async handleModelCommand(searchTerm?: string): Promise<void> {
		if (!searchTerm) {
			this.showModelSelector();
			return;
		}

		const model = await this.findExactModelMatch(searchTerm);
		if (model) {
			if (InteractiveMode.homeFor(this).trySelectLaunchModel(model, false)) return;
			try {
				await this.session.setModel(model, { persist: false });
				this.dropContextLimitOverride();
				this.footer.invalidate();
				this.updateEditorBorderColor();
				this.showStatus(`Model: ${model.id}`);
				void this.maybeWarnAboutAnthropicSubscriptionAuth(model);
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}

		this.showModelSelector(searchTerm);
	}

	private async findExactModelMatch(searchTerm: string): Promise<Model<any> | undefined> {
		const cachedModels =
			this.session.scopedModels.length > 0
				? this.session.scopedModels.map((scoped) => scoped.model)
				: [...this.session.modelRuntime.getAvailableSnapshot()];
		const cachedMatch = findExactModelReferenceMatch(searchTerm, cachedModels);
		if (cachedMatch || this.session.scopedModels.length > 0) return cachedMatch;

		this.showStatus("Refreshing model catalogs…");
		const controller = new AbortController();
		let timedOut = false;
		const timeout = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, 15_000);
		try {
			const result = await refreshModelCatalogs(this.session.modelRuntime, controller.signal);
			if (result.aborted && timedOut) {
				this.showWarning("Model refresh timed out; searching cached models.");
			} else if (result.errors.size > 0) {
				this.showWarning(`Could not refresh ${[...result.errors.keys()].join(", ")}; searching cached models.`);
			}
		} catch (error) {
			this.showWarning(
				timedOut
					? "Model refresh timed out; searching cached models."
					: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			clearTimeout(timeout);
		}
		return findExactModelReferenceMatch(searchTerm, [...this.session.modelRuntime.getAvailableSnapshot()]);
	}

	/** Update the footer's available provider count from the current snapshot without refreshing catalogs. */
	private updateAvailableProviderCount(): void {
		const models =
			this.session.scopedModels.length > 0
				? this.session.scopedModels.map((scoped) => scoped.model)
				: this.session.modelRuntime.getAvailableSnapshot();
		const uniqueProviders = new Set(models.map((model) => model.provider));
		this.footerDataProvider.setAvailableProviderCount(uniqueProviders.size);
	}

	private async maybeWarnAboutAnthropicSubscriptionAuth(
		model: Model<any> | undefined = this.session.model,
	): Promise<void> {
		if (this.settingsManager.getWarnings().anthropicExtraUsage === false) {
			return;
		}
		if (this.anthropicSubscriptionWarningShown) {
			return;
		}
		if (!model || model.provider !== "anthropic") {
			return;
		}

		try {
			if ((await this.session.modelRuntime.checkAuth("anthropic"))?.type === "oauth") {
				this.anthropicSubscriptionWarningShown = true;
				this.showWarning(ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
				return;
			}
			const apiKey = (await this.session.modelRuntime.getAuth(model.provider))?.auth.apiKey;
			if (!isAnthropicSubscriptionAuthKey(apiKey)) {
				return;
			}
			this.anthropicSubscriptionWarningShown = true;
			this.showWarning(ANTHROPIC_SUBSCRIPTION_AUTH_WARNING);
		} catch {
			// Ignore auth lookup failures for warning-only checks.
		}
	}

	private maybeSaveImplicitProjectTrustAfterReload(): boolean {
		const cwd = this.sessionManager.getCwd();
		if (this.autoTrustOnReloadCwd !== cwd) {
			return false;
		}
		if (!this.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(cwd)) {
			return false;
		}

		const trustStore = new ProjectTrustStore(this.runtimeHost.services.agentDir);
		try {
			if (trustStore.get(cwd) !== null) {
				this.autoTrustOnReloadCwd = undefined;
				return false;
			}
			trustStore.set(cwd, true);
			this.autoTrustOnReloadCwd = undefined;
			return true;
		} catch (error) {
			this.showWarning(
				`Could not save project trust after reload: ${error instanceof Error ? error.message : String(error)}`,
			);
			return false;
		}
	}

	private showTrustSelector(): void {
		const cwd = this.sessionManager.getCwd();
		const trustStore = new ProjectTrustStore(this.runtimeHost.services.agentDir);
		const savedDecision = trustStore.getEntry(cwd);
		this.showSelector((done) => {
			const selector = new TrustSelectorComponent({
				cwd,
				savedDecision,
				projectTrusted: this.settingsManager.isProjectTrusted(),
				onSelect: (selection) => {
					trustStore.setMany(selection.updates);
					done();
					this.showStatus(
						`Saved trust decision: ${selection.trusted ? "trusted" : "untrusted"}. Restart ${APP_NAME} for this to take effect.`,
					);
				},
				onCancel: () => {
					done();
					this.ui.requestRender();
				},
			});
			return { component: selector, focus: selector };
		});
	}

	private showModelSelector(initialSearchInput?: string): void {
		if (tryOpenTspModelPicker(this.tspHost, this, initialSearchInput)) return;
		this.showSelector((done) => {
			const selectModel = async (model: Model<any>, persist: boolean) => {
				if (InteractiveMode.homeFor(this).trySelectLaunchModel(model, persist, done)) return;
				try {
					await this.session.setModel(model, { persist });
					this.dropContextLimitOverride();
					this.updateAvailableProviderCount();
					this.footer.invalidate();
					this.updateEditorBorderColor();
					done();
					this.showStatus(persist ? `Default model: ${model.provider}/${model.id}` : `Model: ${model.id}`);
					void this.maybeWarnAboutAnthropicSubscriptionAuth(model);
				} catch (error) {
					done();
					this.showError(error instanceof Error ? error.message : String(error));
				}
			};
			const defaultProvider = this.settingsManager.getDefaultProvider();
			const defaultModel = this.settingsManager.getDefaultModel();
			const selector = new ModelSelectorComponent(
				this.ui,
				this.mixcodeCurrentModel(),
				this.session.modelRuntime,
				this.session.scopedModels,
				(model) => selectModel(model, false),
				() => {
					done();
					this.ui.requestRender();
				},
				initialSearchInput,
				(model) => selectModel(model, true),
				defaultProvider && defaultModel ? { provider: defaultProvider, id: defaultModel } : undefined,
			);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
	}

	private showModelsSelector(): void {
		if (tryOpenTspScopedModelsPicker(this.tspHost, this)) return;
		let availableModels = [...this.session.modelRuntime.getAvailableSnapshot()];
		let availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
		const configuredPatterns = this.settingsManager.getEnabledModels();
		const sessionScopedModels = this.session.scopedModels;
		const configuredEnabledIds = (models: readonly Model<any>[]): string[] | null => {
			if (!configuredPatterns?.length) return null;
			const resolved = resolveModelScopeFromModels(configuredPatterns, models);
			const ids = resolved.scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`);
			for (const diagnostic of resolved.diagnostics) {
				if (diagnostic.code === "no-match" && !ids.includes(diagnostic.pattern)) ids.push(diagnostic.pattern);
			}
			return ids;
		};

		let currentEnabledIds =
			sessionScopedModels.length > 0
				? sessionScopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`)
				: configuredEnabledIds(availableModels);
		let selectionChanged = false;

		const updateSessionModels = (enabledIds: string[] | null): void => {
			currentEnabledIds = enabledIds === null ? null : [...enabledIds];
			const hasEnabledAvailableModel = enabledIds?.some((id) => availableModelIds.has(id)) ?? false;
			const allAvailableModelsEnabled =
				enabledIds !== null && [...availableModelIds].every((id) => enabledIds.includes(id));
			if (enabledIds && hasEnabledAvailableModel && !allAvailableModelsEnabled) {
				const newScopedModels = resolveModelScopeFromModels(enabledIds, availableModels).scopedModels;
				this.session.setScopedModels(
					newScopedModels.map((scoped) => ({
						model: scoped.model,
						thinkingLevel: scoped.thinkingLevel,
					})),
				);
			} else {
				this.session.setScopedModels([]);
			}
			this.updateAvailableProviderCount();
			this.ui.requestRender();
		};

		this.showSelector((done) => {
			let disposed = false;
			let timedOut = false;
			const controller = new AbortController();
			const timeout = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, 15_000);
			const selector = new ScopedModelsSelectorComponent(
				{
					allModels: availableModels,
					enabledModelIds: currentEnabledIds,
					refreshStatus: "Refreshing model catalogs…",
				},
				{
					onChange: (enabledIds) => {
						selectionChanged = true;
						updateSessionModels(enabledIds);
					},
					onPersist: (enabledIds) => {
						const allEnabled =
							enabledIds !== null &&
							enabledIds.length === availableModels.length &&
							enabledIds.every((id) => availableModelIds.has(id));
						const newPatterns = enabledIds === null || allEnabled ? undefined : enabledIds;
						this.settingsManager.setEnabledModels(newPatterns ? [...newPatterns] : undefined);
						this.showStatus("Model selection saved to settings");
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			void refreshModelCatalogs(this.session.modelRuntime, controller.signal)
				.then((result) => {
					if (disposed) return;
					availableModels = [...this.session.modelRuntime.getAvailableSnapshot()];
					availableModelIds = new Set(availableModels.map((model) => `${model.provider}/${model.id}`));
					if (!selectionChanged && sessionScopedModels.length === 0) {
						currentEnabledIds = configuredEnabledIds(availableModels);
						selector.updateModels(availableModels, currentEnabledIds);
					} else {
						selector.updateModels(availableModels);
					}
					if (currentEnabledIds !== null) updateSessionModels(currentEnabledIds);
					if (result.aborted && timedOut) {
						selector.setRefreshStatus("Model refresh timed out; showing cached models.", "warning");
					} else if (result.errors.size > 0) {
						selector.setRefreshStatus(
							`Could not refresh ${[...result.errors.keys()].join(", ")}; showing cached models.`,
							"warning",
						);
					} else {
						selector.setRefreshStatus("Model catalogs refreshed.", "success");
					}
					this.ui.requestRender();
				})
				.catch((error: unknown) => {
					if (disposed) return;
					selector.setRefreshStatus(
						timedOut
							? "Model refresh timed out; showing cached models."
							: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`,
						"warning",
					);
					this.ui.requestRender();
				})
				.finally(() => clearTimeout(timeout));
			return {
				component: selector,
				focus: selector,
				dispose: () => {
					disposed = true;
					clearTimeout(timeout);
					controller.abort();
				},
			};
		});
	}

	/**
	 * Ask which user message to fork before. `composerHoldsCommand` marks a caller whose composer
	 * text a command owns (`/fork` clears the composer itself), so the confirmation leaves the source
	 * tab's stored draft alone instead of parking that text on it.
	 */
	private showUserMessageSelector(options?: { composerHoldsCommand?: boolean }): void {
		if (tryOpenTspForkPicker(this.tspHost, this, options)) return;
		const userMessages = this.session.getUserMessagesForForking();

		if (userMessages.length === 0) {
			this.showStatus("No messages to fork from");
			return;
		}

		const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;
		const sourceTab = this.tabManager?.getActive();

		this.showSelector((done) => {
			const selector = new UserMessageSelectorComponent(
				userMessages.map((m) => ({ id: m.entryId, text: m.text })),
				async (entryId) => {
					done();
					try {
						if (this.tabManager && sourceTab) {
							// Home's composer is ephemeral and a command's text is not a draft, so only a
							// composer that still belongs to the source tab parks its text here.
							if (!options?.composerHoldsCommand && !this.homeSelection.active) {
								this.tabManager.setDraft(sourceTab.id, this.editorText());
							}
							const result = await this.tabManager.forkTab(sourceTab.id, entryId);
							const tab = result.tab;
							if (tab) {
								await this.enqueueTabSwitch(() => this.switchActiveTab(tab));
								this.showStatus("Forked to new tab");
							}
							this.ui.requestRender();
							return;
						}
						const result = await this.runtimeHost.fork(entryId);
						if (result.cancelled) {
							this.ui.requestRender();
							return;
						}

						this.editor.setText(result.selectedText ?? "");
						this.showStatus("Forked to new session");
					} catch (error: unknown) {
						this.showError(error instanceof Error ? error.message : String(error));
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				initialSelectedId,
			);
			return { component: selector, focus: selector.getMessageList() };
		});
	}

	private async handleCloneCommand(): Promise<void> {
		const leafId = this.sessionManager.getLeafId();
		if (!leafId) {
			this.showStatus("Nothing to clone yet");
			return;
		}

		// With tabs, a clone is a sibling tab: the source keeps its session and stays open.
		const sourceTab = this.tabManager?.getActive();
		if (this.tabManager && sourceTab) {
			try {
				const result = await this.tabManager.cloneTab(sourceTab.id);
				const tab = result.tab;
				if (tab) {
					await this.enqueueTabSwitch(() => this.switchActiveTab(tab));
					this.showStatus("Cloned to new tab");
				}
				this.ui.requestRender();
			} catch (error: unknown) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}

		try {
			const result = await this.runtimeHost.fork(leafId, { position: "at" });
			if (result.cancelled) {
				this.ui.requestRender();
				return;
			}

			this.editor.setText("");
			this.showStatus("Cloned to new session");
		} catch (error: unknown) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private showTreeSelector(initialSelectedId?: string): void {
		const tree = this.sessionManager.getTree();
		const realLeafId = this.sessionManager.getLeafId();
		const initialFilterMode = this.settingsManager.getTreeFilterMode();
		// A branch summary runs while the tab it belongs to can leave the screen, so the tab that owns
		// this tree is resolved once here: the completion below must land on it, not on whatever tab is
		// in front by then. Home replaces that tab's composer with an ephemeral one, so a message the
		// navigation restores belongs to the same tab but not to the composer on screen.
		const sourceTabId = this.activeTabIdForUi;
		const sourceTabIsMounted = () => sourceTabId === undefined || sourceTabId === this.activeTabIdForUi;
		const sourceTabOwnsComposer = () =>
			sourceTabId === undefined || (sourceTabIsMounted() && !this.homeSelection.active);

		if (tree.length === 0) {
			this.showStatus("No entries in session");
			return;
		}
		if (tryOpenTspTreePicker(this.tspHost, this, initialSelectedId)) return;

		this.showSelector((done) => {
			const selector = new TreeSelectorComponent(
				tree,
				realLeafId,
				this.ui.terminal.rows,
				async (entryId) => {
					// Selecting the current leaf is a no-op (already there), unless it is a user or custom message,
					// which moves the leaf to its parent.
					const entry = this.sessionManager.getEntry(entryId);
					if (
						entryId === this.sessionManager.getLeafId() &&
						entry &&
						resolveTreeNavigationTarget(entry).newLeafId === entryId
					) {
						done();
						this.showStatus("Already at this point");
						return;
					}

					// Ask about summarization
					done(); // Close selector first

					// Loop until user makes a complete choice or cancels to tree
					let wantsSummary = false;
					let customInstructions: string | undefined;

					// Check if we should skip the prompt (user preference to always default to no summary)
					if (!this.settingsManager.getBranchSummarySkipPrompt()) {
						while (true) {
							// The question belongs to the tab that opened the tree, so a switch parks it with
							// that tab instead of clearing the editor slot it waits in.
							const summaryChoice = await this.showExtensionSelector(
								"Summarize branch?",
								["No summary", "Summarize", "Summarize with custom prompt"],
								undefined,
								this.activeTabIdForUi,
							);

							if (summaryChoice === undefined) {
								// User pressed escape - re-show tree selector with same selection
								this.showTreeSelector(entryId);
								return;
							}

							wantsSummary = summaryChoice !== "No summary";

							if (summaryChoice === "Summarize with custom prompt") {
								customInstructions = await this.showExtensionEditor(
									"Custom summarization instructions",
									undefined,
									this.activeTabIdForUi,
								);
								if (customInstructions === undefined) {
									// User cancelled - loop back to summary selector
									continue;
								}
							}

							// User made a complete choice
							break;
						}
					}

					// The user committed to navigating: stop the active response first.
					if (this.session.isStreaming) {
						this.restoreQueuedMessagesToEditor();
						await this.session.abort();
					}

					// Recheck after the dialogs and streaming abort, before replacing another operation's UI.
					if (this.session.isCompacting) {
						this.showError(
							"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
						);
						return;
					}

					// The composer's `Escape` handler cancels the summary, so this only has to show and
					// clear its status line.
					let showingSummaryIndicator = false;

					if (wantsSummary) {
						this.chatContainer.addChild(new Spacer(1));
						this.showStatusIndicator(new BranchSummaryStatusIndicator(this.ui));
						showingSummaryIndicator = true;
						this.ui.requestRender();
					}

					try {
						const result = await this.session.navigateTree(entryId, {
							summarize: wantsSummary,
							customInstructions,
						});

						if (result.aborted) {
							// Summarization aborted - re-show tree selector with same selection
							this.showStatus("Branch summarization cancelled");
							if (sourceTabIsMounted()) this.showTreeSelector(entryId);
							return;
						}
						if (result.cancelled) {
							this.showStatus("Navigation cancelled");
							return;
						}

						// The transcript belongs to the source tab even while Home covers it, but the composer on
						// screen belongs to it only when neither another tab nor Home took the slot.
						if (sourceTabIsMounted()) {
							this.chatContainer.clear();
							this.renderInitialMessages();
							this.showStatus("Navigated to selected point");
						}
						if (result.editorText) {
							if (sourceTabOwnsComposer()) {
								if (!this.editor.getText().trim()) this.editor.setText(result.editorText);
							} else {
								const sourceTab = sourceTabId === undefined ? undefined : this.tabManager?.get(sourceTabId);
								if (sourceTab !== undefined && !sourceTab.draftInput.trim()) {
									// The tab that owns the message is not the one in front, so park it as that
									// tab's draft instead of typing it into another surface's composer.
									this.tabManager?.setDraft(sourceTab.id, result.editorText);
								}
							}
						}
						void this.flushCompactionQueue({ willRetry: false, tabId: sourceTabId });
					} catch (error) {
						this.showError(error instanceof Error ? error.message : String(error));
					} finally {
						if (showingSummaryIndicator) {
							this.clearSummaryStatusIndicator("branchSummary");
						}
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				(entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
					this.ui.requestRender();
				},
				initialSelectedId,
				initialFilterMode,
			);
			selector.onCopy = async (text) => {
				if (!text) {
					this.showError("Selected entry has no text to copy");
					return;
				}
				try {
					await copyToClipboard(text);
					this.notifyToast("success", copyConfirmation(countGraphemes(text)));
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					this.showError(message);
					this.notifyToast("error", copyFailure(message));
				}
			};
			return { component: selector, focus: selector };
		});
	}

	private showSessionSelector(): void {
		if (tryOpenTspSessionPicker(this.tspHost, this)) return;
		this.showSelector((done) => {
			const selector = new SessionSelectorComponent(
				(onProgress, signal) =>
					SessionManager.list(
						this.sessionManager.getCwd(),
						this.sessionManager.getCustomSessionDir(),
						onProgress,
						signal,
					),
				(onProgress, signal) =>
					SessionManager.listAll(this.sessionManager.getCustomSessionDir(), onProgress, signal),
				async (sessionPath) => {
					done();
					await this.handleResumeIntoTab(sessionPath);
				},
				() => {
					done();
					this.ui.requestRender();
				},
				() => {
					void this.shutdown();
				},
				() => this.ui.requestRender(),
				{
					renameSession: async (sessionFilePath: string, nextName: string | undefined) => {
						const next = (nextName ?? "").trim();
						if (!next) return;
						const mgr = SessionManager.open(sessionFilePath);
						mgr.appendSessionInfo(next);
					},
					showRenameHint: true,
					keybindings: this.keybindings,
				},

				this.sessionManager.getSessionFile(),
			);
			selector.setSessionDeleteGuard((sessionPath) => this.sessionOpenInTabGuard(sessionPath));
			return { component: selector, focus: selector };
		});
	}

	private async handleResumeSession(
		sessionPath: string,
		options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
	): Promise<{ cancelled: boolean }> {
		this.clearStatusIndicator();
		try {
			const result = await this.runtimeHost.switchSession(sessionPath, {
				withSession: options?.withSession,
				projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
			});
			if (result.cancelled) {
				return result;
			}
			this.showStatus("Resumed session");
			return result;
		} catch (error: unknown) {
			if (error instanceof MissingSessionCwdError) {
				switch (await this.promptForMissingSessionCwd(error)) {
					case "continue": {
						const result = await this.runtimeHost.switchSession(sessionPath, {
							cwdOverride: error.issue.fallbackCwd,
							withSession: options?.withSession,
							projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
						});
						if (!result.cancelled) this.showStatus(`Resumed session in ${error.issue.fallbackCwd}`);
						return result;
					}
					case "fork":
						return this.switchToForkedSession(sessionPath, error.issue.fallbackCwd, options);
					case undefined:
						this.showStatus("Resume cancelled");
						return { cancelled: true };
				}
			}
			return this.handleFatalRuntimeError("Failed to resume session", error);
		}
	}

	/** Fork a session whose stored cwd is gone into `cwd` and switch to the fork, like `--session <id>` from another project (#11060). */
	private async switchToForkedSession(
		sourcePath: string,
		cwd: string,
		options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
	): Promise<{ cancelled: boolean }> {
		const fork = SessionManager.forkFrom(sourcePath, cwd, this.sessionManager.getCustomSessionDir());
		const forkPath = fork.getSessionFile()!;
		const result = await this.runtimeHost.switchSession(forkPath, {
			withSession: options?.withSession,
			projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
		});
		if (result.cancelled) {
			// An extension vetoed the switch; drop the fork so cancelling leaves no copy behind.
			fs.rmSync(forkPath, { force: true });
			return result;
		}
		this.showStatus(`Forked into new session ${fork.getSessionId()} in ${cwd}`);
		return result;
	}

	private getLoginProviderOptions(authType?: "oauth" | "api_key"): AuthSelectorProvider[] {
		const options: AuthSelectorProvider[] = [];
		for (const provider of this.session.modelRuntime.getProviders()) {
			const authStatus = this.session.modelRuntime.getProviderAuthStatus(provider.id);
			let status: AuthSelectorStatus | undefined;
			if (authStatus.configured) {
				const type = this.session.modelRuntime.isUsingOAuth(provider.id) ? "oauth" : "api_key";
				status = { kind: "configured", type, source: authStatus.label ?? authStatus.source };
			} else if (authStatus.source === "stored") {
				status = { kind: "unresolved" };
			}
			const subscription = provider.auth.oauth?.isSubscription === true;
			if ((!authType || authType === "oauth") && provider.auth.oauth) {
				options.push({
					id: provider.id,
					name: provider.name,
					authType: "oauth",
					method: provider.auth.oauth,
					status,
					subscription,
				});
			}
			if ((!authType || authType === "api_key") && provider.auth.apiKey) {
				options.push({
					id: provider.id,
					name: provider.name,
					authType: "api_key",
					method: provider.auth.apiKey,
					status,
					subscription,
				});
			}
		}
		// The sort is stable, so a provider's account option stays above its API key option.
		return options.sort(compareProviders);
	}

	private async getLogoutProviderOptions(): Promise<AuthSelectorProvider[]> {
		return (await this.session.modelRuntime.listCredentials({ signal: AbortSignal.timeout(15_000) }))
			.map(({ providerId, type }): AuthSelectorProvider => {
				const provider = this.session.modelRuntime.getProvider(providerId);
				return {
					id: providerId,
					name: provider?.name ?? providerId,
					authType: type,
					status: { kind: "configured", type, source: "stored credential" },
					subscription: provider?.auth.oauth?.isSubscription === true,
				};
			})
			.sort(compareProviders);
	}

	private async handleLoginCommand(providerRef?: string): Promise<void> {
		if (!providerRef) {
			this.showLoginAuthTypeSelector();
			return;
		}

		const providerOptions = findMatchingProviders(this.getLoginProviderOptions(), providerRef);
		if (providerOptions.length === 1) {
			await this.startProviderLogin(providerOptions[0]!);
			return;
		}

		if (providerOptions.length > 1) {
			const providerIds = new Set(providerOptions.map((provider) => provider.id));
			if (providerIds.size === 1) {
				this.showLoginAuthTypeSelector(providerOptions);
				return;
			}
		}

		this.showLoginProviderSelector(undefined, providerRef);
	}

	/** `onBack` reopens the selector the login was started from when the user cancels it. */
	private async startProviderLogin(providerOption: AuthSelectorProvider, onBack?: () => void): Promise<void> {
		if (providerOption.authType === "oauth") {
			await this.showLoginDialog(providerOption.id, providerOption.name, onBack);
		} else if (providerOption.method?.login) {
			await this.showApiKeyLoginDialog(providerOption.id, providerOption.name, onBack);
		} else {
			this.showAmbientAuthDialog(providerOption, onBack);
		}
	}

	private showLoginAuthTypeSelector(providerOptions?: AuthSelectorProvider[]): void {
		// The top-level selector offers Radius directly, as its last option.
		const radiusOption = providerOptions
			? undefined
			: this.getLoginProviderOptions("oauth").find((provider) => provider.id === RADIUS_PROVIDER_ID);
		const radiusText = radiusOption ? `Sign in with ${radiusOption.name}` : undefined;
		const radiusLabel = radiusOption ? `${radiusText}${formatAuthSelectorProviderStatus(radiusOption)}` : undefined;
		const oauthProvider = providerOptions?.find((provider) => provider.authType === "oauth");
		const oauthLoginLabel =
			oauthProvider?.method && "loginLabel" in oauthProvider.method ? oauthProvider.method.loginLabel : undefined;
		const subscriptionLabel = oauthLoginLabel ?? "Sign in with an account";
		const apiKeyLabel = "Sign in with an API key";
		const availableAuthTypes = providerOptions
			? new Set(providerOptions.map((provider) => provider.authType))
			: new Set<AuthSelectorProvider["authType"]>(["oauth", "api_key"]);
		const options: string[] = [];
		if (availableAuthTypes.has("oauth")) {
			options.push(subscriptionLabel);
		}
		if (availableAuthTypes.has("api_key")) {
			options.push(apiKeyLabel);
		}
		if (radiusLabel) options.push(radiusLabel);

		if (options.length === 0) {
			this.showStatus("No login methods available.");
			return;
		}

		if (providerOptions && options.length === 1) {
			const providerOption = providerOptions[0];
			if (providerOption) {
				void this.startProviderLogin(providerOption);
			}
			return;
		}

		const title = providerOptions?.[0]
			? `Select authentication method for ${providerOptions[0].name}:`
			: "Select authentication method:";
		this.showSelector((done) => {
			const onSelect = (option: string) => {
				done();
				if (radiusOption && option === radiusLabel) {
					void this.startProviderLogin(radiusOption, () => this.showLoginAuthTypeSelector());
					return;
				}
				const authType = option === subscriptionLabel ? "oauth" : "api_key";
				if (providerOptions) {
					const providerOption = providerOptions.find((provider) => provider.authType === authType);
					if (providerOption) {
						void this.startProviderLogin(providerOption, () => this.showLoginAuthTypeSelector(providerOptions));
					}
					return;
				}
				this.showLoginProviderSelector(authType);
			};
			const onCancel = () => {
				done();
				this.ui.requestRender();
			};
			const selector =
				radiusLabel && radiusText
					? createLoginMenuSelector(
							this.ui,
							title,
							options,
							{ label: radiusLabel, text: radiusText },
							onSelect,
							onCancel,
						)
					: new ExtensionSelectorComponent(title, options, onSelect, onCancel);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
	}

	private showLoginProviderSelector(authType?: AuthSelectorProvider["authType"], initialSearchInput?: string): void {
		const providerOptions = this.getLoginProviderOptions(authType);
		if (providerOptions.length === 0) {
			const message =
				authType === "oauth"
					? "No account providers available."
					: authType === "api_key"
						? "No API key providers available."
						: "No login providers available.";
			this.showStatus(message);
			return;
		}

		this.showSelector((done) => {
			const selector = new OAuthSelectorComponent(
				"login",
				providerOptions,
				async (providerId, selectedAuthType) => {
					done();

					const providerOption = providerOptions.find(
						(provider) => provider.id === providerId && provider.authType === selectedAuthType,
					);
					if (!providerOption) {
						return;
					}

					await this.startProviderLogin(providerOption, () =>
						this.showLoginProviderSelector(authType, initialSearchInput),
					);
				},
				() => {
					done();
					if (authType) {
						this.showLoginAuthTypeSelector();
					} else {
						this.ui.requestRender();
					}
				},
				initialSearchInput,
				this.ui,
			);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
	}

	private async showOAuthSelector(mode: "login" | "logout"): Promise<void> {
		if (mode === "login") {
			this.showLoginAuthTypeSelector();
			return;
		}

		let providerOptions: AuthSelectorProvider[];
		try {
			providerOptions = await this.getLogoutProviderOptions();
		} catch (error) {
			this.showError(`Could not read stored credentials: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		if (providerOptions.length === 0) {
			this.showStatus(
				"No stored credentials to remove. /logout only removes credentials saved by /login; environment variables and models.json config are unchanged.",
			);
			return;
		}

		this.showSelector((done) => {
			const selector = new OAuthSelectorComponent(
				mode,
				providerOptions,
				async (providerId: string) => {
					done();

					const providerOption = providerOptions.find((provider) => provider.id === providerId);
					if (!providerOption) {
						return;
					}

					try {
						await this.session.modelRuntime.logout(providerOption.id, {
							signal: AbortSignal.timeout(15_000),
						});
						await this.updateAvailableProviderCount();
						const message =
							providerOption.authType === "oauth"
								? `Logged out of ${providerOption.name}`
								: `Removed stored API key for ${providerOption.name}. Environment variables and models.json config are unchanged.`;
						this.showStatus(message);
					} catch (error: unknown) {
						const message = error instanceof Error ? error.message : String(error);
						this.showError(
							error instanceof CredentialSynchronizationError
								? `Credentials removed for ${providerOption.name}, but local model state could not be synchronized: ${message}`
								: `Logout failed: ${message}`,
						);
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				undefined,
				this.ui,
			);
			return { component: selector, focus: selector, dispose: () => selector.dispose() };
		});
	}

	private async completeProviderAuthentication(
		providerId: string,
		providerName: string,
		authType: "oauth" | "api_key",
		previousModel: Model<any> | undefined,
	): Promise<void> {
		const actionLabel =
			authType === "oauth"
				? (this.session.modelRuntime.getProvider(providerId)?.auth.oauth?.signedInLabel ??
					`Logged in to ${providerName}`)
				: `Saved API key for ${providerName}`;

		const session = this.session;
		// Matches LLAMA_PROVIDER_ID from extensions/llama/provider.ts; kept inline to avoid coupling interactive mode to the built-in extension.
		const isLlamaCpp = providerId === "llama.cpp";
		// Dynamic catalogs may be empty until the first authenticated network refresh.
		const deferSelection =
			isUnknownModel(previousModel) &&
			(isLlamaCpp ||
				(hasDefaultModelProvider(providerId) &&
					!session.modelRuntime
						.getAvailableSnapshot()
						.some((model) => model.provider === providerId && model.id === defaultModelPerProvider[providerId])));
		const finishAuthentication = async () => {
			let selectedModel: Model<any> | undefined;
			let selectionStatus: string | undefined;
			let selectionError: string | undefined;
			if (isUnknownModel(previousModel)) {
				const availableModels = this.session.modelRuntime.getAvailableSnapshot();
				const providerModels = availableModels.filter((model) => model.provider === providerId);
				if (isLlamaCpp) {
					const guidance = llamaCppPostLoginGuidance(actionLabel, providerModels.length);
					selectionStatus = guidance.status;
					selectionError = guidance.error;
				} else if (!hasDefaultModelProvider(providerId)) {
					selectionError = `${actionLabel}, but no default model is configured for provider "${providerId}". Use /model to select a model.`;
				} else if (providerModels.length === 0) {
					selectionError = `${actionLabel}, but no models are available for that provider. Use /model to select a model.`;
				} else {
					const defaultModelId = defaultModelPerProvider[providerId];
					// Radius catalogs vary by account; prefer balanced, then use catalog order.
					selectedModel =
						providerModels.find((model) => model.id === defaultModelId) ??
						(providerId === "radius" ? providerModels[0] : undefined);
					if (!selectedModel) {
						selectionError = `${actionLabel}, but its default model "${defaultModelId}" is not available. Use /model to select a model.`;
					} else {
						try {
							await this.session.setModel(selectedModel, { persist: true });
						} catch (error: unknown) {
							selectedModel = undefined;
							const errorMessage = error instanceof Error ? error.message : String(error);
							selectionError = `${actionLabel}, but selecting its default model failed: ${errorMessage}. Use /model to select a model.`;
						}
					}
				}
			}

			await this.updateAvailableProviderCount();
			this.footer.invalidate();
			this.updateEditorBorderColor();
			if (selectedModel) {
				this.showStatus(`${actionLabel}. Selected ${selectedModel.id}. Credentials saved to ${getAuthPath()}`);
				void this.maybeWarnAboutAnthropicSubscriptionAuth(selectedModel);
			} else if (selectionStatus) {
				this.showStatus(`${selectionStatus} Credentials saved to ${getAuthPath()}`);
				void this.maybeWarnAboutAnthropicSubscriptionAuth();
			} else {
				this.showStatus(`${actionLabel}. Credentials saved to ${getAuthPath()}`);
				if (selectionError) {
					this.showError(selectionError);
				} else {
					void this.maybeWarnAboutAnthropicSubscriptionAuth();
				}
			}
		};
		if (deferSelection) {
			this.showStatus(`${actionLabel}. Credentials saved to ${getAuthPath()}. Refreshing model catalog…`);
		} else {
			await finishAuthentication();
		}

		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 15_000);
		void session.modelRuntime
			.refresh({ providers: [providerId], signal: controller.signal })
			.then(async (result) => {
				if (result.aborted) {
					this.showWarning(`${actionLabel}, but its model catalog refresh timed out; using cached models.`);
				} else if (result.errors.size > 0) {
					this.showWarning(`${actionLabel}, but its model catalog could not be refreshed; using cached models.`);
				}
				// Do not replace a model or session selected while the refresh was running.
				if (deferSelection && this.session === session && session.model === previousModel) {
					await finishAuthentication();
				}
				this.updateAvailableProviderCount();
				this.footer.invalidate();
				this.ui.requestRender();
			})
			.catch((error: unknown) => {
				this.showWarning(
					`${actionLabel}, but its model catalog could not be refreshed: ${error instanceof Error ? error.message : String(error)}`,
				);
			})
			.finally(() => clearTimeout(timeout));
	}

	private showAmbientAuthDialog(providerOption: AuthSelectorProvider, onBack?: () => void): void {
		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		const dialog = new LoginDialogComponent(
			this.ui,
			providerOption.id,
			() => {
				restoreEditor();
				onBack?.();
			},
			providerOption.name,
			`${providerOption.name} setup`,
		);
		dialog.showInfo(
			`${providerOption.method?.name ?? "Authentication"} is configured outside ${APP_NAME}.`,
			[],
			true,
		);

		this.editorContainer.clear();
		this.editorContainer.addChild(dialog);
		this.ui.setFocus(dialog);
		this.ui.requestRender();
	}

	private async showApiKeyLoginDialog(providerId: string, providerName: string, onBack?: () => void): Promise<void> {
		const previousModel = this.session.model;

		const dialog = new LoginDialogComponent(
			this.ui,
			providerId,
			(_success, _message) => {
				// Completion handled below
			},
			providerName,
		);

		if (providerId === "amazon-bedrock") {
			dialog.showDetails([
				theme.fg("text", "You can also use an AWS profile, IAM keys, or role-based credentials."),
				theme.fg("muted", "See:"),
				theme.fg("accent", `  ${path.join(getDocsPath(), "providers.md")}`),
			]);
		}

		this.editorContainer.clear();
		this.editorContainer.addChild(dialog);
		this.ui.setFocus(dialog);
		this.ui.requestRender();

		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		try {
			await this.loginProvider(dialog, providerId, providerName, "api_key");
			restoreEditor();
			const modelBeforeLogin = this.session.model;
			await this.completeProviderAuthentication(providerId, providerName, "api_key", previousModel);
			// Login picks a new default model only for a provider it did not know;
			// otherwise the session keeps its model and a live limit stays with it.
			if (this.session.model !== modelBeforeLogin) this.dropContextLimitOverride();
		} catch (error: unknown) {
			restoreEditor();
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (error instanceof CredentialSynchronizationError) {
				this.showError(
					`Saved API key for ${providerName}, but local model state could not be synchronized: ${errorMsg}`,
				);
			} else if (errorMsg === "Login cancelled") {
				onBack?.();
			} else {
				this.showError(`Failed to save API key for ${providerName}: ${errorMsg}`);
			}
		}
	}

	private showAuthSelect(
		dialog: LoginDialogComponent,
		prompt: Extract<AuthPrompt, { type: "select" }>,
		providerId: string,
	): Promise<string> {
		return new Promise((resolve, reject) => {
			const restoreDialog = () => {
				this.editorContainer.clear();
				this.editorContainer.addChild(dialog);
				this.ui.setFocus(dialog);
				this.ui.requestRender();
			};
			const labels = prompt.options.map((option) => option.label);
			const selector = new ExtensionSelectorComponent(
				prompt.message,
				labels,
				(optionLabel) => {
					restoreDialog();
					const id = prompt.options.find((option) => option.label === optionLabel)?.id;
					if (id) resolve(id);
					else reject(new Error("Login cancelled"));
				},
				() => {
					restoreDialog();
					reject(new Error("Login cancelled"));
				},
				{ description: providerId === RADIUS_PROVIDER_ID ? RADIUS_LOGIN_INTRO : undefined },
			);
			this.editorContainer.clear();
			this.editorContainer.addChild(selector);
			this.ui.setFocus(selector);
			this.ui.requestRender();
		});
	}

	private async showAuthPrompt(dialog: LoginDialogComponent, prompt: AuthPrompt, providerId: string): Promise<string> {
		let response: Promise<string>;
		if (prompt.type === "select") {
			response = this.showAuthSelect(dialog, prompt, providerId);
		} else if (prompt.type === "manual_code") {
			response = dialog.showManualInput(prompt.message);
		} else {
			response = dialog.showPrompt(prompt.message, prompt.placeholder);
		}
		if (!prompt.signal) return response;
		if (prompt.signal.aborted) throw new Error("Login cancelled");
		const signal = prompt.signal;
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<string>((_resolve, reject) => {
			onAbort = () => reject(new Error("Login cancelled"));
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			return await Promise.race([response, aborted]);
		} finally {
			if (onAbort) signal.removeEventListener("abort", onAbort);
		}
	}

	private notifyAuthDialog(dialog: LoginDialogComponent, event: AuthEvent): void {
		if (event.type === "auth_url") {
			dialog.showAuth(event.url, event.instructions);
		} else if (event.type === "device_code") {
			dialog.showDeviceCode(event);
			dialog.showWaiting("Waiting for authentication...");
		} else if (event.type === "info") {
			dialog.showInfo(event.message, event.links);
		} else {
			dialog.showProgress(event.message);
		}
	}

	private async loginProvider(
		dialog: LoginDialogComponent,
		providerId: string,
		providerName: string,
		method: "api_key" | "oauth",
	): Promise<void> {
		this.programStatus.setBlocked("login", { kind: "auth", message: `Log in to ${providerName}` });
		try {
			await this.session.modelRuntime.login(
				providerId,
				method,
				{
					signal: dialog.signal,
					prompt: (prompt) => this.showAuthPrompt(dialog, prompt, providerId),
					notify: (event) => this.notifyAuthDialog(dialog, event),
				},
				{ getDeviceId: () => this.settingsManager.getOrCreateDeviceId() },
			);
		} finally {
			this.programStatus.setBlocked("login", undefined);
		}
	}

	private async showLoginDialog(providerId: string, providerName: string, onBack?: () => void): Promise<void> {
		const previousModel = this.session.model;
		// A provider's own sign-in wording (e.g. "Sign in with ChatGPT") replaces the generic "Login to <provider>".
		const loginLabel = this.session.modelRuntime.getProvider(providerId)?.auth.oauth?.loginLabel;
		const dialog = new LoginDialogComponent(
			this.ui,
			providerId,
			(_success, _message) => {},
			providerName,
			loginLabel,
		);
		this.editorContainer.clear();
		this.editorContainer.addChild(dialog);
		this.ui.setFocus(dialog);
		this.ui.requestRender();

		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		try {
			await this.loginProvider(dialog, providerId, providerName, "oauth");
			restoreEditor();
			const modelBeforeLogin = this.session.model;
			await this.completeProviderAuthentication(providerId, providerName, "oauth", previousModel);
			// Login picks a new default model only for a provider it did not know;
			// otherwise the session keeps its model and a live limit stays with it.
			if (this.session.model !== modelBeforeLogin) this.dropContextLimitOverride();
			if (providerId === RADIUS_PROVIDER_ID) this.offerRadiusMcpServer(providerId, providerName);
		} catch (error: unknown) {
			restoreEditor();
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (error instanceof CredentialSynchronizationError) {
				this.showError(
					`Logged in to ${providerName}, but local model state could not be synchronized: ${errorMsg}`,
				);
			} else if (errorMsg === "Login cancelled") {
				onBack?.();
			} else {
				this.showError(`Failed to login to ${providerName}: ${errorMsg}`);
			}
		}
	}

	/**
	 * Offer to point the Radius MCP server in the global mcp.json at the Radius login, adding the server
	 * when missing. Nothing is asked when a global server already uses this login.
	 */
	private offerRadiusMcpServer(providerId: string, providerName: string): void {
		const plan = planRadiusMcpServer(providerId, getAgentDir(), this.sessionManager.getCwd());
		if (!plan) return;
		const { mcpPath, name, config } = plan;

		this.showSelector((done) => {
			const selector = new ExtensionSelectorComponent(
				`Configure ${providerName} MCP in ${mcpPath}?`,
				["Yes", "No"],
				(option) => {
					done();
					if (option !== "Yes") return;
					try {
						addMcpServerConfig(mcpPath, name, config);
					} catch (error: unknown) {
						this.showError(
							`Could not update ${mcpPath}: ${error instanceof Error ? error.message : String(error)}`,
						);
						return;
					}
					// The MCP extension reads mcp.json when the session starts.
					void this.handleReloadCommand();
				},
				() => {
					done();
					this.ui.requestRender();
				},
			);
			return { component: selector, focus: selector };
		});
	}

	// =========================================================================
	// Command handlers
	// =========================================================================

	private async handleReloadCommand(): Promise<void> {
		if (this.session.isStreaming) {
			this.showWarning("Wait for the current response to finish before reloading.");
			return;
		}
		if (this.session.isCompacting) {
			this.showWarning("Wait for compaction to finish before reloading.");
			return;
		}

		// Only the mounted tab's session reloads, so only that tab's extensions go away: a reset
		// without a tab would dispose the dialogs the other tabs still wait on, and their awaits
		// never settle.
		this.resetExtensionUI(this.activeTabIdForUi);

		const reloadBox = new Container();
		const borderColor = (s: string) => theme.fg("border", s);
		reloadBox.addChild(new DynamicBorder(borderColor));
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(
			new ThemedText(
				() => theme.fg("muted", "Reloading keybindings, extensions, skills, prompts, themes, and context files..."),
				1,
				0,
			),
		);
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(new DynamicBorder(borderColor));

		const previousEditor = this.editor;
		this.editorContainer.clear();
		this.editorContainer.addChild(reloadBox);
		this.ui.setFocus(reloadBox);
		this.ui.requestRender(true);
		await new Promise((resolve) => process.nextTick(resolve));

		const dismissReloadBox = (editor: Component) => {
			this.editorContainer.clear();
			this.editorContainer.addChild(editor);
			this.ui.setFocus(editor);
			this.ui.requestRender();
		};

		let chatRestoredBeforeSessionStart = false;
		let reloadBoxDismissed = false;
		const restoreChatBeforeSessionStart = () => {
			if (chatRestoredBeforeSessionStart) {
				return;
			}
			this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
			this.outputPad = this.settingsManager.getOutputPad();
			this.rebuildChatFromMessages();
			chatRestoredBeforeSessionStart = true;
		};

		try {
			await this.session.reload({ beforeSessionStart: restoreChatBeforeSessionStart });
			restoreChatBeforeSessionStart();
			this.dropContextLimitOverride();
			this.keybindings.reload();
			const activeHeader = this.customHeader ?? this.builtInHeader;
			if (isExpandable(activeHeader)) {
				activeHeader.setExpanded(this.toolOutputExpanded);
			}
			setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
			this.applyRuntimeSettings();
			this.themeController.applyFromSettings();
			this.setupAutocompleteProvider();
			const runner = this.session.extensionRunner;
			this.setupExtensionShortcuts(runner);
			this.showLoadedResources({
				force: false,
				showDiagnosticsWhenQuiet: true,
			});
			const savedImplicitProjectTrust = this.maybeSaveImplicitProjectTrustAfterReload();
			const modelsJsonError = this.session.modelRuntime.getError();
			if (modelsJsonError) {
				this.showWarning(`models.json error: ${modelsJsonError}`);
			}
			const keybindingsError = this.keybindings.getLoadError();
			if (keybindingsError) {
				this.showWarning(keybindingsError);
			}
			this.showStatus(
				savedImplicitProjectTrust
					? "Reloaded keybindings, extensions, skills, prompts, themes, and context files; saved project trust"
					: "Reloaded keybindings, extensions, skills, prompts, themes, and context files",
			);
			dismissReloadBox(this.editor as Component);
			reloadBoxDismissed = true;
		} catch (error) {
			if (!reloadBoxDismissed) {
				dismissReloadBox(previousEditor as Component);
			}
			this.showError(`Reload failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private async handleExportCommand(text: string): Promise<void> {
		const outputPath = this.getPathCommandArgument(text, "/export");

		try {
			if (outputPath?.endsWith(".jsonl")) {
				const filePath = this.session.exportToJsonl(outputPath);
				this.showStatus(`Session exported to: ${filePath}`);
			} else {
				const filePath = await this.session.exportToHtml(outputPath, {
					themeName: theme.name,
				});
				this.showStatus(`Session exported to: ${filePath}`);
			}
		} catch (error: unknown) {
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	private getPathCommandArgument(text: string, command: "/export" | "/import"): string | undefined {
		if (text === command) {
			return undefined;
		}
		if (!text.startsWith(`${command} `)) {
			return undefined;
		}

		const argsString = text.slice(command.length + 1).trimStart();
		if (!argsString) {
			return undefined;
		}

		const firstChar = argsString[0];
		if (firstChar === '"' || firstChar === "'") {
			const closingQuoteIndex = argsString.indexOf(firstChar, 1);
			if (closingQuoteIndex < 0) {
				return undefined;
			}
			return argsString.slice(1, closingQuoteIndex);
		}

		const firstWhitespaceIndex = argsString.search(/\s/);
		if (firstWhitespaceIndex < 0) {
			return argsString;
		}
		return argsString.slice(0, firstWhitespaceIndex);
	}

	private async handleImportCommand(text: string): Promise<void> {
		const inputPath = this.getPathCommandArgument(text, "/import");
		if (!inputPath) {
			this.showError("Usage: /import <path.jsonl>");
			return;
		}

		const confirmed = await this.showExtensionConfirm(
			"Import session",
			`Replace current session with ${inputPath}?`,
			undefined,
			this.activeTabIdForUi,
		);
		if (!confirmed) {
			this.showStatus("Import cancelled");
			return;
		}

		try {
			this.clearStatusIndicator();
			const result = await this.runtimeHost.importFromJsonl(inputPath);
			if (result.cancelled) {
				this.showStatus("Import cancelled");
				return;
			}
			this.showStatus(`Session imported from: ${inputPath}`);
		} catch (error: unknown) {
			if (error instanceof MissingSessionCwdError) {
				switch (await this.promptForMissingSessionCwd(error)) {
					case "continue": {
						const result = await this.runtimeHost.importFromJsonl(inputPath, error.issue.fallbackCwd);
						this.showStatus(result.cancelled ? "Import cancelled" : `Session imported from: ${inputPath}`);
						return;
					}
					case "fork": {
						const result = await this.switchToForkedSession(inputPath, error.issue.fallbackCwd);
						if (result.cancelled) this.showStatus("Import cancelled");
						return;
					}
					case undefined:
						this.showStatus("Import cancelled");
						return;
				}
			}
			if (error instanceof SessionImportFileNotFoundError) {
				this.showError(`Failed to import session: ${error.message}`);
				return;
			}
			await this.handleFatalRuntimeError("Failed to import session", error);
		}
	}

	private async handleShareCommand(): Promise<void> {
		await shareSession({
			session: this.session,
			ui: this.ui,
			editorContainer: this.editorContainer,
			editor: this.editor,
			showStatus: (message) => this.showStatus(message),
			showError: (message) => this.showError(message),
		});
	}

	private async handleBugCommand(hint: string | undefined): Promise<void> {
		await reportBug(
			{
				session: this.session,
				ui: this.ui,
				editorContainer: this.editorContainer,
				editor: this.editor,
				keybindings: this.keybindings,
				showStatus: (message) => this.showStatus(message),
				showError: (message) => this.showError(message),
			},
			hint,
		);
	}

	private async handleCopyCommand(options: { preferSelection?: boolean } = {}): Promise<void> {
		if (
			options.preferSelection &&
			this.ui instanceof TuiAltScreen &&
			!this.ui.getCopyOnSelect() &&
			this.ui.hasActiveSelection()
		) {
			await this.ui.copyActiveSelectionToClipboard();
			return;
		}

		const text = this.session.getLastAssistantText();
		if (!text) {
			this.showError("No agent messages to copy yet.");
			return;
		}

		try {
			await copyToClipboard(text);
			this.notifyToast("success", copyConfirmation(countGraphemes(text)));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.showError(message);
			this.notifyToast("error", copyFailure(message));
		}
	}

	private handleNameCommand(text: string): void {
		const name = text.replace(/^\/name\s*/, "").trim();
		if (!name) {
			const currentName = this.sessionManager.getSessionName();
			if (currentName) {
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(new ThemedText(() => theme.fg("dim", `Session name: ${currentName}`), 1, 0));
			} else {
				this.showWarning("Usage: /name <name>");
			}
			this.ui.requestRender();
			return;
		}

		this.session.setSessionName(name);
		const sessionName = this.sessionManager.getSessionName();
		if (sessionName !== name) {
			this.showWarning(`Session name was normalized from ${JSON.stringify(name)} to ${JSON.stringify(sessionName)}`);
		}
		this.chatContainer.addChild(new Spacer(1));
		const displayName = sessionName ?? name;
		this.chatContainer.addChild(new ThemedText(() => theme.fg("dim", `Session name set: ${displayName}`), 1, 0));
		this.ui.requestRender();
	}

	private handleSessionCommand(): void {
		const stats = this.session.getSessionStats();
		const sessionName = this.sessionManager.getSessionName();
		const entries = this.sessionManager.getEntries();
		const cacheWaste = computeCacheWaste(entries, this.session.modelRuntime);

		// Cost/token totals per provider/model actually used (e.g. OpenRouter `auto`
		// resolves to a concrete responseModel). Usage without model attribution is
		// grouped separately so the breakdown reconciles with the session total.
		const usageBreakdown = getUsageCostBreakdown(entries);

		// Snapshot the stats; the text is built on demand so it follows theme changes.
		const cacheWarmingStatus = this.session.cacheWarmingStatus;
		const cacheWarmingMode = this.settingsManager.getCacheWarmingMode();
		const model = this.session.model;
		const selectedModelKey = `${model?.provider}/${model?.id}`;
		const renderInfo = (): string => {
			let info = `${theme.bold("Session Info")}\n\n`;
			if (sessionName) {
				info += `${theme.fg("dim", "Name:")} ${sessionName}\n`;
			}
			info += `${theme.fg("dim", "File:")} ${stats.sessionFile ?? "In-memory"}\n`;
			info += `${theme.fg("dim", "ID:")} ${stats.sessionId}\n\n`;
			info += `${theme.bold("Messages")}\n`;
			info += `${theme.fg("dim", "Total:")} ${stats.totalMessages}\n`;
			info += `${theme.fg("dim", "User:")} ${stats.userMessages}\n`;
			info += `${theme.fg("dim", "Assistant:")} ${stats.assistantMessages}\n`;
			info += `${theme.fg("dim", "Tools:")} ${stats.toolCalls} calls, ${stats.toolResults} results\n\n`;
			info += `${theme.bold("Tokens")}\n`;
			// "Input" is the full prompt volume. With cache activity, split it into
			// cached (served from cache) vs uncached (everything else) - the only
			// provider-independent split. Cache writes, where reported, are a detail
			// of the uncached portion.
			const { input, cacheRead, cacheWrite } = stats.tokens;
			const promptTokens = input + cacheRead + cacheWrite;
			info += `${theme.fg("dim", "Input:")} ${promptTokens.toLocaleString()}\n`;
			if (promptTokens > 0 && (cacheRead > 0 || cacheWrite > 0)) {
				const hitRate = theme.fg("dim", `(${((cacheRead / promptTokens) * 100).toFixed(1)}%)`);
				info += `  ${theme.fg("dim", "Cached:")} ${cacheRead.toLocaleString()} ${hitRate}\n`;
				const written =
					cacheWrite > 0 ? ` ${theme.fg("dim", `(${cacheWrite.toLocaleString()} written to cache)`)}` : "";
				info += `  ${theme.fg("dim", "Uncached:")} ${(input + cacheWrite).toLocaleString()}${written}\n`;
			}
			info += `${theme.fg("dim", "Output:")} ${stats.tokens.output.toLocaleString()}\n`;
			info += `${theme.fg("dim", "Total:")} ${stats.tokens.total.toLocaleString()}\n`;

			info += `\n${theme.bold("Cache Warming")}\n`;
			info += `${theme.fg("dim", "Mode:")} ${cacheWarmingMode}\n`;
			info += `${theme.fg("dim", "Status:")} ${cacheWarmingStatus ? formatCacheWarmingStatus(cacheWarmingStatus) : "Inactive (cache warming unavailable)"}\n`;
			const decision = cacheWarmingStatus?.decision;
			if (decision?.economicsAvailable) {
				info += `${theme.fg("dim", "Cache miss penalty:")} $${decision.missCost.toFixed(3)}\n`;
				info += `${theme.fg("dim", "Refresh cost:")} $${decision.warmCost.toFixed(3)}\n`;
			}

			if (stats.cost > 0 || cacheWaste.missedTokens > 0) {
				info += `\n${theme.bold("Cost")}\n`;
				info += `${theme.fg("dim", "Total:")} $${stats.cost.toFixed(3)}`;
				// A single entry repeats the total, unless it names a model other than the selected one.
				if (usageBreakdown.length > 1 || usageBreakdown[0]?.key !== selectedModelKey) {
					for (const entry of usageBreakdown) {
						info += `\n  ${theme.fg("dim", `${entry.key}:`)} $${entry.cost.toFixed(3)} ${theme.fg("dim", `(${formatTokens(entry.tokens)} tokens)`)}`;
					}
				}
				if (cacheWaste.missedTokens > 0) {
					const missLabel = cacheWaste.missCount === 1 ? "1 miss" : `${cacheWaste.missCount} misses`;
					const detail = `${cacheWaste.missedTokens.toLocaleString()} tokens, ${missLabel}`;
					info +=
						cacheWaste.missedCost >= 0.0001
							? `\n${theme.fg("dim", "Cache Re-billed:")} $${cacheWaste.missedCost.toFixed(3)} ${theme.fg("dim", `(${detail})`)}`
							: `\n${theme.fg("dim", "Cache Re-billed:")} ${detail}`;
				}
			}
			return info;
		};

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new ThemedText(renderInfo, 1, 0));
		this.ui.requestRender();
	}

	private handleChangelogCommand(): void {
		const changelogPath = getChangelogPath();
		const allEntries = parseChangelog(changelogPath);

		const changelogMarkdown =
			allEntries.length > 0
				? allEntries
						.reverse()
						.map((e) => normalizeChangelogLinks(e.content, e))
						.join("\n\n")
				: "No changelog entries found.";

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder());
		this.chatContainer.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "What's New")), 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(this.createChangelogMarkdown(changelogMarkdown, 1, 1));
		this.chatContainer.addChild(new DynamicBorder());
		this.ui.requestRender();
	}

	/**
	 * Get capitalized display string for an app keybinding action.
	 */
	private getAppKeyDisplay(action: AppKeybinding): string {
		return keyDisplayText(action);
	}

	/**
	 * Get capitalized display string for an editor keybinding action.
	 */
	private getEditorKeyDisplay(action: Keybinding): string {
		return keyDisplayText(action);
	}

	private handleHotkeysCommand(): void {
		// Navigation keybindings
		const cursorUp = this.getEditorKeyDisplay("tui.editor.cursorUp");
		const cursorDown = this.getEditorKeyDisplay("tui.editor.cursorDown");
		const cursorLeft = this.getEditorKeyDisplay("tui.editor.cursorLeft");
		const cursorRight = this.getEditorKeyDisplay("tui.editor.cursorRight");
		const cursorWordLeft = this.getEditorKeyDisplay("tui.editor.cursorWordLeft");
		const cursorWordRight = this.getEditorKeyDisplay("tui.editor.cursorWordRight");
		const cursorLineStart = this.getEditorKeyDisplay("tui.editor.cursorLineStart");
		const cursorLineEnd = this.getEditorKeyDisplay("tui.editor.cursorLineEnd");
		const jumpForward = this.getEditorKeyDisplay("tui.editor.jumpForward");
		const jumpBackward = this.getEditorKeyDisplay("tui.editor.jumpBackward");
		const pageUp = this.getEditorKeyDisplay("tui.editor.pageUp");
		const pageDown = this.getEditorKeyDisplay("tui.editor.pageDown");

		// Editing keybindings
		const submit = this.getEditorKeyDisplay("tui.input.submit");
		const newLine = this.getEditorKeyDisplay("tui.input.newLine");
		const deleteWordBackward = this.getEditorKeyDisplay("tui.editor.deleteWordBackward");
		const deleteWordForward = this.getEditorKeyDisplay("tui.editor.deleteWordForward");
		const deleteToLineStart = this.getEditorKeyDisplay("tui.editor.deleteToLineStart");
		const deleteToLineEnd = this.getEditorKeyDisplay("tui.editor.deleteToLineEnd");
		const yank = this.getEditorKeyDisplay("tui.editor.yank");
		const yankPop = this.getEditorKeyDisplay("tui.editor.yankPop");
		const undo = this.getEditorKeyDisplay("tui.editor.undo");
		const tab = this.getEditorKeyDisplay("tui.input.tab");
		const cancelAutocomplete = this.getEditorKeyDisplay("tui.select.cancel");

		// App keybindings
		const interrupt = this.getAppKeyDisplay("app.interrupt");
		const clear = this.getAppKeyDisplay("app.clear");
		const exit = this.getAppKeyDisplay("app.exit");
		const quit = this.getAppKeyDisplay("app.quit");
		const palette = this.getAppKeyDisplay("app.palette");
		const jumpTab = this.getAppKeyDisplay("app.tab.jump");
		const jumpNonIdle = this.getAppKeyDisplay("app.tabJump.toggleNonIdle");
		const suspend = this.getAppKeyDisplay("app.suspend");
		const cycleThinkingLevel = this.getAppKeyDisplay("app.thinking.cycle");
		const selectModel = this.getAppKeyDisplay("app.model.select");
		const expandTools = this.getAppKeyDisplay("app.tools.expand");
		const toggleThinking = this.getAppKeyDisplay("app.thinking.toggle");
		const externalEditor = this.getAppKeyDisplay("app.editor.external");
		const cycleModelBackward = this.getAppKeyDisplay("app.model.cycleBackward");
		const copyMessage = this.getAppKeyDisplay("app.message.copy");
		const followUp = this.getAppKeyDisplay("app.message.followUp");
		const dequeue = this.getAppKeyDisplay("app.message.dequeue");
		const pasteImage = this.getAppKeyDisplay("app.clipboard.pasteImage");

		let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${newLine}\` | New line${process.platform === "win32" ? " (Ctrl+Enter on Windows Terminal)" : ""} |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${cancelAutocomplete}\` | Cancel autocomplete |
| \`${interrupt}\` | Abort streaming or running bash command |
| \`${clear}\` | Clear editor (first) / exit (second) |
| \`${exit}\` | Exit (when editor is empty) |
| \`${quit}\` | Quit (asks first) |
| \`${palette}\` | Open command palette |
| \`${jumpTab}\` | Open tab jump overlay |
| \`${jumpNonIdle}\` | Toggle the tab jump non-idle filter |
| \`${suspend}\` | Suspend to background |
| \`${cycleThinkingLevel}\` | Cycle thinking level |
| \`${cycleModelBackward}\` | Cycle to previous model |
| \`${selectModel}\` | Open model selector |
| \`${expandTools}\` | Toggle tool output expansion |
| \`${toggleThinking}\` | Toggle thinking block visibility (taken by Tab Jump; rebind it to use it) |
| \`${externalEditor}\` | Edit message in external editor |
| \`${copyMessage}\` | Copy selection or last assistant message |
| \`${followUp}\` | Queue follow-up message (rounds merge while the agent runs) |
| \`${dequeue}\` | Edit queued messages: steer / follow-up pick when both are queued (\`${dequeue},S\` / \`${dequeue},F\`) |
| \`${interrupt}\` | Abort / send queued steer messages now |
| \`${pasteImage}\` | Paste files on macOS, images, or text from clipboard |
| \`/\` | Slash commands |
| \`!\` | Run bash command |
| \`!!\` | Run bash command (excluded from context) |
`;

		// Add extension-registered shortcuts
		const extensionRunner = this.session.extensionRunner;
		const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
		if (shortcuts.size > 0) {
			hotkeys += `
**Extensions**
| Key | Action |
|-----|--------|
`;
			for (const [key, shortcut] of shortcuts) {
				const description = shortcut.description ?? shortcut.extensionPath;
				const keyDisplay = formatKeyText(key, { capitalize: true });
				hotkeys += `| \`${keyDisplay}\` | ${description} |\n`;
			}
		}

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder());
		this.chatContainer.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "Keyboard Shortcuts")), 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Markdown(hotkeys.trim(), 1, 1, this.getMarkdownThemeWithSettings()));
		this.chatContainer.addChild(new DynamicBorder());
		this.ui.requestRender();
	}

	/**
	 * `/new`: replace the active tab's session with a fresh file, keeping the tab, its workdir, its
	 * model and its thinking level. Refused while a turn or a bash command runs.
	 */
	private async handleClearCommand(): Promise<void> {
		// Bash is checked first: a running bash command also reports streaming.
		if (this.session.isBashRunning) {
			this.showWarning(bashAlreadyRunningWarning());
			return;
		}
		if (this.session.isStreaming) {
			this.showWarning("Wait for the current response to finish before clearing the session.");
			return;
		}
		this.clearStatusIndicator();
		// The replacement rebuilds the runtime and awaits, while keys keep arriving. Read the tab
		// that asked before awaiting, so its chip color, its queued rounds and the banner stay on it
		// instead of landing on whichever tab is focused when the replacement settles.
		const requestingTab = this.tabManager?.activeTab();
		const requestingQueue = requestingTab ? this.followUpStates.get(requestingTab.id) : this.followUpState;
		try {
			const result = await this.runtimeHost.newSession({
				// A cleared session keeps the outgoing header's parent, so the two stay siblings.
				parentSession: this.session.sessionManager.getHeader()?.parentSession,
			});
			if (result.cancelled) {
				return;
			}
			// The chip color is keyed by session id, and a cleared session has none. A tab closed while
			// the replacement ran is gone from the manager, which refuses a color for an unknown id.
			if (requestingTab && this.tabManager?.get(requestingTab.id) === requestingTab) {
				this.tabManager.setColor(requestingTab.id, undefined);
			}
			// The new conversation owns nothing from the old queue.
			if (requestingQueue) {
				discardFollowUps(requestingQueue);
				requestingQueue.pendingSteer = [];
			}
			// The transcript and the queue box belong to the tab on screen; a tab that is no longer
			// mounted keeps its own surfaces for its next visit. Without a tab manager there is one
			// session, which is the mounted one.
			const requestingTabIsMounted =
				this.tabManager === undefined ||
				(requestingTab !== undefined && !this.homeSelection.active && this.activeTabIdForUi === requestingTab.id);
			if (!requestingTabIsMounted) return;
			this.updatePendingMessagesDisplay();
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new ThemedText(() => theme.fg("accent", "✓ New session started"), 1, 1));
			this.ui.requestRender();
		} catch (error: unknown) {
			await this.handleFatalRuntimeError("Failed to create session", error);
		}
	}

	private handleDebugCommand(): void {
		const width = this.ui.terminal.columns;
		const height = this.ui.terminal.rows;
		const allLines = this.ui.render(width);

		const debugLogPath = getDebugLogPath();
		const debugData = [
			`Debug output at ${new Date().toISOString()}`,
			`Terminal: ${width}x${height}`,
			`Total lines: ${allLines.length}`,
			"",
			"=== All rendered lines with visible widths ===",
			...allLines.map((line, idx) => {
				const vw = visibleWidth(line);
				const escaped = JSON.stringify(line);
				return `[${idx}] (w=${vw}) ${escaped}`;
			}),
			"",
			"=== Agent messages (JSONL) ===",
			...this.session.messages.map((msg) => JSON.stringify(msg)),
			"",
		].join("\n");

		fs.mkdirSync(path.dirname(debugLogPath), { recursive: true });
		fs.writeFileSync(debugLogPath, debugData);

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(
			new ThemedText(() => `${theme.fg("accent", "✓ Debug log written")}\n${theme.fg("muted", debugLogPath)}`, 1, 1),
		);
		this.ui.requestRender();
	}

	private handleArminSaysHi(): void {
		if (playArmin3d(this.renderer)) return;
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new ArminComponent(this.ui));
		this.ui.requestRender();
	}

	/** Plays the Pi to Radius easter egg. It offers the Radius login only when Radius is not signed in yet. */
	private playRadius(): boolean {
		if (this.session.modelRuntime.getProviderAuthStatus(RADIUS_PROVIDER_ID).configured) {
			return playRadius3d(this.renderer, undefined);
		}
		return playRadius3d(this.renderer, () => {
			this.handleLoginCommand(RADIUS_PROVIDER_ID).catch((error: unknown) => {
				this.showError(`Radius login failed: ${error instanceof Error ? error.message : String(error)}`);
			});
		});
	}

	private handleDementedDelves(): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new EarendilAnnouncementComponent());
		this.ui.requestRender();
	}

	private async handleBashCommand(command: string, excludeFromContext = false): Promise<void> {
		// A `user_bash` handler can await, and a tab switch during that await moves the runtime host,
		// the session and the transcript to the tab in front. The command, its working directory and
		// its recorded result stay with the tab that submitted it.
		const owningBashSession = this.session;
		const owningBashTabId = this.activeTabIdForUi;
		const extensionRunner = owningBashSession.extensionRunner;

		notifySessionBashStart(owningBashSession);
		try {
			// Emit user_bash event to let extensions intercept
			let eventResult: UserBashEventResult | undefined;
			try {
				eventResult = await extensionRunner.emitUserBash({
					type: "user_bash",
					command,
					excludeFromContext,
					cwd: owningBashSession.sessionManager.getCwd(),
				});
			} catch {
				// The extension runner already reported the error. Do not fall back to local execution.
				return;
			}

			// The await above accepts input: paint the block only while the submitting tab is still the one
			// on screen, because a tab behind another one rebuilds it from the recorded result. Per-call
			// component: the await also lets another tab start its own `!` command, so the output callback
			// and the completion below must reach the component this call created.
			const ownsSurface = this.activeTabIdForUi === owningBashTabId;
			const component = ownsSurface
				? new BashExecutionComponent(command, this.ui, excludeFromContext, this.outputPad)
				: undefined;
			component?.setExpanded(this.toolOutputExpanded);
			// Park the block above the composer while the owning tab is streaming, else put it in chat.
			const attachComponent = (): void => {
				if (!component) return;
				if (owningBashSession.isStreaming) this.parkPendingBashComponent(component);
				else this.chatContainer.addChild(component);
			};

			// If extension returned a full result, use it directly
			if (eventResult?.result) {
				const result = eventResult.result;

				if (component) {
					attachComponent();
					// Show output and complete
					if (result.output) {
						component.appendOutput(result.output);
					}
					component.setComplete(
						result.exitCode,
						result.cancelled,
						result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined,
						result.fullOutputPath,
						result.fullOutputError,
					);
				}

				// Record the result in session
				owningBashSession.recordBashResult(command, result, { excludeFromContext });
				this.ui.requestRender();
				return;
			}

			// Normal execution path (possibly with custom operations)
			attachComponent();
			this.ui.requestRender();

			try {
				const result = await owningBashSession.executeBash(
					command,
					(chunk) => {
						if (!component) return;
						component.appendOutput(chunk);
						this.ui.requestRender();
					},
					{ excludeFromContext, operations: eventResult?.operations },
				);

				component?.setComplete(
					result.exitCode,
					result.cancelled,
					result.truncated ? ({ truncated: true, content: result.output } as TruncationResult) : undefined,
					result.fullOutputPath,
					result.fullOutputError,
				);
			} catch (error) {
				component?.setComplete(undefined, false);
				this.showError(`Bash command failed: ${error instanceof Error ? error.message : "Unknown error"}`);
			}

			this.ui.requestRender();
		} finally {
			notifySessionBashEnd(owningBashSession);
		}
	}

	private async handleCompactCommand(args = ""): Promise<void> {
		const session = this.session;
		const tab = this.tabManager?.getActive();
		const availableModels = [...session.modelRuntime.getAvailableSnapshot()];
		const { modelRef, unknownModelRef, instructions } = splitCompactArguments(args, {
			hasModel: (reference) => Boolean(findExactModelReferenceMatch(reference, availableModels)),
			// Every provider the catalog knows, whether or not this session is signed in for it, so an
			// unavailable model is still reported instead of sliding into the instructions.
			hasProvider: (provider) => session.modelRuntime.getProvider(provider) !== undefined,
		});
		if (unknownModelRef) {
			this.showError(`Unknown model: ${unknownModelRef}`);
			return;
		}
		const model = modelRef ? findExactModelReferenceMatch(modelRef, availableModels) : undefined;
		if (modelRef) this.compactionModelRefs.set(session, modelRef);
		this.clearStatusIndicator();

		// Claim synchronously so queued rounds cannot enter before compaction starts.
		this.compactionClaimed = true;
		this.compactionClaimedSession = session;
		try {
			await runInTabConsole(tab, () => session.compact(instructions || undefined, model));
		} catch {
			// A throw before compaction starts never reaches compaction_end, so this is
			// the only place the synchronous claim is released.
			InteractiveMode.releaseCompactionClaim(this, session);
		} finally {
			this.compactionModelRefs.delete(session);
		}
	}

	stop(fullscreenExitOutput = this.settingsManager.getFullscreenExitOutput()): void {
		this.ctlHost?.dispose();
		this.stopMixcodeRedrawLoops();
		this.disposeActiveSelector();
		if (this.settingsManager.getShowTerminalProgress()) {
			this.ui.terminal.setProgress(false);
		}
		this.clearStatusIndicator();
		this.themeController.disableAutoSync();
		InteractiveMode.extensionUiFor(this).stop();
		this.footer.dispose();
		this.footerDataProvider.dispose();
		if (this.unsubscribe) {
			this.unsubscribe();
		}
		if (this.isInitialized) {
			this.stopInteractiveTui(fullscreenExitOutput);
			this.isInitialized = false;
		}
		this.unregisterSignalHandlers();
		// The TUI is gone: give console output back to the terminal, so a report written
		// after this point (startup timings, shutdown hooks) stays readable.
		unwireConsoleSink();
	}

	// =========================================================================
	// MixCode interactive wiring
	// =========================================================================

	/** Lazy construction also supports hosts exercising prototype methods without running the constructor. */
	private static extensionUiFor(mode: InteractiveMode): ExtensionUiController {
		if (mode.extensionUiController) return mode.extensionUiController;
		const controller = new ExtensionUiController({
			get ui() {
				return mode.ui;
			},
			get editor() {
				return mode.editor;
			},
			set editor(value) {
				mode.editor = value;
			},
			get defaultEditor() {
				return mode.defaultEditor;
			},
			get editorContainer() {
				return mode.editorContainer;
			},
			get footer() {
				return mode.footer;
			},
			get footerContainer() {
				return mode.footerContainer;
			},
			get footerDataProvider() {
				return mode.footerDataProvider;
			},
			get headerContainer() {
				return mode.headerContainer;
			},
			get builtInHeader() {
				return mode.builtInHeader;
			},
			get keybindings() {
				return mode.keybindings;
			},
			get autocompleteProvider() {
				return mode.autocompleteProvider;
			},
			get activeSelectorToken() {
				return mode.activeSelectorToken;
			},
			get workingMessage() {
				return mode.workingMessage;
			},
			set workingMessage(value) {
				mode.workingMessage = value;
			},
			get workingVisible() {
				return mode.workingVisible;
			},
			set workingVisible(value) {
				mode.workingVisible = value;
			},
			get workingIndicatorOptions() {
				return mode.workingIndicatorOptions;
			},
			set workingIndicatorOptions(value) {
				mode.workingIndicatorOptions = value;
			},
			get hiddenThinkingLabel() {
				return mode.hiddenThinkingLabel;
			},
			set hiddenThinkingLabel(value) {
				mode.hiddenThinkingLabel = value;
			},
			get toolOutputExpanded() {
				return mode.toolOutputExpanded;
			},
			set toolOutputExpanded(value) {
				mode.toolOutputExpanded = value;
			},
			get settingsManager() {
				return mode.settingsManager;
			},
			get themeController() {
				return mode.themeController;
			},
			setDialogBlocked: (blocked) => mode.programStatus?.setBlocked("extension-dialog", blocked),
			shownTabId: (...args) => mode.shownTabId(...args),
			isHomeActive: () => mode.homeSelection.active,
			getLoadingTab: (id) => mode.tabManager?.get(id),
			disposeActiveSelector: (...args) => mode.disposeActiveSelector(...args),
			setupAutocompleteProvider: (...args) => mode.setupAutocompleteProvider(...args),
			parkFooterForHome: (...args) => mode.parkFooterForHome(...args),
			applyTabWorkingState: (...args) => mode.applyTabWorkingState(...args),
			setWorkingMessage: (...args) => mode.setWorkingMessage(...args),
			resetWorkingMessage: (...args) => mode.resetWorkingMessage(...args),
			setWorkingVisible: (...args) => mode.setWorkingVisible(...args),
			setWorkingIndicator: (...args) => mode.setWorkingIndicator(...args),
			setHiddenThinkingLabel: (...args) => mode.setHiddenThinkingLabel(...args),
			setToolsExpanded: (...args) => mode.setToolsExpanded(...args),
			toggleToolOutputExpansion: (...args) => mode.toggleToolOutputExpansion(...args),
			refreshEditorStatus: (...args) => mode.refreshEditorStatus(...args),
			syncEditorHistory: () => mode.syncEditorHistory(),
			updateTerminalTitle: (...args) => mode.updateTerminalTitle(...args),
			requestWidgetRender: (...args) => mode.requestWidgetRender(...args),
			showError: (...args) => mode.showError(...args),
			showWarning: (...args) => mode.showWarning(...args),
			showStatus: (...args) => mode.showStatus(...args),
			handleTabCycle: (...args) => mode.handleTabCycle(...args),
			tabBarHidden: () => mode.zenHidesTabBar(),
			handleTabJumpShortcut: (...args) => mode.handleTabJumpShortcut(...args),
			handleNewTab: (...args) => mode.handleNewTab(...args),
			handleCloseTab: (...args) => mode.handleCloseTab(...args),
			handlePaletteShortcut: (...args) => mode.handlePaletteShortcut(...args),
			showQuitConfirm: (...args) => mode.showQuitConfirm(...args),
		});
		mode.extensionUiController = controller;
		// Hand-built prototype hosts may provide these collections as own data properties.
		if (Object.hasOwn(mode, "autocompleteProviderWrappers"))
			controller.autocompleteProviderWrappers = mode.autocompleteProviderWrappers;
		if (Object.hasOwn(mode, "tabInteractions")) controller.tabInteractions = mode.tabInteractions;
		if (Object.hasOwn(mode, "extensionTerminalInputSubscriptions"))
			controller.extensionTerminalInputSubscriptions = mode.extensionTerminalInputSubscriptions;
		if (Object.hasOwn(mode, "extensionWidgetsAbove")) controller.extensionWidgetsAbove = mode.extensionWidgetsAbove;
		if (Object.hasOwn(mode, "extensionWidgetsBelow")) controller.extensionWidgetsBelow = mode.extensionWidgetsBelow;
		if (Object.hasOwn(mode, "tabUi")) controller.tabUi = mode.tabUi;
		if (Object.hasOwn(mode, "activeTabIdForUi")) controller.activeTabIdForUi = mode.activeTabIdForUi;
		// Collection replacement during tab handover must reach the host's render callbacks too.
		for (const property of [
			"autocompleteProviderWrappers",
			"tabInteractions",
			"extensionTerminalInputSubscriptions",
			"extensionWidgetsAbove",
			"extensionWidgetsBelow",
			"tabUi",
			"activeTabIdForUi",
		] as const) {
			if (!Object.hasOwn(mode, property)) continue;
			const accessor = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, property);
			if (accessor) Object.defineProperty(mode, property, accessor);
		}
		return controller;
	}

	/** Read live collaborators so prototype hosts and replaced sessions share the same handover. */
	private static handoverFor(mode: InteractiveMode): TabUiHandover {
		if (mode.tabHandover) return mode.tabHandover;
		const ports: TabUiHandoverPorts = {
			tabs: {
				get manager() {
					return mode.tabManager;
				},
			},
			runtime: {
				get current() {
					return mode.runtimeHost;
				},
				set current(value) {
					mode.runtimeHost = value;
				},
				get unsubscribe() {
					return mode.unsubscribe;
				},
				set unsubscribe(value) {
					mode.unsubscribe = value;
				},
				applySettings: () => mode.applyRuntimeSettings(),
				subscribe: () => mode.subscribeToAgent(),
			},
			transcript: {
				get chat() {
					return mode.chatContainer;
				},
				get loaded() {
					return mode.loadedResourcesContainer;
				},
				get pending() {
					return mode.pendingMessagesContainer;
				},
				get pendingTools() {
					return mode.pendingTools;
				},
				get streamingComponent() {
					return mode.streamingComponent;
				},
				set streamingComponent(value) {
					mode.streamingComponent = value;
				},
				get streamingMessage() {
					return mode.streamingMessage;
				},
				set streamingMessage(value) {
					mode.streamingMessage = value;
				},
				beforeCapture: () => mode.clearCompactionHistoryNotice(),
				rebuild: () => mode.renderCurrentSessionState(),
				syncEditorHistory: () => mode.syncEditorHistory(),
				showCompactionHistory: () => mode.showCompactionHistoryNotice(),
				renderEntries: (entries, options) => mode.renderSessionEntries(entries, options),
				resyncQueues: () => mode.resyncQueuedMessageMirrors(),
				updatePending: () => mode.updatePendingMessagesDisplay(),
				scrollAnchor: () => mode.windowedTranscript?.scrollAnchorSnapshot(),
				restoreScrollAnchor: (anchor) => mode.windowedTranscript?.restoreScrollAnchor(anchor),
				snapshotDeferredHistory: () => mode.deferredHistory.snapshot(),
				restoreDeferredHistory: (snapshot) => mode.deferredHistory.restore(snapshot),
			},
			turn: {
				endInterruptArm: () => mode.endInterruptArm(),
				resetRunMarkers: () => InteractiveMode.turnFor(mode).resetRunMarkers(),
			},
			extensions: {
				get controller() {
					return InteractiveMode.extensionUiFor(mode);
				},
				bind: (runtime, backgroundTabId) =>
					InteractiveMode.restoreFor(mode).bindWithCanonicalRename(runtime, backgroundTabId, (r, id) =>
						mode.bindCurrentSessionExtensions({ runtime: r, backgroundTabId: id }),
					),
				setupShortcuts: (runner) => mode.setupExtensionShortcuts(runner),
				showResources: () => mode.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true }),
			},
			view: {
				get ui() {
					return mode.ui;
				},
				get homeActive() {
					return mode.homeSelection.active;
				},
				get hiddenThinkingLabel() {
					return mode.hiddenThinkingLabel;
				},
				set hiddenThinkingLabel(value) {
					mode.hiddenThinkingLabel = value;
				},
				get toolOutputExpanded() {
					return mode.toolOutputExpanded;
				},
				set toolOutputExpanded(value) {
					mode.toolOutputExpanded = value;
				},
				leaveHome: () => mode.leaveHome(),
				showWorking: () => mode.showWorkingStatusIndicator(),
				showCompaction: (reason) => mode.showCompactionStatusIndicator(reason),
				clearWorking: () => mode.clearStatusIndicator(),
				setDraft: (text) => mode.setEditorText(text),
				updateProviderCount: () => mode.updateAvailableProviderCount(),
				updateBorder: () => mode.updateEditorBorderColor(),
				updateTitle: () => mode.updateTerminalTitle(),
				syncToast: () => mode.syncToast(),
				hidePreview: () => mode.hideUserMessagePreview(),
				onTspTabSwitched: (fromId, toId) => mode.tspHost?.bridge.onTabSwitched(fromId, toId),
				showError: (message) => mode.showError(message),
			},
		};
		mode.tabHandover = new TabUiHandover(ports);
		return mode.tabHandover;
	}

	private isChatMountedInDocument(): boolean {
		return !this.homeSelection.active && this.documentContainer.children.includes(this.chatContainer);
	}

	private prependDeferredHistory(mode: "batch" | "all"): boolean {
		return this.deferredHistory.prependInto(
			{
				getChat: () => this.chatContainer,
				setChat: (container) => {
					this.chatContainer = container;
				},
				pendingTools: this.pendingTools,
				renderEntries: (entries) =>
					this.renderSessionEntries(entries, {
						updateFooter: false,
						preserveDeferredHistory: true,
						requestRender: false,
					}),
			},
			mode,
		);
	}

	private setWorkingMessage(message?: string): void {
		this.workingMessage = message;
		if (this.activeStatusIndicator?.kind === "working") {
			this.activeStatusIndicator.setMessage(message ?? this.defaultWorkingMessage);
		}
	}

	private resetWorkingMessage(): void {
		if (this.activeStatusIndicator?.kind === "working") {
			this.activeStatusIndicator.setMessage(
				`${this.defaultWorkingMessage} (${keyText("app.interrupt")} to interrupt)`,
			);
		}
	}

	/** Reattach the host's current status indicator after the extension replaces its editor. */
	private refreshEditorStatus(): void {
		if (this.activeStatusIndicator && !this.homeSelection.active) {
			this.statusContainer.clear();
			this.activeWorkingIndicatorEmbedded = this.setEditorWorkingStatusIndicator(this.activeStatusIndicator);
			if (!this.activeWorkingIndicatorEmbedded) this.statusContainer.addChild(this.activeStatusIndicator);
		}
	}

	private get editorComponentFactory(): EditorFactory | undefined {
		return InteractiveMode.extensionUiFor(this).editorComponentFactory;
	}

	private set editorComponentFactory(value: EditorFactory | undefined) {
		InteractiveMode.extensionUiFor(this).editorComponentFactory = value;
	}

	private get autocompleteProviderWrappers(): AutocompleteProviderFactory[] {
		return InteractiveMode.extensionUiFor(this).autocompleteProviderWrappers;
	}

	private set autocompleteProviderWrappers(value: AutocompleteProviderFactory[]) {
		InteractiveMode.extensionUiFor(this).autocompleteProviderWrappers = value;
	}

	/** Read live collaborators and adopt marker data supplied by prototype-method hosts. */
	private static turnFor(mode: InteractiveMode): TurnController {
		if (mode.turnController) return mode.turnController;
		const controller = new TurnController({
			get session() {
				return mode.session;
			},
			get followUpState() {
				return mode.followUpState;
			},
			get followUpHost() {
				return mode.followUpHost;
			},
			endInterruptArm: () => mode.endInterruptArm(),
			checkShutdownRequested: () => mode.checkShutdownRequested(),
			flushCompactionQueue: (options) => mode.flushCompactionQueue(options),
		});
		mode.turnController = controller;
		for (const property of ["runStartLeafId", "runVisibleOutput"] as const) {
			const data = Object.getOwnPropertyDescriptor(mode, property);
			if (!data || !("value" in data)) continue;
			if (property === "runStartLeafId") controller.runStartLeafId = mode.runStartLeafId;
			else controller.runVisibleOutput = mode.runVisibleOutput;
			const accessor = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, property);
			if (accessor) Object.defineProperty(mode, property, { ...accessor, enumerable: data.enumerable });
		}
		return controller;
	}

	/** Branch leaf the in-flight run started from; undefined when no run is recorded. */
	private get runStartLeafId(): string | null | undefined {
		return InteractiveMode.turnFor(this).runStartLeafId;
	}

	private set runStartLeafId(value: string | null | undefined) {
		InteractiveMode.turnFor(this).runStartLeafId = value;
	}

	/** True once the in-flight run rendered output the user can see. */
	private get runVisibleOutput(): boolean {
		return InteractiveMode.turnFor(this).runVisibleOutput;
	}

	private set runVisibleOutput(value: boolean) {
		InteractiveMode.turnFor(this).runVisibleOutput = value;
	}

	private get tabInteractions(): Map<string, TabInteraction[]> {
		return InteractiveMode.extensionUiFor(this).tabInteractions;
	}

	private set tabInteractions(value: Map<string, TabInteraction[]>) {
		InteractiveMode.extensionUiFor(this).tabInteractions = value;
	}

	private get extensionTerminalInputSubscriptions(): Set<ExtensionTerminalInputSubscription> {
		return InteractiveMode.extensionUiFor(this).extensionTerminalInputSubscriptions;
	}

	private set extensionTerminalInputSubscriptions(value: Set<ExtensionTerminalInputSubscription>) {
		InteractiveMode.extensionUiFor(this).extensionTerminalInputSubscriptions = value;
	}

	private get extensionWidgetsAbove(): Map<string, Component & { dispose?(): void }> {
		return InteractiveMode.extensionUiFor(this).extensionWidgetsAbove;
	}

	private set extensionWidgetsAbove(value: Map<string, Component & { dispose?(): void }>) {
		InteractiveMode.extensionUiFor(this).extensionWidgetsAbove = value;
	}

	private get extensionWidgetsBelow(): Map<string, Component & { dispose?(): void }> {
		return InteractiveMode.extensionUiFor(this).extensionWidgetsBelow;
	}

	private set extensionWidgetsBelow(value: Map<string, Component & { dispose?(): void }>) {
		InteractiveMode.extensionUiFor(this).extensionWidgetsBelow = value;
	}

	private get tabUi(): Map<string, TabExtensionUi> {
		return InteractiveMode.extensionUiFor(this).tabUi;
	}

	private set tabUi(value: Map<string, TabExtensionUi>) {
		InteractiveMode.extensionUiFor(this).tabUi = value;
	}

	private get activeTabIdForUi(): string | undefined {
		return InteractiveMode.extensionUiFor(this).activeTabIdForUi;
	}

	private set activeTabIdForUi(value: string | undefined) {
		InteractiveMode.extensionUiFor(this).activeTabIdForUi = value;
	}

	private get customHeader(): (Component & { dispose?(): void }) | undefined {
		return InteractiveMode.extensionUiFor(this).customHeader;
	}

	private set customHeader(value: (Component & { dispose?(): void }) | undefined) {
		InteractiveMode.extensionUiFor(this).customHeader = value;
	}

	/** Lazy construction preserves prototype hosts and reads collaborators after tab/editor swaps. */
	private static commandsFor(mode: InteractiveMode): ForkCommands {
		if (mode.forkCommands) return mode.forkCommands;
		const commands = new ForkCommands({
			composer: {
				get editor() {
					return mode.editor;
				},
				setText: (text) => mode.setEditorText(text),
				submit: (text) => mode.defaultEditor.onSubmit?.(text),
			},
			routing: {
				get manager() {
					return mode.tabManager;
				},
				get activeId() {
					return mode.tabManager?.getActive().id;
				},
				get mountedId() {
					return mode.activeTabIdForUi;
				},
				get homeSelection() {
					return mode.homeSelection;
				},
				get session() {
					return mode.session;
				},
				activateTab: (tab) => mode.activateTab(tab),
				attachHomeSelection: () => mode.attachHomeSelection(),
				newTab: (title, focus) => mode.handleNewTab(title, focus),
				closeSession: (args) => mode.handleCloseSession(args),
				closeAllSessions: () => mode.handleCloseAllSessions(),
				deleteSession: (args) => mode.handleDeleteSession(args),
				deleteAllSessions: () => mode.handleDeleteAllSessions(),
			},
			actions: {
				batch: (args) => mode.handleBatchCommand(args),
				followUp: (args) => mode.handleFollowUpCommand(args),
				scopedModels: () => mode.showModelsSelector(),
				thinking: (searchTerm) => mode.handleThinkingCommand(searchTerm),
				contextLimit: (args) => mode.handleContextLimitCommand(args),
				consoleHistory: () => mode.handleConsoleHistoryCommand(),
				palette: () => mode.showCommandPalette(),
				jump: () => mode.showTabJump(),
				externalEditor: (draft) => mode.handleOpenExternalEditor(draft),
				clone: () => mode.handleCloneCommand(),
				workdir: (target) => mode.handleWorkdirCommand(target),
				vim: () => mode.enterActiveTabVimMode(),
				toggleZen: () => mode.handleToggleZenMode(),
				toggleCompact: () => mode.handleToggleCompactMode(),
				toggleInlineWidgets: () => mode.handleToggleInlineWidgets(),
				widgets: (args) => mode.handleWidgetsCommand(args),
				reset: () => mode.handleResetCommand(),
				resumeTrash: () => mode.showTrashSelector(),
				loadExtension: (args) => mode.handleLoadExtensionCommand(args),
				saveTabs: (args) => mode.handleSaveTabsCommand(args),
				loadTabs: (args) => mode.handleLoadTabsCommand(args),
				error: (message) => mode.showError(message),
				warning: (message) => mode.showWarning(message),
				status: (message) => mode.showStatus(message),
			},
		});
		mode.forkCommands = commands;
		return commands;
	}

	private static homeFor(mode: InteractiveMode): HomeController {
		if (mode.homeController) return mode.homeController;
		const home = new HomeController({
			get tabManager() {
				return mode.tabManager;
			},
			get restoringTabs() {
				return mode.restoringTabs;
			},
			get homeSelection() {
				return mode.homeSelection;
			},
			get homeView() {
				return mode.homeView;
			},
			get homeLauncherView() {
				return mode.homeLauncherView;
			},
			get version() {
				return mode.version;
			},
			get tabsWorkdir() {
				return mode.tabsWorkdir;
			},
			get iconMode() {
				return mode.mixcodeSettings.ui.icons.mode;
			},
			get homeAnimation() {
				return mode.mixcodeSettings.ui.homeAnimation;
			},
			get packageUpdates() {
				return mode.packageUpdates;
			},
			get activeTabIdForUi() {
				return mode.activeTabIdForUi;
			},
			get ui() {
				return mode.ui;
			},
			get editor() {
				return mode.editor;
			},
			get tabBarContainer() {
				return mode.tabBarContainer;
			},
			get documentContainer() {
				return mode.documentContainer;
			},
			get footerContainer() {
				return mode.footerContainer;
			},
			get statusContainer() {
				return mode.statusContainer;
			},
			get windowedTranscript() {
				return mode.windowedTranscript;
			},
			get transcriptScrollView() {
				return mode.transcriptScrollView;
			},
			get activeStatusIndicator() {
				return mode.activeStatusIndicator;
			},
			setActiveWorkingIndicatorEmbedded: (embedded) => {
				mode.activeWorkingIndicatorEmbedded = embedded;
			},
			setProgramResumeTabId: (tabId) => {
				mode.programResumeTabId = tabId;
			},
			reportProgramResume: () => mode.programResume?.report(),
			enqueueTabSwitch: (run) => mode.enqueueTabSwitch(run),
			clearCompactionHistoryNotice: () => mode.clearCompactionHistoryNotice(),
			parkTabInteractions: (tabId) => mode.parkTabInteractions(tabId),
			detachExtensionTerminalInputListeners: (tabId) => mode.detachExtensionTerminalInputListeners(tabId),
			applyFullscreenScrollbarSetting: () => mode.applyFullscreenScrollbarSetting(),
			leaveVimMode: () => mode.leaveVimMode(),
			editorText: () => mode.editorText(),
			setEditorText: (text) => mode.setEditorText(text),
			updateEditorBorderColor: () => mode.updateEditorBorderColor(),
			requestWidgetRender: () => mode.requestWidgetRender(),
			captureScroll: (tabId) => InteractiveMode.handoverFor(mode).captureScroll(tabId),
			updateTerminalTitle: () => mode.updateTerminalTitle(),
			buildDocumentChildren: () => mode.buildDocumentChildren(),
			setEditorWorkingStatusIndicator: (indicator) => mode.setEditorWorkingStatusIndicator(indicator),
			displayOverride: (field) => mode.displayOverride(field),
			displayWorkdir: (fallback) => mode.displayWorkdir(fallback),
			tabWaitingForInput: (tabId) => mode.tabWaitingForInput(tabId),
			activateTab: (tab) => mode.activateTab(tab),
			activateHome: () => mode.activateHome(),
			activateAgents: () => mode.activateAgents(),
			mountHomeSurface: (surface) => mode.mountHomeSurface(surface),
			defaultLaunchModel: () => mode.session.state.model,
			defaultLaunchThinkingLevel: () =>
				mode.settingsManager.getDefaultThinkingLevel() ?? mode.session.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
			setDefaultModelAndProvider: (provider, id) => mode.settingsManager.setDefaultModelAndProvider(provider, id),
			setDefaultThinkingLevel: (level) => mode.settingsManager.setDefaultThinkingLevel(level),
			setupAutocompleteProvider: () => mode.setupAutocompleteProvider(),
			openWorkdirPicker: (options) => InteractiveMode.workdirFor(mode).openPicker(options),
			createLaunchTab: (workdir) => mode.createLaunchTab(workdir),
			notifyToast: (type, message) => mode.notifyToast(type, message),
			hideToast: () => mode.hideToast(),
			showError: (message) => mode.showError(message),
			submitHomeCommand: (text) => mode.submitHomeCommand(text),
			recordPromptHistory: (text, tab) => mode.recordPromptHistory(text, tab),
			restoreFailedPrompt: (text, tab, session, error, images) =>
				mode.restoreFailedPrompt(text, tab, session, error, images),
			runInTabConsole: (tab, fn) => runInTabConsole(tab, fn),
			isShowingAutocomplete: () => isShowingAutocomplete(mode.editor),
			homeRoster: () => mode.homeRoster(),
			homeRosterEntry: (tab, phase) => mode.homeRosterEntry(tab, phase),
			parkFooterForHome: (replace) => mode.parkFooterForHome(replace),
			hideStatusForHome: () => mode.hideStatusForHome(),
			restoreFooterAfterHome: () => mode.restoreFooterAfterHome(),
			restoreStatusAfterHome: () => mode.restoreStatusAfterHome(),
			onTspHomeSurfaceChanged: (active) => mode.tspHost?.bridge.onHomeSurfaceChanged(active),
		});
		mode.homeController = home;
		return home;
	}

	private static restoreFor(mode: InteractiveMode): TabRestoreController {
		if (mode.tabRestoreController) return mode.tabRestoreController;
		const restore = new TabRestoreController({
			get tabManager() {
				return mode.tabManager;
			},
			get tabs() {
				return mode.tabs;
			},
			get sharedTabLayout() {
				return mode.sharedTabLayout;
			},
			get session() {
				return mode.session;
			},
			get tabsWorkdir() {
				return mode.tabsWorkdir;
			},
			get startupRestore() {
				return mode.options.startupRestore;
			},
			get homeSelection() {
				return mode.homeSelection;
			},
			get activeTabIdForUi() {
				return mode.activeTabIdForUi;
			},
			get ui() {
				return mode.ui;
			},
			quitConfirmWidth: QUIT_CONFIRM_WIDTH,
			getRestoringTabs: () => mode.restoringTabs,
			setRestoringTabs: (entries) => {
				mode.restoringTabs = entries;
			},
			getTabsRestoreAttempted: () => mode.tabsRestoreAttempted,
			setTabsRestoreAttempted: (attempted) => {
				mode.tabsRestoreAttempted = attempted;
			},
			isConversationMessage,
			activateHome: () => mode.activateHome(),
			enqueueTabSwitch: (run) => mode.enqueueTabSwitch(run),
			projectTrustContext: (cwd) => mode.createProjectTrustContext(cwd),
			clearTabPreviewCache: (tabId) => {
				mode.homeController?.deleteTabCache(tabId);
				clearHomeTabCache(tabId);
			},
			homeRoster: () => mode.homeRoster(),
			bindTabExtensions: (tab) => mode.bindTabExtensions(tab),
			warmTabTranscript: (tab) => mode.warmTabTranscript(tab),
			persistOpenTabs: () => mode.persistOpenTabs(),
			loadRestoredTabs: (options) => mode.loadRestoredTabs(options),
			showStatus: (message) => mode.showStatus(message),
			showWarning: (message) => mode.showWarning(message),
			showError: (message) => mode.showError(message),
			setExtensionDialogBlock: (status, promise) => mode.setExtensionDialogBlock(status, promise),
		});
		mode.tabRestoreController = restore;
		return restore;
	}

	private static overlayPickerFor(mode: InteractiveMode): OverlayPickerController {
		if (mode.overlayPickerController) return mode.overlayPickerController;
		const controller = new OverlayPickerController({
			get tabManager() {
				return mode.tabManager;
			},
			get ui() {
				return mode.ui;
			},
			get renderer() {
				return mode.renderer;
			},
			get tabBarContainer() {
				return mode.tabBarContainer;
			},
			get transcriptScrollView() {
				return mode.transcriptScrollView;
			},
			get pendingMessagesContainer() {
				return mode.pendingMessagesContainer;
			},
			get statusContainer() {
				return mode.statusContainer;
			},
			get dockWidgets() {
				return mode.dockWidgets;
			},
			get editorContainer() {
				return mode.editorContainer;
			},
			get footerContainer() {
				return mode.footerContainer;
			},
			get footer() {
				return mode.footer;
			},
			get activeSelectorToken() {
				return mode.activeSelectorToken;
			},
			isShowingAutocomplete: () => isShowingAutocomplete(mode.editor),
			commandSource: () => InteractiveMode.commandSource(mode),
			hasFocusedExtensionDialog: () => mode.hasFocusedExtensionDialog(),
			getTabBarModel: () => mode.getTabBarModel(),
			activeTab: () => mode.activeTab(),
			activateTabById: (id) => mode.activateTabById(id),
			notifyToast: (type, message) => mode.notifyToast(type, message),
			showCommandPalette: () => mode.showCommandPalette(),
			showTabJump: (options) => mode.showTabJump(options),
			runCommandFromPalette: (name) => mode.runCommandFromPalette(name),
			rowsBelowTranscript: () => mode.rowsBelowTranscript(),
			showError: (message) => mode.showError(message),
			showWarning: (message) => mode.showWarning(message),
			showSelector: (create) => mode.showSelector(create),
			openTspCommandPalette: (entries, onRun) => mode.tspHost?.bridge.openCommandPalette(entries, onRun) ?? false,
			openTspTabJump: (entries, activeId, onActivate, initialSelectedId) =>
				mode.tspHost?.bridge.openTabJump(entries, activeId, onActivate, initialSelectedId) ?? false,
		});
		mode.overlayPickerController = controller;
		return controller;
	}

	private static workdirFor(mode: InteractiveMode): WorkdirController {
		if (mode.workdirController) return mode.workdirController;
		const controller = new WorkdirController({
			get ui() {
				return mode.ui;
			},
			get session() {
				return mode.session;
			},
			get sessionManager() {
				return mode.sessionManager;
			},
			get runtimeHost() {
				return mode.runtimeHost;
			},
			get programResume() {
				return mode.programResume;
			},
			get pendingResumeWorkdirs() {
				return mode.pendingResumeWorkdirs;
			},
			createProjectTrustContext: (cwd) => mode.createProjectTrustContext(cwd),
			notifyToast: (type, message) => mode.notifyToast(type, message),
			showError: (message) => mode.showError(message),
			showStatus: (message) => mode.showStatus(message),
			openTspWorkdirPicker: (startDir, onChoose) =>
				mode.tspHost?.bridge.openWorkdirPicker(startDir, onChoose) ?? false,
		});
		mode.workdirController = controller;
		return controller;
	}

	/**
	 * The command-list dependencies of this instance.
	 */
	private static commandSource(mode: InteractiveMode): CommandSource {
		return {
			session: mode.session,
			settingsManager: mode.settingsManager,
			skillCommands: mode.skillCommands,
			describe: (description, sourceInfo) => mode.prefixAutocompleteDescription(description, sourceInfo),
			loginProviders: () => mode.getLoginProviderOptions(),
			tabArguments: () => mode.getTabArgumentOptions(),
			widgetKeys: () => mode.getWidgetKeys(),
			savedTabLayouts: () => listSavedTabLayouts(defaultTabLayoutsDir(mode.tabsWorkdir)),
			homeLauncher: isHomeLauncherActive(mode.homeSelection),
		};
	}

	/**
	 * Surfaces a fullscreen drag may select text inside: the transcript, the prompt card and the notice
	 * panel. The closures read the live components, so they survive a renderer swap.
	 */
	private mouseSelectionOptions(): TuiSelectionOptions {
		return createMouseSelectionOptions({
			chat: () => (this.homeSelection.active ? undefined : this.transcriptScrollView),
			input: () => this.editorContainer,
			notice: () => this.consoleNotice?.component,
			modalOpen: () => this.ui.hasCapturingOverlay(),
			cueRow: (row) =>
				this.windowedTranscript
					.componentPathAtRow(row)
					.some((entry) => hasPointerCueAt(entry.component, entry.row)),
		});
	}

	/**
	 * An extension's `ctx.abort()` for the tab whose extensions are bound to `session`. That tab is
	 * not always the one in front: the composer and its queues belong to the mounted tab, so an
	 * abort from a background tab stops its own run and pauses its own rounds, the way a failed
	 * background run does, instead of aborting the user's turn on the tab they are looking at.
	 */
	private abortTabFromExtension(session: AgentSession): void {
		// Home is not a mounted tab: its composer belongs to the roster and `leaveHome` empties it.
		const ownsComposer = session === this.session && !this.homeSelection.active;
		if (ownsComposer) {
			this.restoreQueuedMessagesToEditor({ abort: true });
			return;
		}
		const ownerTab = this.tabManager?.list().find((tab) => tab.runtime?.session === session);
		const state = ownerTab ? this.followUpStates.get(ownerTab.id) : undefined;
		if (state) pauseFollowUps(state);
		// Without a composer of its own, the tab's queue would be dispatched as a fresh run, so its
		// texts wait on the tab's draft and come back with the tab.
		if (ownerTab) {
			const parked = this.compactionQueueFor(ownerTab.id);
			const { steering, followUp } = session.clearQueue();
			const queuedText = [...steering, ...followUp, ...parked.map((message) => message.text)].join("\n\n");
			parked.length = 0;
			if (queuedText.trim() && !ownerTab.draftInput.trim()) {
				this.tabManager?.setDraft(ownerTab.id, queuedText);
			}
		}
		void session.abort();
	}

	private createTabScopedExtensionUIContext(tabId: string): ExtensionUIContext {
		const mode = this;
		return ExtensionUiController.createTabScopedExtensionUIContext(
			{
				get ui() {
					return mode.ui;
				},
				get homeActive() {
					return mode.homeSelection.active;
				},
				get activeTabIdForUi() {
					return mode.activeTabIdForUi;
				},
				createExtensionUIContext: (...args) => this.createExtensionUIContext(...args),
				tabExtensionUi: (...args) => this.tabExtensionUi(...args),
				showExtensionNotify: (...args) => this.showExtensionNotify(...args),
				buildExtensionWidget: (...args) => this.buildExtensionWidget(...args),
				withLoadingPhase: (owner, run) => this.withLoadingPhase(owner, run),
				// A tab-scoped dialog carries its tab: the controller parks it with that tab.
				showExtensionSelector: (...args) => this.showExtensionSelector(...args),
				showExtensionConfirm: (...args) => this.showExtensionConfirm(...args),
				showExtensionInput: (...args) => this.showExtensionInput(...args),
				showExtensionCustom: (factory, options, owner) => this.showExtensionCustom(factory, options, owner),
				showExtensionEditor: (...args) => this.showExtensionEditor(...args),
			},
			tabId,
		);
	}

	private withLoadingPhase<T>(tabId: string, run: () => Promise<T>): Promise<T> {
		return InteractiveMode.extensionUiFor(this).withLoadingPhase(tabId, run);
	}

	private tabExtensionUi(tabId: string): TabExtensionUi {
		return InteractiveMode.extensionUiFor(this).tabExtensionUi(tabId);
	}

	private bindRuntimeCallbacks(runtime: AgentSessionRuntime): void {
		this.registerTabEnvForRuntime(runtime);
		// The reset resolves its tab when it runs, by which time the tab is registered.
		bindRuntimeCallbacksImpl(this.runtimeCallbackHost(runtime), runtime);
	}

	/**
	 * Host callbacks shared by every runtime.
	 *
	 * A replacement rebinds only its own runtime, even after focus has moved.
	 */
	private runtimeCallbackHost(runtime: AgentSessionRuntime): RuntimeCallbackHost {
		// Read the manager through a getter: the initial runtime is bound while the
		// TabManager constructor is still running, before `this.tabManager` exists.
		const host = this;
		return {
			get tabManager() {
				return host.tabManager;
			},
			rebindRuntime: async () => {
				this.registerTabEnvForRuntime(runtime);
				if (runtime === this.runtimeHost) {
					const session = runtime.session;
					await this.rebindCurrentSession({ renderBeforeBind: true });
					if (this.session === session && !this.homeSelection.active) {
						await this.themeController.applyFromSettings();
					}
					return;
				}
				const tabId = this.tabIdForRuntime(runtime);
				const tab = tabId === undefined ? undefined : this.tabManager?.get(tabId);
				if (tab) await this.bindTabExtensions(tab);
			},
			persistOpenTabs: () => this.persistOpenTabs(),
			resetExtensionUI: () => {
				const tabId = this.tabIdForRuntime(runtime);
				// A runtime being closed has already lost its tab; its reset must leave the other tabs alone.
				if (tabId !== undefined || !this.tabManager) this.resetExtensionUI(tabId);
			},
		};
	}

	/** Host bindings the tab command modules call back into. */
	private tabLifecycleHost(): TabLifecycleHost & {
		runtimeHost: { newSession(options?: unknown): Promise<{ cancelled: boolean }> };
	} {
		return {
			tabManager: this.tabManager,
			sharedTabLayout: this.sharedTabLayout,
			saveComposerDraft: () => this.saveComposerDraft(),
			enqueueTabSwitch: (run) => this.enqueueTabSwitch(run),
			switchActiveTab: (tab) => this.switchActiveTab(tab),
			disposeTabUi: (id) => this.disposeTabUi(id),
			unsubscribeFromAgent: () => {
				this.unsubscribe?.();
				this.unsubscribe = undefined;
			},
			subscribeToAgent: () => this.subscribeToAgent(),
			showError: (msg) => this.showError(msg),
			showWarning: (msg) => this.showWarning(msg),
			showStatus: (msg) => this.showStatus(msg),
			runtimeHost: this.runtimeHost,
		};
	}

	private resumeTabHost(): ResumeTabHost {
		return {
			...this.tabLifecycleHost(),
			activateTab: (tab) => this.activateTab(tab),
			promptMissingSessionCwd: (error) => this.promptForMissingSessionCwd(error),
			projectTrustContext: (cwd) => this.createProjectTrustContext(cwd),
		};
	}

	private sessionActionHost(): SessionActionHost {
		return {
			...this.tabLifecycleHost(),
			session: this.session,
			// A session command runs on the mounted tab, so its confirmation carries that tab. An
			// interaction without a tab is not parked when the tab goes behind: the next attach clears
			// the editor slot it waits in, which drops the dialog and leaves its promise unsettled.
			showExtensionConfirm: (title, msg) => this.showExtensionConfirm(title, msg, undefined, this.activeTabIdForUi),
			showDeleteAllSessionsConfirm: (totalTabs) => this.showDeleteAllSessionsConfirm(totalTabs),
			showCloseAllSessionsConfirm: (otherTabs) => this.showCloseAllSessionsConfirm(otherTabs),
			promptSaveLayoutBeforeClose: (tabCount) =>
				showSaveLayoutBeforeClosePrompt(this.tabLayoutActionHost(), tabCount),
			saveTabsLayout: () => handleSaveTabs(this.tabLayoutActionHost(), ""),
		};
	}

	private tabLayoutActionHost(): TabLayoutActionHost {
		return {
			tabManager: this.tabManager,
			sharedTabLayout: this.sharedTabLayout,
			tabsWorkdir: this.tabsWorkdir,
			sessionDir: this.session.sessionManager.getSessionDir(),
			homeSelection: this.homeSelection,
			ui: this.ui,
			quitConfirmWidth: QUIT_CONFIRM_WIDTH,
			saveComposerDraft: () => this.saveComposerDraft(),
			leaveHome: () => this.leaveHome(),
			enqueueTabSwitch: (run) => this.enqueueTabSwitch(run),
			switchActiveTab: (tab, homeBehind) => this.switchActiveTab(tab, homeBehind),
			bindTabExtensions: (tab) => this.bindTabExtensions(tab),
			disposeTabUi: (id) => this.disposeTabUi(id),
			projectTrustContext: (cwd) => this.createProjectTrustContext(cwd),
			homeRoster: () => this.homeRoster(),
			setExtensionDialogBlock: (status, promise) => this.setExtensionDialogBlock(status, promise),
			showError: (msg) => this.showError(msg),
			showWarning: (msg) => this.showWarning(msg),
			showStatus: (msg) => this.showStatus(msg),
			openTspTabLayoutPicker: (startDir, onChoose, onCancel) =>
				this.tspHost?.bridge.openTabLayoutPicker(startDir, onChoose, onCancel) ?? false,
		};
	}

	/**
	 * Add a user message to the transcript. A body too large to paint as one block is
	 * split: the transcript renders a windowed block whole, so one enormous block would
	 * cost its full render on every visit.
	 */
	private addUserMessage(text: string, sentAt?: number, options?: { messageId?: string; timestamp?: string }): void {
		for (const part of splitOversizedUserMessage(text)) {
			this.chatContainer.addChild(
				new UserMessageComponent(
					part.text,
					this.getMarkdownThemeWithSettings(),
					this.outputPad,
					this.getMarkdownTransformers(),
					options?.messageId,
					options?.timestamp,
					part.marks,
					sentAt,
				),
			);
		}
	}

	private getTabBarModel(): TabBarModel {
		const manager = this.tabManager;
		const activeTab = manager?.activeTab();
		if (!manager || !activeTab) return { tabs: [], activeId: "" };
		const zenAgent = this.zenHidesTabBar() ? activeTab : undefined;
		const compact = this.compactActive();
		const statusMarkers = zenAgent || compact ? this.backgroundTabStatusMarkers() : undefined;
		const activeId = this.homeSelection.active ? HOME_TAB_ID : activeTab.id;
		const tabs =
			this.restoringTabs.length > 0
				? this.restoringTabBarItems(activeId)
				: manager.list().map((tab) => this.tabBarItem(tab, activeId));
		const agentChrome = this.tabRuleChrome();
		const inlineTabLimit = inlineTabLimitForColumns(this.ui.terminal.columns);
		const revealedId = this.tabs?.revealedHiddenTabId;
		const inlineIds = inlineTabIds({ tabs, activeId, visibleTabLimit: inlineTabLimit, revealedId });
		return {
			tabs,
			activeId,
			revealedId,
			visibleTabLimit: inlineTabLimit,
			...(tabs.length > inlineIds.size
				? { more: { id: TAB_BAR_MORE_ID, label: `⋯ ${tabs.length - inlineIds.size} hidden` } }
				: {}),
			home: {
				id: HOME_TAB_ID,
				label: isAgentsSurfaceActive(this.homeSelection) ? "Home › AGENTS" : "MixCode Home",
			},
			rulePainter: theme.getThinkingBorderColor(this.session.thinkingLevel || "off"),
			// The bar may wrap, but it must not push the transcript out of the
			// viewport; the surplus collapses into the overflow counts.
			maxRows: Math.max(1, Math.floor(this.ui.terminal.rows * TAB_BAR_MAX_ROWS_SHARE)),
			// Home is a different surface and brings the whole bar back, so zen and
			// compact only apply while an agent tab is in front.
			...(compact && statusMarkers ? { compact: { statusMarkers } } : {}),
			...(zenAgent && statusMarkers ? { zen: { statusMarkers } } : {}),
			...(agentChrome ? { agentChrome } : {}),
		};
	}

	/** Background tab status markers for the non-focused agent tabs. */
	private backgroundTabStatusMarkers(): ZenStatusMarker[] | undefined {
		const manager = this.tabManager;
		const activeTab = manager?.activeTab();
		if (!manager || !activeTab) return undefined;
		// The markers follow the chips, a waiting `?` included.
		const waitingTabIds = new Set(this.tabInteractions.keys());
		return zenStatusMarkers(manager.list(), activeTab.id, waitingTabIds);
	}

	/** True while compact mode owns the current agent surface (Home keeps full chrome). */
	private compactActive(): boolean {
		return this.compactMode && !this.homeSelection.active;
	}

	/**
	 * Labels the tab-bar rule carries while an extension's editor skin is in
	 * front: the agent name and, only for an overridden context limit, the exact
	 * reading. The default card paints its own top edge, so this is empty there,
	 * and on Home, which composes for a tab it is not attached to.
	 */
	private tabRuleChrome(): TabRuleChrome | undefined {
		if (this.editorComponentFactory === undefined || this.homeSelection.active) return undefined;
		const chrome = editorCardChrome(this.composerContext());
		return {
			title: chrome.title,
			// The card always shows the reading; the rule shows it only when it adds
			// the override mark, because the dock meta row already has the meter.
			contextText: this.hasContextLimitOverride() ? chrome.contextText : undefined,
			vimMode: chrome.vimMode,
			zenMode: chrome.zenMode,
		};
	}

	/** One chip for a tab the manager holds. */
	private tabBarItem(tab: AgentTab, activeId: string): TabBarItem {
		return {
			id: tab.id,
			title: tab.title,
			// A tab that is still coming up shows the spinner rather than the status its
			// session happens to hold.
			status: tab.loading ? "loading" : tab.status,
			unread: tab.unread,
			waiting: this.tabWaitingForInput(tab.id),
			// The active surface may be Home, so the agent tab the manager holds focused
			// keeps its rank while Home is shown.
			recentRank: tab.id === activeId ? -1 : (this.tabManager?.recentRank(tab.id) ?? -1),
			color: tab.color,
			lastActivityAt: tabSessionLastActivityAt(tab),
			// Drives the active chip's title shimmer from the instant this tab took focus.
			activatedAt: tab.activatedAt,
		};
	}

	/**
	 * Chips for a startup restore: the whole persisted layout, in order, with a
	 * loading chip for every tab whose runtime does not exist yet.
	 */
	private restoringTabBarItems(activeId: string): TabBarItem[] {
		const manager = this.tabManager;
		const byId = new Map((manager?.list() ?? []).map((tab) => [tab.id, tab]));
		return this.restoringTabs.map((entry) => {
			const tab = byId.get(entry.id);
			if (tab) return this.tabBarItem(tab, activeId);
			return {
				id: entry.id,
				title: entry.title,
				status: "loading",
				unread: false,
				recentRank: -1,
				color: entry.color,
			};
		});
	}

	/** Cycle through the tab order `[Home, ...agents]`, wrapping in both directions. */
	private cycleTab(delta: number): void {
		const manager = this.tabManager;
		if (!manager) return;
		const currentId = this.homeSelection.active ? HOME_TAB_ID : (this.activeTabIdForUi ?? manager.getActive().id);
		// Skip placeholder rows whose runtimes have not been built yet during startup restore,
		// so Tab/Shift+Tab keeps cycling among Home and already-loaded tabs instead of stalling.
		const inlineIds = inlineTabIds(this.getTabBarModel());
		const liveRoster = this.homeRoster().filter((entry) => entry.tab !== undefined && inlineIds.has(entry.id));
		const nextId = nextTabId(currentId, liveRoster, delta);
		if (nextId === currentId) return;
		if (nextId === HOME_TAB_ID) {
			void this.activateHome();
			return;
		}
		void this.activateTabById(nextId);
	}

	/**
	 * True while a surface outside the editor shows a working indicator that has to
	 * keep moving: Home lists every tab, and zen shows a dot for each agent the bar
	 * no longer shows. The focused tab's own indicator is a loader.
	 */
	private workingIndicatorAnimating(): boolean {
		const manager = this.tabManager;
		if (!manager) return false;
		const tabs = manager.list();
		if (this.homeSelection.active) return tabs.some((tab) => isWorkingStatus(tab.status));
		if (!this.zenHidesTabBar() && !this.compactActive()) return false;
		const activeId = manager.getActive().id;
		return tabs.some((tab) => tab.id !== activeId && isWorkingStatus(tab.status));
	}

	/**
	 * `Tab` / `Shift+Tab`. With zen on the bar is hidden, so the surface that would
	 * show where focus went is gone and the key is swallowed; switching stays
	 * deliberate. Consumed either way, so the editor never inserts a tab character.
	 */
	private handleTabCycle(delta: number): boolean {
		if (!this.zenHidesTabBar()) this.cycleTab(delta);
		return true;
	}

	private handleExtensionDialogShortcut(data: string): { consume: boolean } | undefined {
		return InteractiveMode.extensionUiFor(this).handleExtensionDialogShortcut(data);
	}

	private hasFocusedExtensionDialog(): boolean {
		return InteractiveMode.extensionUiFor(this).hasFocusedExtensionDialog();
	}

	/**
	 * True while the focused agent's zen mode owns the tab bar. Home shows the bar
	 * again, so it navigates normally there.
	 */
	private zenHidesTabBar(): boolean {
		const manager = this.tabManager;
		if (!manager || this.homeSelection.active) return false;
		return manager.activeTab()?.zenMode === true;
	}

	private homeRoster(): HomeRosterEntry[] {
		return InteractiveMode.homeFor(this).roster();
	}

	private homeRosterEntry(tab: AgentTab, phase?: TabLoadingPhase): HomeRosterEntry {
		return InteractiveMode.homeFor(this).rosterEntry(tab, phase);
	}

	/** Materialize a deferred tab's runtime on demand. */
	private ensureTabLoaded(tab: AgentTab): Promise<boolean> {
		return InteractiveMode.restoreFor(this).ensureTabLoaded(tab);
	}

	/** Focus an existing agent tab, restoring its draft and transcript. */
	private async activateTab(tab: AgentTab): Promise<void> {
		const manager = this.tabManager;
		if (!manager) return;
		this.tabs?.rememberRevealedHiddenTab(this.getTabBarModel(), tab.id);
		if (!tab.runtime) {
			await InteractiveMode.restoreFor(this).activateDeferredTab(tab, async (loaded) => {
				const leavingHome = this.homeSelection.active;
				this.leaveHome();
				const active = this.prepareTabSwitchFocus(manager, loaded, leavingHome);
				await this.switchActiveTab(active, leavingHome);
			});
			return;
		}
		const leavingHome = this.homeSelection.active;
		this.leaveHome();
		const current = manager.getActive();
		// Compare against the tab whose UI is mounted, not the manager's focus: a
		// startup restore moves the focus without switching the UI, so the two can
		// disagree and skipping the switch would leave the previous transcript up.
		if (tab.id === this.activeTabIdForUi) {
			if (current.id !== tab.id || (leavingHome && (tab.unread || tab.status === "done"))) {
				manager.activate(tab.id);
			}
			// Home cleared the composer and parked the tab's input listeners. The mounted
			// tab skips the full switch that would restore both.
			if (leavingHome) {
				this.setEditorText(tab.draftInput);
				this.attachExtensionTerminalInputListeners(tab.id);
				InteractiveMode.handoverFor(this).mountPendingTabChrome(tab);
			}
			// The bound tab is already the one to focus, so nothing is rebuilt and the
			// render path that seeds the composer history does not run; seed it here.
			this.syncEditorHistory();
			// Home's surface left the scroll view at its start, so the tab resumes its own row.
			if (leavingHome) {
				InteractiveMode.handoverFor(this).restoreScroll(tab.id);
				InteractiveMode.handoverFor(this).showPendingNotices(tab.runtime.session);
				this.programResumeTabId = tab.id;
				this.programResume?.report();
			}
			// Its surfaces are back on screen, so a dialog parked for it returns too.
			this.focusTabInteractions(tab.id);
			this.ui.requestRender();
			return;
		}
		const active = this.prepareTabSwitchFocus(manager, tab, leavingHome);
		await this.enqueueTabSwitch(() => this.switchActiveTab(active, leavingHome));
	}

	private prepareTabSwitchFocus(manager: TabManager, tab: AgentTab, leavingHome: boolean): AgentTab {
		const current = manager.getActive();
		// Home's composer is ephemeral: never store its text as a tab draft, and a command Home
		// dispatched keeps its own text there until it returns. The manager's focus can already
		// be `tab` while another tab's UI is mounted, so only save when the tab being left is a
		// different one that actually owns the mounted composer.
		if (
			!leavingHome &&
			InteractiveMode.commandsFor(this).homeCommandDepth === 0 &&
			current.id !== tab.id &&
			(this.activeTabIdForUi === undefined || current.id === this.activeTabIdForUi)
		) {
			manager.setDraft(current.id, this.editorText());
		}
		return manager.activate(tab.id);
	}

	private async activateHome(): Promise<void> {
		await InteractiveMode.homeFor(this).activateHome();
		this.ctlHost?.scheduleSnapshotWrite();
	}

	private activateAgents(): Promise<void> {
		return InteractiveMode.homeFor(this).activateAgents();
	}

	private ensureHomeLauncherView(): HomeLauncherView {
		if (!this.homeLauncherView) {
			this.homeLauncherView = new HomeLauncherView({
				editor: this.editorContainer,
				getModel: () => this.getHomeLauncherModel(),
				getHeight: () => this.homeLauncherHeight(),
				onMetaAction: (action) => this.openMetaPicker(action),
				onAction: (action) => void this.runHomeLauncherAction(action),
			});
		}
		return this.homeLauncherView;
	}

	/**
	 * Mount the requested Home surface without duplicating `editorContainer`:
	 * - `"home"` moves `editorContainer` into `HomeLauncherView` (fullscreen switches via `VStack` `visible`,
	 *   and regular mode renders `HomeLauncherView` in `documentContainer`).
	 * - `"agents"` keeps `chatEditorSlot` empty so the Agents board fills the viewport without a bottom composer.
	 * - `"none"` restores the chat viewport and bottom dock for the attached agent tab.
	 */
	private mountHomeSurface(surface: HomeSurface): void {
		if (surface === "home") {
			const launcher = this.ensureHomeLauncherView();
			this.chatEditorSlot.clear();
			this.documentContainer.clear();
			this.documentContainer.addChild(launcher);
			this.setupAutocompleteProvider();
			return;
		}
		if (surface === "agents") {
			this.chatEditorSlot.clear();
			this.documentContainer.clear();
			if (this.homeView) this.documentContainer.addChild(this.homeView);
			this.setupAutocompleteProvider();
			return;
		}
		this.chatEditorSlot.clear();
		this.chatEditorSlot.addChild(this.editorContainer);
		this.setupAutocompleteProvider();
	}

	private buildMixcodeFullscreenRoot(viewportRoot: Component): Component {
		const agentsDirect = () => isAgentsSurfaceActive(this.homeSelection) && this.activeSelectorToken === undefined;
		return new TuiLayouts.VStack([
			{ component: this.tabBarContainer!, basis: "auto", grow: 0, shrink: 1, minSize: 0 },
			{
				component: this.ensureHomeLauncherView(),
				basis: 0,
				grow: 1,
				shrink: 1,
				minSize: 1,
				visible: () => isHomeLauncherActive(this.homeSelection),
			},
			{
				component: this.homeView!,
				basis: 0,
				grow: 1,
				shrink: 1,
				minSize: 1,
				visible: agentsDirect,
			},
			{
				component: viewportRoot,
				basis: 0,
				grow: 1,
				shrink: 1,
				minSize: 1,
				visible: () => !isHomeLauncherActive(this.homeSelection) && !agentsDirect(),
			},
		]);
	}

	private mixcodeAutocompleteCwd(): string {
		return isHomeLauncherActive(this.homeSelection)
			? InteractiveMode.homeFor(this).resolvedLaunchWorkdir()
			: this.sessionManager.getCwd();
	}

	private applyMixcodeEditorBorderColor(): boolean {
		if (!this.homeSelection.active) return false;
		const level = isHomeLauncherActive(this.homeSelection)
			? InteractiveMode.homeFor(this).resolvedLaunchThinkingLevel() || "off"
			: "off";
		this.editor.borderColor = theme.getThinkingBorderColor(level);
		this.activeStatusIndicator?.invalidate();
		this.ui.requestRender();
		return true;
	}

	private mixcodeThinkingLevels(): ThinkingLevel[] {
		return isHomeLauncherActive(this.homeSelection)
			? InteractiveMode.homeFor(this).launchThinkingLevels()
			: this.session.getAvailableThinkingLevels();
	}

	private mixcodeCurrentThinkingLevel(): ThinkingLevel {
		return isHomeLauncherActive(this.homeSelection)
			? InteractiveMode.homeFor(this).resolvedLaunchThinkingLevel()
			: (this.session.thinkingLevel ?? DEFAULT_THINKING_LEVEL);
	}

	private mixcodeCurrentModel(): Model<any> | undefined {
		return isHomeLauncherActive(this.homeSelection)
			? InteractiveMode.homeFor(this).resolvedLaunchModel()
			: this.session.model;
	}

	private async createLaunchTab(workdir: string): Promise<AgentTab | undefined> {
		const manager = this.tabManager;
		if (!manager) return undefined;
		let created: AgentTab | undefined;
		const create = async () => {
			created = await manager.createTab({ workdir, focus: false });
		};
		try {
			await (this.sharedTabLayout?.transaction(create) ?? create());
			return created;
		} catch (error) {
			this.showError(`Failed to open tab: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	}

	private leaveHome(): void {
		InteractiveMode.homeFor(this).leaveHome();
		this.ctlHost?.scheduleSnapshotWrite();
	}

	/**
	 * Rebuild the transcript in paint order. Every surface that puts the transcript
	 * back goes through here, so the inline widget block cannot be dropped from one
	 * of them; Home clears the container and mounts its own view instead.
	 */
	private buildDocumentChildren(): void {
		this.documentContainer.clear();
		this.documentContainer.addChild(this.headerContainer);
		this.documentContainer.addChild(this.loadedResourcesContainer);
		this.documentContainer.addChild(this.chatContainer);
		// The inline block is the document's last child.
		this.documentContainer.addChild(this.inlineWidgets);
	}

	/**
	 * Messages the windowed transcript renders, in paint order. The chat's own
	 * children are the windowed units, so a block is one message rather than the
	 * whole conversation: matching a message (vim mode's user-message jump) and
	 * measuring one block stay cheap however long the chat is. A surface that
	 * swaps the whole document (MixCode Home) still shows up as its own block.
	 *
	 * The flattened list is cached against the two child arrays. One frame reads it
	 * several times, and rebuilding it each time would make frame cost grow with the
	 * conversation. `Container.addChild` grows the same array and `clear` replaces
	 * it, so the array reference plus its length notices every change the app makes.
	 */
	private transcriptBlocks(): Component[] {
		const documentChildren = this.documentContainer.children;
		const chatChildren = this.chatContainer.children;
		const cache = this.transcriptBlocksCache;
		if (
			cache &&
			cache.documentChildren === documentChildren &&
			cache.chatChildren === chatChildren &&
			cache.documentLength === documentChildren.length &&
			cache.chatLength === chatChildren.length
		) {
			return cache.blocks;
		}
		const blocks = documentChildren.flatMap((child) => (child === this.chatContainer ? [...chatChildren] : [child]));
		this.transcriptBlocksCache = {
			documentChildren,
			chatChildren,
			documentLength: documentChildren.length,
			chatLength: chatChildren.length,
			blocks,
		};
		return blocks;
	}

	private parkFooterForHome(replace = false): void {
		InteractiveMode.homeFor(this).parkFooterForHome(replace);
	}

	private hideStatusForHome(): void {
		InteractiveMode.homeFor(this).hideStatusForHome();
	}

	private restoreStatusAfterHome(): void {
		InteractiveMode.homeFor(this).restoreStatusAfterHome();
	}

	private restoreFooterAfterHome(): void {
		InteractiveMode.homeFor(this).restoreFooterAfterHome();
	}

	/**
	 * Everything the composer chrome reads, gathered from the live tab set. The
	 * rendering lives in `composer-state.ts`; this resolves the inputs.
	 *
	 * `readUsage` stays a callback because `contextUsage()` rebuilds the session
	 * projection on a cache miss, and the placeholder never reads it.
	 */
	private composerContext(): ComposerContext {
		const state = this.session.state;
		return {
			homeSelection: this.homeSelection,
			tabs: this.tabManager?.list(),
			activeTabTitle: this.tabManager?.activeTab()?.title,
			vimActive: this.vimTabState().active,
			zenMode: this.zenHidesTabBar(),
			compactMode: this.compactActive(),
			compactStatusMarkers: this.compactActive() ? this.backgroundTabStatusMarkers() : undefined,
			shellMode: this.isBashMode,
			uiMode: this.ui.mode,
			// Home composes for a tab it is not attached to, so it shows no context reading.
			readUsage: () => (this.homeSelection.active ? undefined : this.contextUsage()),
			fallbackContextWindow: state.model?.contextWindow ?? 0,
			contextLimitOverridden: this.hasContextLimitOverride(),
			model:
				this.displayOverride("model") ?? (state.model ? `${state.model.provider}/${state.model.id}` : undefined),
			iconMode: this.mixcodeSettings.ui.icons.mode,
		};
	}

	/**
	 * True while the tab in front runs with a live `/context-limit` override. Read
	 * from the override's own model, so a session model swapped behind it (a
	 * reload, an extension) reports no override even before the reconcile runs.
	 */
	private hasContextLimitOverride(): boolean {
		const tab = this.tabManager?.activeTab();
		return tab?.runtime !== undefined && isContextLimitActive(tab, tab.runtime.session);
	}

	/**
	 * Open the picker behind a click on the dock meta row. A capturing overlay
	 * owns the screen, so the click is dropped there: the selector would open
	 * behind it and take focus only once the overlay is gone. A non-capturing
	 * notice owns nothing, so the chrome stays live under it. Home parks the
	 * whole footer, so a click can only arrive from a live agent tab.
	 */
	private openMetaPicker(action: MetaAction): void {
		if (this.ui.hasCapturingOverlay()) return;
		if (action === "models") {
			this.showModelSelector();
			return;
		}
		if (action === "workdir") {
			this.openWorkdirPicker();
			return;
		}
		this.showThinkingSelector();
	}

	/** Session data for the dock meta row under the input card. */
	private dockMetaData(): InputMetaData {
		const state = this.session.state;
		const model = state.model;
		const usage = this.contextUsage();
		const thinking = state.thinkingLevel || "off";
		const switchingWorkdir = this.workdirController?.switchingWorkdir(this.runtimeHost);
		return {
			workdir: this.displayWorkdir(switchingWorkdir ?? this.sessionManager.getCwd()),
			workdirSwitching: switchingWorkdir !== undefined,
			model: this.displayOverride("model") ?? (model ? `${model.provider}/${model.id}` : "-"),
			thinking: this.displayOverride("thinking") ?? thinking.charAt(0).toUpperCase() + thinking.slice(1),
			gitBranch: this.footerDataProvider.getGitBranch() ?? undefined,
			contextTokens: usage?.tokens,
			contextWindow: usage?.contextWindow ?? model?.contextWindow ?? 0,
			extensionStatuses: this.footerDataProvider.getExtensionStatuses(),
			statusesHidden: this.vimTabState().active,
			iconMode: this.mixcodeSettings.ui.icons.mode,
		};
	}

	/**
	 * Context reading for the card edge and the dock meta row, kept until the
	 * session's messages change. `getContextUsage()` rebuilds the session
	 * projection, and both readers run on every TUI frame.
	 */
	private contextUsage(): ContextUsage | undefined {
		const session = this.session;
		const source = session.messages;
		const model = session.state.model;
		const cached = this.contextUsageCache;
		if (
			cached &&
			cached.session === session &&
			cached.source === source &&
			cached.length === source.length &&
			cached.model === model
		) {
			return cached.value;
		}
		const value = session.getContextUsage();
		this.contextUsageCache = { session, source, length: source.length, model, value };
		return value;
	}

	/** Editor text, whichever editor component the current tab installed. */
	private editorText(): string {
		return this.editor.getText();
	}

	/** Set the text on both the default editor and any tab-installed replacement. */
	private setEditorText(text: string): void {
		this.defaultEditor.setText(text);
		if (this.editor !== this.defaultEditor) this.editor.setText(text);
	}

	/**
	 * Park the composer's text as the draft of the tab on screen. A no-op while Home owns the
	 * composer or is dispatching one of its commands: neither text belongs to a tab.
	 */
	private saveComposerDraft(): void {
		const manager = this.tabManager;
		if (!manager || this.homeSelection.active || InteractiveMode.commandsFor(this).homeCommandDepth > 0) return;
		manager.setDraft(manager.getActive().id, this.editorText());
	}

	/**
	 * Serialize tab transitions so rapid switching cannot interleave and leave
	 * the editor showing another tab's draft.
	 */
	private enqueueTabSwitch(run: () => Promise<void>): Promise<void> {
		return InteractiveMode.handoverFor(this).enqueueTabSwitch(run);
	}

	private async activateTabById(id: string): Promise<void> {
		if (id === HOME_TAB_ID) {
			await this.activateHome();
			return;
		}
		const tab = this.tabManager?.get(id);
		if (tab) await this.activateTab(tab);
	}

	/**
	 * Environment override that pins one displayed field, or undefined when unset.
	 * The three `MPI_DISPLAY_*` variables are read only here.
	 */
	private displayOverride(field: "model" | "thinking" | "workdir"): string | undefined {
		const raw = {
			model: process.env.MPI_DISPLAY_MODEL,
			thinking: process.env.MPI_DISPLAY_THINKING,
			workdir: process.env.MPI_DISPLAY_WORKDIR,
		}[field];
		return raw?.trim() || undefined;
	}

	private displayWorkdir(fallback: string): string {
		return this.displayOverride("workdir") ?? fallback;
	}

	private getHomeViewModel(): HomeViewModel {
		return InteractiveMode.homeFor(this).getViewModel();
	}

	private getHomeLauncherModel(): HomeLauncherModel {
		return InteractiveMode.homeFor(this).getLauncherModel();
	}

	private homeHeightFallback(): number {
		return InteractiveMode.homeFor(this).heightFallback();
	}

	private homeLauncherHeight(): number {
		const width = this.ui.terminal.columns;
		const barRows = this.tabBarContainer?.render(width).length ?? 0;
		return Math.max(4, this.ui.terminal.rows - barRows);
	}

	private homeAgentsHeight(): number {
		// Fullscreen without an active selector mounts HomeView directly under the tab bar,
		// bypassing the chat dock and its reserved editor minSize rows.
		if (TuiLayouts.isViewportTUI(this.renderer) && this.activeSelectorToken === undefined) {
			return this.homeLauncherHeight();
		}
		return this.transcriptScrollView?.viewportHeight || this.homeHeightFallback();
	}

	private async submitHomeCommand(text: string): Promise<void> {
		await InteractiveMode.commandsFor(this).runHome(text);
	}

	private runHomeAction(action: HomeAction): Promise<void> {
		return InteractiveMode.homeFor(this).runAction(action);
	}

	private runHomeLauncherAction(action: HomeLauncherAction): Promise<void> {
		return InteractiveMode.homeFor(this).runLauncherAction(action);
	}

	private handleHomeSelect(delta: number): boolean {
		return InteractiveMode.homeFor(this).handleSelect(delta);
	}

	private handleHomeToggleNonIdle(): boolean {
		return InteractiveMode.homeFor(this).handleToggleNonIdle();
	}

	private handleHomeAttach(): boolean {
		return InteractiveMode.homeFor(this).handleAttach();
	}

	private handleHomeSend(data: string): boolean {
		return InteractiveMode.homeFor(this).handleSend(data);
	}

	private handleHomeReturn(): boolean {
		return InteractiveMode.homeFor(this).handleReturn();
	}

	/** Swap the mounted session through the handover's serialized surface lifecycle. */
	private async switchActiveTab(tab: AgentTab, homeBehind = false): Promise<void> {
		if (!tab.runtime) {
			const loaded = await this.ensureTabLoaded(tab);
			if (!loaded) return;
		}
		if (!tab.runtime) return;
		const previousTabId = this.activeTabIdForUi;
		const wasHome = this.homeSelection.active;
		if (!homeBehind) this.tabs?.rememberRevealedHiddenTab(this.getTabBarModel(), tab.id);
		await InteractiveMode.handoverFor(this).switchActiveTab(tab, homeBehind);
		if (this.runtimeHost === tab.runtime) {
			this.programResumeTabId = tab.id;
			this.programResume?.report();
			InteractiveMode.handoverFor(this).showPendingNotices(tab.runtime.session);
			this.showRuntimeDiagnostics(tab.runtime.takeUnreportedDiagnostics());
			const switchedSurface = (previousTabId !== undefined && previousTabId !== tab.id) || wasHome;
			if (!homeBehind && switchedSurface && this.compactActive()) {
				const tabs = this.tabManager?.list() ?? [tab];
				this.notifyToast("info", formatCompactInlineTabSwitchToast(tabs, inlineTabIds(this.getTabBarModel()), tab));
			}
		}
	}

	/** Prepare a restored tab's transcript while Home owns the rendered surface. */
	private warmTabTranscript(tab: AgentTab): void {
		InteractiveMode.handoverFor(this).warmTabTranscript(tab);
	}

	/** Mount a finished bind's chrome when its tab is the mounted one. */
	private mountBoundTabChrome(tab: AgentTab): void {
		InteractiveMode.handoverFor(this).mountBoundTabChrome(tab);
	}

	/** Park rendered components without disposing their cached rows. */
	private captureTranscript(tabId: string): void {
		InteractiveMode.handoverFor(this).captureTranscript(tabId);
	}

	/** Drop the historical compaction notice before parking a tab's transcript. */
	private clearCompactionHistoryNotice(): void {
		if (this.compactionHistorySpacer) this.chatContainer.removeChild(this.compactionHistorySpacer);
		if (this.compactionHistoryText) this.chatContainer.removeChild(this.compactionHistoryText);
		this.compactionHistorySpacer = undefined;
		this.compactionHistoryText = undefined;
	}

	/**
	 * Append `Session compacted N times` for the mounted session, once per render.
	 *
	 * The line is transcript history, not a transient status: it stays out of the status
	 * line's reuse chain, so a status printed right after it appends below rather than
	 * replacing it.
	 */
	private showCompactionHistoryNotice(): void {
		if (this.compactionHistoryText) return;
		const compactionCount = this.sessionManager.getEntries().filter((entry) => entry.type === "compaction").length;
		if (compactionCount === 0) return;
		const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
		this.compactionHistorySpacer = new Spacer(1);
		this.chatContainer.addChild(this.compactionHistorySpacer);
		this.compactionHistoryText = new Text(theme.fg("dim", `Session compacted ${times}`), 1, 0);
		this.chatContainer.addChild(this.compactionHistoryText);
		this.lastStatusSpacer = undefined;
		this.lastStatusText = undefined;
		this.ui.requestRender();
	}

	/** Re-attach a cached transcript when it is still current. Returns false to rebuild. */
	private restoreTranscript(tabId: string): boolean {
		return InteractiveMode.handoverFor(this).restoreTranscript(tabId);
	}

	/** Bind the submitting tab before its commands or input hooks run. */
	private async ensureSessionBoundForSubmit(tab: AgentTab | undefined = this.tabManager?.activeTab()): Promise<void> {
		if (!tab) return;
		if (!tab.runtime) {
			const loaded = await this.ensureTabLoaded(tab);
			if (!loaded) throw new Error(`Failed to load tab: ${tab.title}`);
		}
		if (!tab.runtime) return;
		if (InteractiveMode.handoverFor(this).isSessionBound(tab.runtime.session)) return;
		await this.bindTabExtensions(tab);
	}

	/** Queue a session's first bind without delaying its requested frame. */
	private queueTabBind(tab: AgentTab): void {
		InteractiveMode.handoverFor(this).queueTabBind(tab);
	}

	/** Share an in-flight bind and keep failed sessions retryable on the next focus. */
	private bindTabExtensions(tab: AgentTab): Promise<void> {
		return InteractiveMode.handoverFor(this).bindTabExtensions(tab);
	}

	private detachTabUi(tabId: string): void {
		InteractiveMode.extensionUiFor(this).detachTabUi(tabId);
	}

	private attachTabUi(tabId: string): void {
		InteractiveMode.extensionUiFor(this).attachTabUi(tabId);
	}

	/** Apply the streaming and thinking state a tab owned while it was not focused. */
	private applyTabWorkingState(ui: TabExtensionUi | undefined): void {
		// Plain field writes only: the transcript's own blocks carry the label they were
		// built with, and re-applying it through the setter would re-measure every one
		// of them on each switch.
		this.workingMessage = ui?.workingMessage;
		this.workingVisible = ui?.workingVisible ?? true;
		this.workingIndicatorOptions = ui?.workingIndicatorOptions;
		this.hiddenThinkingLabel = ui?.hiddenThinkingLabel;
		this.toolOutputExpanded = ui?.toolsExpanded ?? false;
	}

	private disposeTabUi(tabId: string): void {
		InteractiveMode.handoverFor(this).disposeTabUi(tabId);
		this.inlineWidgetTabStates.delete(tabId);
		this.widgetPanelTabStates.delete(tabId);
		InteractiveMode.extensionUiFor(this).disposeTabUi(tabId);
	}

	private async handleWorkdirCommand(target: string): Promise<void> {
		if (InteractiveMode.homeFor(this).tryHandleLaunchWorkdirCommand(target)) return;
		await InteractiveMode.workdirFor(this).handleCommand(target);
	}

	private openWorkdirPicker(): void {
		if (InteractiveMode.homeFor(this).tryOpenLaunchWorkdirPicker()) return;
		InteractiveMode.workdirFor(this).openPicker();
	}

	private async handleNewTab(title?: string, focus = true, options?: { append?: boolean }): Promise<void> {
		const fromAgentTab =
			!options?.append && !this.homeSelection.active && InteractiveMode.commandsFor(this).homeCommandDepth === 0;
		const afterTabId = fromAgentTab ? this.tabManager?.getActive().id : undefined;
		await this.tabs.createTab(this.tabLifecycleHost(), title, focus, { afterTabId });
	}

	private async handleCloseTab(): Promise<void> {
		await this.tabs.closeTab(this.tabLifecycleHost());
	}

	private persistOpenTabs(reason?: "immediate" | "deferred"): void {
		InteractiveMode.restoreFor(this).persistOpenTabs(reason);
	}

	private persistExitLayout(): void {
		InteractiveMode.restoreFor(this).persistExitLayout();
	}

	private restoreOpenTabsOnStartup(): Promise<boolean> {
		return InteractiveMode.restoreFor(this).restoreOpenTabsOnStartup();
	}

	private loadRestoredTabs(options: LoadRestoredTabsOptions): Promise<void> {
		return InteractiveMode.restoreFor(this).loadRestoredTabs(options);
	}

	/** `/close-session [yes]` closes the active tab (session file is kept). */
	private async handleCloseSession(args: string): Promise<void> {
		await this.tabs.closeSession(this.sessionActionHost(), args);
	}

	private async handleDeleteSession(args: string): Promise<void> {
		await this.tabs.deleteSession(this.sessionActionHost(), args);
	}

	private async handleCloseAllSessions(): Promise<void> {
		await this.tabs.closeAllSessions(this.sessionActionHost());
	}

	private async handleSaveTabsCommand(args: string): Promise<void> {
		await handleSaveTabs(this.tabLayoutActionHost(), args);
	}

	private async handleLoadTabsCommand(args: string): Promise<void> {
		await handleLoadTabs(this.tabLayoutActionHost(), args);
	}

	private async handleDeleteAllSessions(): Promise<void> {
		await this.tabs.deleteAllSessions(this.sessionActionHost());
	}

	private showDeleteAllSessionsConfirm(totalTabs: number): Promise<boolean> {
		return InteractiveMode.restoreFor(this).showDeleteAllSessionsConfirm(totalTabs);
	}

	private showCloseAllSessionsConfirm(otherTabs: number): Promise<boolean> {
		return InteractiveMode.restoreFor(this).showCloseAllSessionsConfirm(otherTabs);
	}

	/** Open tabs as `/tab` argument completions; empty when multi-tab is unavailable. */
	private getTabArgumentOptions(): TabArgumentOption[] {
		const manager = this.tabManager;
		if (!manager) return [];
		const activeId = manager.getActive().id;
		return manager.list().map((tab, index) => ({
			index: index + 1,
			title: tab.title,
			description: tab.id === activeId ? `${tab.status} · active` : tab.status,
		}));
	}

	/** Replace editor history with the mounted session's messages and its tab's recent inputs. */
	private syncEditorHistory(): void {
		const texts: string[] = [];
		for (const entry of this.sessionManager.buildContextEntries()) {
			for (const message of sessionEntryToContextMessages(entry)) {
				if (message.role !== "user") continue;
				const text = this.getUserMessageText(message);
				if (text) texts.push(text);
			}
		}
		// Inputs consumed by an extension may have no session message. Keep them and
		// parked drafts recallable, with only the newest occurrence of each prompt.
		const tabId = this.activeTabIdForUi;
		const recentPrompts = tabId ? (this.promptHistory.get(tabId) ?? []) : [];
		const oldestFirst = [...texts, ...[...recentPrompts].reverse()];
		const seen = new Set<string>();
		const newestFirst: string[] = [];
		for (let index = oldestFirst.length - 1; index >= 0; index--) {
			const prompt = oldestFirst[index];
			if (seen.has(prompt)) continue;
			seen.add(prompt);
			newestFirst.push(prompt);
		}
		this.editor.setHistory?.(newestFirst.reverse());
	}

	/** Record input on its owner and update only that owner's mounted editor. */
	private recordPromptHistory(text: string, tab: AgentTab | undefined): void {
		if (!tab) {
			this.editor.addToHistory?.(text);
			return;
		}
		rememberTabPrompt(this.promptHistory, tab.id, text);
		const ownsComposer = !this.homeSelection.active && this.activeTabIdForUi === tab.id;
		if (ownsComposer) this.editor.addToHistory?.(text);
	}

	/** Recover a failed input on its original session without replacing a later draft. */
	private restoreFailedPrompt(
		text: string,
		tab: AgentTab | undefined,
		session: AgentSession,
		error: unknown,
		images?: ImageContent[],
	): void {
		if (tab && (this.tabManager?.get(tab.id) !== tab || tab.runtime?.session !== session)) return;
		const ownsComposer =
			!tab || (!this.homeSelection.active && this.activeTabIdForUi === tab.id && this.session === session);
		const recover = () => (images ? (this.defaultEditor.imagesFor(session)?.restore(text, images) ?? text) : text);
		if (ownsComposer) {
			if (!this.editor.getText().trim()) this.setEditorText(recover());
		} else if (tab && !tab.draftInput.trim()) {
			this.tabManager?.setDraft(tab.id, recover());
		}
		const ownerLabel = tab && !ownsComposer ? `${tab.title}: ` : "";
		this.showError(`${ownerLabel}Send failed: ${error instanceof Error ? error.message : String(error)}`);
		this.ui.requestRender();
	}

	/**
	 * Clear a compaction or branch-summary indicator, accepting the plain working fallback a tab
	 * switch paints for a branch summary. Compaction restores its typed indicator. A working
	 * indicator an active agent run owns is left to that run.
	 */
	private clearSummaryStatusIndicator(kind: "compaction" | "branchSummary"): void {
		const activeIndicator = this.activeStatusIndicator;
		if (!activeIndicator) return;
		if (activeIndicator.kind !== kind && activeIndicator.kind !== "working") return;
		if (activeIndicator.kind === "working" && this.session.isStreaming) return;
		this.clearStatusIndicator();
	}

	/** Show compaction status with the mounted session's model label and editor border color. */
	private showCompactionStatusIndicator(reason: "manual" | "threshold" | "overflow"): void {
		const colorFn = isEmbeddedStatus(this.editor)
			? (text: string) =>
					(this.editor.borderColor ?? theme.getThinkingBorderColor(this.session.thinkingLevel || "off"))(text)
			: undefined;
		this.showStatusIndicator(
			new CompactionStatusIndicator(this.ui, reason, this.compactionModelRefs.get(this.session), colorFn),
		);
	}

	private buildExtensionWidget(lines: string[]): Component & { dispose?(): void } {
		return InteractiveMode.extensionUiFor(this).buildExtensionWidget(lines);
	}

	/**
	 * Drop the reported extension-dialog block once no dialog waits anywhere. A dialog dropped with
	 * its tab, or with the extensions that opened it, never answers, so the block it reported would
	 * otherwise stay on the terminal for the rest of the session.
	 */
	private clearExtensionDialogBlock(): void {
		for (const pending of this.tabInteractions.values()) {
			if (pending.length > 0) return;
		}
		this.programStatus.setBlocked("extension-dialog", undefined);
	}

	/**
	 * Ask for a frame after the widget set changed. What the slots render, and
	 * whether they render at all, is the dock budget's decision per frame.
	 */
	private requestWidgetRender(): void {
		this.ui.requestRender();
	}

	/**
	 * Whether the dock leaves the extension widget rows out: vim mode makes the transcript a
	 * reading surface, inline mode puts the widgets in the chat tail, and Home and the side panel
	 * own the dock. The slots still render, so the above slot keeps the row above the editor.
	 */
	private dockWidgetRowsHidden(): boolean {
		return (
			this.vimTabState().active ||
			this.inlineWidgetState()?.enabled === true ||
			this.homeSelection.active ||
			this.widgetPanelVisible()
		);
	}

	/**
	 * Rows the dock's fixed entries occupy at this width, which the widget budget
	 * has to leave alone.
	 */
	private dockChromeRows(width: number): number {
		let rows = 0;
		for (const container of [
			this.tabBarContainer,
			this.pendingMessagesContainer,
			this.statusContainer,
			this.footerContainer,
		]) {
			rows += container?.render(width).length ?? 0;
		}
		return rows;
	}

	/**
	 * Side-panel state of the active tab. Created on first use, so a new tab
	 * starts closed and nothing is persisted. Home owns no panel.
	 */
	private widgetPanelState(): WidgetPanelTabState | undefined {
		if (this.homeSelection.active) return undefined;
		const hasTabManager = this.tabManager !== undefined;
		const tabId = this.activeTabIdForUi ?? (hasTabManager ? undefined : SINGLE_SESSION_TAB_ID);
		if (!tabId) return undefined;
		let state = this.widgetPanelTabStates.get(tabId);
		if (!state) {
			state = createWidgetPanelTabState();
			this.widgetPanelTabStates.set(tabId, state);
		}
		return state;
	}

	/** Whether the side panel splits the chat right now (open tab on a wide terminal). */
	private widgetPanelVisible(): boolean {
		return this.widgetPanel.isOpen(this.ui.terminal.columns);
	}

	private extensionUiPending(): boolean {
		return InteractiveMode.extensionUiFor(this).extensionUiPending();
	}

	/** Copy a finished side-panel selection and report it like any other copy. */
	private copyWidgetPanelSelection(text: string): void {
		void (async () => {
			try {
				await copyToClipboard(text);
				this.notifyToast("success", copyConfirmation(countGraphemes(text)));
			} catch (error) {
				this.notifyToast("error", copyFailure(error instanceof Error ? error.message : String(error)));
			}
		})();
	}

	/**
	 * `app.widgets.panel` on an empty composer. Returns false to decline so the
	 * key keeps flowing (editor caret move, extension shortcuts, Home arrows).
	 */
	private handleWidgetPanelKey(): boolean {
		if (this.homeSelection.active) return false;
		if (this.ui.mode !== "fullscreen" && !this.tspHost?.bridge.isActive) return false;
		if (this.ui.hasCapturingOverlay()) return false;
		if (isShowingAutocomplete(this.editor)) return false;
		if (this.editorText().length > 0) return false;
		this.toggleWidgetPanel();
		return true;
	}

	/**
	 * Toggle the side panel for the active tab. Opening needs at least one
	 * above/below-editor widget and a wide-enough terminal; a refused open says
	 * why with a toast. Closing always succeeds and resets the scroll.
	 */
	private toggleWidgetPanel(): void {
		const state = this.widgetPanelState();
		if (!state) return;
		if (state.open) {
			state.open = false;
			state.scrollOffset = 0;
			this.ui.requestRender();
			return;
		}
		const hasWidgets = this.extensionWidgetsAbove.size > 0 || this.extensionWidgetsBelow.size > 0;
		if (!hasWidgets) {
			this.notifyToast("info", "No extension widgets to show.");
			this.ui.requestRender();
			return;
		}
		const columns = this.ui.terminal.columns;
		if (!this.tspHost?.bridge.isActive && columns > 0 && columns < WIDGET_PANEL_MIN_TERMINAL_WIDTH) {
			this.notifyToast(
				"warning",
				`Terminal too narrow for the widget panel (need ${WIDGET_PANEL_MIN_TERMINAL_WIDTH} cols).`,
			);
			this.ui.requestRender();
			return;
		}
		state.open = true;
		state.scrollOffset = 0;
		this.ui.requestRender();
	}

	/**
	 * Inline mode and collapse state of the active tab. Created on first use from
	 * the global default, so a new tab inherits it and nothing is persisted.
	 */
	private inlineWidgetState(): InlineWidgetTabState | undefined {
		const hasTabManager = this.tabManager !== undefined;
		const tabId = this.activeTabIdForUi ?? (hasTabManager ? undefined : SINGLE_SESSION_TAB_ID);
		if (!tabId) return undefined;
		let state = this.inlineWidgetTabStates.get(tabId);
		if (!state) {
			state = createInlineWidgetTabState(this.mixcodeSettings.ui.inlineWidgets);
			this.inlineWidgetTabStates.set(tabId, state);
		}
		return state;
	}

	/**
	 * Rows the chat surface can show, for the inline row budget. Fullscreen uses
	 * the transcript viewport; regular mode renders the whole document, so the
	 * visible window there is the terminal itself.
	 */
	private inlineViewportRows(): number | undefined {
		if (this.ui.mode !== "fullscreen") return this.renderer.terminal.rows;
		const height = this.transcriptScrollView?.viewportHeight ?? 0;
		return height > 0 ? height : undefined;
	}

	/** Re-render the chat tail and the dock after the active tab's mode changed. */
	private refreshInlineWidgets(): void {
		this.windowedTranscript?.resetMeasurements();
		this.requestWidgetRender();
	}

	/** `/toggle-inline-widgets`: switch the active tab between tail and docked widgets. */
	private handleToggleInlineWidgets(): void {
		const state = this.inlineWidgetState();
		if (!state) return;
		state.enabled = !state.enabled;
		this.refreshInlineWidgets();
	}

	/** `/toggle-zen-mode`: hide or restore the focused agent's tab-bar chrome. */
	private handleToggleZenMode(): void {
		const manager = this.tabManager;
		const tab = manager?.activeTab();
		if (!manager || !tab) {
			this.showWarning("Zen mode needs an agent tab");
			return;
		}
		manager.toggleZenMode(tab.id);
	}

	/** `/toggle-compact-mode`: hide tab bar, footer, editor borders, and message clocks for maximum viewport space. */
	private handleToggleCompactMode(): void {
		this.compactMode = !this.compactMode;
		setMessageClockHidden(this.compactMode);
		this.tabBarContainer?.invalidate();
		this.chatContainer.invalidate();
		this.windowedTranscript?.resetMeasurements();
		this.footer.invalidate();
		this.defaultEditor.invalidate();
		this.ui.requestRender();
	}

	/** Widget keys registered in the active tab, above-editor widgets first. */
	private getWidgetKeys(): string[] {
		return [...this.extensionWidgetsAbove.keys(), ...this.extensionWidgetsBelow.keys()];
	}

	/**
	 * `/widgets [expand|collapse|toggle] [key]`: set manual collapse state.
	 *
	 * A mixed group expands together and a fully expanded group collapses together.
	 * Automatic collapses count as collapsed while the tail renders them, so
	 * `/widgets` expands a tail the row budget folded instead of collapsing it
	 * again. The bare toggle collapses by handing its widgets back to the budget,
	 * so a second `/widgets` restores the automatic state instead of replacing the
	 * pins with manual collapses the budget can never undo.
	 */
	private handleWidgetsCommand(args: string): void {
		const state = this.inlineWidgetState();
		if (!state) return;
		const input = args.trim();
		const match = /^(expand|collapse|toggle)(?:\s+(.*))?$/.exec(input);
		const action = match?.[1] ?? "toggle";
		// The remainder is an exact widget key, including spaces.
		const key = match ? match[2]?.trim() : input;
		const widgets = key ? this.getWidgetKeys().filter((widgetKey) => widgetKey === key) : this.getWidgetKeys();
		if (widgets.length === 0) {
			this.showError(key ? `Unknown widget: ${key}` : "No widgets in this tab");
			return;
		}
		const autoActive = state.enabled;
		const isCollapsed = (widgetKey: string): boolean =>
			state.collapsed.get(widgetKey) === true || (autoActive && state.autoCollapsed.has(widgetKey));
		const allExpanded = widgets.every((widgetKey) => !isCollapsed(widgetKey));
		const collapse = action === "collapse" || (action === "toggle" && allExpanded);
		const handBack = collapse && !key && autoActive;
		for (const widgetKey of widgets) {
			if (handBack && state.collapsed.has(widgetKey)) state.collapsed.delete(widgetKey);
			else state.collapsed.set(widgetKey, collapse);
			// Manual intent outranks the row budget: drop the key from the automatic
			// set so the next frame honours the explicit choice.
			state.autoCollapsed.delete(widgetKey);
		}
		this.refreshInlineWidgets();
	}

	/**
	 * Apply the global `ui.inlineWidgets` default: write it to MixCode's settings
	 * file and switch every open tab over immediately.
	 */
	private setInlineWidgetsGlobal(enabled: boolean): void {
		this.mixcodeSettings = { ...this.mixcodeSettings, ui: { ...this.mixcodeSettings.ui, inlineWidgets: enabled } };
		try {
			writeInlineWidgetsSetting(mixcodeSettingsFilePath(), enabled);
		} catch (error) {
			this.showWarning(
				`Failed to save mixcode_settings.json: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		for (const state of this.inlineWidgetTabStates.values()) state.enabled = enabled;
		this.refreshInlineWidgets();
	}

	/**
	 * Apply the global `ui.boxedHiddenThinking` default: write it to MixCode's
	 * settings file and re-render every open assistant message immediately.
	 */
	private setBoxedHiddenThinkingGlobal(enabled: boolean): void {
		this.mixcodeSettings = {
			...this.mixcodeSettings,
			ui: { ...this.mixcodeSettings.ui, boxedHiddenThinking: enabled },
		};
		try {
			writeBoxedHiddenThinkingSetting(mixcodeSettingsFilePath(), enabled);
		} catch (error) {
			this.showWarning(
				`Failed to save mixcode_settings.json: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		for (const child of this.chatContainer.children) {
			if (child instanceof AssistantMessageComponent) child.setBoxedHiddenThinking(enabled);
		}
		this.windowedTranscript?.resetMeasurements();
		this.ui.requestRender();
	}

	/**
	 * Apply the `ui.icons.mode` setting: write it to MixCode's settings file and
	 * repaint the meta row with the glyphs the new mode picks.
	 */
	private setIconModeGlobal(mode: IconMode): void {
		this.mixcodeSettings = { ...this.mixcodeSettings, ui: { ...this.mixcodeSettings.ui, icons: { mode } } };
		try {
			writeIconModeSetting(mixcodeSettingsFilePath(), mode);
		} catch (error) {
			this.showWarning(
				`Failed to save mixcode_settings.json: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		this.footer.invalidate();
		this.ui.requestRender();
	}

	/**
	 * Apply the `ui.showResponseModelNotices` setting: write it to MixCode's settings
	 * file and rebuild the transcript, so notices already rendered follow the switch.
	 */
	private setShowResponseModelNoticesGlobal(enabled: boolean): void {
		this.mixcodeSettings = {
			...this.mixcodeSettings,
			ui: { ...this.mixcodeSettings.ui, showResponseModelNotices: enabled },
		};
		try {
			writeShowResponseModelNoticesSetting(mixcodeSettingsFilePath(), enabled);
		} catch (error) {
			this.showWarning(
				`Failed to save mixcode_settings.json: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		this.rebuildChatFromMessages();
	}

	/** Apply `ui.homeAnimation`: persist to MixCode settings and repaint Home immediately. */
	private setHomeAnimationGlobal(enabled: boolean): void {
		this.mixcodeSettings = {
			...this.mixcodeSettings,
			ui: { ...this.mixcodeSettings.ui, homeAnimation: enabled },
		};
		try {
			writeHomeAnimationSetting(mixcodeSettingsFilePath(), enabled);
		} catch (error) {
			this.showWarning(
				`Failed to save mixcode_settings.json: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		this.ui.requestRender();
	}

	private attachExtensionTerminalInputListeners(tabId: string): void {
		InteractiveMode.extensionUiFor(this).attachExtensionTerminalInputListeners(tabId);
	}

	private detachExtensionTerminalInputListeners(tabId: string): void {
		InteractiveMode.extensionUiFor(this).detachExtensionTerminalInputListeners(tabId);
	}

	private registerExtensionDialogShortcutListener(): void {
		InteractiveMode.extensionUiFor(this).registerExtensionDialogShortcutListener();
	}

	/**
	 * The tab whose surfaces the UI is showing. Home is a surface of its own that
	 * covers every tab, so nothing counts as shown while it is up.
	 */
	private shownTabId(): string | undefined {
		if (this.activeTabIdForUi) return this.activeTabIdForUi;
		if (this.tabManager) return this.tabManager.activeTab()?.id;
		return SINGLE_SESSION_TAB_ID;
	}

	/**
	 * The tab holding `runtime`, resolved on demand: a runtime is bound before its tab is
	 * registered, so a lookup at bind time would find nothing.
	 */
	private tabIdForRuntime(runtime: AgentSessionRuntime): string | undefined {
		return this.tabManager?.list().find((tab) => tab.runtime === runtime)?.id;
	}

	private tabWaitingForInput(tabId: string): boolean {
		return InteractiveMode.extensionUiFor(this).tabWaitingForInput(tabId);
	}

	private focusTabInteractions(tabId: string): void {
		InteractiveMode.extensionUiFor(this).focusTabInteractions(tabId);
	}

	private parkTabInteractions(tabId: string): void {
		InteractiveMode.extensionUiFor(this).parkTabInteractions(tabId);
	}

	private forgetTabInteractions(tabId: string): void {
		InteractiveMode.extensionUiFor(this).forgetTabInteractions(tabId);
		this.clearExtensionDialogBlock();
	}

	/**
	 * Report the block a dialog puts on the process, for as long as its answer is pending.
	 *
	 * `ExtensionUiController` mounts the dialog: a background tab's dialog parks until its tab
	 * comes forward. The block is reported either way, because the extension waits for its
	 * answer whether or not the dialog is on screen.
	 */
	private setExtensionDialogBlock<T>(blocked: BlockedStatus, untilSettled: Promise<T>): Promise<T> {
		this.programStatus.setBlocked("extension-dialog", blocked);
		return untilSettled.finally(() => this.programStatus.setBlocked("extension-dialog", undefined));
	}

	private toastHost(): ToastHost {
		return InteractiveMode.overlayPickerFor(this).toastHost();
	}

	private notifyCopyResult(result: ClipboardResult): void {
		InteractiveMode.overlayPickerFor(this).notifyCopyResult(result);
	}

	private notifyToast(type: ToastType, message: string): void {
		InteractiveMode.overlayPickerFor(this).notifyToast(type, message);
	}

	private syncToast(): void {
		InteractiveMode.overlayPickerFor(this).syncToast();
	}

	private hideToast(): void {
		InteractiveMode.overlayPickerFor(this).hideToast();
	}

	private showUserMessagePreview(labels: readonly string[], selectedIndex: number): void {
		InteractiveMode.overlayPickerFor(this).showUserMessagePreview(labels, selectedIndex);
	}

	private hideUserMessagePreview(): void {
		InteractiveMode.overlayPickerFor(this).hideUserMessagePreview();
	}

	private rowsBelowTranscript(): number {
		return InteractiveMode.overlayPickerFor(this).rowsBelowTranscript();
	}

	/** Per-tab vim state, or local state while no tab is available, including during shutdown. */
	private vimTabState(): VimTabState {
		const activeTab = this.tabManager?.activeTab();
		if (activeTab) return activeTab.vim;
		this.fallbackVimState ??= createVimTabState();
		return this.fallbackVimState;
	}

	/**
	 * Transcript navigation for the modal surface. Every method is a no-op without a
	 * viewport, where `available()` reports false and `/vim` refuses to enter.
	 */
	private createVimHost(): VimKeyHost {
		const tspController = this.tspHost?.createVimController(
			() => this.vimTabState(),
			(labels, selectedIndex) => this.showUserMessagePreview(labels, selectedIndex),
		);
		if (tspController) {
			return {
				keybindings: this.keybindings,
				controller: tspController,
				notify: (message, type = "info") => this.notifyToast(type, message),
			};
		}
		return {
			keybindings: this.keybindings,
			controller: {
				available: () => this.viewportTui() !== undefined,
				// Scrolling goes through the alternate screen's own viewport API; only the
				// direction is inverted, because the modal surface counts towards older
				// output while a scroll view counts towards newer rows.
				scrollLines: (lines) => this.viewportTui()?.scrollBy(-lines),
				scrollToOldest: () => this.viewportTui()?.scrollToTop(),
				scrollToNewest: () => this.viewportTui()?.scrollToBottom(),
				jumpUserMessage: (direction) => {
					const view = this.transcriptScrollView;
					if (!view) return false;
					const blocks = this.windowedTranscript.matchingBlocks(isUserMessageBlock);
					if (blocks.length === 0) return false;
					const labels = blocks.map((block) => userMessagePreviewLabel(block.block.getText()));
					const state = this.vimTabState();
					// No cursor yet means the viewport sits past the newest message, which is where
					// a jump starts and where `right` runs out of messages.
					const current = state.userMessageIndex ?? blocks.length;
					const target =
						direction === 1
							? Math.min(current + 1, blocks.length)
							: Math.max(0, Math.min(current, blocks.length) - 1);
					state.userMessageIndex = target;
					// The panel follows the cursor, whether the viewport moved or ran into an end.
					this.showUserMessagePreview(labels, target);
					// Running into an end leaves the cursor where it was; the caller then paints the
					// newest output, which is where that end already is.
					const row = target === current ? undefined : blocks[target]?.row;
					if (row === undefined) return false;
					view.syncContentHeight(this.windowedTranscript.currentLineCount());
					view.scrollTo(row);
					return true;
				},
			},
			notify: (message, type = "info") => this.notifyToast(type, message),
		};
	}

	/** The transcript viewport, when the current renderer has one. */
	private viewportTui(): TuiAltScreen | undefined {
		return this.renderer instanceof TuiAltScreen ? this.renderer : undefined;
	}

	/** Repaint the editor frame after the modal surface started or ended. */
	private refreshVimChrome(): void {
		this.updateEditorBorderColor();
		this.viewportTui()?.refreshMouseHover();
		this.ui.requestRender();
	}

	private enterActiveTabVimMode(): void {
		// The modal surface drives the tab's transcript, which Home covers; entering it here would
		// lock a composer that the page in front does not show.
		if (this.homeSelection.active) {
			this.notifyToast("warning", "Vim mode is not available on MixCode Home");
			return;
		}
		const state = this.vimTabState();
		if (enterVimMode(state, this.createVimHost())) this.refreshVimChrome();
	}

	/**
	 * Vim key dispatch for the editor. A key that leaves the modal surface changes
	 * what the editor should look like, so the frame is refreshed on a transition.
	 */
	private handleVimKeyInput(data: string): boolean {
		const state = this.vimTabState();
		if (!state.active) return false;
		const handled = handleVimKey(state, data, this.createVimHost());
		// The only transition this path can make is leaving the modal surface, and the
		// module leaves it on its own (the exit key), so the teardown runs here too.
		if (!state.active) this.afterVimExit();
		return handled;
	}

	/**
	 * The transcript viewport is unmounted outside fullscreen mode, so the modal
	 * surface cannot survive a mode switch back to regular rendering.
	 */
	private leaveVimModeIfUnavailable(): void {
		if (this.viewportTui() !== undefined || this.tspHost?.bridge.isActive) return;
		this.leaveVimMode();
	}

	/** Leave the modal transcript surface, if this tab is on it. */
	private leaveVimMode(): void {
		const state = this.vimTabState();
		if (!state.active) return;
		resetVimTabState(state);
		this.afterVimExit();
	}

	/** Drop what belongs to the modal surface and repaint the editor frame. */
	private afterVimExit(): void {
		this.hideUserMessagePreview();
		this.refreshVimChrome();
	}

	/**
	 * Attach the tab Home's roster has selected, the way the `right` key and a Home command do.
	 * Unlike {@link attachHomeSelectionForSubmit}, this attaches even when the tab already holds the
	 * manager's focus, so the attach loads that tab's parked draft into the composer a palette command
	 * is about to take over.
	 */
	private async attachHomeSelection(): Promise<void> {
		if (!this.homeSelection.active) return;
		const selected = homeSelectedTab(this.homeSelection, this.homeRoster())?.tab;
		if (selected) await this.activateTab(selected);
	}

	/**
	 * Attach MixCode Home's selected agent, so a submit that starts on Home acts on it; false when
	 * the selected roster row has no runtime yet, the case `handleHomeSend` leaves alone.
	 */
	private async attachHomeSelectionForSubmit(tab?: AgentTab): Promise<boolean> {
		if (!this.homeSelection.active) return true;
		const selected = tab ?? homeSelectedTab(this.homeSelection, this.homeRoster())?.tab;
		if (!selected) return false;
		if (this.tabManager && this.tabManager.getActive().id !== selected.id) {
			await this.activateTab(selected);
		}
		return true;
	}

	/** Attach a live assistant message to the transcript and track it for subsequent updates. */
	private startStreamingMessage(message: AssistantMessage): void {
		this.streamingComponent = new AssistantMessageComponent(
			undefined,
			this.hideThinkingBlock,
			this.getMarkdownThemeWithSettings(),
			this.hiddenThinkingLabel,
			this.outputPad,
			this.getMarkdownTransformers(),
			undefined,
			undefined,
			this.mixcodeSettings.ui.boxedHiddenThinking,
		);
		this.streamingMessage = message;
		this.chatContainer.addChild(this.streamingComponent);
		this.streamingComponent.updateContent(message, true);
	}

	/**
	 * Show a transcript notice when the provider answered with a model other than
	 * the one requested. Display only: the message keeps its own model, and a
	 * rebuild derives the notice from the persisted metadata again.
	 */
	private maybeShowResponseModelNotice(message: AssistantMessage): void {
		if (!this.mixcodeSettings.ui.showResponseModelNotices) return;
		const text = responseModelNoticeText(message);
		if (text) this.addTranscriptNotice(text);
	}

	/** Append one warning notice under a blank row of the transcript. */
	private addTranscriptNotice(text: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("warning", text), 1, 0));
	}

	/**
	 * Drop the rendered rows under the chat and under every parked transcript.
	 *
	 * Invalidation on its own stops short of them: a message block keeps its children's rows unless the
	 * theme changed, and the fullscreen layout mounts the windowed transcript, which does not forward
	 * invalidation into its blocks. This walks every descendant instead, so the rows a transcript painted
	 * before the deferred syntax grammars registered are rebuilt on the next render.
	 */
	private flushTranscriptRenderCaches(): void {
		InteractiveMode.handoverFor(this).flushTranscriptRenderCaches();
	}

	/**
	 * Park the composer's text in the prompt history before `ctrl+c` clears it, so
	 * `up` recalls it. Home's composer is ephemeral, so nothing is parked there.
	 */
	private stashEditorInput(): void {
		const text = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
		if (!text || this.homeSelection.active) return;
		const tabId = this.activeTabIdForUi;
		if (!tabId) {
			// No tabs: the one shared history takes the parked text.
			this.editor.addToHistory?.(text);
			return;
		}
		// Park the draft in the stash, then rebuild: the stash already drops an equal
		// older copy, so the editor must not also append one.
		rememberTabPrompt(this.promptHistory, tabId, text);
		this.syncEditorHistory();
	}

	/**
	 * End the command on a startup failure: restore the terminal, write the message to the real
	 * stderr (the console bridge would route it into the TUI `stop()` just tore down), and exit
	 * nonzero. A batch script that cannot load is a command error, so it gets no crash report.
	 */
	private abortStartup(error: unknown): never {
		const message = error instanceof Error ? error.message : String(error);
		this.stop();
		process.stderr.write(`${message.startsWith("Error:") ? message : `Error: ${message}`}\n`);
		process.exit(1);
	}

	private async queueFollowUpFromEditor(): Promise<void> {
		const text = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
		if (!text) return;

		// A follow-up round belongs to the tab that queued it; Home's composer addresses the roster's
		// selection instead, so the round would be queued on the tab behind Home. Keep the text here.
		if (this.homeSelection.active) return;

		if (
			this.editor === this.defaultEditor &&
			this.defaultEditor.tspImages?.hasImages(text) &&
			(this.session.isStreaming || this.session.isCompacting || this.followUpState.followUpsPaused)
		) {
			this.showWarning("Use Enter to send an image instead of queuing a text-only follow-up.");
			return;
		}

		// Queue input during compaction (extension commands execute immediately)
		if (this.session.isCompacting) {
			if (this.isExtensionCommand(text)) {
				this.editor.addToHistory?.(text);
				this.editor.setText("");
				await runInTabConsole(this.tabManager?.getActive(), () => this.session.prompt(text));
			} else {
				// Follow-up rounds wait out the compaction like any other run; the
				// drain dispatches them once compaction_end settles.
				this.editor.addToHistory?.(text);
				this.editor.setText("");
				await submitFollowUps(this.followUpState, this.followUpHost, [text], "batch");
			}
			return;
		}

		// Alt+Enter queues a follow-up round (waits until agent finishes). The
		// round merges with adjacent batch rounds; /follow-up queues exclusive
		// rounds instead. Extension commands execute when their round arrives.
		// A paused queue keeps its order: new rounds append instead of jumping ahead.
		if (
			this.session.isStreaming ||
			(this.followUpState.followUpsPaused && this.followUpState.followUpQueue.length > 0)
		) {
			this.editor.addToHistory?.(text);
			this.editor.setText("");
			await submitFollowUps(this.followUpState, this.followUpHost, [text], "batch");
		}
		// If not streaming, Alt+Enter acts like regular Enter (trigger onSubmit)
		else if (this.editor.onSubmit) {
			this.editor.setText("");
			this.editor.onSubmit(text);
		}
	}

	/**
	 * True while a compaction this session started still owns its own queue.
	 *
	 * The claim is process-wide: reading it directly makes the focused tab defer to a
	 * compaction running behind another one, which takes that tab's interrupt keys away.
	 */
	private compactionClaimedFor(session: AgentSession): boolean {
		return this.compactionClaimed && this.compactionClaimedSession === session;
	}

	/** Esc with queued steer texts: abort, then send the steer queue as one turn now. */
	private tryFlushSteerQueue(): boolean {
		// Compaction owns the queue until compaction_end; Esc falls through.
		if (this.session.isCompacting || this.compactionClaimedFor(this.session)) return false;
		if (this.followUpState.pendingSteer.length === 0) return false;
		if (this.session.isStreaming) {
			pauseFollowUps(this.followUpState);
			void this.session.abort();
		}
		void flushSteerQueue(this.followUpState, this.followUpHost)
			.then(() => this.ui.requestRender())
			.catch((error: unknown) => {
				this.showError(`Failed to send queued messages: ${error instanceof Error ? error.message : String(error)}`);
			});
		return true;
	}

	/** `/batch <script> [-- <args...>]`: run a batch script against the tab fleet. */
	private async handleBatchCommand(rawArgs: string): Promise<void> {
		await runBatchCommand(this.batchCommandHost(), rawArgs);
	}

	/** The batch adapter's view of this instance; the mode owns no batch logic itself. */
	private batchCommandHost(): BatchCommandHost {
		return {
			tabManager: this.tabManager,
			homeActive: this.homeSelection.active,
			homeWorkdir: this.tabsWorkdir,
			followUpStates: this.followUpStates,
			boundSessions: InteractiveMode.handoverFor(this).boundSessions,
			compactionClaimed: this.compactionClaimed,
			ensureTabLoaded: (tab) => this.ensureTabLoaded(tab),
			bindTabExtensions: (tab) => this.bindTabExtensions(tab),
			loadExtensions: (tab, paths, options) => InteractiveMode.extensionLoaderFor(this).load(tab, paths, options),
			showTab: (tab) => this.enqueueTabSwitch(() => this.switchActiveTab(tab)),
			resyncTabTranscript: (tab) => this.resyncTabTranscript(tab),
			withTabConsole: (tab, run) => runInTabConsole(tab, run),
			requestRender: () => {
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
			},
			showError: (message) => this.showError(message),
			showStatus: (message) => this.showStatus(message),
		};
	}

	/** `/follow-up [--batch] [message]`: queue a round, or resume paused rounds. */
	private async handleFollowUpCommand(rawArgs: string): Promise<void> {
		const { batch, message } = parseFollowUpArgs(rawArgs);
		if (batch && !message) {
			this.showError(`Usage: /follow-up [${FOLLOW_UP_BATCH_FLAG}] <message>`);
			return;
		}
		if (!message) {
			try {
				await resumeFollowUps(this.followUpState, this.followUpHost);
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}
		// Command texts queue as host rounds (executed on arrival, no model turn).
		try {
			await submitFollowUps(this.followUpState, this.followUpHost, [message], batch ? "batch" : "next");
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/** The editable list of one queue kind, matching popQueuedMessage's view. */
	private pendingListFor(kind: QueueKind): string[] {
		return kind === "steering" ? this.followUpState.pendingSteer : this.followUpState.pendingFollowUps;
	}

	/** True while any steer or follow-up entry waits for dispatch or editing. */
	private hasQueuedMessages(): boolean {
		return this.pendingListFor("steering").length > 0 || this.pendingListFor("followUp").length > 0;
	}

	/** Resolve an armed queue-edit choice; consumes only the queue-edit bindings inside the window. */
	private handleQueueEditArmKey(data: string): boolean {
		if (this.queueEditArmDeadline === 0 || Date.now() > this.queueEditArmDeadline) {
			this.endQueueEditArm();
			return false;
		}
		if (this.keybindings.matches(data, "app.queueEdit.cancel")) {
			this.endQueueEditArm();
			this.showStatus("Queue edit canceled");
			return true;
		}
		if (this.keybindings.matches(data, "app.queueEdit.steer")) {
			this.endQueueEditArm();
			this.popQueuedIntoEditor("steering");
			return true;
		}
		if (this.keybindings.matches(data, "app.queueEdit.followUp")) {
			this.endQueueEditArm();
			this.popQueuedIntoEditor("followUp");
			return true;
		}
		return false;
	}

	/** End the choice window, clear its timer, and drop the choice toast if it still shows. */
	private endQueueEditArm(): void {
		this.queueEditArmDeadline = 0;
		if (this.queueEditArmTimer) {
			clearTimeout(this.queueEditArmTimer);
			this.queueEditArmTimer = undefined;
		}
		const shownMessage = this.queueEditArmMessage;
		this.queueEditArmMessage = undefined;
		if (shownMessage === undefined || activeToast(this.toastHost())?.message !== shownMessage) return;
		clearToast(this.toastHost());
		this.hideToast();
	}

	/**
	 * Arm the interrupt confirm: a press inside the window confirms the interrupt,
	 * and a later press only arms again.
	 */
	private armInterrupt(): void {
		this.interruptArmDeadline = Date.now() + INTERRUPT_ARM_WINDOW_MS;
		this.interruptArmMessage = interruptArmMessage();
		this.notifyToast("info", this.interruptArmMessage);
		if (this.interruptArmTimer) clearTimeout(this.interruptArmTimer);
		this.interruptArmTimer = setTimeout(() => this.endInterruptArm(), INTERRUPT_ARM_WINDOW_MS);
	}

	/** True while the arm window is open, so the next press confirms the interrupt. */
	private isInterruptArmed(): boolean {
		return this.interruptArmDeadline !== 0 && Date.now() <= this.interruptArmDeadline;
	}

	/** End the confirm window, clear its timer, and drop its toast if it still shows. */
	private endInterruptArm(): void {
		this.interruptArmDeadline = 0;
		if (this.interruptArmTimer) {
			clearTimeout(this.interruptArmTimer);
			this.interruptArmTimer = undefined;
		}
		const shownMessage = this.interruptArmMessage;
		this.interruptArmMessage = undefined;
		if (shownMessage === undefined || activeToast(this.toastHost())?.message !== shownMessage) return;
		clearToast(this.toastHost());
		this.hideToast();
	}

	/** Confirm the armed interrupt: retract a turn that produced no output, else abort the run. */
	private async retractOrAbortTurn(): Promise<void> {
		// The confirmed interrupt belongs to the tab that armed it. The retract awaits
		// `session.abort()`, and a tab switch during that await moves the runtime host, so
		// the fallback below would abort the tab now in front and pull its queue into its
		// composer instead of aborting the run the user confirmed.
		const owningSession = this.session;
		try {
			if (await this.retractCurrentTurn(owningSession)) return;
		} catch (error) {
			// The retract has already settled the composer. Nothing may reject into the
			// fire-and-forget call site, where the app exits on an unhandled rejection.
			this.showError(`Interrupt failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (this.session !== owningSession) return;
		this.restoreQueuedMessagesToEditor({ abort: true });
	}

	/**
	 * Retract the in-flight turn as if it had never been submitted: abort the
	 * stream, rewind the branch leaf to before the run's own user message, and put
	 * that message back into an empty composer. Returns false when the run is not
	 * retractable, so the caller aborts it normally.
	 *
	 * `owningSession` is the tab that armed the interrupt, captured by the caller: the
	 * awaits below accept input, and the rest of the retract only belongs to that tab.
	 */
	private async retractCurrentTurn(owningSession: AgentSession): Promise<boolean> {
		const sessionManager = owningSession.sessionManager;
		// Compaction owns the run until it ends, and navigateTree refuses to run under it.
		if (owningSession.isCompacting || this.compactionClaimedFor(owningSession)) return false;
		// A queued follow-up round is recovered by the abort path instead: retracting
		// under it would leave that queue to fire into the retracted conversation.
		if (this.hasQueuedMessages()) return false;
		// A composer the user is writing in is left alone: the confirmed Esc aborts
		// instead of rewinding a turn out from under the draft.
		if (this.editor.getText().trim()) return false;
		const target = retractableUserMessage(sessionManager.getBranch(), this.runStartLeafId, this.runVisibleOutput);
		if (!target) return false;
		// Optimistic prefill: abort() waits for stream idle, which can lag behind the
		// provider teardown, so the composer takes its text before that wait.
		this.setEditorText(target.text);
		this.ui.requestRender();
		const leafBeforeRewind = sessionManager.getLeafId();
		let cancelled = false;
		let rewindText: string | undefined;
		try {
			if (owningSession.isStreaming) await owningSession.abort();
			// The tab that armed the interrupt can leave the screen while the abort settles. The
			// rewind then belongs to no visible surface, and the composer, the queues and the
			// transcript belong to another tab, so it is dropped: the run stays aborted.
			if (this.session !== owningSession) return true;
			// The await accepts input: a round queued during it has to abort instead of being
			// rewound under, and a run or compaction that started must not be rewound into.
			if (
				this.hasQueuedMessages() ||
				owningSession.isStreaming ||
				owningSession.isCompacting ||
				this.compactionClaimedFor(owningSession)
			) {
				this.setEditorText("");
				return false;
			}
			const result = await owningSession.navigateTree(target.id);
			cancelled = result.cancelled;
			rewindText = result.editorText;
		} catch (error) {
			// The rewind commits before navigateTree refreshes the context and notifies
			// extensions, and abort() can fail before it: the composer keeps its copy unless
			// the branch never moved.
			if (sessionManager.getLeafId() === leafBeforeRewind) this.setEditorText("");
			throw error;
		}
		if (this.session !== owningSession) return true;
		if (cancelled) {
			// An extension vetoed the rewind, so the turn stays in the transcript and
			// the composer must not keep a second copy of its text.
			this.setEditorText("");
			this.ui.requestRender();
			return true;
		}

		this.chatContainer.clear();
		this.renderInitialMessages();
		if (rewindText && !this.editor.getText().trim()) this.setEditorText(rewindText);
		this.updatePendingMessagesDisplay();
		this.ui.requestRender();
		return true;
	}

	/** Pop one queue's last entry into the editor, parking a displaced draft in the prompt history. */
	private popQueuedIntoEditor(kind: QueueKind): void {
		const text = popQueuedMessage(this.followUpState, this.followUpHost, kind);
		if (text === undefined) {
			this.showWarning(`${kind === "steering" ? "Steer" : "Follow-up"} queue is empty`);
			return;
		}
		// A text submitted during compaction lives in the compaction queue as well as in the
		// preview mirror; pulling it back into the editor has to clear both, or the compaction-end
		// flush sends the message the user just retracted.
		this.discardCompactionQueuedMessage(kind, text);
		const draft = this.editorText();
		if (draft.trim()) this.stashEditorInput();
		this.editor.setText(text);
		this.updatePendingMessagesDisplay();
		this.ui.requestRender();
	}

	/** Remove one parked compaction message, newest match first. */
	private discardCompactionQueuedMessage(kind: QueueKind, text: string): void {
		const mode = kind === "steering" ? "steer" : "followUp";
		const queue = this.compactionQueuedMessages;
		for (let index = queue.length - 1; index >= 0; index -= 1) {
			const entry = queue[index];
			if (entry && entry.mode === mode && entry.text === text) {
				queue.splice(index, 1);
				return;
			}
		}
	}

	/**
	 * Paint a bridged console line in the notice panel above the composer. Consecutive
	 * lines grow the open panel; a dismissed one is gone, so the next line opens a new
	 * panel on top of whatever is on screen.
	 */
	private showConsoleNotice(line: string): void {
		const open = this.consoleNotice;
		if (open) {
			open.component.append(line);
			const options = consoleNoticeOverlayOptions(open.component.getText());
			// Re-show the panel only when it has to grow: the text update above is enough
			// otherwise, and hiding and showing it on every line would flicker.
			if (options.width !== open.width) {
				open.handle.hide();
				this.consoleNotice = { ...open, handle: this.ui.showOverlay(open.component, options) };
			}
		} else {
			const component = new ConsoleNotice(line, {
				onCopy: () => {
					void copyToClipboard(component.getText()).catch((error: unknown) => {
						this.showError(
							`Copying the notice failed: ${error instanceof Error ? error.message : String(error)}`,
						);
					});
				},
				onDismiss: () => this.hideConsoleNotice(),
			});
			const options = consoleNoticeOverlayOptions(line);
			const unsubscribe = this.ui.addInputListener((data) => this.handleConsoleNoticeKey(data));
			this.consoleNotice = {
				component,
				handle: this.ui.showOverlay(component, options),
				unsubscribe,
				width: Number(options.width),
			};
		}
	}

	/**
	 * Keys the open console notice answers without stealing the keyboard. Escape closes
	 * the panel, unless a run or a bash command is live and Escape is its interrupt key;
	 * capturing overlays, selectors, and extension dialogs always keep their own keys,
	 * and the letter keys apply only while the composer is empty, so a draft always wins.
	 */
	private handleConsoleNoticeKey(data: string): { consume: boolean } | undefined {
		const open = this.consoleNotice;
		if (!open) return undefined;
		if (this.ui.hasCapturingOverlay() || this.activeSelectorToken !== undefined || this.hasFocusedExtensionDialog()) {
			return undefined;
		}
		const interrupt = this.session.isStreaming || this.session.isBashRunning;
		if (interrupt && this.keybindings.matches(data, "app.interrupt")) return undefined;
		if (this.keybindings.matches(data, "app.notice.dismiss")) {
			this.hideConsoleNotice();
			return { consume: true };
		}
		if (this.editorText().length > 0) return undefined;
		if (this.keybindings.matches(data, "app.notice.copy")) {
			void copyToClipboard(open.component.getText()).catch((error: unknown) => {
				this.showError(`Copying the notice failed: ${error instanceof Error ? error.message : String(error)}`);
			});
			return { consume: true };
		}
		return undefined;
	}

	private hideConsoleNotice(): void {
		const open = this.consoleNotice;
		if (!open) return;
		this.consoleNotice = undefined;
		open.unsubscribe();
		open.handle.hide();
		this.ui.requestRender();
	}

	/**
	 * `/console-history`: hand the captured lines to an external editor when one is
	 * configured or installed, and fall back to a transcript block when none is.
	 */
	private async handleConsoleHistoryCommand(): Promise<void> {
		const history = getConsoleHistory();
		const text = history.length > 0 ? history.join("\n") : "No console history in this process.";
		await this.showInspectionOutput(text, { title: "Console History" });
	}

	/**
	 * Show read-only command output: in the resolved external editor when one is
	 * available, in a chat block otherwise. The text is handed over to be read, so
	 * only an editor failure is reported and anything it wrote back is dropped.
	 */
	private async showInspectionOutput(text: string, options: { title?: string } = {}): Promise<void> {
		const editor = resolveOutputEditor(this.configuredOutputEditor());
		if (editor) {
			const result = await this.runExternalEditor(editor, text);
			if (result.status === "failed") this.showError(`External editor "${editor}" exited with an error.`);
			return;
		}
		this.renderOutputBlock(options.title, text);
	}

	/** `externalEditor` from the project scope first, then the global scope. */
	private configuredOutputEditor(): string | undefined {
		const project = this.settingsManager.getProjectSettings().externalEditor;
		return typeof project === "string" ? project : this.settingsManager.getGlobalSettings().externalEditor;
	}

	/**
	 * Show `text` in `editor` with the TUI down, so the editor owns the terminal,
	 * and return what it produced. The caller decides how to report a failure.
	 */
	private async runExternalEditor(editor: string, text: string): Promise<ExternalEditorResult> {
		const tspActive = this.tspHost?.bridge.isActive === true;
		const tspSuspended = tspActive ? await this.tspHost!.bridge.suspendForExternalCommand() : false;
		if (!tspActive) this.ui.stop();
		try {
			return await editInExternalEditor({ command: editor, content: text });
		} finally {
			if (tspSuspended) this.tspHost?.bridge.resume();
			else if (!tspActive) this.ui.start();
			this.ui.requestRender(true);
		}
	}

	/** Render read-only command output as a bordered block in the transcript. */
	private renderOutputBlock(title: string | undefined, text: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder());
		if (title !== undefined) {
			this.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", title)), 1, 0));
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(new Text(text, this.outputPad, 0));
		this.chatContainer.addChild(new DynamicBorder());
		this.ui.requestRender();
	}

	/**
	 * Run one queued host command on the tab that queued it without consuming that tab's composer
	 * draft: the command's branch clears the composer, so the draft is taken out first and put back
	 * after the round, unless the command left text of its own in it.
	 */
	private async runQueuedCommandRound(text: string): Promise<void> {
		await InteractiveMode.commandsFor(this).runQueued(text);
	}

	/** Session-side integration for the follow-up queue (core/mixcode/follow-up/). */
	private get followUpHost(): FollowUpHost {
		// Bind to the tab that owns this queue: a drain of a background tab must
		// dispatch into that tab's runtime, not whichever tab is focused.
		const tabId = this.followUpStateKey();
		const owningTab = () => this.tabManager?.get(tabId);
		const owningSession = () => owningTab()?.runtime?.session ?? this.session;
		return {
			get session() {
				return owningSession();
			},
			promptTurn: (text, preflightResult) =>
				runInTabConsole(owningTab(), () => owningSession().prompt(text, { preflightResult })),
			runQueuedCommand: async (text) => {
				// A command runs through the shared composer, so the tab that queued it has to be
				// the surface in front: otherwise the round enters the focused tab's `up` history
				// and acts on that tab. Home owns the composer while `activeTabIdForUi` still
				// names the tab it covers, so both cases attach the owning tab first. `/batch`
				// mounts the tab it acts on the same way.
				const tab = owningTab();
				if (tab && (this.homeSelection.active || this.activeTabIdForUi !== tab.id)) {
					await this.activateTab(tab);
				}
				await this.runQueuedCommandRound(text);
			},
			isQueuedCommandText: (text) => this.isQueuedFollowUpCommand(text),
			isCompactionClaimed: () => this.compactionClaimedFor(owningSession()),
			onQueueChanged: () => {
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
			},
			onQueueError: (error) => {
				this.showError(error instanceof Error ? error.message : `Follow-up queue failed: ${String(error)}`);
			},
			isDiscarded: () => this.followUpStates.get(tabId) === undefined,
		};
	}

	/** Queue state of the owning tab; rounds never cross conversations. */
	private followUpStateKey(): string {
		return this.tabManager?.activeTab()?.id ?? SINGLE_SESSION_TAB_ID;
	}

	private followUpStateFor(tabId: string): FollowUpQueueState {
		let state = this.followUpStates.get(tabId);
		if (!state) {
			state = createFollowUpQueueState();
			this.followUpStates.set(tabId, state);
		}
		return state;
	}

	private get followUpState(): FollowUpQueueState {
		return this.followUpStateFor(this.followUpStateKey());
	}

	/**
	 * Parked compaction messages of `tabId`. Keyed by tab, so a message always
	 * flushes into the session that queued it.
	 */
	private compactionQueueFor(tabId: string): CompactionQueuedMessage[] {
		let queue = this.compactionQueues.get(tabId);
		if (!queue) {
			queue = [];
			this.compactionQueues.set(tabId, queue);
		}
		return queue;
	}

	private get compactionQueuedMessages(): CompactionQueuedMessage[] {
		return this.compactionQueueFor(this.followUpStateKey());
	}

	/** True when a slash/skill/template/builtin text must run host-side instead of as a model turn. */
	private isQueuedFollowUpCommand(text: string): boolean {
		if (!text.startsWith("/")) return false;
		const commandName = /^\/(\S+)/.exec(text)?.[1];
		if (commandName === undefined) return false;
		if (commandName.startsWith("skill:")) return true;
		if (BUILTIN_SLASH_COMMANDS.some((command) => command.name === commandName)) return true;
		if (this.isExtensionCommand(text)) return true;
		return this.session.promptTemplates.some((template) => template.name === commandName);
	}

	/** Repaint the parked-message boxes only while `tabId` is the tab on screen. */
	private updatePendingMessagesDisplayFor(tabId: string): void {
		if (tabId !== this.followUpStateKey()) return;
		this.updatePendingMessagesDisplay();
	}

	/** Refresh the SDK steering/follow-up mirrors; parked steer texts keep their prefix. */
	private syncQueuedMessageMirrors(steering: readonly string[], followUp: readonly string[]): void {
		const state = this.followUpState;
		const parked = state.pendingSteer.slice(0, Math.max(0, state.pendingSteer.length - state.queuedSteerCount));
		state.pendingSteer = [...parked, ...steering];
		state.queuedSteerCount = steering.length;
		syncFollowUpPreview(state, followUp);
	}

	/**
	 * Re-derive the active tab's mirrors from its session.
	 *
	 * `queue_update` is only delivered for the session this mode is subscribed to, so
	 * a tab that is backgrounded while its steer/follow-up queue drains keeps a stale
	 * mirror. Showing that tab again must not repaint the consumed entries, and an Esc
	 * flush must not resend them, so read the live queues before the box is drawn.
	 */
	private resyncQueuedMessageMirrors(): void {
		this.syncQueuedMessageMirrors(this.session.getSteeringMessages(), this.session.getFollowUpMessages());
	}

	/** True when `session`'s own extensions own this slash command. */
	private isExtensionCommandFor(session: AgentSession, text: string): boolean {
		if (!text.startsWith("/")) return false;

		const extensionRunner = session.extensionRunner;

		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		return !!extensionRunner.getCommand(commandName);
	}

	/**
	 * Flush a tab's parked compaction messages into that tab's session.
	 *
	 * A compaction that ends behind another tab still has to deliver the texts the
	 * user parked for it, so the entry point takes the tab from the compaction's own
	 * session rather than reading the focused one.
	 */
	private flushParkedCompactionQueue(tabId: string, willRetry: boolean): void {
		void this.flushCompactionQueue({ willRetry, tabId });
	}

	/**
	 * Release the manual compaction claim when the session that made it ends its own compaction.
	 *
	 * `compactionClaimed` blocks the interrupt retract and the steer flush until it is released, and
	 * it is set on one session while the guards read it for the focused one. A compaction that ends
	 * behind another tab delivers `compaction_end` through the tab manager, so the release has to
	 * happen there too, or the claim stays set and those keys never work again in this process.
	 *
	 * A claim with no recorded session has no owner to compare against and releases, so the guard can
	 * never stick with only the flag set; a recorded claim is released by its own session alone.
	 */
	private static releaseCompactionClaim(mode: InteractiveMode, session: AgentSession | undefined): void {
		if (mode.compactionClaimedSession !== undefined && mode.compactionClaimedSession !== session) return;
		mode.compactionClaimedSession = undefined;
		mode.compactionClaimed = false;
	}

	/** Tab whose pending area is on screen, the key the other per-tab state also uses. */
	private pendingBashKey(): string {
		return this.activeTabIdForUi ?? SINGLE_SESSION_TAB_ID;
	}

	/** Park a running bash component above the composer of the tab that started it. */
	private parkPendingBashComponent(component: BashExecutionComponent): void {
		const key = this.pendingBashKey();
		const parked = this.pendingBashComponents.get(key);
		if (parked) parked.push(component);
		else this.pendingBashComponents.set(key, [component]);
		this.pendingMessagesContainer.addChild(component);
	}

	private handlePaletteShortcut(): void {
		InteractiveMode.overlayPickerFor(this).handlePaletteShortcut();
	}

	private showCommandPalette(): void {
		InteractiveMode.overlayPickerFor(this).showCommandPalette();
	}

	private handleTabJumpShortcut(): void {
		InteractiveMode.overlayPickerFor(this).handleTabJumpShortcut();
	}

	private showTabJump(options?: { focusHidden?: boolean }): void {
		InteractiveMode.overlayPickerFor(this).showTabJump(options);
	}

	private runCommandFromPalette(name: string): void {
		void InteractiveMode.commandsFor(this).runPalette(name);
	}

	/**
	 * Quit confirmation (Ctrl+Q). Ctrl+D keeps its immediate exit; this chord asks
	 * first, so a stray press cannot end a session mid-task.
	 */
	private showQuitConfirm(): void {
		let handle: OverlayHandle | undefined;
		const hide = () => handle?.hide();
		const overlay = new QuitConfirmComponent(() => {
			hide();
			void this.shutdown();
		}, hide);
		handle = this.ui.showOverlay(overlay, { anchor: "center", width: QUIT_CONFIRM_WIDTH, margin: 1 });
	}

	/**
	 * Put every open tab on a `/settings` change made in one of them. Parked
	 * transcripts were rendered under the old values, so they are dropped and
	 * rebuilt on the next visit.
	 */
	private broadcastSettingsChange(): void {
		const tabs = this.tabManager?.list() ?? [];
		if (tabs.length === 0) return;
		InteractiveMode.handoverFor(this).clearTranscripts();
		void reloadSettingsAcrossTabs(this.settingsManager, tabs);
	}

	/**
	 * Show the `/settings` panel as the centred floating overlay the MixCode panels
	 * use, so the transcript and the draft stay visible behind it. `create` receives
	 * the function that takes the overlay down.
	 */
	private showSettingsPanelOverlay(create: (done: () => void) => Component): void {
		let handle: OverlayHandle | undefined;
		const done = () => {
			handle?.hide();
			this.tspHost?.bridge.closeNativeOverlay();
			this.ui.requestRender();
		};
		const component = create(done);
		if (this.tspHost?.tryOpenSettingsPrefsFromComponent(component, done)) return;
		handle = this.ui.showOverlay(component, {
			anchor: "center",
			width: `${SETTINGS_PANEL_WIDTH_PERCENT}%`,
			maxHeight: `${SETTINGS_PANEL_HEIGHT_PERCENT}%`,
			margin: 1,
		});
	}

	private handleContextLimitCommand(args: string): void {
		InteractiveMode.overlayPickerFor(this).handleContextLimitCommand(args);
	}

	private dropContextLimitOverride(): void {
		InteractiveMode.overlayPickerFor(this).dropContextLimitOverride();
	}

	/**
	 * The tab every multi-tab command acts on, without the throw an empty tab
	 * manager would raise mid-teardown.
	 */
	private activeTab(): AgentTab | undefined {
		return this.tabManager?.activeTab();
	}

	/**
	 * Refuse deleting a session file that any open tab holds: the tab keeps appending to that path,
	 * which recreates it without the session header.
	 */
	private sessionOpenInTabGuard(sessionPath: string): string | undefined {
		const tab = this.tabManager?.list().find((item) => tabSessionFile(item) === sessionPath);
		if (!tab) return undefined;
		const reason = tabBusyReason(tab);
		return reason ? `Cannot delete a session while ${reason}` : `Cannot delete a session open in tab: ${tab.title}`;
	}

	/**
	 * `/resume-trash`: the session selector over the trash dir. Picking an entry
	 * restores its file to the original path before the runtime opens it; a
	 * `.jsonl` dropped into the trash by hand opens in place.
	 */
	private showTrashSelector(): void {
		if (tryOpenTspTrashPicker(this.tspHost, this)) return;
		const trashRoot = trashDir();
		this.showSelector((done) => {
			const selector = new SessionSelectorComponent(
				(onProgress, signal) => SessionManager.list(this.sessionManager.getCwd(), trashRoot, onProgress, signal),
				(onProgress, signal) => SessionManager.listAll(trashRoot, onProgress, signal),
				async (trashPath) => {
					done();
					const restoredPath = await this.restoreTrashedSession(trashPath);
					if (restoredPath) await this.handleResumeIntoTab(restoredPath);
					else this.ui.requestRender();
				},
				() => {
					done();
					this.ui.requestRender();
				},
				() => {
					void this.shutdown();
				},
				() => this.ui.requestRender(),
				{
					renameSession: async (sessionFilePath: string, nextName: string | undefined) => {
						const next = (nextName ?? "").trim();
						if (!next) return;
						SessionManager.open(sessionFilePath).appendSessionInfo(next);
					},
					showRenameHint: true,
					keybindings: this.keybindings,
				},
				this.sessionManager.getSessionFile(),
			);
			// An unindexed trash file opens in place, so a row here can be an open tab's session.
			selector.setSessionDeleteGuard((sessionPath) => this.sessionOpenInTabGuard(sessionPath));
			return { component: selector, focus: selector };
		});
	}

	/**
	 * Restore a trashed session and return the path to open, or undefined when it cannot be opened.
	 *
	 * A trash file the index does not know was dropped in by hand, so it opens in place. An indexed
	 * entry whose restore fails is reported instead of opened from the trash: the next turns would
	 * append to a file this app treats as deleted, so a later start drops the tab and the trash cap
	 * can evict it.
	 */
	private async restoreTrashedSession(trashPath: string): Promise<string | undefined> {
		const entry = (await listTrash()).find((item) => item.trashPath === trashPath);
		if (!entry) return trashPath;
		try {
			return restoreFromTrash(entry.trashPath).originalPath;
		} catch (error) {
			// A move that landed before the index write failed leaves the file at its original path
			// and no trash copy behind, which is a restore. A path an unrelated file or directory
			// holds is not.
			const trashCopyGone = !fs.existsSync(entry.trashPath);
			const originalStats = trashCopyGone ? fs.statSync(entry.originalPath, { throwIfNoEntry: false }) : undefined;
			if (originalStats?.isFile()) return entry.originalPath;
			this.showError(
				`Could not restore the session: ${error instanceof Error ? error.message : String(error)}. ` +
					`Its file stays in the trash at ${entry.trashPath}.`,
			);
			return undefined;
		}
	}

	/**
	 * `/resume` and `/resume-trash`: the picked session opens in a tab of its own,
	 * the way `/clone` does, so the focused tab keeps its session. A host without a
	 * tab manager has no tab to open, and there the session replaces the current one
	 * as upstream does.
	 */
	private async handleResumeIntoTab(sessionPath: string): Promise<void> {
		if (!this.tabManager) {
			await this.handleResumeSession(sessionPath);
			return;
		}
		if (this.tabs) {
			await this.tabs.resumeTab(this.resumeTabHost(), sessionPath);
			return;
		}
		await handleResumeIntoTabImpl(this.resumeTabHost(), sessionPath);
	}

	/**
	 * `/reset`: move the leaf back to the session root in the same tab, file and title, leaving the
	 * abandoned branches in `/tree`.
	 */
	private async handleResetCommand(): Promise<void> {
		if (this.session.isBashRunning) {
			this.showWarning(bashAlreadyRunningWarning());
			return;
		}
		// `/reset` awaits the `session_tree` handlers while keys keep arriving, so the mounted tab can
		// change under it. The transcript rebuild and the notice belong to the tab that asked; a tab
		// behind another one rebuilds from the new branch when it is shown again.
		const requestingTab = this.tabManager?.activeTab();
		const requestingSession = this.session;
		const requestingTabIsMounted = () =>
			this.tabManager === undefined ||
			(requestingTab !== undefined && !this.homeSelection.active && this.activeTabIdForUi === requestingTab.id);
		try {
			const result = await requestingSession.resetLeafToRoot();
			if (result.noop) {
				if (requestingTabIsMounted()) this.showStatus("Already at session root (nothing to reset).");
				return;
			}
			if (requestingTabIsMounted()) {
				this.chatContainer.clear();
				this.renderInitialMessages();
				this.showStatus("Reset to session root. Earlier branches are in /tree.");
			}
			// Parked messages belong to the tab that reset, even when it is no longer the one in front.
			const resetTabStillOpen =
				requestingTab !== undefined && this.tabManager?.get(requestingTab.id) === requestingTab;
			if (this.tabManager === undefined) {
				void this.flushCompactionQueue({ willRetry: false });
			} else if (resetTabStillOpen) {
				void this.flushCompactionQueue({ willRetry: false, tabId: requestingTab.id });
			}
		} catch (error: unknown) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/**
	 * Rebuild the transcript of the tab on screen after a batch request emptied its session in
	 * place. The composer's `/reset` command rebuilds the transcript itself; the batch path
	 * reaches the same branch change without the composer, so the stale transcript is replaced
	 * here.
	 */
	private resyncTabTranscript(tab: AgentTab): void {
		if (this.activeTabIdForUi !== tab.id || this.session !== tab.runtime?.session) return;
		this.chatContainer.clear();
		this.renderInitialMessages();
		this.ui.requestRender();
	}

	private createMixcodeTabController(
		runtimeHost: AgentSessionRuntime,
		options: InteractiveModeOptions,
	): TabController {
		return new TabController({
			runtimeHost,
			createRuntime: options.createRuntime,
			initialTitle: options.startupRestore?.title ?? this.session.sessionManager.getSessionName() ?? "Agent-01",
			initialId: options.startupRestore?.recordedSessionId,
			agentDir: runtimeHost.services.agentDir,
			workdir: this.tabsWorkdir,
			sessionDir: this.runtimeHost.session.sessionManager.getSessionDir(),
			onTabsChanged: () => {
				clampHomeSelectedTabIndex(this.homeSelection, this.homeRoster());
				this.ui.requestRender();
				this.ctlHost?.scheduleSnapshotWrite();
			},
			onLayoutChanged: (reason) => this.persistOpenTabs(reason),
			onTabClosed: (tabId, removedIndex) => {
				if (this.programResumeTabId === tabId) {
					this.programResumeTabId = null;
					this.programResume?.report();
				}
				adjustHomeSelectionAfterClose(this.homeSelection, this.homeRoster(), removedIndex);
				this.homeController?.deleteTabCache(tabId);
				clearHomeTabCache(tabId);
				this.tspHost?.bridge.onTabClosed(tabId);
				this.followUpStates.delete(tabId);
				this.pendingBashComponents.delete(tabId);
				this.compactionQueues.delete(tabId);
				this.promptHistory.delete(tabId);
				this.tabExtensionLoader?.cancel(tabId);
			},
			onTabSettled: (tabId) => {
				// The mounted subscription moves these blocks to chat. A parked tab will replay the recorded output.
				if (this.activeTabIdForUi !== tabId || !this.unsubscribe) this.pendingBashComponents.delete(tabId);
				queueMicrotask(() => this.tabExtensionLoader?.drainIfIdle(tabId));
			},
			// Ring the bell when a tab the user is not looking at finishes.
			onBackgroundCompletion: () => this.ui.terminal.write("\x07"),
			onBackgroundRunFailed: (tabId) => {
				// A tab behind another one never reaches the focused session's turn checkpoints, so its
				// failed run pauses its own queue instead of letting the waiting rounds be dispatched
				// into the session that just failed.
				const state = this.followUpStates.get(tabId);
				if (state) pauseFollowUps(state);
			},
			onCompactionEnd: (tabId, willRetry) => {
				// The tab's compaction ended while another tab held the focus, so its `compaction_end`
				// reaches this callback instead of the focused session's event handler.
				InteractiveMode.releaseCompactionClaim(this, this.tabManager?.get(tabId)?.runtime?.session);
				this.flushParkedCompactionQueue(tabId, willRetry);
			},
			configureRuntime: (runtime) => this.bindRuntimeCallbacks(runtime),
			enqueueTabSwitch: (op) => this.enqueueTabSwitch(op),
			refreshActiveTab: async () => {
				const manager = this.tabManager;
				if (manager) await this.switchActiveTab(manager.getActive());
			},
			disposeTabUi: (id) => this.disposeTabUi(id),
			onTabOpened: (tab) => this.queueTabBind(tab),
			onError: (error) => {
				if (this.terminalLost) return;
				const msg = error instanceof Error ? error.message : String(error);
				if (!this.sharedLayoutErrorShown.has(msg)) {
					this.sharedLayoutErrorShown.add(msg);
					this.showWarning(`Tab sync: ${msg}`);
				}
			},
		});
	}

	private loadInitialMixcodeSettings(): void {
		try {
			this.mixcodeSettings = loadMixCodeSettings(mixcodeSettingsFilePath());
		} catch (error) {
			this.mixcodeSettingsError = error instanceof Error ? error.message : String(error);
		}
	}

	private initMixcodeTabChrome(): void {
		this.homeView = new HomeView({
			getModel: () => this.getHomeViewModel(),
			getHeight: () => this.homeAgentsHeight(),
			onAction: (action) => void this.runHomeAction(action),
			onSelectAgent: (index) => {
				if (this.activeSelectorToken !== undefined) return;
				InteractiveMode.homeFor(this).handleSelectIndex(index);
			},
			onAttachAgent: (index) => {
				if (this.activeSelectorToken !== undefined) return;
				InteractiveMode.homeFor(this).handleAttachIndex(index);
			},
			onWheel: (delta) => {
				if (this.activeSelectorToken !== undefined) return false;
				return InteractiveMode.homeFor(this).handleWheel(delta);
			},
		});
		this.ensureHomeLauncherView();
		this.tabBarContainer = new Container();
		this.tabBarContainer.addChild(
			new TabBar(
				() => this.getTabBarModel(),
				(id) => {
					// A chip click is chrome, and chrome is dropped while another surface owns the
					// keyboard: a floating overlay or a selector in the editor slot. Acting behind either
					// would switch tabs under a surface the user is working in.
					if (this.ui.hasCapturingOverlay() || this.activeSelectorToken !== undefined) return;
					if (id === TAB_BAR_MORE_ID) {
						this.showTabJump({ focusHidden: true });
						return;
					}
					if (id === HOME_TAB_ID) {
						// On Home itself, re-clicking `[Home]` opens Tab Jump; from Agents or any tab, it goes to Home.
						if (isHomeLauncherActive(this.homeSelection)) {
							this.showTabJump();
							return;
						}
						void this.activateHome();
						return;
					}
					// Re-clicking the chip of the tab already focused opens Tab Jump instead of
					// re-activating it: the chip is then the second way into the switcher.
					if (!this.homeSelection.active && id === this.tabManager?.getActive().id) {
						this.showTabJump();
						return;
					}
					void this.activateTabById(id);
				},
			),
		);
	}

	private startMixcodeRedrawLoops(): void {
		// The tab bar only exists alongside a tab manager; without one there is no
		// chip to shimmer, so no repaint loop is started. Home carries no wave, and
		// nothing wears the wave while it is the rendered surface.
		if (this.tabManager) {
			if (this.tspHost?.bridge.isActive) {
				// Tern animates spinners natively; only the Agents board elapsed labels need a 1s tick.
				this.stopWorkingIndicatorRedraw = bindWorkingIndicatorRedraw(
					() => this.ui.requestRender(),
					() => isAgentsSurfaceActive(this.homeSelection) && this.workingIndicatorAnimating(),
					1000,
				);
			} else {
				this.stopTabShimmerRedraw = bindActiveTabShimmerRedraw(
					() => this.ui.requestRender(),
					() => (this.homeSelection.active ? undefined : this.tabManager?.activeTab()?.activatedAt),
				);
				// A working indicator drawn outside the editor changes with nothing but the
				// clock, so it brings its own repaint loop.
				this.stopWorkingIndicatorRedraw = bindWorkingIndicatorRedraw(
					() => this.ui.requestRender(),
					() => this.workingIndicatorAnimating(),
				);
				// A loading chip spins off the wall clock, so it needs a repaint while any
				// tab is still coming up: the persisted chips before their runtimes exist,
				// then each restored tab until it is bound.
				this.stopTabLoadingRedraw = bindTabLoadingRedraw(
					() => this.ui.requestRender(),
					() => this.restoringTabs.length > 0 || (this.tabManager?.list().some((tab) => tab.loading) ?? false),
				);
				// Animate the Home launcher hero shimmer and ambient margin stars only while
				// Home itself is unobstructed on a viewport large enough to frame them.
				this.stopHomeBackdropRedraw = bindHomeBackdropRedraw(
					() => this.ui.requestRender(),
					() =>
						isHomeLauncherActive(this.homeSelection) &&
						this.mixcodeSettings.ui.homeAnimation &&
						!this.ui.hasOverlay() &&
						this.activeSelectorToken === undefined &&
						this.ui.terminal.columns >= HOME_BACKDROP_MIN_WIDTH &&
						this.ui.terminal.rows >= HOME_BACKDROP_MIN_HEIGHT,
				);
			}
		}
		if (this.mixcodeSettingsError) {
			this.showWarning(this.mixcodeSettingsError);
			this.mixcodeSettingsError = undefined;
		}
	}

	private stopMixcodeRedrawLoops(): void {
		if (this.compactMode) setMessageClockHidden(false);
		this.stopTabShimmerRedraw?.();
		this.stopTabShimmerRedraw = undefined;
		this.stopWorkingIndicatorRedraw?.();
		this.stopWorkingIndicatorRedraw = undefined;
		this.stopTabLoadingRedraw?.();
		this.stopTabLoadingRedraw = undefined;
		this.stopHomeBackdropRedraw?.();
		this.stopHomeBackdropRedraw = undefined;
	}

	private shouldLandOnHomeAtStartup(): boolean {
		if (!this.tabManager) return false;
		if (
			this.options.initialMessage ||
			(this.options.initialMessages && this.options.initialMessages.length > 0) ||
			(this.options.initialImages && this.options.initialImages.length > 0) ||
			this.options.initialBatch
		) {
			return false;
		}
		// Keep explicit `--continue` / `--resume` invocations inside the restored conversation.
		// A session pre-loaded from `open_tabs.json` still lands on Home like any normal startup.
		if (!this.options.startupRestore && this.session.messages.length > 0) return false;
		return true;
	}

	private async finishMixcodeStartupRestore(startupTabId: string | undefined): Promise<void> {
		// A fresh startup tab can give way to Home. An explicit selection made during restore also takes precedence.
		const enteredHomeForRestore = await this.restoreOpenTabsOnStartup();
		if (!enteredHomeForRestore && !this.homeSelection.active && this.shouldLandOnHomeAtStartup()) {
			await this.activateHome();
		}
		if (this.programResumeTabId === undefined) this.programResumeTabId = startupTabId;
		this.programResume?.report();

		// SharedTabLayout.start() seeds the union snapshot and begins peer polling.
		// It runs once the startup restore has settled, so the first published baseline
		// is the restored layout, not the transient startup tab, and the first poll cannot
		// race the loader into opening a tab it is about to open itself. publish() is a
		// no-op before start(), so persistOpenTabs() calls during the restore are ignored.
		this.tabs.start();
		// Shared layout startup can restore an unread badge cleared by a switch during loading.
		const mountedId = this.activeTabIdForUi;
		if (
			!this.homeSelection.active &&
			mountedId &&
			mountedId !== startupTabId &&
			this.tabManager?.get(mountedId)?.unread
		) {
			this.tabManager.activate(mountedId);
		}
	}

	private static bindMixcodeEditorKeyHooks(mode: InteractiveMode): void {
		// Vim mode owns every key while it is active; unbound keys are swallowed so
		// they cannot reach the editor. Tab/tool/thinking actions pass through.
		mode.defaultEditor.onVimKey = (data) => mode.handleVimKeyInput(data);
		// Empty-queue `ctrl+u` arms vim entry; `u` or another `ctrl+u` confirms it.
		// A draft in the composer and a working session leave the arm open; a queued
		// message blocks it, because `ctrl+u` edits that queue (the dequeue
		// keybinding), so the arm declines and the key falls through. The arm needs
		// the modal surface as well: without the fullscreen viewport there is nothing
		// to enter, and Home covers the tab transcript it drives.
		mode.defaultEditor.onVimEnterArmKey = (data) => {
			const state = mode.vimTabState();
			if (state.active) return false;
			const canEnter =
				(mode.viewportTui() !== undefined || Boolean(mode.tspHost?.bridge.isActive)) &&
				!mode.homeSelection.active &&
				mode.compactionQueuedMessages.length === 0 &&
				!mode.hasQueuedMessages() &&
				!isShowingAutocomplete(mode.editor);
			const result = handleVimEnterArmKey(state, data, mode.createVimHost(), canEnter, Date.now());
			if (result.entered) mode.refreshVimChrome();
			return result.consumed;
		};
		// An armed queue-edit choice (s/f after the dequeue key) takes the next key.
		mode.defaultEditor.onQueueEditArmKey = (data) => mode.handleQueueEditArmKey(data);
	}

	private static handleMixcodeEscapePrefix(mode: InteractiveMode): boolean {
		// Home is a navigation surface that owns an ephemeral composer, so `Escape` stays inert
		// there: neither the interrupt nor the double-escape selector belongs to it.
		if (mode.homeSelection.active) return true;
		// A compaction or a branch summary owns the session, so `Escape` cancels it, as its
		// status indicator says. `isCompacting` covers both, and aborting the one that is not
		// running is a no-op, so this follows the tab in front like every other state.
		if (mode.session.isCompacting) {
			mode.session.abortCompaction();
			mode.session.abortBranchSummary();
			mode.endInterruptArm();
			return true;
		}
		// An automatic retry owns the session too, so `Escape` cancels it, as its status indicator
		// says. The mounted session reports its own retry state, so this follows the tab in front.
		if (mode.session.isRetrying) {
			mode.session.abortRetry();
			mode.endInterruptArm();
			return true;
		}
		// A queued steer message sends immediately: abort the run and flush the
		// steer queue as one turn. Follow-up rounds are never promoted.
		if (mode.tryFlushSteerQueue()) {
			mode.endInterruptArm();
			return true;
		}
		if (mode.session.isStreaming) {
			// The first Escape only arms: the confirmed second one retracts a turn
			// that produced no output yet, and aborts otherwise.
			if (mode.isInterruptArmed()) {
				mode.endInterruptArm();
				void mode.retractOrAbortTurn();
				return true;
			}
			mode.armInterrupt();
			return true;
		}
		mode.endInterruptArm();
		return false;
	}

	private static async resolveMixcodeSubmitTarget(
		mode: InteractiveMode,
		text: string,
	): Promise<{ submitTab: AgentTab | undefined; submitSession: AgentSession } | undefined> {
		// Allowlisted slash commands on the Home launch page act on Home's pre-launch
		// config or open selectors in HomeLauncherView instead of attaching a tab.
		if (isHomeLauncherActive(mode.homeSelection)) {
			if (!isAllowedHomeLauncherCommand(text)) return undefined;
			return { submitTab: undefined, submitSession: mode.session };
		}

		// Manager focus can advance before the composer switches. Capture the mounted owner,
		// or Home's selected recipient, before binding yields to another key or tab switch.
		const fromHome = mode.homeSelection.active;
		let submitTab: AgentTab | undefined;
		if (fromHome) {
			submitTab = homeSelectedTab(mode.homeSelection, mode.homeRoster())?.tab;
		} else {
			submitTab = mode.tabManager?.get(mode.activeTabIdForUi ?? "") ?? mode.tabManager?.activeTab();
		}
		if (fromHome && !submitTab) return undefined;
		if (submitTab && !submitTab.runtime) {
			const loaded = await mode.ensureTabLoaded(submitTab);
			if (!loaded) return undefined;
		}
		const submitSession = submitTab?.runtime?.session ?? mode.session;

		if (fromHome && !(await mode.attachHomeSelectionForSubmit(submitTab))) return undefined;
		await mode.ensureSessionBoundForSubmit(submitTab);
		// Closing the owner or replacing its session while binding must not redirect the input.
		if (
			submitTab &&
			(mode.tabManager?.get(submitTab.id) !== submitTab || submitTab.runtime?.session !== submitSession)
		) {
			return undefined;
		}

		// Run Home commands through submitHomeCommand so the tab's parked draft survives the command.
		if (fromHome && submitTab && isHomeCommandInput(text)) {
			await mode.activateTab(submitTab);
			await mode.submitHomeCommand(text);
			return undefined;
		}

		// Local commands need their tab mounted; ordinary prompts can run in the background.
		if (submitTab && isHomeCommandInput(text)) {
			if (mode.homeSelection.active || mode.activeTabIdForUi !== submitTab.id) {
				await mode.activateTab(submitTab);
			} else if (mode.tabManager?.activeTab()?.id !== submitTab.id) {
				mode.tabManager?.activate(submitTab.id);
			}
		}

		return { submitTab, submitSession };
	}

	private registerTabEnvForRuntime(runtime: AgentSessionRuntime): void {
		registerTabEnvProvider(runtime.session, () => {
			const tab = this.tabManager?.list().find((candidate) => candidate.runtime === runtime);
			if (!tab) return undefined;
			const focusedTabTitle = this.homeSelection.active
				? undefined
				: (this.tabManager?.get(this.activeTabIdForUi ?? "") ?? this.tabManager?.activeTab())?.title;
			return { tabTitle: tab.title, focusedTabTitle };
		});
	}

	private static extensionLoaderFor(mode: InteractiveMode): TabExtensionLoader {
		if (mode.tabExtensionLoader) return mode.tabExtensionLoader;
		const handover = InteractiveMode.handoverFor(mode);
		mode.tabExtensionLoader = new TabExtensionLoader({
			findTabById: (tabId) => mode.tabManager?.get(tabId),
			isMountedTab: (tabId) => !mode.homeSelection.active && mode.activeTabIdForUi === tabId,
			ensureSessionBound: (tab) => mode.ensureSessionBoundForSubmit(tab),
			getMountedEditorText: () => mode.editorText(),
			setMountedEditorText: (text) => mode.setEditorText(text),
			resetTabExtensionUi: (tabId) => mode.resetExtensionUI(tabId),
			onMountedTabReloaded: (tab) => {
				if (!tab.runtime) return;
				setRegisteredThemes(tab.runtime.session.resourceLoader.getThemes().themes);
				mode.applyRuntimeSettings();
				mode.setupAutocompleteProvider();
				mode.setupExtensionShortcuts(tab.runtime.session.extensionRunner);
				mode.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true });
			},
			onBackgroundTabReloaded: (tab) => {
				handover.markTabReloaded(tab.id);
			},
			showTabToast: (tab, type, message) => {
				pushToast(tab, { type, message });
				if (!mode.homeSelection.active && mode.activeTabIdForUi === tab.id) mode.syncToast();
			},
			onSnapshotChanged: () => mode.ctlHost?.scheduleSnapshotWrite(),
			requestRender: () => mode.ui.requestRender(),
		});
		return mode.tabExtensionLoader;
	}

	private handleLoadExtensionCommand(rawArgs: string): Promise<void> {
		const tab = this.tabManager?.get(this.activeTabIdForUi ?? "") ?? this.tabManager?.activeTab();
		return InteractiveMode.extensionLoaderFor(this).runSlashCommand(rawArgs, tab, {
			showStatus: (message) => this.showStatus(message),
			showError: (message) => this.showError(message),
		});
	}

	private startCtlHost(): void {
		if (this.ctlHost) return;
		const extUi = InteractiveMode.extensionUiFor(this);
		const handover = InteractiveMode.handoverFor(this);
		const extensionLoader = InteractiveMode.extensionLoaderFor(this);
		const getActiveSurfaceId = (): string => {
			if (this.homeSelection.active) return HOME_TAB_ID;
			const active = this.tabManager?.get(this.activeTabIdForUi ?? "") ?? this.tabManager?.activeTab();
			return active ? tabSessionId(active) : this.session.sessionId;
		};
		const findTabBySessionId = (sessionId: string): AgentTab | undefined =>
			this.tabManager?.list().find((candidate) => tabSessionId(candidate) === sessionId);
		const renderHome = (width: number): string[] =>
			isHomeLauncherActive(this.homeSelection) && this.homeLauncherView
				? [...this.homeLauncherView.render(width)]
				: this.homeView
					? [...this.homeView.render(width)]
					: [];
		const renderTabWidgets = (tabId: string, width: number): string[] =>
			renderOffscreenTabWidgets(
				{
					...extUi.tabWidgets(tabId),
					inlineState: this.inlineWidgetTabStates.get(tabId),
					defaultInlineWidgets: this.mixcodeSettings.ui.inlineWidgets,
					panelState: this.widgetPanelTabStates.get(tabId),
					viewportRows: this.transcriptScrollView?.viewportHeight || this.renderer.terminal.rows,
				},
				width,
			);
		this.ctlHost = new InteractiveCtlHost({
			workdir: this.tabsWorkdir,
			getActiveSurfaceId,
			listTabs: () => this.tabManager?.list() ?? [],
			findTabBySessionId,
			focusSurface: async (sessionId) => {
				if (sessionId === HOME_TAB_ID) {
					await this.activateHome();
					return;
				}
				const tab = findTabBySessionId(sessionId);
				if (!tab) throw new Error(`Unknown session: ${sessionId}`);
				await this.activateTab(tab);
			},
			injectInput: (data) => this.ui.injectInput(data),
			ensureSessionBound: (tab) => this.ensureSessionBoundForSubmit(tab),
			submitFocused: async (text) => {
				await InteractiveMode.commandsFor(this).runQueued(text);
				this.ui.requestRender();
			},
			newBackgroundTab: (title) => this.handleNewTab(title, false, { append: true }),
			loadExtensions: (tab, paths, options) => extensionLoader.load(tab, paths, options),
			queueCompactionSteer: (tab, text) => this.queueCompactionMessage(text, "steer", tab),
			recordPromptHistory: (tab, text) => this.recordPromptHistory(text, tab),
			showTabToast: (tab, type, message) => {
				pushToast(tab, { type, message });
				if (!this.homeSelection.active && this.activeTabIdForUi === tab.id) this.syncToast();
			},
			waitingInteractionCount: (tabId) => extUi.waitingInteractionCount(tabId),
			hasLiveCapturingOverlay: () =>
				this.ui.hasCapturingOverlay() || Boolean(this.tspHost?.bridge.hasActiveNativeOverlay),
			dispatchTabOverlayKeys: (tabId, data) => extUi.dispatchTabInteractionKey(tabId, data),
			screenWidth: () => this.ui.terminal.columns,
			renderLiveTui: (width) => {
				if (!this.tspHost?.bridge.isActive) return this.ui.renderLiveSurface(width);
				return dumpTspLiveSurface(
					{
						activeSurfaceId: getActiveSurfaceId(),
						findTabBySessionId,
						fallbackSession: this.session,
						streamingMessage: this.streamingMessage,
						pendingTools: this.pendingTools.values(),
						pendingBashComponents: this.pendingBashComponents.get(this.pendingBashKey()),
						tabBar: this.tabBarContainer,
						pendingMessages: this.pendingMessagesContainer,
						status: this.statusContainer,
						editor: this.chatEditorSlot,
						footer: this.footerContainer,
						renderHome,
						renderWidgets: (w) => {
							const tabId = this.activeTabIdForUi ?? this.tabManager?.activeTab()?.id;
							return tabId ? renderTabWidgets(tabId, w) : [];
						},
					},
					width,
				);
			},
			renderLiveOverlays: (width) => [
				...this.ui.renderVisibleOverlays(width),
				...(this.tspHost?.bridge.renderActiveNativeOverlayText() ?? []),
			],
			renderHome,
			cachedTranscriptComponents: (tabId, session) => handover.cachedTranscriptComponents(tabId, session),
			renderTabWidgets,
			renderTabOverlays: (tabId, width) => extUi.renderTabInteractions(tabId, width),
			requestRender: () => this.ui.requestRender(),
			showWarning: (message) => this.showWarning(message),
		});
		this.ctlHost.start();
	}
}
