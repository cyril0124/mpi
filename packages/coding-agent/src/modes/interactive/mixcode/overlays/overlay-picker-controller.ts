import {
	type ClipboardResult,
	type Component,
	type Container,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
	TuiAltScreen,
} from "@earendil-works/pi-tui";
import {
	applyContextLimitToSession,
	baseContextWindow,
	type ContextLimitValue,
	clearContextLimitOverride,
	parseContextLimitValue,
} from "../../../../core/mixcode/context-limit.ts";
import { HOME_TAB_ID } from "../../../../core/mixcode/home/home-state.ts";
import type { AgentTab, TabManager } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { tabSessionLastActivityAt } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import {
	activeToast,
	clearToast,
	copyConfirmation,
	copyFailure,
	pushToast,
	TOAST_DURATION_MS,
	type ToastHost,
	type ToastType,
} from "../../../../core/mixcode/toast/toast.ts";
import {
	USER_MESSAGE_PREVIEW_MIN_WIDTH,
	USER_MESSAGE_PREVIEW_TTL_MS,
	USER_MESSAGE_PREVIEW_WIDTH,
	userMessagePreviewRows,
	userMessagePreviewWindow,
} from "../../../../core/mixcode/vim/user-message-preview.ts";
import {
	CommandPaletteComponent,
	type CommandPaletteEntry,
} from "../../components/mixcode/command-palette/command-palette.ts";
import { ContextLimitSelectorComponent } from "../../components/mixcode/context-limit/context-limit-selector.ts";
import { inlineTabIds, type TabBarModel } from "../../components/mixcode/multi-tab/tab-bar.ts";
import { TabJumpComponent, type TabJumpEntry } from "../../components/mixcode/multi-tab/tab-jump.ts";
import {
	TOAST_MARGIN,
	ToastCardComponent,
	toastBoxWidth,
	toastCardRows,
} from "../../components/mixcode/toast/toast-card.ts";
import { UserMessagePreviewPanel } from "../../components/mixcode/vim-user-messages/user-message-preview-panel.ts";
import { type CommandSource, collectSlashCommands } from "../command-list.ts";

/** Fraction of terminal height the command palette overlay is allowed to occupy. */
const COMMAND_PALETTE_HEIGHT_PERCENT = 80;
/** Fraction of terminal width the command palette overlay uses. */
const COMMAND_PALETTE_WIDTH_PERCENT = 78;
/** Fraction of terminal height the tab jump overlay is allowed to occupy. */
const TAB_JUMP_HEIGHT_PERCENT = 80;
/** Fraction of terminal width the tab jump overlay uses. */
const TAB_JUMP_WIDTH_PERCENT = 78;
/** Share of terminal rows shown in the tab jump list before it scrolls. */
const TAB_JUMP_MAX_ROWS_SHARE = 0.5;
/** Floor for the tab jump visible row count on very short terminals. */
const TAB_JUMP_MIN_VISIBLE_ROWS = 5;
/** Columns the vim user-message preview keeps clear on the right, for the transcript scrollbar. */
const USER_MESSAGE_PREVIEW_RIGHT_MARGIN = 2;
/** Rows the preview leaves between itself and the dock below the transcript. */
const USER_MESSAGE_PREVIEW_BOTTOM_GAP_ROWS = 1;
/** Rows the preview's own frame spends on its borders. */
const USER_MESSAGE_PREVIEW_FRAME_ROWS = 2;

/**
 * A non-capturing overlay that takes itself down after a timeout. A newer `show`
 * supersedes the one on screen: the older timer sees the generation change and
 * leaves the newer card in place.
 */
class TransientOverlay {
	private generation = 0;
	private timer: NodeJS.Timeout | undefined;
	private handle: OverlayHandle | undefined;

