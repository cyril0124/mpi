/**
 * Vim mode locks the composer to a reading surface: accent frame, swallowed typing and a
 * refused submit. The caret is part of that lock, since an insertion point says the
 * composer takes typing.
 */
import { renderFakeCursor, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { createHomeSelection } from "../../src/core/mixcode/home/home-state.ts";
import { editorCardChrome } from "../../src/modes/interactive/components/mixcode/input-dock/composer-state.ts";
import { contextBarAndPercentText } from "../../src/modes/interactive/components/mixcode/input-dock/input-meta.ts";
import {
	type EditorCardChrome,
	MixcodePromptEditor,
} from "../../src/modes/interactive/components/mixcode/input-dock/prompt-editor.ts";
import { WorkingStatusIndicator } from "../../src/modes/interactive/components/status-indicator.ts";
import { getEditorTheme, initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";

/** Terminal width every composer below is rendered at. */
const WIDTH = 80;
/** Cursor markers are resolved to reverse video by the TUI renderer. */
const EMPTY_CARET = renderFakeCursor(" ");

const VIM_HINT = "Vim: → newer · Shift+→ older · j/k scroll · q exit";
const DRAFT_HINT = "Describe your next change...";

/** A carded composer whose tab is in vim mode or not, with its hint and its card labels. */
function createComposer(vimMode: boolean): MixcodePromptEditor {
	const tui = {
		requestRender: vi.fn(),
		terminal: { rows: 20, columns: WIDTH },
	} as unknown as TUI;
	const editor = new MixcodePromptEditor(tui, getEditorTheme(), KeybindingsManager.create());
	editor.getPlaceholder = () => theme.fg("dim", vimMode ? VIM_HINT : DRAFT_HINT);
	const chrome: EditorCardChrome = { title: "Agent-01", contextText: "", vimMode };
	editor.setCardChrome(() => chrome);
	return editor;
}

/** The rendered row carrying `text`, which is the row the editor draws its caret on. */
function bodyRow(editor: MixcodePromptEditor, text: string): string {
	const row = editor.render(WIDTH).find((line) => line.includes(text));
	expect(row, `no rendered row contains ${JSON.stringify(text)}`).toBeDefined();
	return row!;
}

describe("composer caret while vim mode holds the editor", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("draws no caret on the empty composer's vim hint", () => {
		expect(bodyRow(createComposer(true), VIM_HINT)).not.toContain(EMPTY_CARET);
	});

	it("draws no caret on a draft the modal surface locked", () => {
		const composer = createComposer(true);
		composer.setText("hello draft");
		expect(bodyRow(composer, "hello draft")).not.toContain(EMPTY_CARET);
	});

	it("keeps the caret on a composer vim mode does not own", () => {
		const composer = createComposer(false);
		expect(bodyRow(composer, DRAFT_HINT)).toContain(EMPTY_CARET);

		composer.setText("hello draft");
		expect(bodyRow(composer, "hello draft")).toContain(EMPTY_CARET);
	});

	it("renders filled mode badges for vim and shell and a light marker for zen", () => {
		const vimEditor = createComposer(true);
		vimEditor.setCardChrome(() => ({ title: "Agent-01", contextText: "", vimMode: true, zenMode: true }));
		const vimTop = vimEditor.render(WIDTH)[0]!;
		expect(vimTop).toContain(theme.bg("selectedBg", theme.fg("borderAccent", theme.bold(" VIM "))));
		expect(vimTop).toContain(theme.fg("dim", "· ZEN"));

		const shellEditor = createComposer(false);
		shellEditor.setCardChrome(() => ({ title: "Agent-01", contextText: "", shellMode: true }));
		expect(shellEditor.render(WIDTH)[0]).toContain(
			theme.bg("selectedBg", theme.fg("bashMode", theme.bold(" SHELL "))),
		);
	});
});

describe("borderless compact composer", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	function createCompactComposer(
		chrome: Partial<EditorCardChrome> = {},
		options: { embedWorkingStatus?: boolean; width?: number } = {},
	): { editor: MixcodePromptEditor; tui: TUI } {
		const width = options.width ?? 48;
		const tui = {
			requestRender: vi.fn(),
			terminal: { rows: 24, columns: width },
		} as unknown as TUI;
		const editor = new MixcodePromptEditor(tui, getEditorTheme(), KeybindingsManager.create(), {
			paddingX: 0,
			embedWorkingStatus: options.embedWorkingStatus ?? true,
		});
		editor.setCardChrome(() => ({
			title: "Agent-01",
			contextText: "12k/200k",
			compactMode: true,
			compactStatusMarkers: ["done", "waiting"],
			...chrome,
		}));
		return { editor, tui };
	}

	it("renders a 1-row borderless composer with a left bar and right-aligned status when idle", () => {
		const { editor } = createCompactComposer();
		const lines = editor.render(48);

		expect(lines).toHaveLength(1);
		expect(visibleWidth(lines[0]!)).toBe(48);
		const plain = stripAnsi(lines[0]!);
		expect(plain.startsWith("▎ ")).toBe(true);
		expect(plain).not.toContain("╭");
		expect(plain).not.toContain("╰");
		expect(plain).toContain("✓ ?");
		expect(plain.endsWith("12k/200k")).toBe(true);
	});

	it("hides right-aligned status automatically when typed text approaches the right edge", () => {
		const { editor } = createCompactComposer();
		const longDraft = "a long draft that approaches the right edge";
		editor.setText(longDraft);
		const lines = editor.render(48);

		expect(lines).toHaveLength(1);
		expect(visibleWidth(lines[0]!)).toBe(48);
		const plain = stripAnsi(lines[0]!);
		expect(plain).toContain(longDraft);
		expect(plain).not.toContain("12k/200k");
		expect(plain).not.toContain("✓ ?");
	});

	it("anchors right-aligned status on the last visible row of a multiline draft", () => {
		const { editor } = createCompactComposer();
		editor.setText("first line of the prompt\nshort");
		const lines = editor.render(48);

		expect(lines).toHaveLength(2);
		expect(visibleWidth(lines[0]!)).toBe(48);
		expect(visibleWidth(lines[1]!)).toBe(48);
		expect(stripAnsi(lines[0]!)).not.toContain("12k/200k");
		expect(stripAnsi(lines[1]!)).toContain("short");
		expect(stripAnsi(lines[1]!)).toContain("12k/200k");
	});

	it("shows the active working indicator inside the right-aligned status without adding rows", () => {
		const { editor, tui } = createCompactComposer({ compactStatusMarkers: [] }, { embedWorkingStatus: true });
		const indicator = new WorkingStatusIndicator(tui, "Working...");
		editor.setWorkingStatusIndicator(indicator);
		try {
			const lines = editor.render(48);
			expect(lines).toHaveLength(1);
			expect(visibleWidth(lines[0]!)).toBe(48);
			const plain = stripAnsi(lines[0]!);
			expect(plain).toContain("Working...");
			expect(plain).toContain("12k/200k");
		} finally {
			indicator.dispose();
		}
	});

	it("renders vim and shell badges in the compact right-aligned status", () => {
		const { editor: vimEditor } = createCompactComposer({ vimMode: true, compactStatusMarkers: [] });
		const vimLine = vimEditor.render(48)[0]!;
		expect(vimLine).toContain(theme.bg("selectedBg", theme.fg("borderAccent", theme.bold(" VIM "))));

		const { editor: shellEditor } = createCompactComposer({ shellMode: true, compactStatusMarkers: [] });
		shellEditor.setText("!ls");
		const shellLine = shellEditor.render(48)[0]!;
		expect(shellLine).toContain(theme.bg("selectedBg", theme.fg("bashMode", theme.bold(" SHELL "))));
	});

	it("renders the short model name and context meter bar from editorCardChrome in compact mode", () => {
		const chrome = editorCardChrome({
			homeSelection: createHomeSelection(),
			tabs: undefined,
			activeTabTitle: "Agent-01",
			vimActive: false,
			zenMode: false,
			compactMode: true,
			compactStatusMarkers: ["done"],
			shellMode: false,
			uiMode: "fullscreen",
			readUsage: () => ({ tokens: 50_000, contextWindow: 200_000, percent: 25 }),
			fallbackContextWindow: 200_000,
			contextLimitOverridden: false,
			model: "anthropic/claude-sonnet-4-6",
			iconMode: "ascii",
		});
		const expectedMeter = contextBarAndPercentText(50_000, 200_000, "ascii");
		expect(chrome.compactContextMeter).toBe(expectedMeter);
		expect(stripAnsi(chrome.compactModel ?? "")).toBe("claude-sonnet-4-6");

		const { editor } = createCompactComposer(chrome, { width: 60 });
		const lines = editor.render(60);
		expect(lines).toHaveLength(1);
		expect(visibleWidth(lines[0]!)).toBe(60);
		expect(lines[0]).toContain(expectedMeter);
		expect(stripAnsi(lines[0]!)).toContain("✓  claude-sonnet-4-6  # ##------ 25.0%");
	});

	it("translates mouse clicks on row 0 past the left bar into the base editor", () => {
		const { editor } = createCompactComposer();
		editor.setText("abcdef");
		editor.render(48);

		// Column 0..1 is "▎ "; column 4 lands on index 2 ("c").
		const result = editor.handleMouse({
			type: "click",
			button: "left",
			x: 4,
			y: 0,
			screenX: 4,
			screenY: 0,
			width: 48,
			height: 1,
			shift: false,
			alt: false,
			ctrl: false,
		});
		expect(result).toEqual({ handled: true, focus: true });
		expect(editor.getCursor()).toEqual({ line: 0, col: 2 });
	});
});
