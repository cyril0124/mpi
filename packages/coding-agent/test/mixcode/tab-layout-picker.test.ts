import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings, stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { writeTabLayoutFile } from "../../src/core/mixcode/multi-tab/tab-layout-file.ts";
import {
	type SaveLayoutBeforeCloseChoice,
	SaveLayoutBeforeCloseComponent,
	TabLayoutNamePromptComponent,
} from "../../src/modes/interactive/components/mixcode/multi-tab/tab-layout-name-prompt.ts";
import { TabLayoutPickerComponent } from "../../src/modes/interactive/components/mixcode/multi-tab/tab-layout-picker.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

function plain(lines: string[]): string {
	return lines.map((line) => stripTerminalSequences(line)).join("\n");
}

function writeSampleLayout(filePath: string, workdir: string, tabCount: number, savedAt: string): void {
	writeTabLayoutFile(filePath, {
		version: 1,
		savedAt,
		workdir,
		tabs: Array.from({ length: tabCount }, (_, i) => ({
			sessionId: `sess-${i + 1}`,
			workdir,
			title: `Tab-${i + 1}`,
		})),
	});
}

describe("tab layout prompts and picker", () => {
	const tempDirs: string[] = [];

	beforeAll(() => {
		initTheme("dark");
		setKeybindings(KeybindingsManager.create());
	});

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("TabLayoutNamePromptComponent validates blank/invalid input and appends .tabs.json on submit", () => {
		const submitted: string[] = [];
		let cancelled = 0;
		const prompt = new TabLayoutNamePromptComponent({
			onSubmit: (fileName) => submitted.push(fileName),
			onCancel: () => {
				cancelled++;
			},
		});

		// Submitting blank input stays open with a validation error.
		prompt.handleInput("\r");
		expect(submitted).toEqual([]);
		expect(plain(prompt.render(70))).toContain("Save to .pi/<name>.tabs.json");
		expect(plain(prompt.render(70))).toContain("File name cannot be empty.");

		// Typing a path separator is rejected.
		for (const ch of "a/b") prompt.handleInput(ch);
		prompt.handleInput("\r");
		expect(submitted).toEqual([]);
		expect(plain(prompt.render(70))).toContain("without path separators");

		// Clear and enter a valid name.
		for (let i = 0; i < 3; i++) prompt.handleInput("\x7f");
		for (const ch of "sprint-1") prompt.handleInput(ch);
		prompt.handleInput("\r");
		expect(submitted).toEqual(["sprint-1.tabs.json"]);

		// Esc cancels.
		prompt.handleInput("\x1b");
		expect(cancelled).toBe(1);
	});

	it("SaveLayoutBeforeCloseComponent supports arrows, Enter, y/n shortcuts, and Esc", () => {
		const choices: SaveLayoutBeforeCloseChoice[] = [];
		const prompt = new SaveLayoutBeforeCloseComponent({
			tabCount: 4,
			onChoose: (choice) => choices.push(choice),
		});

		expect(plain(prompt.render(72))).toContain("4 open tabs");
		prompt.handleInput("\r"); // row 0 -> save
		prompt.handleInput("\x1b[B"); // down -> skip
		prompt.handleInput("\r");
		prompt.handleInput("y");
		prompt.handleInput("n");
		prompt.handleInput("\x1b"); // cancel
		expect(choices).toEqual(["save", "skip", "save", "skip", "cancel"]);
	});

	it("TabLayoutPickerComponent lists .pi layouts, ignores unrelated JSON, filters, browses dirs, and handles mouse", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-tab-layout-picker-"));
		tempDirs.push(root);
		const piDir = join(root, ".pi");
		const archiveDir = join(piDir, "archive");
		mkdirSync(archiveDir, { recursive: true });
		writeFileSync(join(piDir, "settings.json"), JSON.stringify({ theme: "dark" }), "utf-8");
		writeSampleLayout(join(piDir, "dev.tabs.json"), root, 3, "2026-12-11T09:00:00.000Z");
		writeSampleLayout(join(piDir, "debug.tabs.json"), root, 1, "2026-12-10T09:00:00.000Z");
		writeSampleLayout(join(archiveDir, "old.tabs.json"), root, 2, "2026-12-09T09:00:00.000Z");

		const chosen: string[] = [];
		let cancelled = 0;
		const picker = new TabLayoutPickerComponent({
			startDir: piDir,
			terminalRows: () => 30,
			onChoose: (filePath) => chosen.push(filePath),
			onCancel: () => {
				cancelled++;
			},
		});

		const initial = plain(picker.render(84));
		expect(initial).toContain("Load Tabs Layout");
		expect(initial).toContain("dev.tabs.json");
		expect(initial).toContain("3 tabs · 2026-12-11");
		expect(initial).toContain("debug.tabs.json");
		expect(initial).toContain("archive/");
		expect(initial).not.toContain("settings.json");

		// Fuzzy filter narrows to debug.tabs.json and Enter chooses it.
		for (const ch of "dbg") picker.handleInput(ch);
		const filtered = plain(picker.render(84));
		expect(filtered).toContain("debug.tabs.json");
		expect(filtered).not.toContain("dev.tabs.json");
		picker.handleInput("\r");
		expect(chosen).toEqual([join(piDir, "debug.tabs.json")]);

		// Clear query, navigate into archive/ via Enter, and pick old.tabs.json by mouse click.
		picker.handleInput("\x15"); // ctrl+u clearQuery
		picker.handleInput("\x1b[B"); // debug.tabs.json
		picker.handleInput("\x1b[B"); // archive/
		picker.handleInput("\r"); // enter archive/
		const inArchive = plain(picker.render(84));
		expect(inArchive).toContain("old.tabs.json");

		// Click the first row inside the list (border=0, header=1, input=2, divider=3, row0=4).
		const clickEvent: TuiMouseEvent = {
			type: "click",
			button: "left",
			x: 10,
			y: 4,
			screenX: 10,
			screenY: 4,
			width: 84,
			height: 30,
			shift: false,
			alt: false,
			ctrl: false,
		};
		picker.handleMouse(clickEvent);
		expect(chosen).toEqual([join(piDir, "debug.tabs.json"), join(archiveDir, "old.tabs.json")]);

		// Backspace on empty input returns to parent (.pi).
		picker.handleInput("\x7f");
		expect(plain(picker.render(84))).toContain("dev.tabs.json");

		// Direct path typing validates an existing layout file and completes via Tab.
		for (const ch of `${archiveDir}/ol`) picker.handleInput(ch);
		picker.handleInput("\t");
		expect(plain(picker.render(84))).toContain("[ok]");
		picker.handleInput("\r");
		expect(chosen).toEqual([
			join(piDir, "debug.tabs.json"),
			join(archiveDir, "old.tabs.json"),
			join(archiveDir, "old.tabs.json"),
		]);

		picker.handleInput("\x1b");
		expect(cancelled).toBe(1);
	});
});