	/** Show `component` for `durationMs`; `onExpire` runs only if this show is still current. */
	show(ui: TUI, component: Component, options: OverlayOptions, durationMs: number, onExpire: () => void): void {
		const generation = ++this.generation;
		this.handle = ui.showOverlay(component, options);
		const timer = setTimeout(() => {
			if (generation !== this.generation) return;
			onExpire();
			ui.requestRender();
		}, durationMs);
		timer.unref();
		this.timer = timer;
		ui.requestRender();
	}

	/** Drop the timer and hide the card. */
	hide(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.handle?.hide();
		this.handle = undefined;
	}
}

export interface OverlayPickerControllerHost {
	readonly tabManager: TabManager | undefined;
	readonly ui: TUI;
	readonly renderer: unknown;
	readonly tabBarContainer: Container | undefined;
	readonly transcriptScrollView: { viewportHeight?: number } | undefined;
	readonly pendingMessagesContainer: Container;
	readonly statusContainer: Container;
	readonly dockWidgets: { above: Component; below: Component };
	readonly editorContainer: Container;
	readonly footerContainer: Container;
	readonly footer: { invalidate(): void };
	readonly activeSelectorToken: object | undefined;
	isShowingAutocomplete(): boolean;
	commandSource(): CommandSource;
	hasFocusedExtensionDialog(): boolean;
	getTabBarModel(): TabBarModel;
	activeTab(): AgentTab | undefined;
	activateTabById(id: string): Promise<void>;
	notifyToast(type: ToastType, message: string): void;
	showCommandPalette(): void;
	showTabJump(options?: { focusHidden?: boolean }): void;
	runCommandFromPalette(name: string): void;
	rowsBelowTranscript(): number;
	showError(message: string): void;
	showWarning(message: string): void;
	showSelector(create: (done: () => void) => { component: Component; focus: Component; dispose?: () => void }): void;
	/** Optional native TSP picker hooks (returning true handles the overlay natively). */
	openTspCommandPalette?(entries: readonly CommandPaletteEntry[], onRun: (name: string) => void): boolean;
	openTspTabJump?(
		entries: readonly TabJumpEntry[],
		activeId: string,
		onActivate: (tabId: string) => void,
		initialSelectedId?: string,
	): boolean;
}

/** Owns transient overlays (toast, user-message preview) and quick pickers (palette, tab jump, context limit). */
export class OverlayPickerController {
	private fallbackToastHost: ToastHost | undefined;
	private readonly toastOverlay = new TransientOverlay();
	private readonly userMessagePreviewOverlay = new TransientOverlay();
	private readonly host: OverlayPickerControllerHost;

	constructor(host: OverlayPickerControllerHost) {
		this.host = host;
	}

	/** Per-tab toast slot; falls back to a local slot without a tab manager. */
	toastHost(): ToastHost {
		const activeTab = this.host.tabManager?.getActive();
		if (activeTab) return activeTab;
		this.fallbackToastHost ??= {};
		return this.fallbackToastHost;
	}

	/** Report a clipboard result the alternate screen handed over instead of flashing its own line. */
	notifyCopyResult(result: ClipboardResult): void {
		if (result.ok) this.host.notifyToast("success", copyConfirmation(result.graphemes));
		else this.host.notifyToast("error", copyFailure(result.detail ?? "clipboard unavailable"));
	}

	/** Record a typed message for the active tab and show it over the transcript. */
	notifyToast(type: ToastType, message: string): void {
		pushToast(this.toastHost(), { type, message });
		this.syncToast();
	}

	/**
	 * Paint the active tab's live toast with the time it has left, and drop the
	 * card when that tab has none. Runs on every push and every tab switch.
	 */
	syncToast(): void {
		const toast = activeToast(this.toastHost());
		if (toast === undefined) {
			this.hideToast();
			return;
		}
		this.showToast(toast.type, toast.message, Math.max(0, TOAST_DURATION_MS - (Date.now() - toast.createdAt)));
	}

	/** Drop the card and its timer; the toast stays with the tab. */
	hideToast(): void {
		this.toastOverlay.hide();
	}

