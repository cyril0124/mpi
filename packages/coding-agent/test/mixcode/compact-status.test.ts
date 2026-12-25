/**
 * Borderless compact mode: right-aligned status width invariants and priority
 * degradation, hidden dock footer, and 1-row viewport allocation.
 */
import { Container, Text, type TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { ReadonlyFooterDataProvider } from "../../src/core/footer-data-provider.ts";
import { createChatViewport } from "../../src/modes/interactive/chat-viewport.ts";
import {
	COMPACT_STATUS_MIN_GAP,
	composeCompactRow,
	formatCompactTabSwitchToast,
	resolveCompactStatus,
} from "../../src/modes/interactive/components/mixcode/input-dock/compact-status.ts";
import { MixcodeDockFooter } from "../../src/modes/interactive/components/mixcode/input-dock/dock-footer.ts";
import type { ZenStatusMarker } from "../../src/modes/interactive/components/mixcode/multi-tab/zen-status.ts";
import { createInteractiveTui } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";

describe("compact status layout and degradation", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("keeps composed rows at exact width across narrow and wide terminals", () => {
		const prefix = `${theme.fg("border", "▎")} `;
		const markers: ZenStatusMarker[] = ["working", "waiting", "done", "error", "done", "done"];
		const context = theme.fg("dim", "12.3k/200k");
		const statusFull = `${theme.fg("accent", "⠋")} ${theme.fg("muted", "Working...")}`;
		const statusSpinner = theme.fg("accent", "⠋");

		for (let width = 10; width <= 120; width += 3) {
			const innerWidth = width - 2;
			for (const textLen of [0, 5, 18, innerWidth - 2, innerWidth]) {
				const clipped = Math.max(0, Math.min(innerWidth, textLen));
				const rawBody = `${"a".repeat(clipped)}${" ".repeat(innerWidth - clipped)}`;
				const row = composeCompactRow(
					prefix,
					rawBody,
					innerWidth,
					(text) => theme.fg("text", text),
					(maxWidth) =>
						resolveCompactStatus(maxWidth, {
							statusFull,
							statusSpinner,
							statusMarkers: markers,
							context,
							now: 0,
						}),
				);
				expect(visibleWidth(row), `width=${width} textLen=${clipped}`).toBe(width);
			}
		}
	});

	it("preserves the 2-cell gap between typed text and right-aligned status", () => {
		const prefix = "▎ ";
		const innerWidth = 30;
		const context = "12k/200k"; // 8 cells

		// 20 chars + 2 gap + 8 context = 30 cells: exact fit.
		const fits = stripAnsi(
			composeCompactRow(
				prefix,
				`${"x".repeat(20)}${" ".repeat(10)}`,
				innerWidth,
				(text) => text,
				(maxWidth) => resolveCompactStatus(maxWidth, { context }),
			),
		);
		expect(fits).toBe(`▎ ${"x".repeat(20)}${" ".repeat(COMPACT_STATUS_MIN_GAP)}${context}`);

		// 21 chars leaves only 1 cell before context: status drops instead of crowding the text.
		const drops = stripAnsi(
			composeCompactRow(
				prefix,
				`${"x".repeat(21)}${" ".repeat(9)}`,
				innerWidth,
				(text) => text,
				(maxWidth) => resolveCompactStatus(maxWidth, { context }),
			),
		);
		expect(drops).not.toContain(context);
		expect(visibleWidth(drops)).toBe(innerWidth + 2);
	});

	it("degrades active status from full message to spinner before dropping", () => {
		const input = {
			statusFull: "⠋ Working...",
			statusSpinner: "⠋",
			statusMarkers: ["done", "waiting"] as readonly ZenStatusMarker[],
			context: "12k/200k",
			now: 0,
		};

		expect(stripAnsi(resolveCompactStatus(32, input))).toBe("⠋ Working...  ✓ ?  12k/200k");
		expect(stripAnsi(resolveCompactStatus(15, input))).toBe("⠋ Working...");
		expect(stripAnsi(resolveCompactStatus(11, input))).toBe("⠋  12k/200k");
		expect(stripAnsi(resolveCompactStatus(6, input))).toBe("⠋  ✓ ?");
		expect(stripAnsi(resolveCompactStatus(2, input))).toBe("⠋");
		expect(resolveCompactStatus(0, input)).toBe("");
	});

	it("keeps the spinner when statusFull is absent", () => {
		const resolved = stripAnsi(
			resolveCompactStatus(24, {
				statusFull: "",
				statusSpinner: "⠋",
				statusMarkers: ["done"],
				context: "12k/200k",
				now: 0,
			}),
		);
		expect(resolved).toBe("⠋  ✓  12k/200k");
	});

	it("drops background overflow [+N] before dropping dots alongside context", () => {
		const markers: ZenStatusMarker[] = ["done", "done", "done", "done", "done", "done", "done"];
		// Full: "✓ ✓ ✓ ✓ ✓ [+2]  12k/200k" = 24 cols; without [+2]: "✓ ✓ ✓ ✓ ✓  12k/200k" = 19 cols.
		expect(stripAnsi(resolveCompactStatus(24, { statusMarkers: markers, context: "12k/200k", now: 0 }))).toBe(
			"✓ ✓ ✓ ✓ ✓ [+2]  12k/200k",
		);
		expect(stripAnsi(resolveCompactStatus(20, { statusMarkers: markers, context: "12k/200k", now: 0 }))).toBe(
			"✓ ✓ ✓ ✓ ✓  12k/200k",
		);
	});

	it("keeps mode badges ahead of context when idle in a tight budget", () => {
		expect(stripAnsi(resolveCompactStatus(9, { badges: " VIM ", context: "12k/200k" }))).toBe(" VIM ");
	});

	it("shows the model beside context when wide and drops the model first when space tightens", () => {
		const input = {
			statusMarkers: ["done", "waiting"] as readonly ZenStatusMarker[],
			model: "claude-sonnet-4-6",
			context: "# ##------ 25.0%",
			now: 0,
		};
		// Full: "✓ ?  claude-sonnet-4-6  # ##------ 25.0%" = 40 cols.
		expect(stripAnsi(resolveCompactStatus(40, input))).toBe("✓ ?  claude-sonnet-4-6  # ##------ 25.0%");
		// Tighter than 40 cols: drops model first, preserving dots and context bar (21 cols).
		expect(stripAnsi(resolveCompactStatus(30, input))).toBe("✓ ?  # ##------ 25.0%");
		// While running, model still yields ahead of working status, dots, and context.
		expect(
			stripAnsi(
				resolveCompactStatus(35, {
					...input,
					statusFull: "⠋ Working...",
					statusSpinner: "⠋",
				}),
			),
		).toBe("⠋ Working...  ✓ ?  # ##------ 25.0%");
	});

	it("formats compact tab-switch toasts with 1-based position across multiple tabs", () => {
		const tabs = [
			{ id: "a", title: "Agent-01" },
			{ id: "b", title: "Agent-02" },
			{ id: "c", title: "Agent-03" },
		];
		expect(formatCompactTabSwitchToast(tabs, tabs[1]!)).toBe("2/3 · Agent-02");
		expect(formatCompactTabSwitchToast(tabs, tabs[1]!, 18)).toBe("2/3 · Agent-02 (+18 hidden)");
		expect(formatCompactTabSwitchToast([tabs[0]!], tabs[0]!)).toBe("Agent-01");
	});
});

