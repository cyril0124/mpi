import {
	type Component,
	Container,
	Text,
	type TuiAltScreen,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { createChatViewport } from "../../src/modes/interactive/chat-viewport.ts";
import { HoverRegion } from "../../src/modes/interactive/components/mixcode/hover/hover-region.ts";
import {
	createWidgetPanelTabState,
	WIDGET_PANEL_MIN_WIDTH,
	WidgetPanelComponent,
	type WidgetPanelTabState,
	widgetPanelMaxWidth,
	widgetPanelWidth,
} from "../../src/modes/interactive/components/mixcode/widget-panel/widget-panel.ts";
import { createInteractiveTui, InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { hoverBackgroundOpen, WidgetBody } from "./test-utils.ts";

/** Tab id the panel wiring falls back to when there is no tab manager. */
const SESSION_KEY = "session";

type PanelWiringContext = {
	extensionWidgetsAbove: Map<string, Component>;
	extensionWidgetsBelow: Map<string, Component>;
	tabManager: undefined;
	activeTabIdForUi: string | undefined;
	widgetPanelTabStates: Map<string, WidgetPanelTabState>;
	homeSelection: { active: boolean };
	ui: {
		mode: string;
		hasOverlay: () => boolean;
		hasCapturingOverlay: () => boolean;
		requestRender: () => void;
		terminal: { columns: number };
	};
	editor: { getText: () => string };
	editorText: () => string;
	editorAutocompleteOpen: () => boolean;
	notifyToast: (type: string, message: string) => void;
	widgetPanelState: () => WidgetPanelTabState | undefined;
	toggleWidgetPanel: () => void;
	handleWidgetPanelKey: () => boolean;
};
const proto = InteractiveMode.prototype as unknown as PanelWiringContext;

const activeTuis: TuiAltScreen[] = [];

beforeEach(() => {
	initTheme("dark");
});

afterEach(() => {
	for (const tui of activeTuis.splice(0)) tui.stop();
});

/**
 * A fullscreen frame built the way the running app builds it: the real chat
 * viewport with the panel wired beside the transcript, driven through the real
 * InteractiveMode wiring methods on a stub `this` that carries the live widget
 * maps and per-tab panel state.
 */
async function bootPanel(options: {
	columns?: number;
	rows?: number;
	above?: string[];
	below?: string[];
	aboveWidgets?: Record<string, Component>;
	belowWidgets?: Record<string, Component>;
	open?: boolean;
	messages?: number;
}) {
	const columns = options.columns ?? 100;
	const rows = options.rows ?? 24;
	const above = new Map<string, Component>();
	const below = new Map<string, Component>();
	if (options.above) above.set("todos", WidgetBody.lines(options.above));
	if (options.below) below.set("fleet", WidgetBody.lines(options.below));
	for (const [key, component] of Object.entries(options.aboveWidgets ?? {})) above.set(key, component);
	for (const [key, component] of Object.entries(options.belowWidgets ?? {})) below.set(key, component);

	const document = new Container();
	for (let index = 1; index <= (options.messages ?? 2); index += 1) {
		document.addChild(new Text(`message-${index}`, 0, 0));
	}

	const terminal = new VirtualTerminal(columns, rows);
	const tui = createInteractiveTui({
		tuiMode: "fullscreen",
		showHardwareCursor: false,
		logDirectory: "/tmp",
		terminal,
	}) as TuiAltScreen;

	const state = createWidgetPanelTabState();
	state.open = options.open ?? false;
	const toasts: Array<{ type: string; message: string }> = [];
	const context = {} as PanelWiringContext;
	// Flipped off by the test that simulates an extension input owning the composer.
	let panelInteractive = true;
	const panelCopies: string[] = [];
	const widgetPanel = new WidgetPanelComponent({
		widgets: () => ({ above, below }),
		state: () => context.widgetPanelState(),
		terminalWidth: () => terminal.columns,
		viewportHeight: () => viewport?.transcript.viewportHeight ?? 0,
		interactive: () => panelInteractive,
		copySelection: (text) => panelCopies.push(text),
	});

	let viewport: ReturnType<typeof createChatViewport> | undefined;
	Object.assign(context, {
		extensionWidgetsAbove: above,
		extensionWidgetsBelow: below,
		tabManager: undefined,
		activeTabIdForUi: undefined,
		widgetPanelTabStates: new Map([[SESSION_KEY, state]]),
		homeSelection: { active: false },
		ui: {
			mode: "fullscreen",
			hasOverlay: () => false,
			hasCapturingOverlay: () => false,
			requestRender: () => tui.requestRender(),
			terminal,
		},
		editor: { getText: () => "" },
		editorText: () => context.editor.getText(),
		editorAutocompleteOpen: () => false,
		notifyToast: (type: string, message: string) => toasts.push({ type, message }),
	} satisfies Partial<PanelWiringContext>);
	context.widgetPanelState = () => proto.widgetPanelState.call(context);
	context.toggleWidgetPanel = () => proto.toggleWidgetPanel.call(context);
	context.handleWidgetPanelKey = () => proto.handleWidgetPanelKey.call(context);

	viewport = createChatViewport({
		document,
		pendingMessages: new Text("queue", 0, 0),
		status: new Text("status", 0, 0),
		widgetsAbove: undefined,
		editor: new Text("editor", 0, 0),
		widgetsBelow: undefined,
		footer: new Text("footer", 0, 0),
		panel: { component: widgetPanel, visible: (width) => widgetPanel.isOpen(width) },
	});
	tui.setLayoutRoot(viewport.root);
	activeTuis.push(tui);
	tui.start();
	await terminal.waitForRender();

	const painted = async (): Promise<string[]> => {
		tui.requestRender();
		await terminal.waitForRender();
		return terminal.getViewport().map((line) => stripAnsi(line).trimEnd());
	};
	return {
		state,
		toasts,
		terminal,
		tui,
		transcript: viewport.transcript,
		widgetPanel,
		setPanelInteractive: (value: boolean) => {
			panelInteractive = value;
		},
		panelCopies,
		toggle: () => context.toggleWidgetPanel(),
		handleKey: () => context.handleWidgetPanelKey(),
		painted,
	};
}

describe("widget side panel", () => {
	it("splits chat left / panel right with title, sections, and close hint", async () => {
		const frame = await bootPanel({ above: ["todos-line"], below: ["fleet-line"], open: true });
		const lines = await frame.painted();

		const title = lines.findIndex((line) => line.includes("Widgets"));
		const todosHeader = lines.findIndex((line) => /─ todos ─/.test(line));
		const fleetHeader = lines.findIndex((line) => /─ fleet ─/.test(line));
		const hint = lines.findIndex((line) => line.includes("→ to close"));
		expect(title).toBeGreaterThanOrEqual(0);
		expect(hint).toBeGreaterThan(title);
		expect(todosHeader).toBeGreaterThan(title);
		expect(fleetHeader).toBeGreaterThan(todosHeader);

		// True side-by-side: the panel column starts well right of the chat text,
		// and a chat row shares its output row with the panel column.
		const panelLeft = (lines[todosHeader] ?? "").indexOf("─");
		expect(panelLeft).toBeGreaterThan(50);
		const sideBySide = lines.some((line) => line.includes("message-") && line.includes("│"));
		expect(sideBySide).toBe(true);
		// Every painted row fits the terminal.
		for (const line of terminalLines(frame)) expect(visibleWidth(line)).toBeLessThanOrEqual(100);
	});

	it("Right on the empty composer toggles the panel open and closed", async () => {
		const frame = await bootPanel({ above: ["todos-line"] });
		expect(frame.state.open).toBe(false);

		expect(frame.handleKey()).toBe(true);
		expect(frame.state.open).toBe(true);
		expect((await frame.painted()).some((line) => line.includes("todos-line"))).toBe(true);

		expect(frame.handleKey()).toBe(true);
		expect(frame.state.open).toBe(false);
		expect((await frame.painted()).some((line) => line.includes("→ to close"))).toBe(false);
	});

	it("accepts the toggle on the empty composer, then closes again", async () => {
		const frame = await bootPanel({ above: ["todos-line"] });
		expect(frame.handleKey()).toBe(true);
		expect(frame.state.open).toBe(true);
		expect(frame.handleKey()).toBe(true);
		expect(frame.state.open).toBe(false);
	});

	it("refuses to open without widgets and below the width threshold, saying why", async () => {
		const empty = await bootPanel({ above: undefined, below: undefined });
		empty.toggle();
		expect(empty.state.open).toBe(false);
		expect(empty.toasts).toEqual([{ type: "info", message: "No extension widgets to show." }]);

		const narrow = await bootPanel({ above: ["todos-line"], columns: 60 });
		narrow.toggle();
		expect(narrow.state.open).toBe(false);
		expect(narrow.toasts[0]?.type).toBe("warning");
		expect(narrow.toasts[0]?.message).toContain("Terminal too narrow");
	});

	it("hides the split below the minimum width even while open", async () => {
		const frame = await bootPanel({ above: ["todos-line"], columns: 60, open: true });
		const lines = await frame.painted();
		expect(lines.some((line) => line.includes("→ to close"))).toBe(false);
		// No line overflows the narrow terminal.
		for (const line of terminalLines(frame)) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
	});

	it("windows tall content at a clamped offset with edge markers and a pinned title", async () => {
		const tall = Array.from({ length: 30 }, (_, index) => `panel-item-${index + 1}`);
		const frame = await bootPanel({ above: tall, open: true });
		const top = await frame.painted();
		expect(top.some((line) => line.includes("panel-item-1"))).toBe(true);
		expect(top.some((line) => line.includes("↓ more"))).toBe(true);
		expect(top.some((line) => line.includes("↑ more"))).toBe(false);

		frame.state.scrollOffset = 5;
		const mid = await frame.painted();
		expect(mid[0]).toContain("Widgets");
		expect(mid.some((line) => line.includes("↑ more"))).toBe(true);

		frame.state.scrollOffset = 9999;
		await frame.painted();
		expect(frame.state.scrollOffset).toBeLessThan(9999);
		const end = await frame.painted();
		expect(end.some((line) => line.includes("panel-item-30"))).toBe(true);
		expect(end.some((line) => line.includes("↓ more"))).toBe(false);
	});

	it("wraps wide widget lines instead of truncating them", async () => {
		const longLine = "This is a very long widget line that clearly exceeds the panel body width and should wrap";
		const frame = await bootPanel({ above: [longLine], open: true });
		const lines = await frame.painted();
		const text = lines.join("\n");
		expect(text).toContain("should wrap");
		expect(text).not.toContain("...");
	});

	it("routes wheel over the panel to the panel and over chat to chat", async () => {
		const tall = Array.from({ length: 40 }, (_, index) => `panel-item-${index + 1}`);
		const frame = await bootPanel({ above: tall, open: true, messages: 30 });
		await frame.painted();

		// Panel occupies the rightmost widgetPanelWidth(100)=33 columns; a point
		// inside it (column 90, row 5) must scroll the panel only.
		const chatBefore = frame.transcript.scrollTop;
		frame.terminal.sendInput("\x1b[<65;90;5M");
		await frame.painted();
		expect(frame.state.scrollOffset).toBeGreaterThan(0);
		expect(frame.transcript.scrollTop).toBe(chatBefore);

		// A point over the chat column scrolls the transcript, not the panel;
		// the transcript follows the end, so wheel up is the movable direction.
		const panelBefore = frame.state.scrollOffset;
		frame.terminal.sendInput("\x1b[<64;5;5M");
		await frame.painted();
		expect(frame.state.scrollOffset).toBe(panelBefore);
		expect(frame.transcript.scrollTop).toBeLessThan(chatBefore);
	});

	it("hands the wheel back to chat while an extension input owns the composer", async () => {
		const tall = Array.from({ length: 40 }, (_, index) => `panel-item-${index + 1}`);
		const frame = await bootPanel({ above: tall, open: true, messages: 30 });
		await frame.painted();

		frame.setPanelInteractive(false);
		const chatBefore = frame.transcript.scrollTop;
		frame.terminal.sendInput("\x1b[<64;90;5M");
		await frame.painted();
		expect(frame.state.scrollOffset).toBe(0);
		expect(frame.transcript.scrollTop).toBeLessThan(chatBefore);
	});

	it("selects panel rows with a drag and copies only panel text", async () => {
		const frame = await bootPanel({ above: ["todos-selectable-line"], open: true });
		const lines = await frame.painted();
		const row = lines.findIndex((line) => line.includes("todos-selectable-line"));
		expect(row).toBeGreaterThanOrEqual(0);
		const panelRow = lines[row] ?? "";
		const startCol = panelRow.indexOf("todos-selectable-line") + 1;
		const endCol = startCol + "todos-selectable-line".length - 1;

		// Press on the panel, drag left past the panel's edge into the chat
		// columns, release on the same row: the captured press clamps the
		// selection to the panel body instead of leaking across the split.
		frame.terminal.sendInput(`\x1b[<0;${endCol};${row + 1}M`);
		frame.terminal.sendInput(`\x1b[<32;1;${row + 1}M`);
		frame.terminal.sendInput(`\x1b[<0;1;${row + 1}m`);
		await new Promise((resolve) => setTimeout(resolve, 50));

		expect(frame.panelCopies.length).toBe(1);
		expect(frame.panelCopies[0]).toBe("todos-selectable-line");
	});

	it("resizes the panel by dragging its left border and preserves the width across toggle", async () => {
		const frame = await bootPanel({ above: ["todos-line"], open: true, columns: 100 });
		let lines = await frame.painted();
		const initialBorderX = (lines[0] ?? "").indexOf("│");
		expect(initialBorderX).toBe(100 - widgetPanelWidth(100));

		// Drag left to column 50 -> panel width becomes 50 without triggering text copy.
		dragHorizontal(frame, initialBorderX, 50, 2);
		lines = await frame.painted();

		expect(frame.state.width).toBe(50);
		expect((lines[0] ?? "").indexOf("│")).toBe(50);
		expect(frame.panelCopies).toEqual([]);
		for (const line of terminalLines(frame)) expect(visibleWidth(line)).toBeLessThanOrEqual(100);

		// Drag right from column 50 to column 76 -> panel width shrinks to 24.
		dragHorizontal(frame, 50, 76, 2);
		lines = await frame.painted();

		expect(frame.state.width).toBe(24);
		expect((lines[0] ?? "").indexOf("│")).toBe(76);

		// Closing and reopening keeps the dragged width.
		frame.toggle();
		expect(frame.state.open).toBe(false);
		frame.toggle();
		expect(frame.state.open).toBe(true);
		lines = await frame.painted();
		expect((lines[0] ?? "").indexOf("│")).toBe(76);
	});

	it("clamps border drags to min and max bounds and clamps again if the terminal shrinks", async () => {
		const frame = await bootPanel({ above: ["todos-line"], open: true, columns: 100 });
		await frame.painted();
		const defaultBorderX = 100 - widgetPanelWidth(100);

		// Drag past the right edge -> clamped to WIDGET_PANEL_MIN_WIDTH.
		dragHorizontal(frame, defaultBorderX, 99, 2);
		let lines = await frame.painted();
		expect(frame.state.width).toBe(WIDGET_PANEL_MIN_WIDTH);
		expect((lines[0] ?? "").indexOf("│")).toBe(100 - WIDGET_PANEL_MIN_WIDTH);

		// Drag past the left edge -> clamped to widgetPanelMaxWidth(100).
		dragHorizontal(frame, 100 - WIDGET_PANEL_MIN_WIDTH, 0, 2);
		lines = await frame.painted();
		const max100 = widgetPanelMaxWidth(100);
		expect(frame.state.width).toBe(max100);
		expect((lines[0] ?? "").indexOf("│")).toBe(100 - max100);

		// Narrowing the terminal clamps the rendered panel without overwriting state.width.
		frame.terminal.resize(80, 24);
		lines = await frame.painted();
		const max80 = widgetPanelMaxWidth(80);
		expect(frame.state.width).toBe(max100);
		expect((lines[0] ?? "").indexOf("│")).toBe(80 - max80);
		for (const line of terminalLines(frame)) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
	});

	it("highlights the left border while hovered or dragging and resets width on double-click", async () => {
		const frame = await bootPanel({ above: ["todos-line"], open: true, columns: 100 });
		await frame.painted();
		const defaultBorderX = 100 - widgetPanelWidth(100);

		// Hovering the border thickens │ to ┃; moving off restores │.
		sendMouse(frame, SGR_POINTER_MOVE, defaultBorderX, 2);
		await frame.terminal.waitForRender();
		expect(plainViewport(frame)[0]).toContain("┃");

		sendMouse(frame, SGR_POINTER_MOVE, 9, 2);
		await frame.terminal.waitForRender();
		const afterLeave = plainViewport(frame)[0];
		expect(afterLeave).toContain("│");
		expect(afterLeave).not.toContain("┃");

		// A single click without dragging highlights while pressed and leaves state.width undefined.
		sendMouse(frame, SGR_LEFT_BUTTON, defaultBorderX, 2);
		await frame.terminal.waitForRender();
		expect(plainViewport(frame)[0]).toContain("┃");
		sendMouse(frame, SGR_LEFT_BUTTON, defaultBorderX, 2, "release");
		await frame.terminal.waitForRender();
		expect(plainViewport(frame)[0]).toContain("│");
		expect(frame.state.width).toBeUndefined();

		// Drag to 50 cols, then double-click the new border to reset back to default.
		dragHorizontal(frame, defaultBorderX, 50, 2);
		await frame.painted();
		expect(frame.state.width).toBe(50);

		sendMouse(frame, SGR_LEFT_BUTTON, 50, 2);
		sendMouse(frame, SGR_LEFT_BUTTON, 50, 2, "release");
		sendMouse(frame, SGR_LEFT_BUTTON, 50, 2);
		sendMouse(frame, SGR_LEFT_BUTTON, 50, 2, "release");
		const lines = await frame.painted();
		expect(frame.state.width).toBeUndefined();
		expect((lines[0] ?? "").indexOf("│")).toBe(defaultBorderX);
	});

	it("selects full resized lines after widening and ignores border drags while non-interactive", async () => {
		const wideLine = "0123456789abcdefghijklmnopqrstuvwxyz0123456789";
		const frame = await bootPanel({ above: [wideLine], open: true, columns: 100 });
		await frame.painted();

		// Widen panel to 60 cols so the 46-char line sits on a single row.
		dragHorizontal(frame, 100 - widgetPanelWidth(100), 40, 2);
		const lines = await frame.painted();
		expect(frame.state.width).toBe(60);

		const row = lines.findIndex((line) => line.includes(wideLine));
		expect(row).toBeGreaterThanOrEqual(0);
		const startX = (lines[row] ?? "").indexOf(wideLine);
		const endX = startX + wideLine.length - 1;
		dragHorizontal(frame, startX, endX, row);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(frame.panelCopies).toEqual([wideLine]);

		// While non-interactive, dragging the border does not resize the panel.
		frame.setPanelInteractive(false);
		dragHorizontal(frame, 40, 59, 2);
		await frame.painted();
		expect(frame.state.width).toBe(60);
	});

	it("forwards hover and click to click-only widgets while keeping drag-to-select", async () => {
		const clicks: Array<{ x: number; y: number; width: number; height: number }> = [];
		const card = new InteractiveWidget(["item-alpha", "item-beta"], {
			onClick: (event) => {
				clicks.push({ x: event.x, y: event.y, width: event.width, height: event.height });
			},
		});
		const second = new InteractiveWidget(["second-row"]);
		const frame = await bootPanel({
			aboveWidgets: { card },
			belowWidgets: { second },
			open: true,
			columns: 100,
		});
		const lines = await frame.painted();
		const panelWidth = widgetPanelWidth(100);
		const borderX = 100 - panelWidth;
		const bodyStartX = borderX + 2;
		const bodyWidth = panelWidth - 2;
		const alphaRow = lines.findIndex((line) => line.includes("item-alpha"));
		const betaRow = lines.findIndex((line) => line.includes("item-beta"));
		const headerRow = lines.findIndex((line) => /─ card ─/.test(line));
		const secondRow = lines.findIndex((line) => line.includes("second-row"));
		expect(alphaRow).toBeGreaterThan(headerRow);
		expect(betaRow).toBe(alphaRow + 1);
		expect(secondRow).toBeGreaterThan(betaRow);

		// Moving onto the widget hovers it and repaints its hovered state.
		sendMouse(frame, SGR_POINTER_MOVE, bodyStartX + 3, betaRow);
		await frame.terminal.waitForRender();
		expect(card.hovered).toBe(true);
		expect(card.lastHover).toEqual({ x: 3, y: 1, width: bodyWidth, height: 2 });
		expect(plainViewport(frame)[betaRow]).toContain("[HOVER] item-beta");

		// Moving from the widget to the left border un-hovers the widget and highlights the border.
		sendMouse(frame, SGR_POINTER_MOVE, borderX, betaRow);
		await frame.terminal.waitForRender();
		expect(card.hovered).toBe(false);
		expect(plainViewport(frame)[0]).toContain("┃");

		// Moving directly from the border back onto the widget clears the border highlight and hovers the widget.
		sendMouse(frame, SGR_POINTER_MOVE, bodyStartX + 1, alphaRow);
		await frame.terminal.waitForRender();
		expect(card.hovered).toBe(true);
		expect(plainViewport(frame)[0]).toContain("│");
		expect(plainViewport(frame)[0]).not.toContain("┃");

		// Moving to another widget transfers hover cleanly.
		sendMouse(frame, SGR_POINTER_MOVE, bodyStartX + 2, secondRow);
		await frame.terminal.waitForRender();
		expect(card.hovered).toBe(false);
		expect(second.hovered).toBe(true);

		// Moving onto panel chrome (section header or padding column) clears widget hover.
		sendMouse(frame, SGR_POINTER_MOVE, bodyStartX + 2, headerRow);
		await frame.terminal.waitForRender();
		expect(second.hovered).toBe(false);
		sendMouse(frame, SGR_POINTER_MOVE, borderX + 1, alphaRow);
		await frame.painted();
		expect(card.hovered).toBe(false);

		// Clicking a click-only widget delivers body-local coordinates without copying text.
		clickAt(frame, bodyStartX + 4, betaRow);
		await frame.painted();
		expect(clicks).toEqual([{ x: 4, y: 1, width: bodyWidth, height: 2 }]);
		expect(frame.panelCopies).toEqual([]);

		// Dragging across the same click-only widget selects and copies text without firing click.
		const startX = (lines[alphaRow] ?? "").indexOf("item-alpha");
		dragHorizontal(frame, startX, startX + "item-alpha".length - 1, alphaRow);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(clicks).toHaveLength(1);
		expect(frame.panelCopies).toEqual(["item-alpha"]);
	});

	it("forwards press, HoverRegion hover, scrolled rows, and wrapped lines accurately", async () => {
		const events: Array<{ type: string; x: number; y: number; height: number }> = [];
		const pressWidget = new PressWidget(["press-target"], (event) => {
			events.push({ type: event.type, x: event.x, y: event.y, height: event.height });
		});
		const regionClicks: Array<{ x: number; y: number }> = [];
		const hoverCard = new HoverRegion(new Text("hover-card", 0, 0), (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			regionClicks.push({ x: event.x, y: event.y });
			return { handled: true };
		});
		const frame = await bootPanel({
			aboveWidgets: { press: pressWidget, hover: hoverCard },
			open: true,
			columns: 100,
		});
		const lines = await frame.painted();
		const borderX = 100 - widgetPanelWidth(100);
		const bodyStartX = borderX + 2;
		const pressRow = lines.findIndex((line) => line.includes("press-target"));
		const hoverRow = lines.findIndex((line) => line.includes("hover-card"));

		// A widget that handles press receives press, release, and click without triggering selection copy.
		clickAt(frame, bodyStartX + 2, pressRow);
		await frame.painted();
		expect(events).toEqual([
			{ type: "press", x: 2, y: 0, height: 1 },
			{ type: "release", x: 2, y: 0, height: 1 },
			{ type: "click", x: 2, y: 0, height: 1 },
		]);
		expect(frame.panelCopies).toEqual([]);

		// HoverRegion paints its hover cue on move, clears it on leave, and handles click.
		const bgAt = (row: number, col: number) =>
			(
				frame.terminal as unknown as {
					xterm: {
						buffer: {
							active: { getLine: (r: number) => { getCell: (c: number) => { getBgColor: () => number } } };
						};
					};
				}
			).xterm.buffer.active
				.getLine(row)
				.getCell(col)
				.getBgColor();
		const plainBg = bgAt(hoverRow, bodyStartX + 1);
		expect(frame.widgetPanel.render(100)[hoverRow]).not.toContain(hoverBackgroundOpen());

		sendMouse(frame, SGR_POINTER_MOVE, bodyStartX + 1, hoverRow);
		await frame.terminal.waitForRender();
		expect(frame.widgetPanel.render(100)[hoverRow]).toContain(hoverBackgroundOpen());
		expect(bgAt(hoverRow, bodyStartX + 1)).not.toBe(plainBg);

		sendMouse(frame, SGR_POINTER_MOVE, 2, hoverRow);
		await frame.terminal.waitForRender();
		expect(frame.widgetPanel.render(100)[hoverRow]).not.toContain(hoverBackgroundOpen());
		expect(bgAt(hoverRow, bodyStartX + 1)).toBe(plainBg);

		clickAt(frame, bodyStartX + 3, hoverRow);
		await frame.painted();
		expect(regionClicks).toEqual([{ x: 3, y: 0 }]);

		// Non-interactive mode suppresses widget hover and clicks.
		frame.setPanelInteractive(false);
		clickAt(frame, bodyStartX + 3, hoverRow);
		await frame.painted();
		expect(regionClicks).toHaveLength(1);
	});

	it("maps scrolled rows and wrapped continuation lines to the widget's logical rows and ignores edge markers", async () => {
		const clickedRows: number[] = [];
		const longRow = "wrap-start-0123456789abcdefghijklmnopqrstuvwxyz-wrap-tail";
		const rows = Array.from({ length: 25 }, (_, index) => (index === 6 ? longRow : `scroll-item-${index}`));
		const tall = new InteractiveWidget(rows, {
			onClick: (event) => {
				clickedRows.push(event.y);
			},
		});
		const frame = await bootPanel({
			aboveWidgets: { tall },
			open: true,
			columns: 100,
			rows: 20,
		});
		frame.state.scrollOffset = 5;
		const lines = await frame.painted();
		const borderX = 100 - widgetPanelWidth(100);
		const bodyStartX = borderX + 2;

		const upMoreRow = lines.findIndex((line) => line.includes("↑ more"));
		const downMoreRow = lines.findIndex((line) => line.includes("↓ more"));
		const item7Row = lines.findIndex((line) => line.includes("scroll-item-7"));
		const wrappedTailRow = lines.findIndex((line) => line.includes("wrap-tail"));
		expect(upMoreRow).toBeGreaterThan(0);
		expect(downMoreRow).toBeGreaterThan(upMoreRow);
		expect(item7Row).toBeGreaterThan(upMoreRow);
		expect(wrappedTailRow).toBeGreaterThan(upMoreRow);

		// Edge markers replace the widget row underneath: clicking them must not hit the widget.
		clickAt(frame, bodyStartX + 1, upMoreRow);
		clickAt(frame, bodyStartX + 1, downMoreRow);
		await frame.painted();
		expect(clickedRows).toEqual([]);

		// Clicking a scrolled row and a wrapped continuation row delivers their real logical row indices.
		clickAt(frame, bodyStartX + 2, wrappedTailRow);
		clickAt(frame, bodyStartX + 2, item7Row);
		await frame.painted();
		expect(clickedRows).toEqual([6, 7]);
	});
});

class InteractiveWidget implements Component {
	hovered = false;
	lastHover: { x: number; y: number; width: number; height: number } | undefined;
	private readonly rows: readonly string[];
	private readonly onClick: ((event: TuiMouseEvent) => void) | undefined;

	constructor(rows: readonly string[], options?: { onClick?: (event: TuiMouseEvent) => void }) {
		this.rows = rows;
		this.onClick = options?.onClick;
	}

	render(_width: number): string[] {
		return this.rows.map((line) => (this.hovered ? `[HOVER] ${line}` : line));
	}

	invalidate(): void {}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "move" && event.button === "none") {
			const inside = event.x >= 0 && event.x < event.width && event.y >= 0 && event.y < event.height;
			const changed = inside !== this.hovered;
			this.hovered = inside;
			if (inside) this.lastHover = { x: event.x, y: event.y, width: event.width, height: event.height };
			return { handled: true, render: changed };
		}
		if (event.type === "click" && event.button === "left" && this.onClick) {
			this.onClick(event);
			return { handled: true };
		}
		return undefined;
	}
}

