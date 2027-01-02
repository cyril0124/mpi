import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, getSupportedThinkingLevels, type ImageContent, type Model } from "@earendil-works/pi-ai";
import type { Component, Container, EditorComponent, TUI } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import { THINKING_LEVEL_OPTIONS } from "../../../../core/defaults.ts";
import {
	clampHomeSelectedTabIndex,
	type HomeRosterTab,
	type HomeSelectionState,
	type HomeSurface,
	homeSelectedTab,
	isAgentsSurfaceActive,
	isAllowedHomeLauncherCommand,
	isHomeLauncherActive,
	isTabNonIdle,
	moveHomeSelection,
	parseSlashCommandName,
	setHomeSurface,
	syncHomeSelectionToTab,
	toggleHomeNonIdleOnly,
	visibleRosterIndices,
} from "../../../../core/mixcode/home/home-state.ts";
import type { IconMode } from "../../../../core/mixcode/mixcode-settings.ts";
import { type AgentTab, type TabManager, tabWorkdir } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { isWorkingStatus, type TabColorName, type TabLoadingPhase } from "../../../../core/mixcode/multi-tab/types.ts";
import type { ToastType } from "../../../../core/mixcode/toast/toast.ts";
import { SessionManager } from "../../../../core/session-manager.ts";
import { resolvePath } from "../../../../utils/paths.ts";
import type {
	HomeLauncherAction,
	HomeLauncherModel,
	HomeLauncherView,
} from "../../components/mixcode/home/home-launcher-view.ts";
import {
	type HomeCard,
	type HomeSnapshot,
	homePreviewOf,
	mapHomeMessages,
} from "../../components/mixcode/home/home-model.ts";
import type { HomeAction, HomeView, HomeViewModel } from "../../components/mixcode/home/home-view.ts";
import { MixcodePromptEditor } from "../../components/mixcode/input-dock/prompt-editor.ts";
import type { WindowedTranscript } from "../../components/mixcode/windowed-chat/windowed-transcript.ts";
import type { StatusIndicator } from "../../components/status-indicator.ts";

/** Pre-launch overrides chosen on MixCode Home before spawning or reusing an agent tab. */
export interface HomeLaunchConfig {
	workdir?: string;
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
}

/** Persisted tab placeholder shown in the Home roster before its runtime finishes loading. */
export interface RestoringTabEntry {
	id: string;
	title: string;
	color?: TabColorName;
	keepAlive?: boolean;
	phase?: TabLoadingPhase;
}

/**
 * One Home roster row. A live tab carries `tab`; a persisted tab still being
 * restored has none yet, so the roster can list the whole layout on the first
 * frame instead of growing one tab at a time. `HomeRosterTab` is what selection
 * and the non-idle filter index against.
 */
export interface HomeRosterEntry extends HomeRosterTab {
	tab?: AgentTab;
	loadingPhase?: TabLoadingPhase;
	/** Persisted title/colour, kept for a placeholder whose tab does not exist yet. */
	title?: string;
	color?: TabColorName;
	keepAlive?: boolean;
}

export interface HomeControllerHost {
	readonly tabManager: TabManager | undefined;
	readonly restoringTabs: readonly RestoringTabEntry[];
	readonly homeSelection: HomeSelectionState;
	readonly homeView: HomeView | undefined;
	readonly homeLauncherView: HomeLauncherView | undefined;
	readonly version: string;
	readonly tabsWorkdir: string;
	readonly iconMode: IconMode;
	readonly homeAnimation: boolean;
	readonly packageUpdates: readonly string[];
	readonly activeTabIdForUi: string | undefined;
	readonly ui: TUI;
	readonly editor: EditorComponent;
	readonly tabBarContainer: Container | undefined;
	readonly documentContainer: Container;
	readonly footerContainer: Container;
	readonly statusContainer: Container;
	readonly windowedTranscript: WindowedTranscript | undefined;
	readonly transcriptScrollView: { scrollToStart(): void } | undefined;
	readonly activeStatusIndicator: StatusIndicator | undefined;
	setActiveWorkingIndicatorEmbedded(embedded: boolean): void;
	setProgramResumeTabId(tabId: string | null): void;
	reportProgramResume(): void;
	enqueueTabSwitch(run: () => Promise<void>): Promise<void>;
	clearCompactionHistoryNotice(): void;
	parkTabInteractions(tabId: string): void;
	detachExtensionTerminalInputListeners(tabId: string): void;
	applyFullscreenScrollbarSetting(): void;
	leaveVimMode(): void;
	editorText(): string;
	setEditorText(text: string): void;
	updateEditorBorderColor(): void;
	requestWidgetRender(): void;
	captureScroll(tabId: string): void;
	updateTerminalTitle(): void;
	buildDocumentChildren(): void;
	setEditorWorkingStatusIndicator(indicator: StatusIndicator | undefined): boolean;
	displayOverride(field: "model" | "thinking" | "workdir"): string | undefined;
	displayWorkdir(fallback: string): string;
	tabWaitingForInput(tabId: string): boolean;
	activateTab(tab: AgentTab): Promise<void>;
	activateHome(): Promise<void>;
	activateAgents(): Promise<void>;
	mountHomeSurface(surface: HomeSurface): void;
	defaultLaunchModel(): Model<Api> | undefined;
	defaultLaunchThinkingLevel(): ThinkingLevel;
	setDefaultModelAndProvider(provider: string, id: string): void;
	setDefaultThinkingLevel(level: ThinkingLevel): void;
	setupAutocompleteProvider(): void;
	openWorkdirPicker(options: { startDir: string; onChoose: (dir: string) => void }): void;
	createLaunchTab(workdir: string): Promise<AgentTab | undefined>;
	notifyToast(type: ToastType, message: string): void;
	hideToast?(): void;
	showError(message: string): void;
	submitHomeCommand(text: string): Promise<void>;
	recordPromptHistory(text: string, tab: AgentTab | undefined): void;
	restoreFailedPrompt(
		text: string,
		tab: AgentTab | undefined,
		session: AgentSession,
		error: unknown,
		images?: ImageContent[],
	): void;
	runInTabConsole<T>(tab: AgentTab | undefined, fn: () => Promise<T>): Promise<T>;
	isShowingAutocomplete(): boolean;
	homeRoster(): HomeRosterEntry[];
	homeRosterEntry(tab: AgentTab, phase?: TabLoadingPhase): HomeRosterEntry;
	parkFooterForHome(replace?: boolean): void;
	hideStatusForHome(): void;
	restoreFooterAfterHome(): void;
	restoreStatusAfterHome(): void;
	onTspHomeSurfaceChanged?(active: boolean): void;
}

