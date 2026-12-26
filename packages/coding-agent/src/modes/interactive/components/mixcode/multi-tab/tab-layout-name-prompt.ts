/**
 * Floating overlay prompts for saving a tab layout:
 * - `TabLayoutNamePromptComponent`: filename input modal for `/save-tabs`
 * - `SaveLayoutBeforeCloseComponent`: 3-way choice modal for `/close-all-sessions`
 */
import { type Component, type Focusable, getKeybindings, Input, truncateToWidth } from "@earendil-works/pi-tui";
import { CONFIG_DIR_NAME } from "../../../../../config.ts";
import {
	TAB_LAYOUT_FILE_EXTENSION,
	validateLayoutFileName,
} from "../../../../../core/mixcode/multi-tab/tab-layout-file.ts";
import { theme } from "../../../theme/theme.ts";
import { keyHint, rawKeyHint } from "../../keybinding-hints.ts";
import { padLine } from "../layout-text.ts";
import { paintBackground, panel, panelContentWidth } from "../panel.ts";

export interface TabLayoutNamePromptOptions {
	/** Default directory label shown in the prompt, e.g. `.pi`. */
	directoryLabel?: string;
	/** Optional initial input text. */
	initialValue?: string;
	/** Called with the validated filename (including `.tabs.json`) when submitted. */
	onSubmit: (fileName: string) => void;
	onCancel: () => void;
}

/** Centered modal input for naming a tab layout file under `.pi/`. */
export class TabLayoutNamePromptComponent implements Component, Focusable {
	private readonly directoryLabel: string;
	private readonly onSubmit: (fileName: string) => void;
	private readonly onCancel: () => void;
	private readonly input: Input;
	private errorMessage: string | undefined;
	private _focused = false;

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(options: TabLayoutNamePromptOptions) {
		this.directoryLabel = options.directoryLabel ?? CONFIG_DIR_NAME;
		this.onSubmit = options.onSubmit;
		this.onCancel = options.onCancel;
		this.input = new Input({
			prompt: "> ",
			placeholder: `layout-name (saved as ${TAB_LAYOUT_FILE_EXTENSION})`,
			placeholderStyle: (text) => theme.fg("dim", text),
		});
		if (options.initialValue) this.input.setValue(options.initialValue);
		this.input.onSubmit = () => this.submit();
		this.input.onEscape = () => this.onCancel();
	}

	invalidate(): void {
		this.input.invalidate?.();
	}

	render(width: number): string[] {
		const contentWidth = panelContentWidth(width);
		const inputLine = this.input.render(contentWidth)[0] ?? "";
		const body: string[] = [
			theme.fg("text", `Save to ${this.directoryLabel}/<name>${TAB_LAYOUT_FILE_EXTENSION}`),
			"",
			inputLine,
		];
		if (this.errorMessage) {
			body.push(theme.fg("error", this.errorMessage));
		}
		body.push("", `${keyHint("tui.select.confirm", "save")}   ${keyHint("tui.select.cancel", "cancel")}`);
		return panel("Save Tabs Layout", body, width);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		if (kb.matches(data, "tui.select.confirm") || data === "\n") {
			this.submit();
			return;
		}
		const previous = this.input.getValue();
		this.input.handleInput(data);
		if (this.input.getValue() !== previous) {
			this.errorMessage = undefined;
		}
	}

	private submit(): void {
		const result = validateLayoutFileName(this.input.getValue());
		if (result.kind === "invalid") {
			this.errorMessage = result.error;
			return;
		}
		this.errorMessage = undefined;
		this.onSubmit(result.fileName);
	}

	/** Read-only snapshot for TSP native input modal projection. */
	getTspSnapshot(): {
		readonly directoryLabel: string;
		readonly value: string;
		readonly cursor: number;
		readonly errorMessage?: string;
	} {
		const snap = this.input.getTspInputSnapshot();
		return {
			directoryLabel: this.directoryLabel,
			value: snap.value,
			cursor: snap.cursor,
			...(this.errorMessage ? { errorMessage: this.errorMessage } : {}),
		};
	}

	handleTspEdit(from: number, to: number, text: string, cursor?: number, expectedLen?: number): void {
		const previous = this.input.getValue();
		this.input.applyTspRangeEdit(from, to, text, cursor, expectedLen);
		if (this.input.getValue() !== previous) {
			this.errorMessage = undefined;
		}
	}