	/**
	 * Show the vim user-message preview: the chat's user messages around the one the
	 * viewport landed on, painted above the dock for a moment after the jump.
	 */
	showUserMessagePreview(labels: readonly string[], selectedIndex: number): void {
		this.hideUserMessagePreview();
		const terminalWidth = this.host.ui.terminal.columns;
		const rowBudget = userMessagePreviewRows(this.host.transcriptScrollView?.viewportHeight);
		const { lines, highlightedIndex } = userMessagePreviewWindow(labels, selectedIndex, rowBudget);
		const boxRows = lines.length + USER_MESSAGE_PREVIEW_FRAME_ROWS;
		const boxWidth = Math.min(USER_MESSAGE_PREVIEW_WIDTH, terminalWidth - USER_MESSAGE_PREVIEW_RIGHT_MARGIN);
		if (boxWidth < USER_MESSAGE_PREVIEW_MIN_WIDTH) return;
		// The preview sits in the transcript region, directly above the dock: the rows
		// the layout keeps below the transcript are the margin it must clear.
		const bottomGap = this.host.rowsBelowTranscript() + USER_MESSAGE_PREVIEW_BOTTOM_GAP_ROWS;
		this.userMessagePreviewOverlay.show(
			this.host.ui,
			new UserMessagePreviewPanel(lines, highlightedIndex),
			{
				anchor: "bottom-right",
				width: boxWidth,
				// The right margin keeps the transcript's scrollbar column visible.
				margin: { top: 0, right: USER_MESSAGE_PREVIEW_RIGHT_MARGIN, bottom: bottomGap, left: 0 },
				nonCapturing: true,
				// A panel that does not fit above the transcript is dropped rather than clamped
				// over the conversation: the overlay layout would otherwise pin it to the top row
				// of the screen and paint it there.
				visible: (width, height) =>
					width >= boxWidth + USER_MESSAGE_PREVIEW_RIGHT_MARGIN &&
					height - bottomGap - boxRows >= this.rowsAboveTranscript(),
			},
			USER_MESSAGE_PREVIEW_TTL_MS,
			() => this.hideUserMessagePreview(),
		);
	}

	/** Take the preview down and drop its timer. */
	hideUserMessagePreview(): void {
		this.userMessagePreviewOverlay.hide();
	}

	/** Rows the layout keeps below the transcript, which the preview has to clear. */
	rowsBelowTranscript(): number {
		const width = this.host.ui.terminal.columns;
		// The dock stacks the pending rows, the status line, the widget slots, the editor
		// and the footer, in that order.
		const containers = [
			this.host.pendingMessagesContainer,
			this.host.statusContainer,
			this.host.dockWidgets.above,
			this.host.dockWidgets.below,
			this.host.editorContainer,
			this.host.footerContainer,
		];
		return containers.reduce((rows, container) => rows + container.render(width).length, 0);
	}

	/**
	 * Command palette (Ctrl+P): list every runnable command and run the chosen one.
	 * Skipped while the editor's own command popup is up, because that popup already
	 * owns the keyboard.
	 */
	handlePaletteShortcut(): void {
		if (this.host.isShowingAutocomplete()) return;
		this.host.showCommandPalette();
	}

	showCommandPalette(): void {
		// The palette never lists itself: its only row would reopen what is already open.
		const commands: CommandPaletteEntry[] = collectSlashCommands(this.host.commandSource())
			.filter((command) => command.name !== "palette")
			.map((command) => ({ name: command.name, description: command.description }));
		if (commands.length === 0) return;
		if (this.host.openTspCommandPalette?.(commands, (name) => this.host.runCommandFromPalette(name))) return;

		// The overlay takes this share of the terminal, and clamps to the terminal as well, so a
		// window shorter than the panel's own chrome still loses the frame.
		const rowBudget = Math.floor((this.host.ui.terminal.rows * COMMAND_PALETTE_HEIGHT_PERCENT) / 100);
		let handle: OverlayHandle | undefined;
		const palette = new CommandPaletteComponent(
			commands,
			rowBudget,
			(name) => {
				handle?.hide();
				this.host.runCommandFromPalette(name);
			},
			() => handle?.hide(),
		);
		handle = this.host.ui.showOverlay(palette, {
			anchor: "center",
			width: `${COMMAND_PALETTE_WIDTH_PERCENT}%`,
			maxHeight: `${COMMAND_PALETTE_HEIGHT_PERCENT}%`,
			margin: 1,
		});
	}

