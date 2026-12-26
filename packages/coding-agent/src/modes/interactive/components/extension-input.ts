/**
 * Simple text input component for extensions.
 */

import { Container, type Focusable, getKeybindings, Input, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint } from "./keybinding-hints.ts";

export interface ExtensionInputOptions {
	tui?: TUI;
	timeout?: number;
	initialValue?: string;
	description?: string;
}

export class ExtensionInputComponent extends Container implements Focusable {
	private input: Input;
	private onSubmitCallback: (value: string) => void;
	private onCancelCallback: () => void;
	private titleText: Text;
	private baseTitle: string;
	private readonly placeholder: string | undefined;
	private readonly description: string | undefined;
	private remainingSeconds: number | undefined;
	private countdown: CountdownTimer | undefined;

	// Focusable implementation - propagate to input for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		title: string,
		_placeholder: string | undefined,
		onSubmit: (value: string) => void,
		onCancel: () => void,
		opts?: ExtensionInputOptions,
	) {
		super();

		this.onSubmitCallback = onSubmit;
		this.onCancelCallback = onCancel;
		this.baseTitle = title;
		this.placeholder = _placeholder;
		this.description = opts?.description;

		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		this.titleText = new Text(theme.fg("accent", title), 1, 0);
		this.addChild(this.titleText);
		if (opts?.description) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("text", opts.description), 1, 0));
		}
		this.addChild(new Spacer(1));

		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.remainingSeconds = Math.ceil(opts.timeout / 1000);
			this.countdown = new CountdownTimer(
				opts.timeout,
				opts.tui,
				(s) => {
					this.remainingSeconds = s;
					this.titleText.setText(theme.fg("accent", `${this.baseTitle} (${s}s)`));
				},
				() => this.onCancelCallback(),
			);
		}

		this.input = new Input();
		if (opts?.initialValue) this.input.setValue(opts.initialValue);
		this.addChild(this.input);
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(`${keyHint("tui.select.confirm", "submit")}  ${keyHint("tui.select.cancel", "cancel")}`, 1, 0),
		);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			this.onSubmitCallback(this.input.getValue());
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		} else {
			this.input.handleInput(keyData);
		}
	}

	/** Read-only TSP snapshot of input title, value, cursor, placeholder, and countdown. */
	getTspSnapshot(): {
		readonly title: string;
		readonly description?: string;
		readonly placeholder?: string;
		readonly value: string;
		readonly cursor: number;
		readonly remainingSeconds?: number;
	} {
		const snap = this.input.getTspInputSnapshot();
		return {
			title: this.baseTitle,
			description: this.description,
			placeholder: this.placeholder || snap.placeholder || undefined,
			value: snap.value,
			cursor: snap.cursor,
			remainingSeconds: this.remainingSeconds,
		};
	}

	/** Apply a Tern native range edit to the inner single-line input. */
	handleTspEdit(from: number, to: number, text: string, cursor?: number, expectedLen?: number): boolean {
		return this.input.applyTspRangeEdit(from, to, text, cursor, expectedLen);
	}

	/** Apply a Tern native undo to the inner single-line input. */
	handleTspUndo(): void {
		this.input.applyTspUndo();
	}

	/** Submit current input text from a TSP Submit button. */
	handleTspSubmit(): void {
		this.onSubmitCallback(this.input.getValue());
	}

	/** Cancel input from a TSP Cancel/Close button or outside click. */
	handleTspCancel(): void {
		this.onCancelCallback();
	}

	dispose(): void {
		this.countdown?.dispose();
	}
}