describe("compact dock footer and 1-row viewport allocation", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("renders 0 rows and clears pointer hit regions while hidden in compact mode", () => {
		let hidden = false;
		const onAction = vi.fn();
		const footer = new MixcodeDockFooter(
			{} as AgentSession,
			{} as ReadonlyFooterDataProvider,
			() => ({
				workdir: "/tmp/demo",
				model: "anthropic/claude",
				thinking: "Medium",
				contextTokens: 12_000,
				contextWindow: 200_000,
				extensionStatuses: new Map(),
			}),
			onAction,
			() => hidden,
		);

		expect(footer.render(80)).toHaveLength(1);
		hidden = true;
		expect(footer.render(80)).toEqual([]);
		expect(
			footer.handleMouse({
				type: "press",
				button: "left",
				x: 1,
				y: 0,
				screenX: 1,
				screenY: 0,
				width: 80,
				height: 1,
				shift: false,
				alt: false,
				ctrl: false,
			}),
		).toBeUndefined();
		expect(onAction).not.toHaveBeenCalled();

		hidden = false;
		expect(footer.render(80)).toHaveLength(1);
	});

	it("allocates 1 row to the compact editor and gives the rest to the transcript", async () => {
		const terminal = new VirtualTerminal(48, 12);
		const tui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		}) as TuiAltScreen;
		const doc = new Container();
		for (let i = 0; i < 20; i += 1) doc.addChild(new Text(`line ${i}`, 0, 0));
		const viewport = createChatViewport({
			document: doc,
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Text("▎ _", 0, 0),
			editorMinSize: () => 1,
			footer: new Container(),
		});
		tui.setLayoutRoot(viewport.root);
		tui.start();
		try {
			await terminal.waitForRender();
			const rows = terminal.getViewport().map((line) => stripAnsi(line).trimEnd());
			expect(viewport.transcript.viewportHeight).toBe(11);
			expect(rows[11]).toBe("▎ _");
		} finally {
			tui.stop();
		}
	});

	it("keeps a framed editor at 3 rows when the dock overflows and reads the floor on every layout", async () => {
		const terminal = new VirtualTerminal(48, 8);
		const tui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		}) as TuiAltScreen;
		const status = new Container();
		for (let i = 0; i < 8; i += 1) status.addChild(new Text(`widget ${i}`, 0, 0));
		const editor = new Container();
		for (const row of ["top", "body", "bottom"]) editor.addChild(new Text(row, 0, 0));
		let compact = false;
		const viewport = createChatViewport({
			document: new Text("line", 0, 0),
			pendingMessages: new Container(),
			status,
			editor,
			editorMinSize: () => (compact ? 1 : 3),
			footer: new Text("footer", 0, 0),
		});
		tui.setLayoutRoot(viewport.root);
		tui.start();
		const editorRows = () =>
			terminal
				.getViewport()
				.map((line) => stripAnsi(line).trimEnd())
				.filter((line) => line === "top" || line === "body" || line === "bottom");
		try {
			await terminal.waitForRender();
			expect(editorRows()).toEqual(["top", "body", "bottom"]);

			compact = true;
			tui.requestRender();
			await terminal.waitForRender();
			expect(editorRows()).toEqual(["top", "body"]);
		} finally {
			tui.stop();
		}
	});
});
