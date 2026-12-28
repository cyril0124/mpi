import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { tabColorPaint } from "../../src/modes/interactive/components/mixcode/multi-tab/tab-bar.ts";
import {
	TabJumpComponent,
	type TabJumpEntry,
} from "../../src/modes/interactive/components/mixcode/multi-tab/tab-jump.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

function plain(lines: string[]): string {
	return lines.map((line) => stripTerminalSequences(line)).join("\n");
}

describe("TabJumpComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("filters with Kitty CSI-u and modifyOtherKeys shifted characters, Shift+Backspace, and ignores C1 controls", () => {
		const entries: TabJumpEntry[] = [
			{ id: "tab-1", title: "API:Server", status: "idle", unread: false },
			{ id: "tab-2", title: "notes", status: "idle", unread: false },
		];
		const activated: string[] = [];
		const jump = new TabJumpComponent(
			entries,
			"tab-1",
			10,
			(id) => activated.push(id),
			() => {},
		);

		jump.handleInput("\x1b[65;2u"); // Kitty CSI-u Shift+A -> "A"
		jump.handleInput("\x1b[27;2;80~"); // modifyOtherKeys Shift+P -> "P"
		jump.handleInput("\x1b[27;2;58~"); // modifyOtherKeys ":"
		jump.handleInput("\u0085"); // C1 control must be ignored
		let rendered = plain(jump.render(80));
		expect(rendered).toContain("AP:");
		expect(rendered).toContain("API:Server");
		expect(rendered).not.toContain("notes");

		jump.handleInput("\x1b[127;2u"); // Kitty Shift+Backspace
		jump.handleInput("\x1b[27;2;127~"); // modifyOtherKeys Shift+Backspace
		jump.handleInput("\x7f"); // Backspace
		rendered = plain(jump.render(80));
		expect(rendered).toContain("API:Server");
		expect(rendered).toContain("notes");

		jump.handleInput("\r");
		expect(activated).toEqual(["tab-1"]);
	});
	it("renders the /color assignment on the tab title without overriding its contrast with status foreground", () => {
		const jump = new TabJumpComponent(
			[
				{ id: "tab-1", title: "colored", status: "error", unread: false, color: "cyan", keepAlive: true },
				{ id: "tab-2", title: "plain", status: "idle", unread: false },
			],
			"tab-1",
			5,
			() => {},
			() => {},
		);
		const rendered = jump.render(80);
		const coloredRow = rendered.find((line) => stripTerminalSequences(line).includes("colored"));
		const plainRow = rendered.find((line) => stripTerminalSequences(line).includes("plain"));
		const cyanPaint = tabColorPaint("cyan")("colored");
		const openIndex = cyanPaint.indexOf("colored");
		const cyanPrefix = cyanPaint.slice(0, openIndex);

		expect(coloredRow).toBeDefined();
		expect(plainRow).toBeDefined();
		expect(stripTerminalSequences(coloredRow!)).toContain("x∞ colored");
		expect(stripTerminalSequences(plainRow!)).not.toContain("∞");
		expect(coloredRow).toContain(`${cyanPrefix}colored`);
		expect(plainRow).not.toContain(cyanPrefix);

		jump.handleInput("col");
		const filteredRow = jump.render(80).find((line) => stripTerminalSequences(line).includes("colored"));
		expect(filteredRow).toBeDefined();
		expect(filteredRow).toContain(`${cyanPrefix}ored`);
		expect(filteredRow).not.toContain(`${cyanPrefix}colored`);
	});

	it("aligns visible and hidden columns, sorts hidden rows most-recent-first when unfiltered, and keeps fuzzy rank when searching", () => {
		const now = Date.now();
		const activated: string[] = [];
		const jump = new TabJumpComponent(
			[
				{
					id: "01a2a05d-1111-2222-3333-444444444444",
					title: "build-logging",
					status: "idle",
					unread: false,
					lastActivityAt: now - 3600_000,
				},
				{
					id: "01a19aeb-1111-2222-3333-444444444444",
					title: "oldest-stale",
					status: "idle",
					unread: false,
					hidden: true,
					lastActivityAt: now - 50 * 86_400_000,
				},
				{
					id: "01a1e315-1111-2222-3333-444444444444",
					title: "billing",
					status: "idle",
					unread: false,
					hidden: true,
					lastActivityAt: now - 8 * 86_400_000,
				},
			],
			"01a2a05d-1111-2222-3333-444444444444",
			10,
			(id) => activated.push(id),
			() => {},
		);

		const lines = jump.render(90).map((line) => stripTerminalSequences(line));
		const inlineRow = lines.find((line) => line.includes("build-logging"))!;
		const newerHiddenRow = lines.find((line) => line.includes("billing"))!;
		const olderHiddenRow = lines.find((line) => line.includes("oldest-stale"))!;
		// Left title column must align identically across inline and hidden rows.
		expect(inlineRow.indexOf("build-logging")).toBe(newerHiddenRow.indexOf("billing"));
		expect(newerHiddenRow.indexOf("billing")).toBe(olderHiddenRow.indexOf("oldest-stale"));
		// Unfiltered hidden rows are ordered most-recent-first (8d ahead of 50d).
		expect(lines.indexOf(newerHiddenRow)).toBeLessThan(lines.indexOf(olderHiddenRow));

		// Searching for exact hidden title "billing" must rank it ahead of weak inline fuzzy match "build-logging".
		for (const ch of "billing") jump.handleInput(ch);
		jump.handleInput("\r");
		expect(activated).toEqual(["01a1e315-1111-2222-3333-444444444444"]);
	});
});
