import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings, stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { WorkdirPickerComponent } from "../../src/modes/interactive/components/mixcode/workdir-picker/workdir-picker.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

function plain(lines: string[]): string {
	return lines.map((line) => stripTerminalSequences(line)).join("\n");
}

describe("WorkdirPickerComponent", () => {
	const tempDirs: string[] = [];

	function makeTree(): string {
		const root = mkdtempSync(join(tmpdir(), "pi-workdir-picker-"));
		tempDirs.push(root);
		mkdirSync(join(root, "apps"));
		mkdirSync(join(root, "packages", "coding-agent"), { recursive: true });
		mkdirSync(join(root, "packages", "common-utils"), { recursive: true });
		mkdirSync(join(root, "packages", "tui"), { recursive: true });
		mkdirSync(join(root, ".secret"));
		return root;
	}

	beforeAll(() => {
		initTheme("dark");
		setKeybindings(KeybindingsManager.create());
	});

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("filters directories with Kitty CSI-u and modifyOtherKeys shifted characters and ignores C1 controls", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-workdir-picker-"));
		tempDirs.push(root);
		mkdirSync(join(root, "Alpha-One"));
		mkdirSync(join(root, "gamma"));

		const picker = new WorkdirPickerComponent({
			startDir: root,
			terminalRows: () => 30,
			onChoose: () => {},
			onCancel: () => {},
		});

		picker.handleInput("\x1b[65;2u"); // Kitty CSI-u Shift+A -> "A"
		picker.handleInput("\x1b[27;2;76~"); // modifyOtherKeys Shift+L -> "L"
		picker.handleInput("\u0085"); // C1 control must be ignored
		let rendered = plain(picker.render(80));
		expect(rendered).toContain("AL");
		expect(rendered).toContain("Alpha-One/");
		expect(rendered).not.toContain("gamma/");

		picker.handleInput("\x1b[127;2u"); // Kitty Shift+Backspace
		picker.handleInput("\x1b[27;2;127~"); // modifyOtherKeys Shift+Backspace
		rendered = plain(picker.render(80));
		expect(rendered).toContain("Alpha-One/");
		expect(rendered).toContain("gamma/");
	});

	it("applies the highlighted row on Enter: row 0 is current dir, down+Enter picks the subdirectory", () => {
		const root = makeTree();
		const chosen: string[] = [];
		const picker = new WorkdirPickerComponent({
			startDir: root,
			terminalRows: () => 30,
			onChoose: (dir) => chosen.push(dir),
			onCancel: () => {},
		});

		const initial = plain(picker.render(80));
		expect(initial).toContain(".  (Use current directory)");
		expect(initial).not.toContain("\u{1F4C1}");
		expect(initial).not.toContain("\u{1F4C4}");
		expect(initial).not.toContain("  directory");

		picker.handleInput("\r");
		expect(chosen).toEqual([root]);

		picker.handleInput("\x1b[B"); // down -> apps/
		picker.handleInput("\r");
		expect(chosen).toEqual([root, join(root, "apps")]);
	});

	it("navigates with right/tab to enter and left/backspace (when empty) to go up", () => {
		const root = makeTree();
		const chosen: string[] = [];
		const picker = new WorkdirPickerComponent({
			startDir: root,
			terminalRows: () => 30,
			onChoose: (dir) => chosen.push(dir),
			onCancel: () => {},
		});

		picker.handleInput("\x1b[B"); // apps/
		picker.handleInput("\x1b[B"); // packages/
		picker.handleInput("\x1b[C"); // right enters packages/
		expect(plain(picker.render(80))).toContain("coding-agent/");

		picker.handleInput("\x1b[D"); // left goes back to root, highlighting packages/
		picker.handleInput("\r");
		expect(chosen).toEqual([join(root, "packages")]);

		picker.handleInput("\t"); // tab enters packages/
		expect(plain(picker.render(80))).toContain("tui/");
		picker.handleInput("\x7f"); // backspace when empty goes up to root, highlighting packages/
		picker.handleInput("\r");
		expect(chosen).toEqual([join(root, "packages"), join(root, "packages")]);
	});

	it("keeps left/right arrows for cursor editing when the input is non-empty", () => {
		const root = makeTree();
		const chosen: string[] = [];
		const picker = new WorkdirPickerComponent({
			startDir: root,
			terminalRows: () => 30,
			onChoose: (dir) => chosen.push(dir),
			onCancel: () => {},
		});

		for (const ch of "aps") picker.handleInput(ch);
		picker.handleInput("\x1b[D"); // move cursor before 's'
		picker.handleInput("p"); // -> "apps"
		expect(plain(picker.render(80))).toContain("apps/");
		picker.handleInput("\r");
		expect(chosen).toEqual([join(root, "apps")]);
	});

	it("supports fuzzy filtering, dot-prefix hidden reveal, direct-path completion, and invalid-path guard", () => {
		const root = makeTree();
		const chosen: string[] = [];
		const picker = new WorkdirPickerComponent({
			startDir: root,
			terminalRows: () => 30,
			onChoose: (dir) => chosen.push(dir),
			onCancel: () => {},
		});

		// Typing a leading dot reveals dot-directories without toggling ctrl+h.
		for (const ch of ".sec") picker.handleInput(ch);
		expect(plain(picker.render(80))).toContain(".secret/");
		picker.handleInput("\x15"); // ctrl+u clears input

		// Direct path with shared prefix completion via Tab.
		for (const ch of "packages/c") picker.handleInput(ch);
		let rendered = plain(picker.render(80));
		expect(rendered).toContain("coding-agent/");
		expect(rendered).toContain("common-utils/");
		expect(rendered).toContain("[2 match]");

		picker.handleInput("\t"); // completes shared prefix "packages/co"
		expect(plain(picker.render(80))).toContain("packages/co");

		picker.handleInput("d"); // "packages/cod" -> unique match
		picker.handleInput("\t"); // completes to "packages/coding-agent/"
		rendered = plain(picker.render(80));
		expect(rendered).toContain("packages/coding-agent/");
		expect(rendered).toContain("[ok]");
		picker.handleInput("\r");
		expect(chosen).toEqual([join(root, "packages", "coding-agent")]);

		// Missing direct path shows [not found] and Enter stays in the picker.
		picker.handleInput("\x15");
		for (const ch of "/definitely/missing/workdir") picker.handleInput(ch);
		rendered = plain(picker.render(80));
		expect(rendered).toContain("[not found]");
		picker.handleInput("\r");
		expect(chosen).toEqual([join(root, "packages", "coding-agent")]);
	});

	it("handles pointer hover, wheel scrolling, and clicking a row to choose", () => {
		const root = makeTree();
		const onChoose = vi.fn();
		const picker = new WorkdirPickerComponent({
			startDir: root,
			terminalRows: () => 30,
			onChoose,
			onCancel: () => {},
		});

		const lines = picker.render(80);
		const packagesRow = lines.findIndex((line) => stripTerminalSequences(line).includes("packages/"));
		expect(packagesRow).toBeGreaterThan(0);

		const mouse = (
			type: TuiMouseEvent["type"],
			button: TuiMouseEvent["button"],
			y: number,
			wheelDelta?: number,
		): TuiMouseEvent => ({
			type,
			button,
			x: 5,
			y,
			screenX: 5,
			screenY: y,
			width: 80,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
			...(wheelDelta === undefined ? {} : { wheelDelta }),
		});

		// Hover highlights without choosing.
		const hoverResult = picker.handleMouse(mouse("move", "none", packagesRow));
		expect(hoverResult).toEqual({ handled: true, render: true });
		expect(onChoose).not.toHaveBeenCalled();

		// Wheel moves selection down by one row.
		const wheelResult = picker.handleMouse(mouse("wheel", "none", packagesRow, 1));
		expect(wheelResult).toEqual({ handled: true, render: true });

		// Press + click chooses the clicked directory.
		expect(picker.handleMouse(mouse("press", "left", packagesRow))).toEqual({ handled: true });
		expect(picker.handleMouse(mouse("click", "left", packagesRow))).toEqual({ handled: true });
		expect(onChoose).toHaveBeenCalledWith(join(root, "packages"));
	});
});
