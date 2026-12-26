/**
 * Generic selector component for extensions.
 * Displays a list of string options with keyboard navigation.
 */

import { Container, getKeybindings, Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, rawKeyHint } from "./keybinding-hints.ts";

export interface ExtensionSelectorOptions {
	tui?: TUI;
	timeout?: number;
	onToggleToolsExpanded?: () => void;
	description?: string;
	/** Lowercase keys that pick an option directly, e.g. `{ y: "Yes", n: "No" }`. */
	keyShortcuts?: Record<string, string>;
}

export class ExtensionSelectorComponent extends Container {
	private options: string[];
	private selectedIndex = 0;
	private listContainer: Container;
	private onSelectCallback: (option: string) => void;
	private onCancelCallback: () => void;
	private titleText: Text;
	private baseTitle: string;
	private description: string | undefined;
	private remainingSeconds: number | undefined;
	private countdown: CountdownTimer | undefined;
	private onToggleToolsExpanded: (() => void) | undefined;
	private keyShortcuts: Record<string, string> | undefined;

	constructor(
		title: string,
		options: string[],
		onSelect: (option: string) => void,
		onCancel: () => void,
		opts?: ExtensionSelectorOptions,
	) {
		super();

		this.options = options;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;
		this.onToggleToolsExpanded = opts?.onToggleToolsExpanded;
		this.keyShortcuts = opts?.keyShortcuts;
		this.baseTitle = title;
		this.description = opts?.description;

		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		this.titleText = new Text(theme.fg("accent", theme.bold(title)), 1, 0);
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
					this.titleText.setText(theme.fg("accent", theme.bold(`${this.baseTitle} (${s}s)`)));
				},
				() => this.onCancelCallback(),
			);
		}

		this.listContainer = new Container();
		this.addChild(this.listContainer);
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				this.shortcutHint() +
					rawKeyHint("↑↓", "navigate") +
					"  " +
					keyHint("tui.select.confirm", "select") +
					"  " +
					keyHint("tui.select.cancel", "cancel"),
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());

		this.updateList();
	}

	/** `y yes  n no  `, one entry per shortcut, trailing separator included. */
	private shortcutHint(): string {
		const entries = Object.entries(this.keyShortcuts ?? {});
		if (entries.length === 0) return "";
		const hints = entries.map(([key, option]) => rawKeyHint(key, option.toLowerCase()));
		return `${hints.join("  ")}  `;
	}

	private updateList(): void {
		this.listContainer.clear();

		const maxVisible = 10;
		// Center the window on the selection, then clamp it to the list boundaries.
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(maxVisible / 2), this.options.length - maxVisible),
		);
		const endIndex = Math.min(startIndex + maxVisible, this.options.length);

		for (let i = startIndex; i < endIndex; i++) {
			const isSelected = i === this.selectedIndex;
			const text = isSelected
				? theme.fg("accent", "→ ") + theme.fg("accent", this.options[i])
				: `  ${theme.fg("text", this.options[i])}`;
			this.listContainer.addChild(new Text(text, 1, 0));
		}

		if (startIndex > 0 || endIndex < this.options.length) {
			const scrollInfo = theme.fg("muted", `  (${this.selectedIndex + 1}/${this.options.length})`);
			this.listContainer.addChild(new Text(scrollInfo, 0, 0));
		}
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "app.tools.expand")) {
			this.onToggleToolsExpanded?.();
		} else if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
			this.selectedIndex = Math.min(this.options.length - 1, this.selectedIndex + 1);
			this.updateList();
		} else if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			const selected = this.options[this.selectedIndex];
			if (selected) this.onSelectCallback(selected);
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		} else {
			const shortcut = this.keyShortcuts?.[keyData.toLowerCase()];
			if (shortcut !== undefined) this.onSelectCallback(shortcut);
		}
	}

	/** Read-only TSP snapshot of selector title, options, selection, shortcuts, and countdown. */
	getTspSnapshot(): {
		readonly title: string;
		readonly description?: string;
		readonly options: readonly string[];
		readonly selectedIndex: number;
		readonly keyShortcuts?: Readonly<Record<string, string>>;
		readonly remainingSeconds?: number;
	} {
		return {
			title: this.baseTitle,
			description: this.description,
			options: this.options,
			selectedIndex: this.selectedIndex,
			keyShortcuts: this.keyShortcuts,
			remainingSeconds: this.remainingSeconds,
		};
	}

	/** Move selection from a TSP list select event. */
	handleTspSelect(index: number): void {
		if (!Number.isInteger(index) || index < 0 || index >= this.options.length) return;
		this.selectedIndex = index;
		this.updateList();
	}

	/** Activate an option from a TSP list activate or confirm button event. */
	handleTspActivate(index: number): void {
		if (!Number.isInteger(index) || index < 0 || index >= this.options.length) return;
		this.selectedIndex = index;
		const selected = this.options[index];
		if (selected !== undefined) this.onSelectCallback(selected);
	}

	/** Cancel selector from a TSP close/cancel button or outside click. */
	handleTspCancel(): void {
		this.onCancelCallback();
	}

	dispose(): void {
		this.countdown?.dispose();
	}
}
