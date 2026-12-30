/**
 * Modal navigation for the fullscreen transcript viewport.
 *
 * Vim mode owns keyboard input while it is active: it scrolls the transcript,
 * jumps between prompts, and leaves on an explicit exit key. State is per tab
 * (see `AgentTab.vim`); the controller is supplied by `InteractiveMode`, which
 * owns the transcript scroll view.
 */
import type { AppKeybinding, KeybindingsManager } from "../../keybindings.ts";
import type { ToastType } from "../toast/toast.ts";

/** How long an empty-queue `ctrl+u` keeps the vim-entry confirmation open. */
export const VIM_ENTER_ARM_WINDOW_MS = 1_000;
/** Rows moved by one `j` / `k` press. */
export const VIM_LINE_SCROLL_ROWS = 3;
/**
 * Rows moved by one `ctrl+u` / `ctrl+d` press. Fixed, so one press moves the
 * same distance on any terminal height.
 */
export const VIM_PAGE_SCROLL_ROWS = 10;

export interface VimTabState {
	/** True while the modal transcript surface owns input. */
	active: boolean;
	/** `g` was pressed once; a second `g` jumps to the oldest row. */
	topArmed: boolean;
	/** `Date.now()` when an empty-queue `ctrl+u` armed entry. */
	enterArmedAt: number | undefined;
	/**
	 * Index of the user message the viewport last jumped to. `undefined` is the
	 * position past the newest message, where a jump starts and where `right`
	 * lands once it runs out of messages.
	 */
	userMessageIndex?: number;
}

/** Fresh per-tab vim state: inactive, with nothing armed. */
export function createVimTabState(): VimTabState {
	return { active: false, topArmed: false, enterArmedAt: undefined };
}

/** Clear every modal flag, including the armed jump, the entry timer and the message cursor. */
export function resetVimTabState(state: VimTabState): void {
	state.active = false;
	state.topArmed = false;
	state.enterArmedAt = undefined;
	state.userMessageIndex = undefined;
}

/** Transcript navigation the modal surface drives. Positive values move towards older output. */
export interface VimTranscriptController {
	/** True when an in-app transcript viewport exists (fullscreen mode). */
	available(): boolean;
	scrollLines(lines: number): void;
	scrollToOldest(): void;
	scrollToNewest(): void;
	/** False when no further user message exists in that direction. */
	jumpUserMessage(direction: -1 | 1): boolean;
	toggleUserMessage?(): void;
}

/**
 * What the modal surface needs from its host. Both members repaint on their own:
 * the controller owns the viewport's rendering, and `notify` shows transient
 * feedback.
 */
export interface VimKeyHost {
	keybindings: KeybindingsManager;
	controller: VimTranscriptController;
	/** Transient feedback; `type` picks the notice's kind and defaults to information. */
	notify(message: string, type?: ToastType): void;
}

/**
 * Vim mode owns every key while active. These actions keep working, because a
 * modal surface that swallowed tab switching, tool expansion, the tab switcher
 * or quitting would be a trap.
 */
const VIM_PASSTHROUGH_ACTIONS = [
	"app.tab.next",
	"app.tab.previous",
	"app.tab.jump",
	"app.tools.expand",
	"app.thinking.toggle",
	"app.quit",
] as const;

/**
 * First key bound to `action`, for the notices that name the key to press next.
 * These are one-off hints, so the raw key id is enough.
 */
function primaryKey(host: VimKeyHost, action: AppKeybinding): string {
	return host.keybindings.getKeys(action)[0] ?? action;
}

/**
 * Handle one chunk of input while vim mode is active.
 *
 * Returns true when the key was consumed. A false return must be routed to the
 * normal handler for that action (tab switching, the tab switcher, tool expand,
 * thinking toggle, quit).
 */
