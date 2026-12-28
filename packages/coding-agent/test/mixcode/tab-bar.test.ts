import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it } from "vitest";
import {
	TAB_BAR_MORE_ID,
	TabBar,
	type TabBarModel,
} from "../../src/modes/interactive/components/mixcode/multi-tab/tab-bar.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { hoverBackgroundOpen } from "./test-utils.ts";

/**
 * Chip layout as the terminal shows it: what a chip looks like, how many rows
 * it takes, when tabs collapse into overflow counts, and where a click lands.
 */
beforeEach(() => {
	initTheme("dark");
});

function model(count: number, activeIndex: number, overrides: Partial<TabBarModel> = {}): TabBarModel {
	const tabs = Array.from({ length: count }, (_, index) => ({
		id: `t${index}`,
		title: `tab${index}`,
		status: "idle" as const,
		unread: false,
		recentRank: -1,
	}));
	return { tabs, activeId: `t${activeIndex}`, rulePainter: (text) => text, ...overrides };
}

/** Mouse event for hit testing; the component reads type, button, x, and y. */
function click(x: number, y: number) {
	return {
		type: "click" as const,
		button: "left" as const,
		x,
		y,
		screenX: x,
		screenY: y,
		width: 40,
		height: 4,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

/** Passive pointer motion; hover moves the cue and never activates a tab. */
function move(x: number, y: number) {
	return { ...click(x, y), type: "move" as const, button: "none" as const };
}

/** Layout assertions read the plain text; colors are asserted separately. */
function plain(text: string): string {
	return stripTerminalSequences(text);
}

describe("tab bar layout", () => {
	it("renders one row of chips and a full-width rule", () => {
		const bar = new TabBar(
			() => model(3, 1),
			() => {},
		);
		const lines = bar.render(80);
		expect(lines).toHaveLength(2);
		expect(plain(lines[0]!)).toBe(" - tab0  ▌- tab1   - tab2 ");
		expect(lines[1]).toBe("─".repeat(80));
	});

	it("separates chips with a single space", () => {
		const bar = new TabBar(
			() => model(2, 0),
			() => {},
		);
		const row = plain(bar.render(80)[0]!);
		expect(row).toBe("▌- tab0   - tab1 ");
		expect(row).not.toContain("│");
	});

	it("wraps indented under the first chip and caps the row count", () => {
		const bar = new TabBar(
			() => model(16, 15, { maxRows: 3 }),
			() => {},
		);
		const lines = bar.render(40).map(plain);
		expect(lines).toHaveLength(4);
		expect(lines[0]!.startsWith(" +7 … ")).toBe(true);
		// The active chip leads row 0; continuation rows align with the first chip column.
		expect(lines[1]!.indexOf("- tab")).toBe(lines[0]!.indexOf("- tab"));
		expect(lines.join("")).toContain("▌");
		expect(lines[3]).toBe("─".repeat(40));
		for (const line of lines.slice(0, 3)) expect(line.length).toBeLessThanOrEqual(40);
	});

	it("wraps under the first agent chip when a Home chip leads the bar", () => {
		const bar = new TabBar(
			() => model(20, 0, { maxRows: 3, home: { id: "home", label: "MixCode Home" } }),
			() => {},
		);
		const chipRows = bar
			.render(100)
			.map(plain)
			.filter((line) => line.includes("- tab"));
		expect(chipRows).toHaveLength(3);
		// Every row's first chip sits at the same column, past the Home chip and
		// its gutter.
		expect(chipRows.map((line) => line.indexOf("- tab"))).toEqual([16, 16, 16]);
	});

	it("counts the tabs hidden on the right on the last row", () => {
		const bar = new TabBar(
			() => model(16, 0, { maxRows: 3 }),
			() => {},
		);
		const lines = bar.render(40).map(plain);
		expect(lines[2]!.trimEnd().endsWith(" … +5")).toBe(true);
	});

	it("keeps the active chip visible when the tabs overflow", () => {
		const bar = new TabBar(
			() => model(16, 15, { maxRows: 3 }),
			() => {},
		);
		const lines = bar.render(40).map(plain);
		expect(lines.slice(0, 3).join("\n")).toContain("tab15");
	});
	it("fits the workspace in two rows, keeping the active chip and clickable More pinned on overflow", () => {
		const selected: string[] = [];
		const tabs = model(10, 9, { visibleTabLimit: 5, more: { id: TAB_BAR_MORE_ID, label: "⋯ 5 hidden" }, maxRows: 2 });
		tabs.tabs = tabs.tabs.map((tab, index) => ({
			...tab,
			recentRank: index === 8 ? 1 : -1,
			lastActivityAt: Date.now() - index * 1000,
		}));
		const bar = new TabBar(
			() => tabs,
			(id) => selected.push(id),
		);
		const wide = bar.render(44).map(plain);
		expect(wide).toHaveLength(3);
		expect(wide.join("")).toContain("tab9");
		expect(wide.join("")).toContain("⋯ 5 hidden");
		expect(wide.join("")).not.toContain("│");
		const rows = bar.render(28).map(plain);
		expect(rows).toHaveLength(3);
		const visibleAt28 = rows.join("").match(/tab\d/g) ?? [];
		expect(visibleAt28).toContain("tab9");
		expect(rows.join("")).toContain(`⋯ ${10 - visibleAt28.length} hidden`);
		expect(rows.join("")).not.toContain("… +");
		expect(rows[1]).not.toContain("- More");
		const moreRow = wide.findIndex((line) => line.includes("⋯"));
		bar.render(44);
		const x = wide[moreRow]!.indexOf("⋯");
		bar.handleMouse({ ...click(x, moreRow), type: "press" });
		expect(selected).toEqual([TAB_BAR_MORE_ID]);
	});

	it("keeps active, working, waiting, and unread tabs inline in stable order", () => {
		const tabs = model(10, 9, { visibleTabLimit: 5, more: { id: TAB_BAR_MORE_ID, label: "⋯ 5 hidden" }, maxRows: 2 });
		tabs.tabs = tabs.tabs.map((tab, i) => ({
			...tab,
			status: i === 3 ? "running" : "idle",
			waiting: i === 4,
			unread: i === 5,
			recentRank: i === 8 ? 1 : i === 7 ? 2 : -1,
			lastActivityAt: Date.now() - i * 1000,
		}));
		const bar = new TabBar(
			() => tabs,
			() => {},
		);
		// Original workspace order is preserved (no reordering), while active + working + waiting + unread + freshest survive.
		expect(bar.render(60).map(plain).join("").match(/tab\d/g)).toEqual(["tab0", "tab3", "tab4", "tab5", "tab9"]);
	});

	it("keeps revealedId inline even when candidates exceed visibleTabLimit and falls back when all tabs are stale", () => {
		const now = Date.now();
		const overLimit = model(10, 0, {
			visibleTabLimit: 4,
			revealedId: "t9",
			more: { id: TAB_BAR_MORE_ID, label: "⋯ 6 hidden" },
		});
		overLimit.tabs = overLimit.tabs.map((tab, index) => ({
			...tab,
			lastActivityAt: now - index * 1000,
		}));
		const overLimitRendered = new TabBar(
			() => overLimit,
			() => {},
		)
			.render(80)
			.map(plain)
			.join("");
		expect(overLimitRendered).toContain("tab0");
		expect(overLimitRendered).toContain("tab9");
		expect(overLimitRendered.match(/tab\d/g)).toEqual(["tab0", "tab1", "tab2", "tab9"]);

		const allStale = model(7, 999, {
			visibleTabLimit: 6,
			more: { id: TAB_BAR_MORE_ID, label: "⋯ 4 hidden" },
		});
		allStale.tabs = allStale.tabs.map((tab, index) => ({
			...tab,
			lastActivityAt: now - (10 + index) * 24 * 60 * 60 * 1000,
		}));
		const allStaleRendered = new TabBar(
			() => allStale,
			() => {},
		)
			.render(80)
			.map(plain)
			.join("");
		expect(allStaleRendered.match(/tab\d/g)).toEqual(["tab0", "tab1", "tab2"]);

		// Focusing one of the fallback tabs must keep all 3 fallback tabs visible instead of collapsing to 1.
		allStale.activeId = "t0";
		const allStaleFocused = new TabBar(
			() => allStale,
			() => {},
		)
			.render(80)
			.map(plain)
			.join("");
		expect(allStaleFocused.match(/tab\d/g)).toEqual(["tab0", "tab1", "tab2"]);
	});

	it("shows all tabs when the workspace has room, regardless of age", () => {
		const tabs = model(2, 0, { visibleTabLimit: 6 });
		tabs.tabs = tabs.tabs.map((tab) => ({
			...tab,
			lastActivityAt: Date.now() - 30 * 24 * 60 * 60 * 1000,
		}));
		const row = new TabBar(
			() => tabs,
			() => {},
		)
			.render(80)
			.map(plain)
			.join("");
		expect(row).toContain("tab0");
		expect(row).toContain("tab1");
		expect(row).not.toContain("hidden");
	});
	it("still enforces visibleTabLimit when open tabs are at or below the stale-hide threshold", () => {
		const tabs = model(4, 0, { visibleTabLimit: 2 });
		const row = new TabBar(
			() => tabs,
			() => {},
		)
			.render(80)
			.map(plain)
			.join("");
		expect(row.match(/tab\d/g)).toEqual(["tab0", "tab1"]);
	});
	it("hides ordinary tabs inactive for more than 7 days in a large workspace", () => {
		const tabs = model(8, 0, { visibleTabLimit: 8 });
		tabs.tabs = tabs.tabs.map((tab, index) => ({
			...tab,
			lastActivityAt: index === 0 ? Date.now() : Date.now() - 8 * 24 * 60 * 60 * 1000,
		}));
		const bar = new TabBar(
			() => tabs,
			() => {},
		);
		const row = bar.render(80).map(plain).join("");
		expect(row).toContain("tab0");
		expect(row).not.toContain("tab1");
		expect(row).not.toContain("tab2");
		expect(row).not.toContain("tab3");
	});

	it("marks a colored active chip inside its color pair", () => {
		const colored = model(2, 0);
		colored.tabs = [{ ...colored.tabs[0]!, color: "red" }, colored.tabs[1]!];
		const bar = new TabBar(
			() => colored,
			() => {},
		);
		const row = bar.render(80)[0]!;
		expect(row).toContain("▐");
		expect(row).not.toContain("▌");
		expect(row).not.toContain(theme.fg("success", "✓"));
	});

	it("uses muted tab colors in the terminal's color mode", () => {
		const colored = model(1, 0);
		colored.tabs = [{ ...colored.tabs[0]!, color: "red" }];
		const bar = new TabBar(
			() => colored,
			() => {},
		);

		const row = bar.render(80)[0]!;
		if (theme.getColorMode() === "truecolor") {
			expect(row).toContain("\x1b[48;2;127;63;69m");
			expect(row).toContain("\x1b[38;2;245;246;248m");
		} else {
			expect(row).toContain("\x1b[48;5;95m");
			expect(row).toContain("\x1b[38;5;255m");
		}
	});

	it("emphasizes a completed chip whatever its recency", () => {
		const bar = new TabBar(
			() => ({
				tabs: [
					{ id: "a", title: "done-tab", status: "done", unread: true, recentRank: -1 },
					{ id: "b", title: "idle-tab", status: "idle", unread: false, recentRank: -1 },
				],
				activeId: "b",
				rulePainter: (text) => text,
			}),
			() => {},
		);
		const row = bar.render(80)[0]!;
		expect(row).toContain("✓");
		expect(row).toContain(theme.bold(theme.fg("success", "done-tab")));
	});

	it("marks a tab parked on an extension dialog with a waiting glyph", () => {
		const waiting = model(2, 0);
		waiting.tabs = [{ ...waiting.tabs[0]!, waiting: true }, waiting.tabs[1]!];
		const bar = new TabBar(
			() => waiting,
			() => {},
		);
		const row = bar.render(80)[0]!;
		// A waiting tab reports the question instead of its idle status, and the waiting
		// color lands on the glyph itself.
		expect(plain(row)).toBe("▌? tab0   - tab1 ");
		expect(row).toContain(theme.fg("toolTitle", "?"));
	});

	it("keeps the error glyph ahead of the waiting mark", () => {
		const bar = new TabBar(
			() => ({
				tabs: [
					{ id: "a", title: "failed", status: "error", unread: true, waiting: true, recentRank: -1 },
					{ id: "b", title: "answered", status: "idle", unread: true, waiting: false, recentRank: -1 },
				],
				activeId: "b",
				rulePainter: (text) => text,
			}),
			() => {},
		);
		const row = plain(bar.render(80)[0]!);
		// A failed tab stays failed; a tab whose question was answered reads as done.
		expect(row).toContain("x failed");
		expect(row).toContain("✓ answered");
	});
});

describe("tab bar hover", () => {
	it("highlights the chip under the pointer without activating it", () => {
		const selected: string[] = [];
		const bar = new TabBar(
			() => model(3, 0),
			(id) => selected.push(id),
		);
		bar.render(80);

		// t1 sits in columns 9..16, between the active chip and the last one.
		expect(bar.handleMouse(move(10, 0))).toEqual({ handled: true, render: true });
		expect(bar.handleMouse(move(11, 0))).toEqual({ handled: true, render: false });
		const lines = bar.render(80);
		expect(plain(lines[0]!).trimEnd()).toBe("▌- tab0   - tab1   - tab2");
		// The cue covers the chip under the pointer and no other chip. The underline is
		// re-opened after every inner reset, so its first occurrence marks the cue's start.
		const cue = lines[0]!.indexOf("\x1b[4m");
		expect(cue).toBeGreaterThan(0);
		expect(plain(lines[0]!.slice(cue))).toContain(" - tab1 ");
		expect(plain(lines[0]!.slice(0, cue))).not.toContain(" - tab1 ");
		expect(lines[0]!.slice(cue)).toContain(hoverBackgroundOpen());
		expect(lines[0]!.slice(lines[0]!.indexOf("tab1"))).not.toContain("\x1b[4m");
		expect(selected).toEqual([]);
	});

	it("clears the cue when the pointer leaves the chips or the active tab changes", () => {
		let current = model(2, 0);
		const bar = new TabBar(
			() => current,
			() => {},
		);
		bar.render(80);
		expect(bar.handleMouse(move(10, 0))).toEqual({ handled: true, render: true });
		expect(bar.render(80)[0]).toContain("\x1b[4m");

		// The rule row holds no chip, so the move ends the hover.
		expect(bar.handleMouse(move(10, 1))).toEqual({ handled: true, render: true });
		expect(bar.render(80)[0]).not.toContain("\x1b[4m");

		expect(bar.handleMouse(move(10, 0))).toEqual({ handled: true, render: true });
		current = { ...current, activeId: "t1" };
		expect(bar.render(80)[0]).not.toContain("\x1b[4m");
	});
});

describe("tab bar clicks", () => {
	it("opens the menu once for an agent without selecting it or treating Home and More as agents", () => {
		const tabs = model(4, 0, {
			home: { id: "landing", label: "Home" },
			visibleTabLimit: 3,
			more: { id: TAB_BAR_MORE_ID, label: "⋯ 1 hidden" },
		});
		tabs.tabs = tabs.tabs.map((tab, i) =>
			i === 1 ? { ...tab, keepAlive: true, waiting: true, color: "cyan", title: "任务" } : tab,
		);
		const selected: string[] = [];
		const menus: string[] = [];
		const bar = new TabBar(
			() => tabs,
			(id) => selected.push(id),
			(id) => menus.push(id),
		);
		const rows = bar.render(25).map(plain);
		expect(rows.every((row) => visibleWidth(row) <= 25)).toBe(true);
		const target = (text: string) => {
			const y = rows.findIndex((row) => row.includes(text));
			expect(y).toBeGreaterThanOrEqual(0);
			const x = visibleWidth(rows[y]!.slice(0, rows[y]!.indexOf(text)));
			return { ...click(x, y), button: "right" as const };
		};
		const agent = target("?∞ 任务");
		expect(bar.handleMouse({ ...agent, type: "press" })).toEqual({ handled: true });
		bar.handleMouse({ ...agent, type: "release" });
		bar.handleMouse(agent);
		bar.handleMouse(target("Home"));
		bar.handleMouse(target("hidden"));
		bar.handleMouse(target("tab2"));
		expect(menus).toEqual(["t1", "t2"]);
		expect(selected).toEqual([]);
		const next = target("tab2");
		bar.handleMouse(click(next.x - 3, next.y));
		expect(selected).toEqual(["t2"]);
	});

	it("selects the focus mark after a title starting with an emoji modifier", () => {
		const selected: string[] = [];
		const bar = new TabBar(
			() => ({
				tabs: [
					{ id: "A", title: "\u{1F3FD}x", status: "idle", unread: false, recentRank: -1 },
					{ id: "B", title: "B", status: "idle", unread: false, recentRank: -1 },
				],
				activeId: "B",
			}),
			(id) => selected.push(id),
		);
		const row = plain(bar.render(40)[0]!);
		expect(row).toContain("▌- B");
		const focusX = visibleWidth(row.slice(0, row.indexOf("▌")));
		bar.handleMouse(click(focusX, 0));
		expect(selected).toEqual(["B"]);
	});

	it("maps a click in any row to the chip under the pointer", () => {
		const selected: string[] = [];
		const bar = new TabBar(
			() => model(16, 15, { maxRows: 3 }),
			(id) => selected.push(id),
		);
		const lines = bar.render(40).map(plain);
		expect(bar.handleMouse(click(9, 1))).toEqual({ handled: true });
		expect(selected).toHaveLength(1);
		expect(lines[1]).toContain(`- tab${selected[0]!.slice(1)}`);
		// The rule row and the area past the last chip are not clickable.
		expect(bar.handleMouse(click(9, 3))).toBeUndefined();
		expect(bar.handleMouse(click(90, 0))).toBeUndefined();
		expect(selected).toHaveLength(1);
	});

	it("renders nothing without tabs", () => {
		const bar = new TabBar(
			() => model(0, 0),
			() => {},
		);
		expect(bar.render(40)).toEqual([]);
	});

	it("returns 0 rows in compact mode when the default borderless composer owns status", () => {
		const bar = new TabBar(
			() =>
				model(2, 0, {
					compact: { statusMarkers: ["waiting", "done", "error"] },
				}),
			() => {},
		);
		expect(bar.render(60)).toEqual([]);
	});

	it("renders the 1-row zen separator rule when zen mode is active", () => {
		const bar = new TabBar(
			() =>
				model(2, 0, {
					zen: { statusMarkers: ["waiting", "done"] },
				}),
			() => {},
		);
		const lines = bar.render(60);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain(theme.fg("warning", "?"));
		expect(lines[0]).toContain(theme.fg("success", "✓"));
	});

	it("renders semantic status glyphs in the zen separator and filled mode badges on agent chrome", () => {
		const bar = new TabBar(
			() =>
				model(1, 0, {
					zen: { statusMarkers: ["waiting", "done", "error"] },
					agentChrome: { title: "Agent-01", vimMode: true, zenMode: true },
				}),
			() => {},
		);
		const lines = bar.render(60);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain(theme.fg("warning", "?"));
		expect(lines[0]).toContain(theme.fg("success", "✓"));
		expect(lines[0]).toContain(theme.fg("error", "×"));
		expect(lines[0]).toContain(theme.bg("selectedBg", theme.fg("borderAccent", theme.bold(" VIM "))));
		expect(lines[0]).toContain(theme.fg("dim", "· ZEN"));
	});
});

describe("tab bar overflow window equivalence", () => {
	function bruteForceVisibleRange(
		titles: readonly string[],
		preferred: number,
		width: number,
		maxRows: number,
		prefix: number,
	): { start: number; end: number } | undefined {
		const widths = titles.map((title) => 4 + title.length);
		const hintWidth = (side: "left" | "right", count: number) =>
			count <= 0 ? 0 : (side === "left" ? 5 : 4) + String(count).length;
		const fits = (start: number, end: number, budget: number): boolean => {
			let rows = 1;
			let used = 0;
			for (let i = start; i <= end; i += 1) {
				const w = widths[i]!;
				if (used > 0 && used + 1 + w > budget) {
					rows += 1;
					if (rows > maxRows || w > budget) return false;
					used = w;
				} else if (used === 0) {
					if (w > budget) return false;
					used = w;
				} else {
					used += 1 + w;
				}
			}
			return true;
		};

		let best: { start: number; end: number; visible: number; hiddenLeft: number; hiddenRight: number } | undefined;
		for (let start = 0; start <= preferred; start += 1) {
			for (let end = preferred; end < titles.length; end += 1) {
				const hiddenLeft = start;
				const hiddenRight = titles.length - 1 - end;
				const budget = Math.max(
					1,
					width - prefix - hintWidth("left", hiddenLeft) - hintWidth("right", hiddenRight),
				);
				if (!fits(start, end, budget)) continue;
				const cand = { start, end, visible: end - start + 1, hiddenLeft, hiddenRight };
				if (
					!best ||
					cand.visible > best.visible ||
					(cand.visible === best.visible &&
						Math.abs(cand.hiddenLeft - cand.hiddenRight) < Math.abs(best.hiddenLeft - best.hiddenRight)) ||
					(cand.visible === best.visible &&
						Math.abs(cand.hiddenLeft - cand.hiddenRight) === Math.abs(best.hiddenLeft - best.hiddenRight) &&
						cand.hiddenLeft < best.hiddenLeft)
				) {
					best = cand;
				}
			}
		}
		return best ? { start: best.start, end: best.end } : undefined;
	}

	it("matches brute-force optimal window across power-of-10 hint transitions and large tab counts", () => {
		const cases = [
			{ count: 25, preferred: 10, width: 55, maxRows: 2, home: false },
			{ count: 25, preferred: 14, width: 64, maxRows: 2, home: true },
			{ count: 40, preferred: 20, width: 80, maxRows: 3, home: true },
			{ count: 120, preferred: 100, width: 90, maxRows: 2, home: false },
			{ count: 120, preferred: 110, width: 70, maxRows: 3, home: true },
			{ count: 150, preferred: 75, width: 140, maxRows: 4, home: true },
		];

		for (const testCase of cases) {
			const titles = Array.from({ length: testCase.count }, (_, i) => `t${i}-${"x".repeat(i % 5)}`);
			const home = testCase.home ? { id: "home", label: "MixCode Home" } : undefined;
			const bar = new TabBar(
				() => ({
					tabs: titles.map((title, i) => ({
						id: `t${i}`,
						title,
						status: "idle" as const,
						unread: false,
						recentRank: -1,
					})),
					activeId: `t${testCase.preferred}`,
					rulePainter: (text) => text,
					maxRows: testCase.maxRows,
					...(home ? { home } : {}),
				}),
				() => {},
			);
			const lines = bar.render(testCase.width).map(plain);
			const chipRows = lines.slice(0, -1).join("\n");
			const fullHomePrefix = home ? ` ${home.label} `.length + 1 : 0;
			const abbreviated = home !== undefined && ` ${home.label} `.length / Math.max(1, testCase.width) > 0.15;
			const prefix = home ? (abbreviated ? " H ".length + 1 : fullHomePrefix) : 0;
			const expected = bruteForceVisibleRange(titles, testCase.preferred, testCase.width, testCase.maxRows, prefix)!;

			expect(chipRows).toContain(`- ${titles[expected.start]} `);
			expect(chipRows).toContain(`- ${titles[expected.end]} `);
			if (expected.start > 0) expect(chipRows).toContain(`+${expected.start} …`);
			if (expected.end < testCase.count - 1) expect(chipRows).toContain(`… +${testCase.count - 1 - expected.end}`);
		}
	});

	it("renders and hit-tests 120 CJK/shimmer tabs within terminal width end to end", () => {
		const clicked: string[] = [];
		const tabs = Array.from({ length: 120 }, (_, i) => ({
			id: `t${i}`,
			title: i % 3 === 0 ? `任务${i}` : `worker-${i}`,
			status: i % 5 === 0 ? ("running" as const) : ("idle" as const),
			unread: i % 4 === 0,
			recentRank: i === 59 ? 0 : -1,
			color: i % 7 === 0 ? ("cyan" as const) : undefined,
			activatedAt: i === 60 ? Date.now() - 400 : undefined,
		}));
		const bar = new TabBar(
			() => ({
				tabs,
				activeId: "t60",
				home: { id: "home", label: "MixCode Home" },
				rulePainter: (text) => text,
				maxRows: 2,
			}),
			(id) => clicked.push(id),
		);

		const width = 90;
		const lines = bar.render(width);
		expect(lines.length).toBe(3); // 2 chip rows + rule row
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		const row0Plain = plain(lines[0]!);
		// Home chip sits at x=0..2 (" H "), clicking it selects "home".
		bar.handleMouse({ ...click(1, 0), type: "press" });
		bar.handleMouse(click(1, 0));
		// Clicking inside the active chip's rendered title selects "t60".
		const activeRow = lines.slice(0, -1).findIndex((line) => plain(line).includes("任务60"));
		expect(activeRow).toBeGreaterThanOrEqual(0);
		const activePlain = plain(lines[activeRow]!);
		const beforeActive = activePlain.slice(0, activePlain.indexOf("任务60"));
		const activeX = visibleWidth(beforeActive);
		bar.handleMouse({ ...click(activeX, activeRow), type: "press" });
		bar.handleMouse(click(activeX, activeRow));

		expect(row0Plain).toContain(" H ");
		expect(clicked).toEqual(["home", "t60"]);
	});
});
