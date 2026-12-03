import type { Component, Container, EditorComponent, TUI } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import {
	clampHomeSelectedTabIndex,
	type HomeRosterTab,
	type HomeSelectionState,
	homeSelectedTab,
	moveHomeSelection,
	syncHomeSelectionToTab,
	toggleHomeNonIdleOnly,
	visibleRosterIndices,
} from "../../../../core/mixcode/home/home-state.ts";
import type { AgentTab, TabManager } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { isWorkingStatus, type TabColorName, type TabLoadingPhase } from "../../../../core/mixcode/multi-tab/types.ts";
import {
	type HomeCard,
	type HomeSnapshot,
	homePreviewOf,
	mapHomeMessages,
} from "../../components/mixcode/home/home-model.ts";
import type { HomeAction, HomeView, HomeViewModel } from "../../components/mixcode/home/home-view.ts";
import type { WindowedTranscript } from "../../components/mixcode/windowed-chat/windowed-transcript.ts";
import type { StatusIndicator } from "../../components/status-indicator.ts";

/** Persisted tab placeholder shown in the Home roster before its runtime finishes loading. */
export interface RestoringTabEntry {
	id: string;
	title: string;
	color?: TabColorName;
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
}

export interface HomeControllerHost {
	readonly tabManager: TabManager | undefined;
	readonly restoringTabs: readonly RestoringTabEntry[];
	readonly homeSelection: HomeSelectionState;
	readonly homeView: HomeView | undefined;
	readonly version: string;
	readonly tabsWorkdir: string;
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
	submitHomeCommand(text: string): Promise<void>;
	recordPromptHistory(text: string, tab: AgentTab | undefined): void;
	restoreFailedPrompt(text: string, tab: AgentTab | undefined, session: AgentSession, error: unknown): void;
	runInTabConsole<T>(tab: AgentTab | undefined, fn: () => Promise<T>): Promise<T>;
	isShowingAutocomplete(): boolean;
	homeRoster(): HomeRosterEntry[];
	homeRosterEntry(tab: AgentTab, phase?: TabLoadingPhase): HomeRosterEntry;
	parkFooterForHome(replace?: boolean): void;
	hideStatusForHome(): void;
	restoreFooterAfterHome(): void;
	restoreStatusAfterHome(): void;
}

/** `!shell` runs through the shared bash handling, which acts on the active session. */
export function isHomeCommandInput(text: string): boolean {
	return text.startsWith("/") || text.startsWith("!");
}

/** Owns MixCode Home surface transitions, roster projection, card snapshots, and Home key actions. */
export class HomeController {
	private activationQueued = false;
	private parkedFooter: Component[] | undefined;
	private parkedStatus: Component[] | undefined;
	private readonly messageCache = new Map<string, HomeSnapshot>();
	private readonly host: HomeControllerHost;

	constructor(host: HomeControllerHost) {
		this.host = host;
	}