/** `!shell` runs through the shared bash handling, which acts on the active session. */
export function isHomeCommandInput(text: string): boolean {
	return text.startsWith("/") || text.startsWith("!");
}

/** Owns MixCode Home surface transitions, launch config, roster projection, card snapshots, and key actions. */
export class HomeController {
	private pendingSurface: "home" | "agents" | undefined;
	private parkedFooter: Component[] | undefined;
	private parkedStatus: Component[] | undefined;
	private readonly launchConfig: HomeLaunchConfig = {};
	private readonly messageCache = new Map<string, HomeSnapshot>();
	private readonly host: HomeControllerHost;

	constructor(host: HomeControllerHost) {
		this.host = host;
	}

	deleteTabCache(tabId: string): void {
		this.messageCache.delete(tabId);
	}

	getLaunchConfig(): Readonly<HomeLaunchConfig> {
		return this.launchConfig;
	}

	resolvedLaunchWorkdir(): string {
		return this.launchConfig.workdir ?? this.host.tabsWorkdir;
	}

	resolvedLaunchModel(): Model<Api> | undefined {
		return this.launchConfig.model ?? this.host.defaultLaunchModel();
	}

	resolvedLaunchThinkingLevel(): ThinkingLevel {
		return this.launchConfig.thinkingLevel ?? this.host.defaultLaunchThinkingLevel();
	}

	setLaunchWorkdir(workdir: string): void {
		this.launchConfig.workdir = workdir;
		this.host.ui.requestRender();
	}

	setLaunchModel(model: Model<Api>): void {
		this.launchConfig.model = model;
		this.host.ui.requestRender();
	}

	setLaunchThinkingLevel(level: ThinkingLevel): void {
		this.launchConfig.thinkingLevel = level;
		this.host.updateEditorBorderColor();
		this.host.ui.requestRender();
	}

