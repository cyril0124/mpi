import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { WorkdirPickerComponent } from "../../src/modes/interactive/components/mixcode/workdir-picker/workdir-picker.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

function plain(lines: string[]): string {
	return lines.map((line) => stripTerminalSequences(line)).join("\n");
}

describe("WorkdirPickerComponent", () => {
	const tempDirs: string[] = [];

	beforeAll(() => {
		initTheme("dark");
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
		expect(rendered).toContain("Alpha-One");
		expect(rendered).not.toContain("gamma");

		picker.handleInput("\x1b[127;2u"); // Kitty Shift+Backspace
		picker.handleInput("\x1b[27;2;127~"); // modifyOtherKeys Shift+Backspace
		rendered = plain(picker.render(80));
		expect(rendered).toContain("Alpha-One");
		expect(rendered).toContain("gamma");
	});
});
