/**
 * Multi-line editor component for extensions.
 * Supports the app.editor.external keybinding for an external editor.
 */

import {
	Container,
	Editor,
	type EditorOptions,
	type Focusable,
	getKeybindings,
	isTspRenderer,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "../../../core/keybindings.ts";
import { editInExternalEditor, stopForExternalEditor } from "../external-editor.ts";
import { getEditorTheme, theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint } from "./keybinding-hints.ts";

export interface ExtensionEditorOptions extends EditorOptions {
	description?: string;
}

export class ExtensionEditorComponent extends Container implements Focusable {
	private editor: Editor;
	private onSubmitCallback: (value: string) => void;
	private onCancelCallback: () => void;
	private tui: TUI;
	private keybindings: KeybindingsManager;
	private externalEditorCommand: string;
	private readonly title: string;
	private readonly description: string | undefined;
	private externalEditorMessage = "";
	/** Shows external editor failures; renders nothing while empty. */
	private externalEditorStatus = new Text("", 1, 0);

	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.editor.focused = value;
	}

	constructor(
		tui: TUI,
		keybindings: KeybindingsManager,
		title: string,
		prefill: string | undefined,
		onSubmit: (value: string) => void,
		onCancel: () => void,
		options?: ExtensionEditorOptions,
		externalEditorCommand?: string,
	) {
		super();

		this.tui = tui;
		this.keybindings = keybindings;
		this.externalEditorCommand =
			externalEditorCommand ||
			process.env.VISUAL ||
			process.env.EDITOR ||
			(process.platform === "win32" ? "notepad" : "nano");
		this.onSubmitCallback = onSubmit;
		this.onCancelCallback = onCancel;
		const { description, ...editorOptions } = options ?? {};
		this.title = title;
		this.description = description;

		// Add top border
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Add title and optional description
		this.addChild(new Text(theme.fg("accent", title), 1, 0));
		if (description) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("text", description), 1, 0));
		}
		this.addChild(new Spacer(1));

		// Create editor
		this.editor = new Editor(tui, getEditorTheme(), editorOptions);
		if (prefill) {
			this.editor.setText(prefill);
		}
		// Wire up Enter to submit (Shift+Enter for newlines, like the main editor)
		this.editor.onSubmit = (text: string) => {
			this.onSubmitCallback(text);
		};
		this.addChild(this.editor);
		this.addChild(this.externalEditorStatus);

		this.addChild(new Spacer(1));

		// Add hint
		const hint =
			keyHint("tui.input.submit", "submit") +
			"  " +
			keyHint("tui.input.newLine", "newline") +
			"  " +
			keyHint("tui.select.cancel", "cancel") +
			`  ${keyHint("app.editor.external", "external editor")}`;
		this.addChild(new Text(hint, 1, 0));

		this.addChild(new Spacer(1));

		// Add bottom border
		this.addChild(new DynamicBorder());
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		// Escape or Ctrl+C to cancel
		if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
			return;
		}

		// External editor (app keybinding)
		if (this.keybindings.matches(keyData, "app.editor.external")) {
			void this.handleOpenExternalEditor();
			return;
		}

		// Forward to editor
		this.editor.handleInput(keyData);
	}

	private async handleOpenExternalEditor(): Promise<void> {
		const content = this.editor.getText();
		const tspRenderer = isTspRenderer(this.tui) ? this.tui : undefined;
		// MIXCODE: If another surface already suspended TSP, only that owner may resume it.
		const didSuspendTsp = tspRenderer !== undefined && !tspRenderer.isSuspended();
		if (didSuspendTsp) await tspRenderer.suspendSurfaceAndDrain();
		try {
			if (!tspRenderer) stopForExternalEditor(this.tui);
			const result = await editInExternalEditor({
				command: this.externalEditorCommand,
				content,
			});
			const message = result.status === "failed" ? result.message : "";
			this.externalEditorMessage = message;
			this.externalEditorStatus.setText(message ? theme.fg("warning", message) : "");
			if (result.status === "complete") {
				this.editor.setText(result.content);
			}
		} finally {
			if (didSuspendTsp) tspRenderer.resumeSurface();
			else if (!tspRenderer) this.tui.start();
			this.tui.requestRender(true);
		}
	}

	/** Read-only TSP snapshot of multi-line editor dialog state. */
	getTspSnapshot(): {
		readonly title: string;
		readonly description?: string;
		readonly text: string;
		readonly cursor: number;
		readonly externalEditorError?: string;
	} {
		return {
			title: this.title,
			description: this.description,
			text: this.editor.getText(),
			cursor: this.editor.getTspCursorOffset(),
			...(this.externalEditorMessage ? { externalEditorError: this.externalEditorMessage } : {}),
		};
	}

	/** Apply a Tern native range edit to the inner multi-line editor. */
	handleTspEdit(from: number, to: number, text: string, cursor?: number, expectedLen?: number): boolean {
		return this.editor.applyTspRangeEdit(from, to, text, cursor, expectedLen);
	}

	/** Apply a Tern native undo to the inner multi-line editor. */
	handleTspUndo(): void {
		this.editor.applyTspUndo();
	}

	/** Submit current text from a TSP Submit button. */
	handleTspSubmit(): void {
		this.onSubmitCallback(this.editor.getText());
	}

	/** Cancel editor dialog from a TSP Cancel/Close button or outside click. */
	handleTspCancel(): void {
		this.onCancelCallback();
	}

	/** Trigger external editor from a TSP toolbar button. */
	handleTspExternalEditor(): void {
		void this.handleOpenExternalEditor();
	}
}