	handleTspUndo(): void {
		const previous = this.input.getValue();
		this.input.applyTspUndo();
		if (this.input.getValue() !== previous) {
			this.errorMessage = undefined;
		}
	}

	handleTspSubmit(): void {
		this.submit();
	}

	handleTspCancel(): void {
		this.onCancel();
	}
}

export type SaveLayoutBeforeCloseChoice = "save" | "skip" | "cancel";

interface ChoiceOption {
	value: SaveLayoutBeforeCloseChoice;
	label: string;
}

const SAVE_BEFORE_CLOSE_OPTIONS: readonly ChoiceOption[] = [
	{ value: "save", label: `Save tabs layout to ${CONFIG_DIR_NAME}/ and close` },
	{ value: "skip", label: "Close without saving" },
	{ value: "cancel", label: "Cancel" },
];

export interface SaveLayoutBeforeCloseOptions {
	tabCount: number;
	onChoose: (choice: SaveLayoutBeforeCloseChoice) => void;
}

/** Centered modal asking whether to save the current tab layout before `/close-all-sessions`. */
export class SaveLayoutBeforeCloseComponent implements Component {
	private readonly tabCount: number;
	private readonly onChoose: (choice: SaveLayoutBeforeCloseChoice) => void;
	private selectedIndex = 0;

	constructor(options: SaveLayoutBeforeCloseOptions) {
		this.tabCount = options.tabCount;
		this.onChoose = options.onChoose;
	}

	invalidate(): void {
		// No cached state.
	}

	render(width: number): string[] {
		const contentWidth = panelContentWidth(width);
		const body: string[] = [
			theme.fg(
				"text",
				`Save the current ${this.tabCount} open tabs to a ${TAB_LAYOUT_FILE_EXTENSION} file before closing?`,
			),
			"",
			...SAVE_BEFORE_CLOSE_OPTIONS.map((option, index) => {
				const selected = index === this.selectedIndex;
				const line = truncateToWidth(`${selected ? ">" : " "} ${option.label}`, contentWidth, "");
				return selected ? paintBackground("selectedBg", padLine(line, contentWidth)) : line;
			}),
			"",
			`${keyHint("tui.select.confirm", "choose")}   ${rawKeyHint("y", "save")}   ${rawKeyHint("n", "skip")}   ${keyHint("tui.select.cancel", "cancel")}`,
		];
		return panel("Save Tabs Layout?", body, width);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) {
			this.onChoose("cancel");
			return;
		}
		if (kb.matches(data, "tui.select.up")) {
			this.selectedIndex =
				(this.selectedIndex - 1 + SAVE_BEFORE_CLOSE_OPTIONS.length) % SAVE_BEFORE_CLOSE_OPTIONS.length;
			return;
		}
		if (kb.matches(data, "tui.select.down")) {
			this.selectedIndex = (this.selectedIndex + 1) % SAVE_BEFORE_CLOSE_OPTIONS.length;
			return;
		}
		if (kb.matches(data, "tui.select.confirm") || data === "\n") {
			this.onChoose(SAVE_BEFORE_CLOSE_OPTIONS[this.selectedIndex]!.value);
			return;
		}
		const lower = data.toLowerCase();
		if (lower === "y") {
			this.onChoose("save");
		} else if (lower === "n") {
			this.onChoose("skip");
		}
	}

	/** Read-only snapshot for TSP native save-before-close modal projection. */
	getTspSnapshot(): {
		readonly tabCount: number;
		readonly options: readonly { readonly value: SaveLayoutBeforeCloseChoice; readonly label: string }[];
		readonly selectedIndex: number;
	} {
		return {
			tabCount: this.tabCount,
			options: SAVE_BEFORE_CLOSE_OPTIONS,
			selectedIndex: this.selectedIndex,
		};
	}

	handleTspSelect(index: number): void {
		if (index >= 0 && index < SAVE_BEFORE_CLOSE_OPTIONS.length) {
			this.selectedIndex = index;
		}
	}

	handleTspChoose(choice: SaveLayoutBeforeCloseChoice): void {
		this.onChoose(choice);
	}
}