	deleteTabCache(tabId: string): void {
		this.messageCache.delete(tabId);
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
					};
		});
	}

	/** One live roster row, reading the loading view state rather than the raw status. */
	rosterEntry(tab: AgentTab, phase?: TabLoadingPhase): HomeRosterEntry {
		return {
			id: tab.id,
			status: tab.loading ? "loading" : tab.status,
			unread: tab.unread,
			tab,
			loadingPhase: tab.loading ? (tab.loadingPhase ?? phase) : undefined,
		};
	}

	/**
	 * Show MixCode Home: the transcript makes way for the Agent View, the
	 * composer is cleared, and the roster selects the agent that was focused.
	 */
	async activateHome(): Promise<void> {
		const manager = this.host.tabManager;
		if (!manager || this.host.homeSelection.active || this.activationQueued) return;
		// Guard synchronously: the state flips inside the queued callback, so a second
		// call arriving before it runs would otherwise save an already-cleared composer
		// over the tab's draft.
		this.activationQueued = true;
		// Queued like any other surface change, so a pending tab switch cannot land
		// after Home and have its own `leaveHome` undo this activation.
		await this.host.enqueueTabSwitch(async () => {
			this.activationQueued = false;
			this.host.clearCompactionHistoryNotice();
			manager.setDraft(manager.getActive().id, this.host.editorText());
			syncHomeSelectionToTab(this.host.homeSelection, this.host.homeRoster(), manager.getActive().id);
			// Entering Home from an agent the filter hides must still select a visible row.
			clampHomeSelectedTabIndex(this.host.homeSelection, this.host.homeRoster());
			// Home covers every tab, so a parked dialog is not shown here either; the chip and
			// the roster card report the wait until the user goes back to the tab.
			// Mounting is keyed to the attached tab, which is not always the manager's focus.
			if (this.host.activeTabIdForUi) {
				this.host.parkTabInteractions(this.host.activeTabIdForUi);
				this.host.detachExtensionTerminalInputListeners(this.host.activeTabIdForUi);
			}
			this.host.homeSelection.active = true;
			this.host.setProgramResumeTabId(null);
			this.host.reportProgramResume();
			// Home covers every tab: the tab behind it is not the one being watched, so a run that
			// finishes here becomes the unread completion the roster and the chip can report.
			manager.setHomeInFront(true);
			this.host.applyFullscreenScrollbarSetting();
			// Vim is a modal surface over an agent transcript; Home is a different
			// surface, so the composer must not stay locked behind it.
			this.host.leaveVimMode();
			this.host.setEditorText("");
			this.host.updateEditorBorderColor();
			this.host.parkFooterForHome();
			this.host.hideStatusForHome();
			this.host.requestWidgetRender();
			// Home owns the scroll view now, so the tab behind it keeps its own row for its return.
			if (this.host.activeTabIdForUi) this.host.captureScroll(this.host.activeTabIdForUi);
			this.host.documentContainer.clear();
			if (this.host.homeView) this.host.documentContainer.addChild(this.host.homeView);
			// The transcript's blocks are a different set now; drop the windowed height table.
			this.host.windowedTranscript?.resetMeasurements();
			this.host.transcriptScrollView?.scrollToStart();
			this.host.updateTerminalTitle();
			this.host.ui.requestRender();
		});
	}

	/** Put the bound tab's transcript back and drop Home's ephemeral composer text. */
	leaveHome(): void {
		if (!this.host.homeSelection.active) return;
		this.host.homeSelection.active = false;
		// An agent transcript is back in front, so the focused tab is the watched one again.
		this.host.tabManager?.setHomeInFront(false);
		this.host.applyFullscreenScrollbarSetting();
		this.host.homeView?.resetCapture();
		this.host.setEditorText("");
		this.host.updateEditorBorderColor();
		this.host.restoreFooterAfterHome();
		this.host.requestWidgetRender();
		this.host.restoreStatusAfterHome();
		this.host.buildDocumentChildren();
		// Back to the agent transcript: the height table describes Home now, but the
		// blocks themselves are unchanged, so their rendered lines are kept.
		this.host.windowedTranscript?.resetMeasurements();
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
		return {
			version: this.host.version,
			workdir: this.host.displayWorkdir(this.host.tabsWorkdir),
			workingCount: roster.filter((entry) => isWorkingStatus(entry.status)).length,
			waitingCount: roster.filter((entry) => entry.tab !== undefined && this.host.tabWaitingForInput(entry.tab.id))
				.length,
			agents: roster.map((entry) => {
				// A persisted tab whose runtime does not exist yet has no transcript to
				// preview; its card carries the loading phase instead.
				if (!entry.tab) return { card: this.placeholderCard(entry), messages: [] };
				const snapshot = this.snapshotFor(entry.tab);
				return { card: this.cardFor(entry.tab, snapshot), messages: snapshot.messages };
			}),
			packageUpdates: this.host.packageUpdates,
			selectedIndex: this.host.homeSelection.selectedIndex,
			nonIdleOnly: this.host.homeSelection.nonIdleOnly,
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
		// Under-estimate on purpose: the editor (at least 3 rows), footer, status
		// line, and widgets take the rest.
		return Math.max(4, this.host.ui.terminal.rows - barRows - 6);
	}

	/** Run a heading button's command on the tab the roster has selected. */
	async runAction(action: HomeAction): Promise<void> {
		const manager = this.host.tabManager;
		if (!manager || !this.host.homeSelection.active) return;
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

	/** `up`/`down` on Home. Declines the key anywhere else so the editor keeps it. */
	handleSelect(delta: number): boolean {
		const manager = this.host.tabManager;
		if (!manager || !this.host.homeSelection.active || this.host.ui.hasOverlay()) return false;
		if (this.host.isShowingAutocomplete()) return false;
		const roster = this.host.homeRoster();
		if (roster.length === 0) return false;
		// A multi-line composer needs the arrows for its caret, as on an agent tab.
		if (this.host.editorText().includes("\n")) return false;
		moveHomeSelection(this.host.homeSelection, roster, delta);
		this.host.ui.requestRender();
		return true;
	}

	handleToggleNonIdle(): boolean {
		const manager = this.host.tabManager;
		if (!manager || !this.host.homeSelection.active || this.host.ui.hasOverlay()) return false;
		if (this.host.isShowingAutocomplete()) return false;
		const roster = this.host.homeRoster();
		if (roster.length === 0) return false;
		toggleHomeNonIdleOnly(this.host.homeSelection, roster);
		this.host.ui.requestRender();
		return true;
	}

	/** `right` on Home: attach to the selected agent. An empty composer is required. */
	handleAttach(): boolean {
		const manager = this.host.tabManager;
		if (!manager || !this.host.homeSelection.active || this.host.ui.hasOverlay()) return false;
		if (this.host.isShowingAutocomplete()) return false;
		if (this.host.editorText().length > 0) return false;
		const roster = this.host.homeRoster();
		if (this.selectionIsHidden(roster)) return true;
		const selected = homeSelectedTab(this.host.homeSelection, roster);
		if (!selected) return false;
		// A persisted tab still loading has no runtime to attach to yet.
		if (selected.tab) void this.host.activateTab(selected.tab);
		return true;
	}

	/**
	 * `enter` on Home. Plain text goes to the selected tab's session while Home
	 * keeps focus; a `/command` or `!shell` acts on the bound session, so it
	 * attaches first and then submits through the normal dispatcher.
	 *
	 * `data` is the raw key: the `enter` binding also matches a bare newline
	 * (`ctrl+j`), which must keep inserting a newline in the composer.
	 */
	handleSend(data: string): boolean {
		const manager = this.host.tabManager;
		if (!manager || !this.host.homeSelection.active || this.host.ui.hasOverlay()) return false;
		if (this.host.isShowingAutocomplete()) return false;
		if (data === "\n") return false;
		const roster = this.host.homeRoster();
		if (roster.length === 0) return false;
		const text = (this.host.editor.getExpandedText?.() ?? this.host.editorText()).trim();
		if (!text) return true;
		if (this.selectionIsHidden(roster)) return true;
		const selected = homeSelectedTab(this.host.homeSelection, roster);
		if (!selected) return false;
		// A persisted tab still loading has no session to receive the message yet.
		const tab = selected.tab;
		if (!tab) return true;
		this.host.setEditorText("");
		this.host.recordPromptHistory(text, tab);
		if (isHomeCommandInput(text)) {
			void (async () => {
				// The attach restores the tab's own parked draft into the composer; `submitHomeCommand`
				// takes it out before the command and puts it back after.
				await this.host.activateTab(tab);
				await this.host.submitHomeCommand(text);
			})();
			return true;
		}
		const session = tab.runtime.session;
		// A streaming agent takes the message as steering. A compacting one errors instead:
		// the composer's queue belongs to the bound session, not to an arbitrary roster tab.
		const options = session.isStreaming ? { streamingBehavior: "steer" as const } : undefined;
		this.host
			.runInTabConsole(tab, () => session.prompt(text, options))
			.then(
				() => this.host.ui.requestRender(),
				(error: unknown) => this.host.restoreFailedPrompt(text, tab, session, error),
			);
		return true;
	}

	/** `left` from an agent tab with an empty composer returns to Home. */
	handleReturn(): boolean {
		const manager = this.host.tabManager;
		if (!manager || this.host.homeSelection.active || this.host.ui.hasOverlay()) return false;
		if (this.host.isShowingAutocomplete()) return false;
		if (this.host.editorText().length > 0) return false;
		void this.host.activateHome();
		return true;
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
			loadingPhase: entry.loadingPhase,
			tokens: null,
			contextWindow: 0,
		};
	}

	private cardFor(tab: AgentTab, snapshot: HomeSnapshot): HomeCard {
		const session = tab.runtime.session;
		const override = this.host.displayOverride("model");
		const modelId = session.model?.id;
		return {
			id: tab.id,
			title: tab.title,
			status: tab.loading ? "loading" : tab.status,
			unread: tab.unread,
			waiting: this.host.tabWaitingForInput(tab.id),
			color: tab.color,
			loadingPhase: tab.loading ? tab.loadingPhase : undefined,
			workingStartedAt: tab.workingStartedAt,
			lastWorkedAt: tab.lastWorkedAt,
			workdir: this.host.displayWorkdir(tab.runtime.cwd),
			model: override || (modelId ? (modelId.split("/").pop() ?? modelId) : undefined),
			tokens: snapshot.tokens,
			contextWindow: snapshot.contextWindow,
		};
	}

	/**
	 * Transcript tail plus context usage for a card, computed once per transcript
	 * change. Both are per-frame reads otherwise: `getContextUsage()` rebuilds the
	 * session projection and `mapHomeMessages` extracts text from every message,
	 * and the Home page renders on every TUI frame.
	 */
	private snapshotFor(tab: AgentTab): HomeSnapshot {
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
