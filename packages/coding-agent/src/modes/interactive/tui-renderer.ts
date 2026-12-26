import type { Terminal, TuiSelectionOptions, WheelScrollLines } from "@earendil-works/pi-tui";
import {
	type ClipboardResult,
	isTspTerminalAdapter,
	ProcessTerminal,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
	TuiTspRenderer,
} from "@earendil-works/pi-tui";
import { copyToClipboard } from "../../utils/clipboard.ts";
import { openBrowser } from "../../utils/open-browser.ts";
import { keyDisplayText } from "./components/keybinding-hints.ts";
import { theme } from "./theme/theme.ts";

export interface InteractiveTuiOptions {
	readonly tuiMode: "regular" | "fullscreen";
	readonly showHardwareCursor: boolean;
	readonly logDirectory: string;
	readonly terminal?: Terminal;
	readonly onRightClickPaste?: () => void;
	readonly fullscreenCopyOnSelect?: boolean;
	/** Scope and style the fullscreen text selection. Ignored by the regular renderer. */
	readonly selection?: TuiSelectionOptions;
	/** Report a clipboard result instead of letting the alternate screen flash its own confirmation. */
	readonly onCopyResult?: (result: ClipboardResult) => void;
	readonly fullscreenWheelScrollLines?: WheelScrollLines;
	readonly shouldDeferPageKeys?: () => boolean;
}

/** Composition root shared by coding-agent presentations. */
export function createInteractiveTui(options: InteractiveTuiOptions & { readonly tuiMode: "fullscreen" }): TuiAltScreen;
export function createInteractiveTui(options: InteractiveTuiOptions & { readonly tuiMode: "regular" }): TuiMainScreen;
export function createInteractiveTui(options: InteractiveTuiOptions): TuiMainScreen | TuiAltScreen | TuiTspRenderer;
export function createInteractiveTui(options: InteractiveTuiOptions): TuiMainScreen | TuiAltScreen | TuiTspRenderer {
	const terminal = options.terminal ?? new ProcessTerminal();
	if (isTspTerminalAdapter(terminal)) {
		return new TuiTspRenderer(terminal, options.showHardwareCursor, options.logDirectory, {
			title: "mpi",
			chat: true,
			font: "sans",
		});
	}
	if (options.tuiMode === "fullscreen") {
		const styleSearchMatch = (text: string) => theme.bg("searchMatchBg", theme.fg("searchMatchText", text));
		return new TuiAltScreen(terminal, options.showHardwareCursor, options.logDirectory, {
			searchMatchStyle: (text) => theme.underline(styleSearchMatch(text)),
			searchCurrentMatchStyle: (text) => theme.bold(theme.inverse(styleSearchMatch(text))),
			searchNavigationButtonStyle: (text, hovered) => (hovered ? theme.underline(text) : text),
			scrollToEndIndicator: (hovered) => {
				const shortcut = keyDisplayText("tui.altScreen.bottom");
				const label = ` ↓ Jump to latest message${shortcut ? ` · ${shortcut}` : ""} `;
				const text = theme.bg("selectedBg", theme.fg("text", label));
				// Underline marks the pointer over the label, like the search buttons.
				return hovered ? theme.underline(text) : text;
			},
			openUrl: openBrowser,
			onRightClickPaste: options.onRightClickPaste,
			copyOnSelect: options.fullscreenCopyOnSelect,
			wheelScrollLines: options.fullscreenWheelScrollLines ?? "auto",
			copySelection: async (text) => {
				try {
					await copyToClipboard(text);
					return true;
				} catch (error) {
					return error instanceof Error ? error.message : String(error);
				}
			},
			onCopyResult: options.onCopyResult,
			selection: options.selection,
			shouldDeferPageKeys: options.shouldDeferPageKeys,
		});
	}
	return new TuiMainScreen(terminal, options.showHardwareCursor, options.logDirectory);
}

/** Stable reference for components while InteractiveMode replaces the active renderer. */
export function createInteractiveTuiReference(getTui: () => TUI): TUI {
	return new Proxy({} as TUI, {
		get: (_target, property) => {
			const tui = getTui();
			const value = Reflect.get(tui, property, tui);
			if (typeof value !== "function") return value;
			let methodTui = tui;
			let method = value;
			return (...args: unknown[]) => {
				const currentTui = getTui();
				if (currentTui !== methodTui) {
					const currentMethod = Reflect.get(currentTui, property, currentTui);
					if (typeof currentMethod !== "function") {
						throw new TypeError(`TUI property ${String(property)} is not callable`);
					}
					methodTui = currentTui;
					method = currentMethod;
				}
				return Reflect.apply(method, methodTui, args);
			};
		},
		set: (_target, property, value) => {
			const tui = getTui();
			return Reflect.set(tui, property, value, tui);
		},
		has: (_target, property) => Reflect.has(getTui(), property),
		getPrototypeOf: () => Reflect.getPrototypeOf(getTui()),
	});
}