	/**
	 * Tab Jump (Ctrl+T): list Home and every open agent tab and jump to the chosen one.
	 * Skipped while the editor's own command popup is up, like the palette chord.
	 */
	handleTabJumpShortcut(): void {
		if (this.host.isShowingAutocomplete()) return;
		this.host.showTabJump();
	}

	showTabJump(options?: { focusHidden?: boolean }): void {
		// A selector in the editor slot (tree, model, resume) or an overlay of this fork already
		// owns the keyboard, and opening over either would leave its close path unrun. An
		// extension dialog is different: the overlay stack hands it back its focus when Tab Jump
		// closes, and a dialog in the editor slot is parked with its tab.
		if (!this.host.tabManager || this.host.activeSelectorToken !== undefined) return;
		if (this.host.ui.hasCapturingOverlay() && !this.host.hasFocusedExtensionDialog()) return;
		const model = this.host.getTabBarModel();
		const entries = this.tabJumpEntries(model);
		const activeId = model.activeId || HOME_TAB_ID;
		const initialTargetId =
			options?.focusHidden === true
				? (entries
						.filter((entry) => entry.hidden === true)
						.sort((left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0))[0]?.id ?? activeId)
				: activeId;
		if (
			this.host.openTspTabJump?.(
				entries,
				activeId,
				(id) => {
					void this.host.activateTabById(id);
				},
				initialTargetId,
			)
		) {
			return;
		}

		const maxVisibleRows = Math.max(
			TAB_JUMP_MIN_VISIBLE_ROWS,
			Math.floor(this.host.ui.terminal.rows * TAB_JUMP_MAX_ROWS_SHARE),
		);
		let handle: OverlayHandle | undefined;
		const overlay = new TabJumpComponent(
			entries,
			initialTargetId,
			maxVisibleRows,
			(id) => {
				handle?.hide();
				void this.host.activateTabById(id);
			},
			() => handle?.hide(),
		);
		handle = this.host.ui.showOverlay(overlay, {
			anchor: "center",
			width: `${TAB_JUMP_WIDTH_PERCENT}%`,
			maxHeight: `${TAB_JUMP_HEIGHT_PERCENT}%`,
			margin: 1,
		});
	}

	/** `/context-limit [tokens|reset]`: apply directly, or open the picker with no argument. */
	handleContextLimitCommand(args: string): void {
		if (args === "") {
			this.showContextLimitSelector();
			return;
		}
		const value = parseContextLimitValue(args);
		if (value === undefined) {
			this.host.showError(`Invalid context limit: "${args}". Use a number (e.g. 32k, 40000) or "reset".`);
			return;
		}
		this.applyContextLimit(value);
	}

	/**
	 * A `/context-limit` override belongs to the model it was set on, so a model
	 * change drops it and gives the compaction budgets back their baseline. A
	 * reload resolves the session model again and counts as one.
	 */
	dropContextLimitOverride(): void {
		const tab = this.host.activeTab();
		if (!tab?.runtime) return;
		clearContextLimitOverride(tab, tab.runtime.session);
	}

