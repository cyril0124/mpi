export { splitCompactArguments } from "../../../core/mixcode/compact-arguments.ts";
export {
	getConsoleHistory,
	unwireConsoleSink,
	wireConsoleSink,
} from "../../../core/mixcode/console/console-tui-bridge.ts";
export { resolveOutputEditor } from "../../../core/mixcode/console/output-editor.ts";
export { runWithConsoleTab } from "../../../core/mixcode/console-scope.ts";
export {
	applyContextLimitToSession,
	baseContextWindow,
	type ContextLimitValue,
	clearContextLimitOverride,
	isContextLimitActive,
	parseContextLimitValue,
} from "../../../core/mixcode/context-limit.ts";
export { registerTabEnvProvider } from "../../../core/mixcode/ctl/tab-env.ts";
export { INTERRUPT_ARM_WINDOW_MS, retractableUserMessage } from "../../../core/mixcode/escape-retract.ts";
export {
	type FollowUpHost,
	flushSteerQueue,
	popQueuedMessage,
	resumeFollowUps,
	submitFollowUps,
} from "../../../core/mixcode/follow-up/runtime-follow-up.ts";
export {
	createFollowUpQueueState,
	discardFollowUps,
	FOLLOW_UP_BATCH_FLAG,
	type FollowUpQueueState,
	parseFollowUpArgs,
	pauseFollowUps,
	type QueueKind,
	syncFollowUpPreview,
} from "../../../core/mixcode/follow-up/runtime-follow-up-queue.ts";
export {
	adjustHomeSelectionAfterClose,
	clampHomeSelectedTabIndex,
	createHomeSelection,
	HOME_LAUNCHER_SLASH_COMMANDS,
	HOME_TAB_ID,
	type HomeRosterTab,
	type HomeSurface,
	homeSelectedTab,
	isAgentsSurfaceActive,
	isAllowedHomeLauncherCommand,
	isHomeLauncherActive,
	moveHomeSelection,
	nextTabId,
	parseSlashCommandName,
	setHomeSurface,
	syncHomeSelectionToTab,
	toggleHomeNonIdleOnly,
	visibleRosterIndices,
} from "../../../core/mixcode/home/home-state.ts";
export {
	DEFAULT_BOXED_HIDDEN_THINKING,
	DEFAULT_HOME_ANIMATION,
	DEFAULT_ICON_MODE,
	DEFAULT_INLINE_WIDGETS,
	DEFAULT_SHOW_RESPONSE_MODEL_NOTICES,
	type IconMode,
	loadMixCodeSettings,
	type MixCodeSettings,
	mixcodeSettingsFilePath,
	writeBoxedHiddenThinkingSetting,
	writeHomeAnimationSetting,
	writeIconModeSetting,
	writeInlineWidgetsSetting,
	writeShowResponseModelNoticesSetting,
} from "../../../core/mixcode/mixcode-settings.ts";
export {
	notifySessionBashEnd,
	notifySessionBashStart,
} from "../../../core/mixcode/multi-tab/bash-activity.ts";
export {
	type MixcodeTabMeta,
	readOpenTabs,
	readTabMeta,
	replaceOpenTabSessionIds,
	resolveSessionPath,
} from "../../../core/mixcode/multi-tab/mixcode-state.ts";
export type { SharedTabLayout } from "../../../core/mixcode/multi-tab/shared-tab-layout.ts";
export {
	defaultTabLayoutsDir,
	listSavedTabLayouts,
} from "../../../core/mixcode/multi-tab/tab-layout-file.ts";
export {
	type AgentTab,
	isTabLoaded,
	type MaterializedAgentTab,
	type TabManager,
	tabBusyReason,
	tabSessionFile,
	tabSessionId,
	tabSessionLastActivityAt,
	tabWorkdir,
} from "../../../core/mixcode/multi-tab/tab-manager.ts";
export {
	defaultAgentTitle,
	isWorkingStatus,
	nextAvailableAgentTitle,
	type TabColorName,
	type TabLoadingPhase,
} from "../../../core/mixcode/multi-tab/types.ts";
export { isProjectSkillsOnlyEnabled } from "../../../core/mixcode/project-skills-only.ts";
export { sessionFileHasConversation } from "../../../core/mixcode/session-file-conversation.ts";
export { listTrash, moveToTrash, restoreFromTrash, trashDir } from "../../../core/mixcode/session-trash.ts";
export { persistSessionCwd, writeSessionFile } from "../../../core/mixcode/session-workdir.ts";
export { reloadSettingsAcrossTabs } from "../../../core/mixcode/settings-tab-sync.ts";
export {
	activeToast,
	clearToast,
	copyConfirmation,
	copyFailure,
	pushToast,
	TOAST_DURATION_MS,
	type ToastHost,
	type ToastType,
} from "../../../core/mixcode/toast/toast.ts";
export {
	USER_MESSAGE_PREVIEW_MIN_WIDTH,
	USER_MESSAGE_PREVIEW_TTL_MS,
	USER_MESSAGE_PREVIEW_WIDTH,
	userMessagePreviewLabel,
	userMessagePreviewRows,
	userMessagePreviewWindow,
} from "../../../core/mixcode/vim/user-message-preview.ts";
export {
	createVimTabState,
	enterVimMode,
	handleVimEnterArmKey,
	handleVimKey,
	resetVimTabState,
	type VimKeyHost,
	type VimTabState,
} from "../../../core/mixcode/vim/vim-mode.ts";
export {
	CommandPaletteComponent,
	type CommandPaletteEntry,
} from "../components/mixcode/command-palette/command-palette.ts";
export { ConsoleNotice, consoleNoticeOverlayOptions } from "../components/mixcode/console/console-notice.ts";
export { ContextLimitSelectorComponent } from "../components/mixcode/context-limit/context-limit-selector.ts";
export { DockWidgetBudget } from "../components/mixcode/dock-widgets/dock-widgets.ts";
export {
	QueuePreviewComponent,
	type QueuePreviewData,
	type QueuePreviewHints,
} from "../components/mixcode/follow-up/queue-preview.ts";
export {
	bindHomeBackdropRedraw,
	HOME_BACKDROP_MIN_HEIGHT,
	HOME_BACKDROP_MIN_WIDTH,
} from "../components/mixcode/home/home-backdrop.ts";
export {
	type HomeLauncherAction,
	type HomeLauncherModel,
	HomeLauncherView,
} from "../components/mixcode/home/home-launcher-view.ts";
export {
	clearHomeTabCache,
	type HomeCard,
	type HomeSnapshot,
	homePreviewOf,
	mapHomeMessages,
} from "../components/mixcode/home/home-model.ts";
export { type HomeAction, HomeView, type HomeViewModel } from "../components/mixcode/home/home-view.ts";
export { hasPointerCueAt } from "../components/mixcode/hover/hover-block.ts";
export {
	createInlineWidgetTabState,
	InlineWidgetsComponent,
	type InlineWidgetTabState,
} from "../components/mixcode/inline-widgets/inline-widgets.ts";
export {
	formatCompactInlineTabSwitchToast,
	formatCompactTabSwitchToast,
} from "../components/mixcode/input-dock/compact-status.ts";
export {
	type ComposerContext,
	composerPlaceholder,
	editorCardChrome,
} from "../components/mixcode/input-dock/composer-state.ts";
export { MixcodeDockFooter } from "../components/mixcode/input-dock/dock-footer.ts";
export type { InputMetaData, MetaAction } from "../components/mixcode/input-dock/input-meta.ts";
export { MixcodePromptEditor } from "../components/mixcode/input-dock/prompt-editor.ts";
export { primaryKeyGlyphText } from "../components/mixcode/key-hints.ts";
export { setMessageClockHidden } from "../components/mixcode/message-clock.ts";
export {
	inlineTabIds,
	inlineTabLimitForColumns,
	TAB_BAR_MORE_ID,
	TabBar,
	type TabBarItem,
	type TabBarModel,
} from "../components/mixcode/multi-tab/tab-bar.ts";
export { bindWorkingIndicatorRedraw } from "../components/mixcode/multi-tab/tab-glyphs.ts";
export { TabJumpComponent, type TabJumpEntry } from "../components/mixcode/multi-tab/tab-jump.ts";
export { bindTabLoadingRedraw } from "../components/mixcode/multi-tab/tab-loading.ts";
export type { TabRuleChrome } from "../components/mixcode/multi-tab/tab-rule-chrome.ts";
export { type ZenStatusMarker, zenStatusMarkers } from "../components/mixcode/multi-tab/zen-status.ts";
export { QuitConfirmComponent } from "../components/mixcode/quit-confirm/quit-confirm.ts";
export {
	SETTINGS_PANEL_HEIGHT_PERCENT,
	SETTINGS_PANEL_WIDTH_PERCENT,
} from "../components/mixcode/settings/settings-panel.ts";
export { bindActiveTabShimmerRedraw } from "../components/mixcode/tab-shimmer.ts";
export {
	TOAST_MARGIN,
	ToastCardComponent,
	toastBoxWidth,
	toastCardRows,
} from "../components/mixcode/toast/toast-card.ts";
export { TypedWordConfirmComponent } from "../components/mixcode/typed-word-confirm/typed-word-confirm.ts";
export { UserMessagePreviewPanel } from "../components/mixcode/vim-user-messages/user-message-preview-panel.ts";
export {
	createWidgetPanelTabState,
	WIDGET_PANEL_MIN_TERMINAL_WIDTH,
	WidgetPanelComponent,
	type WidgetPanelTabState,
} from "../components/mixcode/widget-panel/widget-panel.ts";
export { WindowedTranscript } from "../components/mixcode/windowed-chat/windowed-transcript.ts";
export {
	WORKDIR_PICKER_HEIGHT_PERCENT,
	WORKDIR_PICKER_WIDTH_PERCENT,
	WorkdirPickerComponent,
} from "../components/mixcode/workdir-picker/workdir-picker.ts";
export {
	type BatchCommandHost,
	handleBatchCommand as runBatchCommand,
	runStartupBatch as runStartupBatchScript,
} from "./batch/batch-command.ts";
export { type CommandSource, collectSlashCommands, type TabArgumentOption } from "./command-list.ts";
export { ForkCommands } from "./commands/fork-commands.ts";
export {
	type ConsoleNoticeEntry,
	handleConsoleHistoryCommand as runConsoleHistoryCommand,
	handleConsoleNoticeKey as runConsoleNoticeKey,
	hideConsoleNotice as runHideConsoleNotice,
	renderOutputBlock as runRenderOutputBlock,
	runExternalEditorWithTui,
	showConsoleNotice as runShowConsoleNotice,
	showInspectionOutput as runShowInspectionOutput,
} from "./console/console-notice-controller.ts";
export { dumpTspLiveSurface, renderOffscreenTabWidgets } from "./ctl/ctl-dump.ts";
export { TabExtensionLoader } from "./ctl/ctl-load-extension.ts";
export {
	abortCtlTab,
	type CtlTabActionsHost,
	cloneCtlTab,
	closeCtlTab,
	createCtlTab,
	renameCtlTab,
	setCtlTabColor,
} from "./ctl/ctl-tabs.ts";
export { InteractiveCtlHost } from "./ctl/interactive-ctl-host.ts";
export {
	type ExtensionTerminalInputSubscription,
	ExtensionUiController,
	type TabExtensionUi,
	type TabInteraction,
} from "./extensions/extension-ui-controller.ts";
export {
	removeCompactionQueuedMessage,
	runFollowUpCommand,
	runPopQueuedIntoEditor,
	runQueueFollowUpFromEditor,
	runRetractCurrentTurn,
	runTryFlushSteerQueue,
} from "./follow-up/retract-and-queue.ts";
export { TurnController } from "./follow-up/turn-controller.ts";
export {
	HomeController,
	type HomeRosterEntry,
	isHomeCommandInput,
	type RestoringTabEntry,
} from "./home/home-controller.ts";
export {
	bashAlreadyRunningWarning,
	interruptArmMessage,
	isConversationMessage,
	isUserMessageBlock,
	type MixcodeInteractiveModeOptions,
	QUEUE_EDIT_ARM_WINDOW_MS,
	QUIT_CONFIRM_WIDTH,
	queueEditArmMessage,
	runInTabConsole,
	SINGLE_SESSION_TAB_ID,
	TAB_BAR_MAX_ROWS_SHARE,
	type TranscriptBlocksCache,
} from "./interactive-helpers.ts";
export { responseModelNoticeText } from "./model-mismatch/notice.ts";
export { DeferredTranscriptHistory } from "./multi-tab/deferred-transcript-history.ts";
export { rememberTabPrompt } from "./multi-tab/prompt-history.ts";
export { TabController } from "./multi-tab/tab-controller.ts";
export {
	handleLoadTabs,
	handleSaveTabs,
	showSaveLayoutBeforeClosePrompt,
	type TabLayoutActionHost,
} from "./multi-tab/tab-layout-actions.ts";
export {
	bindRuntimeCallbacks as bindRuntimeCallbacksImpl,
	handleResumeIntoTab as handleResumeIntoTabImpl,
	type ResumeTabHost,
	type RuntimeCallbackHost,
	switchTabSession as switchTabSessionImpl,
	type TabLifecycleHost,
} from "./multi-tab/tab-lifecycle.ts";
export { type LoadRestoredTabsOptions, TabRestoreController } from "./multi-tab/tab-restore-controller.ts";
export type { SessionActionHost } from "./multi-tab/tab-session-actions.ts";
export { TabUiHandover, type TabUiHandoverPorts } from "./multi-tab/tab-ui-handover.ts";
export { chronologicalTranscriptEntries } from "./multi-tab/transcript-entries.ts";
export {
	restoreTrashedSessionFile,
	runResetCommand,
	showTrashSelectorUi,
} from "./multi-tab/trash-and-reset.ts";
export { OverlayPickerController } from "./overlays/overlay-picker-controller.ts";
export { createMouseSelectionOptions } from "./selection/selection-surface.ts";
export {
	bindInteractiveModeTsp,
	InteractiveModeTspHost,
	tryOpenTspForkPicker,
	tryOpenTspModelPicker,
	tryOpenTspScopedModelsPicker,
	tryOpenTspSessionPicker,
	tryOpenTspThinkingPicker,
	tryOpenTspTrashPicker,
	tryOpenTspTreePicker,
} from "./tsp/index.ts";
export {
	createMixcodeVimHost,
	enterActiveTabVimMode as runEnterActiveTabVimMode,
	handleVimKeyInput as runHandleVimKeyInput,
	leaveVimMode as runLeaveVimMode,
} from "./vim/vim-mode-controller.ts";
export {
	applyBoxedHiddenThinkingGlobal,
	applyHomeAnimationGlobal,
	applyIconModeGlobal,
	applyInlineWidgetsGlobal,
	applyShowResponseModelNoticesGlobal,
	copyWidgetPanelSelection as runCopyWidgetPanelSelection,
	handleWidgetPanelKey as runHandleWidgetPanelKey,
	handleWidgetsCommand as runHandleWidgetsCommand,
	toggleWidgetPanel as runToggleWidgetPanel,
} from "./widgets/widget-and-display.ts";
export { WorkdirController } from "./workdir/workdir-controller.ts";