	/** Thinking levels supported by the currently selected Home launch model. */
	launchThinkingLevels(): ThinkingLevel[] {
		const model = this.resolvedLaunchModel();
		if (!model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(model) as ThinkingLevel[];
	}

	/** Cycle the pre-launch thinking level when on Home; returns false off Home. */
	tryCycleLaunchThinkingLevel(): boolean {
		if (!isHomeLauncherActive(this.host.homeSelection)) return false;
		const levels = this.launchThinkingLevels();
		if (levels.length <= 1) {
			this.host.notifyToast("info", "Selected model does not support thinking");
			return true;
		}
		const current = this.resolvedLaunchThinkingLevel();
		const index = levels.indexOf(current);
		const next = levels[(index + 1) % levels.length]!;
		this.setLaunchThinkingLevel(next);
		this.host.notifyToast("info", `Home thinking level: ${next}`);
		return true;
	}

	/** Apply a chosen thinking level to Home's pre-launch config when on Home; returns false off Home. */
	trySelectLaunchThinkingLevel(level: ThinkingLevel, persist: boolean): boolean {
		if (!isHomeLauncherActive(this.host.homeSelection)) return false;
		this.setLaunchThinkingLevel(level);
		if (persist) this.host.setDefaultThinkingLevel(level);
		this.host.notifyToast("info", persist ? `Default thinking level: ${level}` : `Home thinking level: ${level}`);
		return true;
	}

	/** Apply a chosen model to Home's pre-launch config when on Home; returns false off Home. */
	trySelectLaunchModel(model: Model<Api>, persist: boolean, onDone?: () => void): boolean {
		if (!isHomeLauncherActive(this.host.homeSelection)) return false;
		this.setLaunchModel(model);
		if (persist) this.host.setDefaultModelAndProvider(model.provider, model.id);
		onDone?.();
		this.host.notifyToast(
			"info",
			persist ? `Default model: ${model.provider}/${model.id}` : `Home model: ${model.id}`,
		);
		return true;
	}

	/** Handle `/workdir [path]` on Home by updating the pre-launch workdir; returns false off Home. */
	tryHandleLaunchWorkdirCommand(target: string): boolean {
		if (!isHomeLauncherActive(this.host.homeSelection)) return false;
		if (!target) {
			this.tryOpenLaunchWorkdirPicker();
			return true;
		}
		const resolved = resolvePath(target, this.resolvedLaunchWorkdir());
		let isDir = false;
		try {
			isDir = fs.statSync(resolved).isDirectory();
		} catch {
			isDir = false;
		}
		if (!isDir) {
			this.host.notifyToast("error", `workdir not found or not a directory: ${resolved}`);
			return true;
		}
		this.setLaunchWorkdir(resolved);
		this.host.setupAutocompleteProvider();
		this.host.notifyToast("info", `Home workdir: ${resolved}`);
		return true;
	}

	/** Open the workdir picker bound to Home's pre-launch workdir when on Home; returns false off Home. */
	tryOpenLaunchWorkdirPicker(): boolean {
		if (!isHomeLauncherActive(this.host.homeSelection)) return false;
		this.host.openWorkdirPicker({
			startDir: this.resolvedLaunchWorkdir(),
			onChoose: (dir) => {
				this.setLaunchWorkdir(dir);
				this.host.setupAutocompleteProvider();
				this.host.notifyToast("info", `Home workdir: ${dir}`);
			},
		});
		return true;
	}

	/**
	 * The Home roster and tab cycle in persisted order. While a startup restore is
	 * running, a persisted tab without a runtime yet is a placeholder row, so Home
	 * shows the whole layout from the first frame; the transient startup tab is left
	 * out. Outside a restore this is just the tab-manager order.
	 */
	roster(): HomeRosterEntry[] {
		const manager = this.host.tabManager;
		if (!manager) return [];
		if (this.host.restoringTabs.length === 0) return manager.list().map((tab) => this.host.homeRosterEntry(tab));
		const byId = new Map(manager.list().map((tab) => [tab.id, tab]));
		return this.host.restoringTabs.map((entry) => {
			const tab = byId.get(entry.id);
			return tab
				? this.host.homeRosterEntry(tab, entry.phase)
				: {
						id: entry.id,
						status: "loading",
						unread: false,
						loadingPhase: entry.phase,
						title: entry.title,
						color: entry.color,
						keepAlive: entry.keepAlive,
					};
		});
	}

	/** One live roster row, reading the loading view state rather than the raw status. */
	rosterEntry(tab: AgentTab, phase?: TabLoadingPhase): HomeRosterEntry {
		return {
			id: tab.id,
			status: tab.loading ? "loading" : tab.status,
			unread: tab.unread,
			waiting: this.host.tabWaitingForInput(tab.id),
			tab,
			loadingPhase: tab.loading ? (tab.loadingPhase ?? phase) : undefined,
		};
	}

	/** Show MixCode Home: centered launcher composer with pre-launch config and Agents/Resume entry points. */
	async activateHome(): Promise<void> {
		await this.activateSurface("home");
	}

	/** Show MixCode Agents: the agent roster and conversation preview overview. */
	async activateAgents(): Promise<void> {
		await this.activateSurface("agents");
	}

	private async activateSurface(target: "home" | "agents"): Promise<void> {
		const manager = this.host.tabManager;
		if (!manager || this.host.homeSelection.surface === target || this.pendingSurface === target) return;
		// Guard synchronously: the state flips inside the queued callback, so a second
		// call arriving before it runs would otherwise save an already-cleared composer
		// over the tab's draft.
		this.pendingSurface = target;
		// Queued like any other surface change, so a pending tab switch cannot land
		// after Home and have its own `leaveHome` undo this activation.
		await this.host.enqueueTabSwitch(async () => {
			this.pendingSurface = undefined;
			if (this.host.homeSelection.surface === target) return;
			const enteringFromTab = !this.host.homeSelection.active;
			if (enteringFromTab) {
				this.host.clearCompactionHistoryNotice();
				manager.setDraft(manager.getActive().id, this.host.editorText());
				syncHomeSelectionToTab(this.host.homeSelection, this.host.homeRoster(), manager.getActive().id);
				// Entering from an agent the filter hides must still select a visible row.
				clampHomeSelectedTabIndex(this.host.homeSelection, this.host.homeRoster());
				// Home and Agents cover every tab, so a parked dialog is not shown here either;
				// the chip and the roster card report the wait until the user goes back to the tab.
				if (this.host.activeTabIdForUi) {
					this.host.parkTabInteractions(this.host.activeTabIdForUi);
					this.host.detachExtensionTerminalInputListeners(this.host.activeTabIdForUi);
				}
				this.host.setProgramResumeTabId(null);
				this.host.reportProgramResume();
				// Home covers every tab: the tab behind it is not the one being watched, so a run that
				// finishes here becomes the unread completion the roster and the chip can report.
				manager.setHomeInFront(true);
				// Vim is a modal surface over an agent transcript; Home is a different
				// surface, so the composer must not stay locked behind it.
				this.host.leaveVimMode();
				this.host.parkFooterForHome();
				this.host.hideStatusForHome();
				this.host.hideToast?.();
				// Home owns the viewport now, so the tab behind it keeps its own row for its return.
				if (this.host.activeTabIdForUi) this.host.captureScroll(this.host.activeTabIdForUi);
			}
			this.host.homeView?.resetCapture();
			this.host.homeLauncherView?.resetCapture();
			setHomeSurface(this.host.homeSelection, target);
			this.host.applyFullscreenScrollbarSetting();
			this.host.setEditorText("");
			this.host.updateEditorBorderColor();
			this.host.requestWidgetRender();
			this.host.mountHomeSurface(target);
			// The transcript's blocks are a different set now; drop the windowed height table.
			this.host.windowedTranscript?.resetMeasurements();
			this.host.transcriptScrollView?.scrollToStart();
			this.host.updateTerminalTitle();
			this.host.onTspHomeSurfaceChanged?.(true);
			this.host.ui.requestRender();
		});
	}

	/** Put the bound tab's transcript back and drop Home's ephemeral composer text. */
	leaveHome(): void {
		if (!this.host.homeSelection.active) return;
		setHomeSurface(this.host.homeSelection, "none");
		// An agent transcript is back in front, so the focused tab is the watched one again.
		this.host.tabManager?.setHomeInFront(false);
		this.host.homeView?.resetCapture();
		this.host.homeLauncherView?.resetCapture();
		this.host.mountHomeSurface("none");
		this.host.applyFullscreenScrollbarSetting();
		this.host.setEditorText("");
		this.host.updateEditorBorderColor();
		this.host.restoreFooterAfterHome();
		this.host.requestWidgetRender();
		this.host.restoreStatusAfterHome();
		this.host.buildDocumentChildren();
		// Back to the agent transcript: the height table describes Home now, but the
		// blocks themselves are unchanged, so their rendered lines are kept.
		this.host.windowedTranscript?.resetMeasurements();
		this.host.onTspHomeSurfaceChanged?.(false);
	}

	/** Home shows no footer: cwd, usage, and extension statuses are per-agent chrome. */
	parkFooterForHome(replace = false): void {
		if (this.parkedFooter && !replace) return;
		this.parkedFooter = [...this.host.footerContainer.children];
		this.host.footerContainer.clear();
	}

	/**
	 * Home paints no working chrome. The indicator stays tracked and the area's
	 * other rows are parked, so the way back restores the same height.
	 */
	hideStatusForHome(): void {
		if (this.parkedStatus) return;
		this.parkedStatus = [...this.host.statusContainer.children];
		this.host.statusContainer.clear();
		this.host.setEditorWorkingStatusIndicator(undefined);
	}

	/** Show the tracked indicator again, or put the parked rows back. */
	restoreStatusAfterHome(): void {
		const parked = this.parkedStatus ?? [];
		this.parkedStatus = undefined;
		this.host.statusContainer.clear();
		const indicator = this.host.activeStatusIndicator;
		if (!indicator) {
			for (const child of parked) this.host.statusContainer.addChild(child);
			return;
		}
		if (this.host.setEditorWorkingStatusIndicator(indicator)) {
			this.host.setActiveWorkingIndicatorEmbedded(true);
			return;
		}
		this.host.setActiveWorkingIndicatorEmbedded(false);
		this.host.statusContainer.addChild(indicator);
	}

	/** Put the footer back, whichever children were there (built-in or extension). */
	restoreFooterAfterHome(): void {
		const parked = this.parkedFooter;
		if (!parked) return;
		this.parkedFooter = undefined;
		// A tab switch restores its own footer through attachTabUi; only an empty
		// container is this call's to refill.
		if (this.host.footerContainer.children.length > 0) return;
		for (const child of parked) this.host.footerContainer.addChild(child);
	}

	getViewModel(): HomeViewModel {
		const roster = this.host.homeRoster();
		const { selectedIndex, nonIdleOnly } = this.host.homeSelection;
		const selected = roster[selectedIndex];
		// Both renderers preview the first visible row if the filter hides the selection.
		const previewIndex =
			selected && (!nonIdleOnly || isTabNonIdle(selected))
				? selectedIndex
				: visibleRosterIndices(nonIdleOnly, roster)[0];
		return {
			version: this.host.version,
			workdir: this.host.displayWorkdir(this.host.tabsWorkdir),
			workingCount: roster.filter((entry) => isWorkingStatus(entry.status)).length,
			waitingCount: roster.filter((entry) => entry.tab !== undefined && this.host.tabWaitingForInput(entry.tab.id))
				.length,
			agents: roster.map((entry, index) => {
				if (!entry.tab) return { card: this.placeholderCard(entry), messages: [] };
				const snapshot =
					entry.tab.runtime || index === previewIndex
						? this.snapshotFor(entry.tab)
						: this.messageCache.get(entry.id);
				return { card: this.cardFor(entry.tab, snapshot), messages: snapshot?.messages ?? [] };
			}),
			selectedIndex,
			nonIdleOnly,
			// A dialog that opens over the page must drop any captured button press.
			overlayOpen: this.host.ui.hasOverlay(),
		};
	}

	/**
	 * Row budget used before the transcript viewport has been measured (the
	 * regular main-screen renderer never measures it). The tab bar's own height
	 * comes out of the budget, so a wrapping bar cannot push the page past the
	 * viewport; an overflowing page would scroll the Home chip off the top.
	 */
	heightFallback(): number {
		const width = this.host.ui.terminal.columns;
		const barRows = this.host.tabBarContainer?.render(width).length ?? 0;
		// Agents hides the bottom editor, footer, and status line; reserve 1 row for the dock spacer in main-screen mode.
		return Math.max(4, this.host.ui.terminal.rows - barRows - 1);
	}

	/** Run a button action on the Agents view. */
	async runAction(action: HomeAction): Promise<void> {
		const manager = this.host.tabManager;
		if (!manager || !this.host.homeSelection.active) return;
		if (action === "home") {
			await this.host.activateHome();
			return;
		}
		if (action === "toggle-keep-alive") {
			if (!isAgentsSurfaceActive(this.host.homeSelection) || this.host.ui.hasCapturingOverlay()) return;
			const roster = this.host.homeRoster();
			const selected = homeSelectedTab(this.host.homeSelection, roster);
			if (!selected?.tab || this.selectionIsHidden(roster)) return;
			const error = manager.setKeepAlive(selected.id, !selected.tab.keepAlive);
			if (error) this.host.notifyToast("warning", error);
			this.host.ui.requestRender();
			return;
		}
		// Dim the buttons and ignore further presses until the command finishes.
		this.host.homeView?.setActionPending(true);
		this.host.ui.requestRender();
		try {
			// Slash commands run against the bound session, so the selected tab is
			// attached first, the same routing the composer's commands use.
			const selected = homeSelectedTab(this.host.homeSelection, this.host.homeRoster());
			if (selected?.tab && manager.getActive().id !== selected.id) await this.host.activateTab(selected.tab);
			await this.host.submitHomeCommand(`/${action}`);
		} finally {
			this.host.homeView?.setActionPending(false);
			this.host.homeView?.resetCapture();
			this.host.ui.requestRender();
		}
	}

	/** Lightweight view model for the centered Home launcher; avoids reading transcript snapshots. */
	getLauncherModel(): HomeLauncherModel {
		const roster = this.host.homeRoster();
		const model = this.resolvedLaunchModel();
		const thinking = this.resolvedLaunchThinkingLevel();
		return {
			version: this.host.version,
			workdir: this.host.displayWorkdir(this.resolvedLaunchWorkdir()),
			model: this.host.displayOverride("model") ?? (model ? `${model.provider}/${model.id}` : "-"),
			thinking:
				this.host.displayOverride("thinking") ??
				(thinking ? thinking.charAt(0).toUpperCase() + thinking.slice(1) : "Off"),
			iconMode: this.host.iconMode,
			agentCount: roster.length,
			workingCount: roster.filter((entry) => isWorkingStatus(entry.status)).length,
			waitingCount: roster.filter((entry) => entry.tab !== undefined && this.host.tabWaitingForInput(entry.tab.id))
				.length,
			loadingCount: roster.filter((entry) => !entry.tab || entry.tab.loading).length,
			packageUpdates: this.host.packageUpdates,
			overlayOpen: this.host.ui.hasOverlay(),
			animate: this.host.homeAnimation,
		};
	}

	/** Run a launcher action button (`[ Agents (...) ]` or `[ Resume ]`). */
	async runLauncherAction(action: HomeLauncherAction): Promise<void> {
		const manager = this.host.tabManager;
		if (!manager || !isHomeLauncherActive(this.host.homeSelection)) return;
		if (action === "agents") {
			if (this.host.homeRoster().length > 0) await this.host.activateAgents();
			return;
		}
		this.host.homeLauncherView?.setActionPending(true);
		this.host.ui.requestRender();
		try {
			await this.host.submitHomeCommand("/resume");
		} finally {
			this.host.homeLauncherView?.setActionPending(false);
			this.host.homeLauncherView?.resetCapture();
			this.host.ui.requestRender();
		}
	}

	/** `up`/`down` on Agents. Declines the key on Home or tabs so the editor keeps it. */
	handleSelect(delta: number): boolean {
		const manager = this.host.tabManager;
		if (!manager || !isAgentsSurfaceActive(this.host.homeSelection) || this.host.ui.hasCapturingOverlay())
			return false;
		if (this.host.isShowingAutocomplete()) return false;
		const roster = this.host.homeRoster();
		if (roster.length === 0) return false;
		// A multi-line composer needs the arrows for its caret, as on an agent tab.
		if (this.host.editorText().includes("\n")) return false;
		moveHomeSelection(this.host.homeSelection, roster, delta);
		this.host.ui.requestRender();
		return true;
	}

	/** Step Agents selection without wrapping for mouse wheel scrolling. */
	handleWheel(delta: number): boolean {
		const manager = this.host.tabManager;
		if (!manager || !isAgentsSurfaceActive(this.host.homeSelection) || this.host.ui.hasCapturingOverlay())
			return false;
		const roster = this.host.homeRoster();
		const visible = visibleRosterIndices(this.host.homeSelection.nonIdleOnly, roster);
		if (visible.length === 0) return false;
		const currentPos = Math.max(0, visible.indexOf(this.host.homeSelection.selectedIndex));
		const nextPos = Math.max(0, Math.min(visible.length - 1, currentPos + (delta < 0 ? -1 : 1)));
		const nextIndex = visible[nextPos]!;
		if (nextIndex === this.host.homeSelection.selectedIndex) return false;
		this.host.homeSelection.selectedIndex = nextIndex;
		this.host.ui.requestRender();
		return true;
	}

	/** Jump Agents selection to the first or last visible roster row without wrapping. */
	handleJumpToEdge(edge: "start" | "end"): boolean {
		const manager = this.host.tabManager;
		if (!manager || !isAgentsSurfaceActive(this.host.homeSelection) || this.host.ui.hasCapturingOverlay())
			return false;
		if (this.host.isShowingAutocomplete()) return false;
		const roster = this.host.homeRoster();
		const visible = visibleRosterIndices(this.host.homeSelection.nonIdleOnly, roster);
		if (visible.length === 0) return false;
		const nextIndex = edge === "start" ? visible[0]! : visible[visible.length - 1]!;
		if (this.host.homeSelection.selectedIndex !== nextIndex) {
			this.host.homeSelection.selectedIndex = nextIndex;
			this.host.ui.requestRender();
		}
		return true;
	}

	/** Select a visible roster row on Agents from a pointer click. */
	handleSelectIndex(index: number): boolean {
		const manager = this.host.tabManager;
		if (!manager || !isAgentsSurfaceActive(this.host.homeSelection) || this.host.ui.hasCapturingOverlay())
			return false;
		const roster = this.host.homeRoster();
		if (!visibleRosterIndices(this.host.homeSelection.nonIdleOnly, roster).includes(index)) return false;
		if (this.host.homeSelection.selectedIndex === index) return false;
		this.host.homeSelection.selectedIndex = index;
		this.host.ui.requestRender();
		return true;
	}

	/** Select and attach to a visible roster row on Agents from a pointer click. */
	handleAttachIndex(index: number): boolean {
		const manager = this.host.tabManager;
		if (!manager || !isAgentsSurfaceActive(this.host.homeSelection) || this.host.ui.hasCapturingOverlay())
			return false;
		const roster = this.host.homeRoster();
		if (!visibleRosterIndices(this.host.homeSelection.nonIdleOnly, roster).includes(index)) return false;
		this.host.homeSelection.selectedIndex = index;
		const selected = roster[index];
		// A persisted tab still loading has no runtime to attach to yet.
		if (selected?.tab) void this.host.activateTab(selected.tab);
		this.host.ui.requestRender();
		return true;
	}

	handleToggleNonIdle(): boolean {
		const manager = this.host.tabManager;
		if (!manager || !isAgentsSurfaceActive(this.host.homeSelection) || this.host.ui.hasCapturingOverlay())
			return false;
		if (this.host.isShowingAutocomplete()) return false;
		const roster = this.host.homeRoster();
		if (roster.length === 0) return false;
		toggleHomeNonIdleOnly(this.host.homeSelection, roster);
		this.host.ui.requestRender();
		return true;
	}

	/**
	 * `right` with an empty composer steps right along `Home <-> Agents <-> Agent Tab`:
	 * - From Home: opens Agents when at least one agent exists.
	 * - From Agents: attaches to the selected agent.
	 */
	handleAttach(): boolean {
		const manager = this.host.tabManager;
		if (!manager || !this.host.homeSelection.active || this.host.ui.hasCapturingOverlay()) return false;
		if (this.host.isShowingAutocomplete()) return false;
		if (this.host.editorText().length > 0) return false;
		const roster = this.host.homeRoster();
		if (isHomeLauncherActive(this.host.homeSelection)) {
			if (roster.length === 0) return false;
			void this.host.activateAgents();
			return true;
		}
		if (this.selectionIsHidden(roster)) return true;
		const selected = homeSelectedTab(this.host.homeSelection, roster);
		if (!selected) return false;
		// A persisted tab still loading has no runtime to attach to yet.
		if (selected.tab) void this.host.activateTab(selected.tab);
		return true;
	}

	/**
	 * `enter` on Home or Agents.
	 * - On Home: launch a new agent (or reuse a clean startup tab) with the pre-launch config and attach.
	 * - On Agents: attach to the selected agent (Agents has no bottom composer).
	 *
	 * `data` is the raw key: the `enter` binding also matches a bare newline
	 * (`ctrl+j`), which must keep inserting a newline in the Home composer.
	 */
	handleSend(data: string): boolean {
		const manager = this.host.tabManager;
		if (!manager || !this.host.homeSelection.active || this.host.ui.hasCapturingOverlay()) return false;
		if (this.host.isShowingAutocomplete()) return false;
		if (data === "\n") return false;
		if (isHomeLauncherActive(this.host.homeSelection)) {
			return this.handleLaunchSend();
		}
		return this.handleAttach();
	}

	/** Submit a Home Launcher prompt or command directly from a TSP `send` event. */
	submitLauncherFromTsp(text?: string): boolean {
		if (!this.host.tabManager || !isHomeLauncherActive(this.host.homeSelection)) return false;
		if (text !== undefined && text.trim() !== this.host.editorText().trim()) {
			this.host.setEditorText(text);
		}
		return this.handleLaunchSend();
	}

	/** Invoke a Home Launcher action button (`agents`, `resume`, or `new-session`) from TSP. */
	runLauncherButton(action: "agents" | "resume" | "new-session"): void {
		if (action === "agents") {
			if (this.host.homeRoster().length === 0) {
				this.host.notifyToast("info", "No active agent sessions yet.");
				this.host.ui.requestRender();
				return;
			}
			void this.host.activateAgents();
			return;
		}
		if (action === "resume") {
			void this.host.submitHomeCommand("/resume");
			return;
		}
		void this.host.submitHomeCommand("/new-session");
	}

	private handleLaunchSend(): boolean {
		const text = (this.host.editor.getExpandedText?.() ?? this.host.editorText()).trim();
		if (!text) return true;
		if (text.startsWith("!")) {
			this.host.notifyToast(
				"warning",
				"Shell commands (!) are not available on Home. Start or open an agent tab first.",
			);
			return true;
		}
		if (text.startsWith("/")) {
			if (!isAllowedHomeLauncherCommand(text)) {
				const name = parseSlashCommandName(text);
				this.host.notifyToast(
					"warning",
					name
						? `/${name} is not available on Home. Start or open an agent tab first.`
						: "Slash command is not available on Home. Start or open an agent tab first.",
				);
				return true;
			}
			this.host.setEditorText("");
			void this.host.submitHomeCommand(text);
			return true;
		}
		const draft = this.host.editor instanceof MixcodePromptEditor ? this.host.editor.tspImages : undefined;
		const images = draft?.take(text);
		this.host.setEditorText("");
		void this.launchPrompt(text, images);
		return true;
	}

	private async launchPrompt(text: string, images?: ImageContent[]): Promise<void> {
		const manager = this.host.tabManager;
		if (!manager) return;
		const targetWorkdir = this.resolvedLaunchWorkdir();
		const tab = this.findReusableEmptyTab(targetWorkdir) ?? (await this.host.createLaunchTab(targetWorkdir));
		if (!tab?.runtime) {
			if (isHomeLauncherActive(this.host.homeSelection) && !this.host.editorText()) {
				const editor = this.host.editor;
				this.host.setEditorText(
					images && editor instanceof MixcodePromptEditor
						? (editor.tspImages?.restore(text, images) ?? text)
						: text,
				);
			}
			return;
		}
		const session = tab.runtime.session;
		try {
			if (this.launchConfig.model && session.model !== this.launchConfig.model) {
				await session.setModel(this.launchConfig.model, { persist: false });
			}
			if (this.launchConfig.thinkingLevel) {
				session.setThinkingLevel(this.launchConfig.thinkingLevel, { persist: false });
			}
		} catch (error) {
			this.host.showError(error instanceof Error ? error.message : String(error));
		}
		await this.host.activateTab(tab);
		this.host.recordPromptHistory(text, tab);
		this.host
			.runInTabConsole(tab, () => (images ? session.prompt(text, { images }) : session.prompt(text)))
			.then(
				() => this.host.ui.requestRender(),
				(error: unknown) => this.host.restoreFailedPrompt(text, tab, session, error, images),
			);
	}

	/**
	 * Reuse the lone untouched startup tab on a cold launch when it sits in the
	 * requested workdir, avoiding an orphan empty `Agent 1` tab beside the first prompt.
	 */
	private findReusableEmptyTab(targetWorkdir: string): AgentTab | undefined {
		const manager = this.host.tabManager;
		if (!manager || this.host.restoringTabs.length > 0) return undefined;
		const tabs = manager.list();
		if (tabs.length !== 1) return undefined;
		const only = tabs[0]!;
		if (!only.runtime || only.loading || only.status !== "idle") return undefined;
		const session = only.runtime.session;
		if (session.isStreaming || session.messages.length > 0) return undefined;
		if (path.resolve(only.runtime.cwd) !== path.resolve(targetWorkdir)) return undefined;
		return only;
	}

	/**
	 * `left` with an empty composer steps left along `Home <-> Agents <-> Agent Tab`:
	 * - From an agent tab: opens Agents.
	 * - From Agents: returns to Home.
	 */
	handleReturn(): boolean {
		const manager = this.host.tabManager;
		if (!manager || this.host.ui.hasCapturingOverlay()) return false;
		if (this.host.isShowingAutocomplete()) return false;
		if (this.host.editorText().length > 0) return false;
		if (!this.host.homeSelection.active) {
			void this.host.activateAgents();
			return true;
		}
		if (isAgentsSurfaceActive(this.host.homeSelection)) {
			void this.host.activateHome();
			return true;
		}
		return false;
	}

	/** True when the non-idle filter hides the selected row, so Home cannot act on it. */
	selectionIsHidden(tabs: readonly HomeRosterTab[]): boolean {
		if (!this.host.homeSelection.nonIdleOnly) return false;
		return !visibleRosterIndices(this.host.homeSelection.nonIdleOnly, tabs).includes(
			this.host.homeSelection.selectedIndex,
		);
	}

	/** Card for a persisted tab still being restored: no model, tokens, or transcript yet. */
	private placeholderCard(entry: HomeRosterEntry): HomeCard {
		return {
			id: entry.id,
			title: entry.title ?? entry.id,
			status: "loading",
			unread: false,
			color: entry.color,
			keepAlive: entry.keepAlive,
			placeholder: true,
			loadingPhase: entry.loadingPhase,
			tokens: null,
			contextWindow: 0,
		};
	}

	private cardFor(tab: AgentTab, snapshot: HomeSnapshot | undefined): HomeCard {
		const override = this.host.displayOverride("model");
		const modelId = tab.runtime?.session.model?.id;
		return {
			id: tab.id,
			title: tab.title,
			status: tab.loading ? "loading" : tab.status,
			unread: tab.unread,
			waiting: this.host.tabWaitingForInput(tab.id),
			color: tab.color,
			keepAlive: tab.keepAlive,
			loadingPhase: tab.loading ? tab.loadingPhase : undefined,
			workingStartedAt: tab.workingStartedAt,
			lastWorkedAt: tab.lastWorkedAt,
			workdir: this.host.displayWorkdir(tabWorkdir(tab)),
			model: override || (modelId ? (modelId.split("/").pop() ?? modelId) : undefined),
			tokens: snapshot?.tokens ?? null,
			contextWindow: snapshot?.contextWindow ?? 0,
		};
	}

	/**
	 * Transcript tail plus context usage for a card, computed once per transcript
	 * change. Both are per-frame reads otherwise: `getContextUsage()` rebuilds the
	 * session projection and `mapHomeMessages` extracts text from every message,
	 * and the Home page renders on every TUI frame.
	 */
	private snapshotFor(tab: AgentTab): HomeSnapshot {
		if (!tab.runtime) {
			const cached = this.messageCache.get(tab.id);
			if (cached) return cached;
			const sessionPath = tab.deferred?.sessionPath;
			let messages = mapHomeMessages([]);
			if (sessionPath && fs.existsSync(sessionPath)) {
				try {
					const ctx = SessionManager.open(sessionPath, undefined, tab.deferred?.workdir).buildSessionContext();
					messages = mapHomeMessages(ctx.messages);
				} catch {
					// Leave preview empty if the deferred session file cannot be read.
				}
			}
			const snapshot: HomeSnapshot = {
				source: [],
				length: 0,
				newest: undefined,
				newestText: "",
				messages,
				tokens: null,
				contextWindow: 0,
			};
			this.messageCache.set(tab.id, snapshot);
			return snapshot;
		}
		const session = tab.runtime.session;
		const source = session.messages;
		const newest = source[source.length - 1];
		const newestText = newest ? (homePreviewOf(newest)?.text ?? "") : "";
		const cached = this.messageCache.get(tab.id);
		if (
			cached &&
			cached.source === source &&
			cached.length === source.length &&
			cached.newest === newest &&
			cached.newestText === newestText
		) {
			return cached;
		}
		const usage = session.getContextUsage();
		const snapshot: HomeSnapshot = {
			source,
			length: source.length,
			newest,
			newestText,
			messages: mapHomeMessages(source),
			tokens: usage?.tokens ?? null,
			contextWindow: usage?.contextWindow ?? session.model?.contextWindow ?? 0,
		};
		this.messageCache.set(tab.id, snapshot);
		return snapshot;
	}
}
