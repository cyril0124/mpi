import type { ScrollView, TuiAltScreen } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "../../../../core/keybindings.ts";
import type { ToastType } from "../../../../core/mixcode/toast/toast.ts";
import { userMessagePreviewLabel } from "../../../../core/mixcode/vim/user-message-preview.ts";
import {
	enterVimMode,
	handleVimKey,
	resetVimTabState,
	type VimKeyHost,
	type VimTabState,
} from "../../../../core/mixcode/vim/vim-mode.ts";
import type { WindowedTranscript } from "../../components/mixcode/windowed-chat/windowed-transcript.ts";
import { isUserMessageBlock } from "../interactive-helpers.ts";
import type { InteractiveModeTspHost } from "../tsp/index.ts";

export interface VimModeHost {
	readonly keybindings: KeybindingsManager;
	readonly tspHost: InteractiveModeTspHost | undefined;
	readonly transcriptScrollView: ScrollView | undefined;
	readonly windowedTranscript: WindowedTranscript;
	readonly viewportTui: () => TuiAltScreen | undefined;
	readonly vimTabState: () => VimTabState;
	readonly showUserMessagePreview: (labels: readonly string[], selectedIndex: number) => void;
	readonly notifyToast: (type: ToastType, message: string) => void;
}

export function createMixcodeVimHost(host: VimModeHost): VimKeyHost {
	const tspController = host.tspHost?.createVimController(
		() => host.vimTabState(),
		(labels, selectedIndex) => host.showUserMessagePreview(labels, selectedIndex),
	);
	if (tspController) {
		return {
			keybindings: host.keybindings,
			controller: tspController,
			notify: (message, type = "info") => host.notifyToast(type, message),
		};
	}
	return {
		keybindings: host.keybindings,
		controller: {
			available: () => host.viewportTui() !== undefined,
			// Scrolling goes through the alternate screen's own viewport API; only the
			// direction is inverted, because the modal surface counts towards older
			// output while a scroll view counts towards newer rows.
			scrollLines: (lines) => host.viewportTui()?.scrollBy(-lines),
			scrollToOldest: () => host.viewportTui()?.scrollToTop(),
			scrollToNewest: () => host.viewportTui()?.scrollToBottom(),
			jumpUserMessage: (direction) => {
				const view = host.transcriptScrollView;
				if (!view) return false;
				const blocks = host.windowedTranscript.matchingBlocks(isUserMessageBlock);
				if (blocks.length === 0) return false;
				const labels = blocks.map((block) => userMessagePreviewLabel(block.block.getText()));
				const state = host.vimTabState();
				// No cursor yet means the viewport sits past the newest message, which is where
				// a jump starts and where `right` runs out of messages.
				const current = state.userMessageIndex ?? blocks.length;
				const target =
					direction === 1
						? Math.min(current + 1, blocks.length)
						: Math.max(0, Math.min(current, blocks.length) - 1);
				state.userMessageIndex = target;
				// The panel follows the cursor, whether the viewport moved or ran into an end.
				host.showUserMessagePreview(labels, target);
				// Running into an end leaves the cursor where it was; the caller then paints the
				// newest output, which is where that end already is.
				const row = target === current ? undefined : blocks[target]?.row;
				if (row === undefined) return false;
				view.syncContentHeight(host.windowedTranscript.currentLineCount());
				view.scrollTo(row);
				return true;
			},
		},
		notify: (message, type = "info") => host.notifyToast(type, message),
	};
}

export function enterActiveTabVimMode(host: {
	readonly homeActive: boolean;
	readonly notifyToast: (type: ToastType, message: string) => void;
	readonly vimTabState: () => VimTabState;
	readonly createVimHost: () => VimKeyHost;
	readonly refreshVimChrome: () => void;
}): void {
	if (host.homeActive) {
		host.notifyToast("warning", "Vim mode is not available on MixCode Home");
		return;
	}
	const state = host.vimTabState();
	if (enterVimMode(state, host.createVimHost())) host.refreshVimChrome();
}

export function handleVimKeyInput(
	host: {
		readonly vimTabState: () => VimTabState;
		readonly createVimHost: () => VimKeyHost;
		readonly afterVimExit: () => void;
	},
	data: string,
): boolean {
	const state = host.vimTabState();
	if (!state.active) return false;
	const handled = handleVimKey(state, data, host.createVimHost());
	if (!state.active) host.afterVimExit();
	return handled;
}

export function leaveVimMode(host: {
	readonly vimTabState: () => VimTabState;
	readonly afterVimExit: () => void;
}): void {
	const state = host.vimTabState();
	if (!state.active) return;
	resetVimTabState(state);
	host.afterVimExit();
}
