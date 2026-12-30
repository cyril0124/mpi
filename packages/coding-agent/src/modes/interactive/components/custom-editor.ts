import {
	Editor,
	type EditorOptions,
	type EditorTheme,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { AppKeybinding, KeybindingsManager } from "../../../core/keybindings.ts";
import type { StatusIndicator } from "./status-indicator.ts";

export type CustomEditorOptions = EditorOptions & {
	/** Render working, compaction, summarization, and retry status in the editor's top border. */
	embedWorkingStatus?: boolean;
};

/**
 * What an app action handler returns. Only `false` has a meaning: it declines the
 * key, so the editor below still sees it (Home binds the arrow and enter keys,
 * which the composer still needs whenever Home is not the active surface). Any
 * other value counts as handled, so the type cannot narrow the contract further.
 * The raw key data is passed so a handler can distinguish keys the binding folds
 * together.
 */
export type AppActionHandler = (data: string) => unknown;

/**
 * Custom editor that handles app-level keybindings for coding-agent.
 */
export class CustomEditor extends Editor {
	private keybindings: KeybindingsManager;
	private workingStatusIndicator: StatusIndicator | undefined;
	public readonly embedWorkingStatus: boolean;
	/** App-action handlers, keyed by action. */
	public actionHandlers: Map<AppKeybinding, AppActionHandler> = new Map();

	// Special handlers that can be dynamically replaced
	public onEscape?: () => void;
	public onCtrlD?: () => void;
	public onPasteImage?: () => void;
	/** Handler for extension-registered shortcuts. Returns true if handled. */
	public onExtensionShortcut?: (data: string) => boolean;
	/**
	 * Handler for the widget-panel key. Runs before extension shortcuts so an
	 * extension binding the same key cannot take it from the panel toggle;
	 * returning false declines and the key keeps flowing.
	 */
	public onWidgetPanelKey?: (data: string) => boolean;
	/**
	 * Hint drawn after the caret while the composer is empty, already styled by
	 * the caller. Returning undefined, or a non-empty composer, draws nothing.
	 */
	public getPlaceholder?: () => string | undefined;
	/**
	 * Handler for the vim-mode modal surface. Runs before every other binding
	 * while vim mode is active and returns true when the key was consumed.
	 */
	public onVimKey?: (data: string) => boolean;
	/**
	 * Handler for the vim entry arm (`ctrl+u`, then `u`/`ctrl+u`).
	 * Returns true when the key was consumed by the arm or its confirmation.
	 */
	public onVimEnterArmKey?: (data: string) => boolean;
	/**
	 * Handler for the armed queue-edit choice (`s`/`f` after the dequeue key).
	 * Returns true when the key was consumed by the arm or its resolution.
	 */
	public onQueueEditArmKey?: (data: string) => boolean;
	/**
	 * True while a focus-retaining surface (such as MixCode Agents) hides the
	 * composer: app-level shortcuts still dispatch, while raw typing, history,
	 * and paste are dropped instead of mutating an invisible draft.
	 */
	public shouldBlockEditorInput?: () => boolean;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: CustomEditorOptions) {
		super(tui, theme, options);
		this.keybindings = keybindings;
		this.embedWorkingStatus = options?.embedWorkingStatus ?? false;
	}

	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void {
		this.workingStatusIndicator = indicator;
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		const placeholder = this.getText().length === 0 ? this.getPlaceholder?.() : undefined;
		// Line 0 is the top border and the last one is the bottom border or the
		// autocomplete list, so the caret always sits on line 1.
		const bodyLine = lines[1];
		if (!placeholder || bodyLine === undefined || width <= 0) return lines;
		const cursorEnd = bodyLine.trimEnd();
		const available = width - visibleWidth(cursorEnd);
		if (available <= 0) return lines;
		const hint = truncateToWidth(placeholder, available, "");
		lines[1] = `${cursorEnd}${hint}${" ".repeat(Math.max(0, available - visibleWidth(hint)))}`;
		return lines;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		if (!this.embedWorkingStatus || !this.workingStatusIndicator || width <= 0) {
			return super.renderTopBorder(width, hiddenLineCount);
		}

		let status = this.workingStatusIndicator.renderInBorder(Math.max(1, width - 5));
		let statusWidth = visibleWidth(status);
		if (statusWidth === 0) return super.renderTopBorder(width, hiddenLineCount);

		const overflowLabel = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more ` : undefined;
		const overflowLabelWidth = overflowLabel ? visibleWidth(overflowLabel) : 0;
		const overflowStart = Math.floor((width - overflowLabelWidth) / 2);
		const canFitOverflow = () =>
			overflowLabel !== undefined && overflowLabelWidth + 2 <= width && overflowStart - (3 + statusWidth + 1) >= 1;

		if (overflowLabel && !canFitOverflow()) {
			status = this.workingStatusIndicator.renderSpinnerInBorder(width);
			statusWidth = visibleWidth(status);
		}

		if (canFitOverflow()) {
			const leftBlockWidth = 3 + statusWidth + 1;
			return (
				this.borderColor("── ") +
				status +
				this.borderColor(
					` ${"─".repeat(overflowStart - leftBlockWidth)}${overflowLabel}${"─".repeat(width - overflowStart - overflowLabelWidth)}`,
				)
			);
		}

		if (width >= statusWidth + 5) {
			return this.borderColor("── ") + status + this.borderColor(` ${"─".repeat(width - statusWidth - 4)}`);
		}

		status = this.workingStatusIndicator.renderSpinnerInBorder(width);
		statusWidth = visibleWidth(status);
		const prefixWidth = Math.min(3, Math.max(0, width - statusWidth));
		return (
			this.borderColor("─".repeat(prefixWidth)) +
			status +
			this.borderColor("─".repeat(Math.max(0, width - prefixWidth - statusWidth)))
		);
	}

	/** Register a handler for an app action. */
	onAction(action: AppKeybinding, handler: AppActionHandler): void {
		this.actionHandlers.set(action, handler);
	}

	handleInput(data: string): void {
		// Vim mode owns input first; it is a modal transcript surface.
		if (this.onVimKey?.(data)) {
			return;
		}

		// The vim entry arm intercepts ctrl+u before the editor's
		// delete-to-line-start binding; the host declines while a message is queued.
		if (this.onVimEnterArmKey?.(data)) {
			return;
		}

		// The empty-composer panel toggle outranks extension shortcuts for its key.
		if (this.keybindings.matches(data, "app.widgets.panel") && this.onWidgetPanelKey?.(data)) {
			return;
		}

		// An armed queue-edit choice (s/f) takes the key before the editor types it.
		if (this.onQueueEditArmKey?.(data)) {
			return;
		}

		// Check extension-registered shortcuts first
		if (this.onExtensionShortcut?.(data)) {
			return;
		}

		// Selection page keys move an open autocomplete menu before app actions run.
		// This lets users bind Ctrl+V even though it pastes images by default.
		if (
			this.isShowingAutocomplete() &&
			(this.keybindings.matches(data, "tui.select.pageUp") || this.keybindings.matches(data, "tui.select.pageDown"))
		) {
			super.handleInput(data);
			return;
		}

		// Check for clipboard paste keybinding
		if (!this.shouldBlockEditorInput?.() && this.keybindings.matches(data, "app.clipboard.pasteImage")) {
			this.onPasteImage?.();
			return;
		}

		// Check app keybindings first

		// Escape/interrupt - only if autocomplete is NOT active
		if (this.keybindings.matches(data, "app.interrupt")) {
			if (!this.isShowingAutocomplete()) {
				// Use dynamic onEscape if set, otherwise registered handler
				const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
				if (handler) {
					handler(data);
					return;
				}
			}
			// Let parent handle escape for autocomplete cancellation
			super.handleInput(data);
			return;
		}

		// Exit (Ctrl+D) - only when editor is empty
		if (this.keybindings.matches(data, "app.exit")) {
			if (this.getText().length === 0) {
				const handler = this.onCtrlD ?? this.actionHandlers.get("app.exit");
				if (handler) handler(data);
				return;
			}
			// Fall through to editor handling for delete-char-forward when not empty
		}

		// MIXCODE: Tab cycles agent tabs, but autocomplete keeps Tab while its popup is open.
		if (
			this.isShowingAutocomplete() &&
			(this.keybindings.matches(data, "app.tab.next") || this.keybindings.matches(data, "app.tab.previous"))
		) {
			super.handleInput(data);
			return;
		}

		// Explicit history bindings take precedence over app actions while the editor is focused.
		// This lets users bind Ctrl+P even though it cycles models by default.
		if (
			!this.shouldBlockEditorInput?.() &&
			(this.keybindings.matches(data, "tui.editor.historyPrevious") ||
				this.keybindings.matches(data, "tui.editor.historyNext"))
		) {
			super.handleInput(data);
			return;
		}

		// Check all other app actions. A handler that returns false declines the
		// key, so the editor below still sees it.
		for (const [action, handler] of this.actionHandlers) {
			if (action !== "app.interrupt" && action !== "app.exit" && this.keybindings.matches(data, action)) {
				// MIXCODE: A file or argument completion fills the draft. A slash command name can be queued.
				if (action === "app.message.followUp" && this.confirmAutocomplete() === "applied") return;
				if (handler(data) === false) continue;
				return;
			}
		}

		if (this.shouldBlockEditorInput?.()) return;

		// Pass to parent for editor handling
		super.handleInput(data);
	}
}