export function handleVimKey(state: VimTabState, data: string, host: VimKeyHost): boolean {
	if (!state.active) return false;
	const keys = host.keybindings;
	for (const action of VIM_PASSTHROUGH_ACTIONS) {
		if (keys.matches(data, action)) {
			state.topArmed = false;
			return false;
		}
	}

	if (keys.matches(data, "app.vim.exit")) {
		exitVimMode(state);
		return true;
	}

	if (keys.matches(data, "app.vim.top")) {
		state.topArmed = false;
		host.controller.scrollToOldest();
		return true;
	}

	// `g` arms the two-key top jump; the second `g` performs it.
	if (keys.matches(data, "app.vim.topPrefix")) {
		if (state.topArmed) {
			state.topArmed = false;
			host.controller.scrollToOldest();
			return true;
		}
		state.topArmed = true;
		host.notify(`Press ${primaryKey(host, "app.vim.topPrefix")} again to jump to the oldest message`);
		return true;
	}

	state.topArmed = false;

	if (keys.matches(data, "app.vim.lineUp")) {
		host.controller.scrollLines(VIM_LINE_SCROLL_ROWS);
		return true;
	}
	if (keys.matches(data, "app.vim.lineDown")) {
		host.controller.scrollLines(-VIM_LINE_SCROLL_ROWS);
		return true;
	}
	if (keys.matches(data, "app.vim.pageUp")) {
		host.controller.scrollLines(VIM_PAGE_SCROLL_ROWS);
		return true;
	}
	if (keys.matches(data, "app.vim.pageDown")) {
		host.controller.scrollLines(-VIM_PAGE_SCROLL_ROWS);
		return true;
	}
	if (keys.matches(data, "app.vim.bottom")) {
		host.controller.scrollToNewest();
		return true;
	}
	if (keys.matches(data, "app.vim.nextUserMessage")) {
		handleUserMessageJump(state, host, 1);
		return true;
	}
	if (keys.matches(data, "app.vim.previousUserMessage")) {
		handleUserMessageJump(state, host, -1);
		return true;
	}
	if (host.controller.toggleUserMessage && keys.matches(data, "tui.select.confirm")) {
		host.controller.toggleUserMessage();
	}

	// Modal surface: swallow anything unbound so it cannot reach the editor.
	return true;
}

/** Jump one user message, or report why the view could not move. */
function handleUserMessageJump(state: VimTabState, host: VimKeyHost, direction: -1 | 1): void {
	state.topArmed = false;
	if (host.controller.jumpUserMessage(direction)) {
		host.notify(direction === 1 ? "Next user message" : "Previous user message");
		return;
	}
	if (direction === 1) {
		// Jumping past the last user message selects the newest output.
		host.controller.scrollToNewest();
		host.notify("Newest output");
		return;
	}
	host.notify("No older user message");
}

/**
 * Enter the modal surface. Reports the fullscreen requirement instead when the host
 * has no transcript viewport, and returns whether the surface is now active.
 */
export function enterVimMode(state: VimTabState, host: VimKeyHost): boolean {
	state.enterArmedAt = undefined;
	state.topArmed = false;
	if (state.active) return true;
	if (!host.controller.available()) {
		host.notify("Vim mode needs the fullscreen transcript (run /settings and enable fullscreen)", "warning");
		return false;
	}
	state.active = true;
	return true;
}

/** Leave vim mode, clearing the armed jump and the entry timer with it. */
export function exitVimMode(state: VimTabState): void {
	resetVimTabState(state);
}

/** Outcome of one key while the empty-queue vim entry can be armed. */
export interface VimEnterArmResult {
	/** The key armed the window and is waiting for a confirmation key. */
	armed: boolean;
	/** The key entered vim mode. */
	entered: boolean;
	/** The key belonged to the arm or its confirmation and must not reach the editor. */
	consumed: boolean;
}

/**
 * Empty-queue `ctrl+u` arms vim entry; `u` or another `ctrl+u` inside the window
 * enters it. A draft in the composer does not affect the arm. `canEnter` describes
 * the surface, so a window armed on one page is not confirmed on a page that
 * cannot hold vim.
 */
export function handleVimEnterArmKey(
	state: VimTabState,
	data: string,
	host: VimKeyHost,
	canEnter: boolean,
	now: number,
): VimEnterArmResult {
	if (state.active) return { armed: false, entered: false, consumed: false };
	const armedAt = state.enterArmedAt;
	if (armedAt !== undefined) {
		state.enterArmedAt = undefined;
		const confirmKey =
			host.keybindings.matches(data, "app.vim.enterConfirm") || host.keybindings.matches(data, "app.vim.enter");
		if (confirmKey && canEnter && now - armedAt <= VIM_ENTER_ARM_WINDOW_MS) {
			return { armed: false, entered: enterVimMode(state, host), consumed: true };
		}
	}
	if (!canEnter || !host.keybindings.matches(data, "app.vim.enter")) {
		return { armed: false, entered: false, consumed: false };
	}
	state.enterArmedAt = now;
	host.notify(`Again: ${primaryKey(host, "app.vim.enterConfirm")} or ${primaryKey(host, "app.vim.enter")} → vim`);
	return { armed: true, entered: false, consumed: true };
}

/**
 * A tab activation moves the modal surface to the tab being focused, so at most one
 * tab is modal.
 */
export function transferVimMode(from: VimTabState, to: VimTabState): void {
	if (from === to || !from.active) return;
	to.active = true;
	to.topArmed = false;
	to.enterArmedAt = undefined;
	to.userMessageIndex = undefined;
	resetVimTabState(from);
}