	/**
	 * Paint a toast card in the top-right corner for `durationMs`, replacing any
	 * card already on screen. A terminal too small for the card gets no card.
	 */
	private showToast(type: ToastType, message: string, durationMs: number): void {
		this.hideToast();
		const boxWidth = toastBoxWidth(type, message, this.host.ui.terminal.columns);
		if (boxWidth === undefined) return;
		const rows = toastCardRows(type, message, boxWidth);
		// Only the fullscreen layout pins the tab bar above the transcript; the regular
		// renderer scrolls it with the document, so the card stays at the window's top.
		const chromeRows = this.host.renderer instanceof TuiAltScreen ? this.rowsAboveTranscript() : 0;
		const topOffset = chromeRows + TOAST_MARGIN;
		this.toastOverlay.show(
			this.host.ui,
			new ToastCardComponent(type, message),
			{
				anchor: "top-right",
				width: boxWidth,
				offsetY: topOffset,
				// Right margin only: a narrow terminal can still hold the narrowest card flush
				// against its left edge.
				margin: { top: 0, right: TOAST_MARGIN, bottom: TOAST_MARGIN, left: 0 },
				nonCapturing: true,
				visible: (termWidth, termHeight) =>
					termWidth >= boxWidth + TOAST_MARGIN && termHeight >= topOffset + rows + TOAST_MARGIN,
			},
			durationMs,
			() => {
				// The card on screen belongs to this host: a tab switch re-ran syncToast,
				// which replaced this timer.
				clearToast(this.toastHost());
				this.hideToast();
			},
		);
	}

	/** Rows the layout spends above the transcript, which the card must clear. */
	private rowsAboveTranscript(): number {
		const tabBar = this.host.tabBarContainer;
		if (!tabBar) return 0;
		return tabBar.render(this.host.ui.terminal.columns).length;
	}

	/**
	 * The rows Tab Jump lists: Home first, then the tabs the tab bar is showing. Reusing that
	 * projection keeps the two surfaces from disagreeing, and a tab still coming up shows its
	 * spinner in both.
	 */
	private tabJumpEntries(model: TabBarModel): TabJumpEntry[] {
		const inlineIds = inlineTabIds(model);
		const tabsById = new Map(this.host.tabManager?.list().map((tab) => [tab.id, tab]) ?? []);
		return [
			{ id: HOME_TAB_ID, title: "MixCode Home", status: "idle", unread: false },
			...model.tabs.map((tab) => ({
				id: tab.id,
				title: tab.title,
				status: tab.status,
				unread: tab.unread,
				waiting: tab.waiting,
				color: tab.color,
				keepAlive: tab.keepAlive,
				lastActivityAt: tab.lastActivityAt ?? tabSessionLastActivityAt(tabsById.get(tab.id)),
				hidden: !inlineIds.has(tab.id),
			})),
		];
	}

	/**
	 * Apply a limit to the tab the tab manager has focused. On the Home surface
	 * that is the last focused agent tab, the same target `/color` and `/rename`
	 * use there.
	 */
	private applyContextLimit(value: ContextLimitValue): void {
		const tab = this.host.activeTab();
		if (!tab?.runtime) {
			this.host.showWarning("Context limit needs an agent tab; return to an agent first.");
			return;
		}
		try {
			const toast = applyContextLimitToSession(tab, value, tab.runtime.session);
			this.host.notifyToast(toast.type, toast.message);
			this.host.footer.invalidate();
			this.host.ui.requestRender();
		} catch (error) {
			this.host.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/** The picker's fractions are taken from the tab's own model, not the current limit. */
	private showContextLimitSelector(): void {
		const tab = this.host.activeTab();
		if (!tab?.runtime) {
			this.host.showWarning("Context limit needs an agent tab; return to an agent first.");
			return;
		}
		const modelWindow = baseContextWindow(tab, tab.runtime.session);
		if (modelWindow <= 0) {
			this.host.showWarning("Context limit needs a model in this tab; pick one with /model first.");
			return;
		}
		this.host.showSelector((done) => {
			const selector = new ContextLimitSelectorComponent(
				modelWindow,
				(value) => {
					done();
					this.applyContextLimit(value);
				},
				() => {
					done();
					this.host.ui.requestRender();
				},
			);
			return { component: selector, focus: selector };
		});
	}
}