class PressWidget implements Component {
	private readonly rows: readonly string[];
	private readonly onEvent: (event: TuiMouseEvent) => void;

	constructor(rows: readonly string[], onEvent: (event: TuiMouseEvent) => void) {
		this.rows = rows;
		this.onEvent = onEvent;
	}

	render(_width: number): string[] {
		return [...this.rows];
	}

	invalidate(): void {}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "press" || event.type === "release" || event.type === "click") {
			this.onEvent(event);
			return { handled: true };
		}
		return undefined;
	}
}

const SGR_LEFT_BUTTON = 0;
const SGR_LEFT_DRAG = 32;
const SGR_POINTER_MOVE = 35;

type PanelFrame = Awaited<ReturnType<typeof bootPanel>>;

function sendMouse(
	frame: PanelFrame,
	button: number,
	x: number,
	y: number,
	action: "press" | "release" = "press",
): void {
	const suffix = action === "release" ? "m" : "M";
	frame.terminal.sendInput(`\x1b[<${button};${x + 1};${y + 1}${suffix}`);
}

function clickAt(frame: PanelFrame, x: number, y: number): void {
	sendMouse(frame, SGR_LEFT_BUTTON, x, y);
	sendMouse(frame, SGR_LEFT_BUTTON, x, y, "release");
}

function dragHorizontal(frame: PanelFrame, fromX: number, toX: number, y: number): void {
	sendMouse(frame, SGR_LEFT_BUTTON, fromX, y);
	sendMouse(frame, SGR_LEFT_DRAG, toX, y);
	sendMouse(frame, SGR_LEFT_BUTTON, toX, y, "release");
}

function plainViewport(frame: PanelFrame): string[] {
	return frame.terminal.getViewport().map((line) => stripAnsi(line).trimEnd());
}

function terminalLines(frame: PanelFrame): string[] {
	return frame.terminal.getViewport();
}
