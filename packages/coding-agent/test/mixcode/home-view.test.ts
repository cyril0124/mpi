import { stripTerminalSequences, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it } from "vitest";
import {
	createHomeSelection,
	moveHomeSelection,
	visibleRosterIndices,
} from "../../src/core/mixcode/home/home-state.ts";
import { type HomeCard, renderSegmentedMeter } from "../../src/modes/interactive/components/mixcode/home/home-model.ts";
import {
	type HomeAction,
	HomeView,
	type HomeViewModel,
} from "../../src/modes/interactive/components/mixcode/home/home-view.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

/**
 * Startup loading strategy: the roster lists the whole persisted layout from the
 * first frame, and a tab still coming up names the phase it is on.
 */
beforeEach(() => {
	initTheme("dark");
});

/** A live idle card, the shape the mode builds for a ready tab. */
function idleCard(id: string, title: string): HomeCard {
	return { id, title, status: "idle", unread: false, tokens: 100, contextWindow: 1000 };
}

/** A persisted tab still being restored; no runtime, so no model or tokens yet. */
function placeholderCard(id: string, title: string, loadingPhase?: HomeCard["loadingPhase"]): HomeCard {
	return { id, title, status: "loading", unread: false, loadingPhase, tokens: null, contextWindow: 0 };
}

/** Render one Home frame at a width that keeps the stacked layout. */
function render(model: Partial<HomeViewModel>): string {
	const view = new HomeView({
		getModel: () => ({
			version: "0.0.0-test",
			workdir: "/tmp",
			workingCount: 0,
			waitingCount: 0,
			agents: [],
			selectedIndex: 0,
			nonIdleOnly: false,
			overlayOpen: false,
			...model,
		}),
		getHeight: () => undefined,
		onAction: () => {},
	});
	return stripTerminalSequences(view.render(100).join("\n"));
}

describe("Home loading cards", () => {
	it("lists every persisted tab on the first frame, with its phase chip", () => {
		const frame = render({
			agents: [
				{ card: placeholderCard("s1", "Agent-01", "session"), messages: [] },
				{ card: placeholderCard("s2", "Agent-02", "resources"), messages: [] },
				{ card: placeholderCard("s3", "Agent-03"), messages: [] },
				{ card: idleCard("s4", "Agent-04"), messages: [] },
			],
		});
		expect(frame).toContain("Agent-01");
		expect(frame).toContain("Agent-02");
		expect(frame).toContain("Agent-03");
		expect(frame).toContain("Agent-04");
		expect(frame).toContain("[session]");
		expect(frame).toContain("[resources]");
		// A tab waiting its turn, with no phase assigned yet, falls back to the generic label.
		expect(frame).toContain("[loading]");
	});

	it("does not paint a loading phase on a ready tab", () => {
		const frame = render({ agents: [{ card: idleCard("s1", "Agent-01"), messages: [] }] });
		expect(frame).toContain("[idle]");
		expect(frame).not.toContain("[loading]");
	});

	it("names the tabs parked on an extension dialog, phase chip or not", () => {
		const frame = render({
			waitingCount: 2,
			agents: [
				// A restore parked on a `session_start` dialog reports the question, not the phase.
				{ card: { ...placeholderCard("s1", "Agent-01", "resources"), waiting: true }, messages: [] },
				{ card: { ...idleCard("s2", "Agent-02"), waiting: true }, messages: [] },
			],
		});
		expect(frame).toContain("2 input");
		expect(frame).not.toContain("[resources]");
		expect(frame.match(/\[input\]/g)).toHaveLength(2);
	});

	it("renders the AGENTS badge, clickable back-to-Home button, and kept return hint", () => {
		const actions: HomeAction[] = [];
		const view = new HomeView({
			getModel: () => ({
				version: "0.0.0-test",
				workdir: "/tmp",
				workingCount: 0,
				waitingCount: 0,
				agents: [{ card: idleCard("s1", "Agent-01"), messages: [] }],
				selectedIndex: 0,
				nonIdleOnly: false,
				overlayOpen: false,
			}),
			getHeight: () => 24,
			onAction: (action) => actions.push(action),
		});

		const lines = view.render(100).map((line) => stripTerminalSequences(line));
		const frame = lines.join("\n");
		expect(frame).toContain(" AGENTS (1) ");
		expect(frame).toContain("[ ← Home ]");
		expect(frame).toContain("←: Home");

		const backRow = lines.findIndex((line) => line.includes("[ ← Home ]"));
		const backX = lines[backRow]!.indexOf("[ ← Home ]");
		const badgeX = lines[backRow]!.indexOf(" AGENTS (1) ");
		expect(backX).toBeLessThan(badgeX);
		const mouse = (type: TuiMouseEvent["type"]): TuiMouseEvent => ({
			type,
			button: "left",
			x: backX + 2,
			y: backRow,
			screenX: backX + 2,
			screenY: backRow,
			width: 100,
			height: 24,
			shift: false,
			alt: false,
			ctrl: false,
		});
		view.handleMouse(mouse("press"));
		view.handleMouse(mouse("release"));
		expect(actions).toEqual(["home"]);

		// Even on a narrow terminal, the return hint stays visible in the kept slots.
		const narrow = view
			.render(44)
			.map((line) => stripTerminalSequences(line))
			.join("\n");
		expect(narrow).toContain("←: Home");
	});
});

describe("Agents overview styling and grouped navigation", () => {
	function boardAgents(): HomeViewModel["agents"] {
		return [
			{
				card: {
					id: "idle-1",
					title: "Idle Session",
					status: "idle",
					unread: false,
					model: "deepseek-v4",
					workdir: "/tmp/repo",
					tokens: 18_400,
					contextWindow: 200_000,
				},
				messages: [{ role: "assistant", text: "Standing by" }],
			},
			{
				card: {
					id: "failed-1",
					title: "Broken Build",
					status: "error",
					unread: false,
					model: "deepseek-v4",
					workdir: "/tmp/repo",
					tokens: 9_000,
					contextWindow: 200_000,
				},
				messages: [{ role: "assistant", text: "Compile failed" }],
			},
			{
				card: {
					id: "done-1",
					title: "Research Note",
					status: "done",
					unread: true,
					model: "grok-4.6",
					workdir: "/tmp/repo",
					tokens: 42_000,
					contextWindow: 200_000,
				},
				messages: [{ role: "assistant", text: "Found the root cause" }],
			},
			{
				card: {
					id: "work-1",
					title: "Audit Worker",
					status: "running",
					unread: false,
					model: "deepseek-v4",
					workdir: "/tmp/repo",
					tokens: 52_000,
					contextWindow: 200_000,
				},
				messages: [
					{ role: "user", text: "Check parser edge cases" },
					{ role: "assistant", text: "Scanning lexer invariants" },
				],
			},
			{
				card: {
					id: "wait-1",
					title: "Deploy Approval",
					status: "idle",
					unread: false,
					waiting: true,
					model: "deepseek-v4",
					workdir: "/tmp/repo",
					tokens: 12_000,
					contextWindow: 200_000,
				},
				messages: [{ role: "assistant", text: "Confirm release?" }],
			},
		];
	}

	it("orders visible roster indices and keyboard selection by the 5 board groups", () => {
		const tabs = boardAgents().map((entry) => entry.card);
		const orderedIds = visibleRosterIndices(false, tabs).map((index) => tabs[index]!.id);
		expect(orderedIds).toEqual(["wait-1", "work-1", "done-1", "failed-1", "idle-1"]);

		const nonIdleIds = visibleRosterIndices(true, tabs).map((index) => tabs[index]!.id);
		expect(nonIdleIds).toEqual(["wait-1", "work-1", "done-1", "failed-1"]);

		const state = createHomeSelection();
		state.selectedIndex = 4; // wait-1 (first visual row)
		moveHomeSelection(state, tabs, 1);
		expect(tabs[state.selectedIndex]!.id).toBe("work-1");
		moveHomeSelection(state, tabs, 1);
		expect(tabs[state.selectedIndex]!.id).toBe("done-1");
		moveHomeSelection(state, tabs, 1);
		expect(tabs[state.selectedIndex]!.id).toBe("failed-1");
		moveHomeSelection(state, tabs, 1);
		expect(tabs[state.selectedIndex]!.id).toBe("idle-1");
	});

	it("renders rounded Agents frame, 5 state groups, segmented meters, and exact line widths in split and stacked layouts", () => {
		const agents = boardAgents();
		const makeView = (height: number) =>
			new HomeView({
				getModel: () => ({
					version: "1.8.0",
					workdir: "/tmp/repo",
					workingCount: 1,
					waitingCount: 1,
					agents,
					selectedIndex: 3, // Audit Worker
					nonIdleOnly: false,
					overlayOpen: false,
				}),
				getHeight: () => height,
				onAction: () => {},
			});

		for (const width of [44, 80, 100, 120]) {
			const lines = makeView(28).render(width);
			expect(lines.length).toBe(28);
			for (const line of lines) {
				expect(visibleWidth(line)).toBe(width);
			}
		}

		const wide = stripTerminalSequences(makeView(28).render(120).join("\n"));
		expect(wide).toContain("╭─ Agents");
		expect(wide).toContain("1 working · 1 input");
		expect(wide).toContain("Needs you (1)");
		expect(wide).toContain("Working (1)");
		expect(wide).toContain("Completed (1)");
		expect(wide).toContain("Failed (1)");
		expect(wide).toContain("Idle (1)");
		expect(wide).toContain("Board ");
		expect(wide).toContain("5 total");
		expect(wide).toContain("Usage ");
		expect(wide).toContain("Model: deepseek-v4");
		expect(wide).toContain("Scanning lexer invariants");
		expect(wide).toContain("→/Enter: attach");
		expect(wide).not.toContain("Enter: send");

		// Verify group headers appear in urgency order.
		const needsPos = wide.indexOf("Needs you (1)");
		const workingPos = wide.indexOf("Working (1)");
		const completedPos = wide.indexOf("Completed (1)");
		const failedPos = wide.indexOf("Failed (1)");
		const idlePos = wide.indexOf("Idle (1)");
		expect(needsPos).toBeLessThan(workingPos);
		expect(workingPos).toBeLessThan(completedPos);
		expect(completedPos).toBeLessThan(failedPos);
		expect(failedPos).toBeLessThan(idlePos);

		// Stacked layout (< 96 cols) still frames the board and shows the Board meter.
		const stacked = stripTerminalSequences(makeView(28).render(80).join("\n"));
		expect(stacked).toContain("╭─ Agents");
		expect(stacked).toContain("Board ");
		expect(stacked).toContain("5 total");
	});

	it("keeps framed heading buttons (+ New session, [ Resume ]) aligned with mouse hit-testing", () => {
		const actions: HomeAction[] = [];
		const view = new HomeView({
			getModel: () => ({
				version: "1.8.0",
				workdir: "/tmp/repo",
				workingCount: 0,
				waitingCount: 0,
				agents: boardAgents(),
				selectedIndex: 0,
				nonIdleOnly: false,
				overlayOpen: false,
			}),
			getHeight: () => 28,
			onAction: (action) => actions.push(action),
		});

		const lines = view.render(120).map((line) => stripTerminalSequences(line));
		const resumeRow = lines.findIndex((line) => line.includes("[ Resume ]"));
		expect(resumeRow).toBeGreaterThan(0);
		const resumeX = lines[resumeRow]!.indexOf("[ Resume ]");
		const click = (x: number, y: number, type: TuiMouseEvent["type"]): TuiMouseEvent => ({
			type,
			button: "left",
			x,
			y,
			screenX: x,
			screenY: y,
			width: 120,
			height: 28,
			shift: false,
			alt: false,
			ctrl: false,
		});
		view.handleMouse(click(resumeX + 2, resumeRow, "press"));
		view.handleMouse(click(resumeX + 2, resumeRow, "release"));
		expect(actions).toEqual(["resume"]);
	});

	it("fits renderSegmentedMeter strictly within narrow and wide budgets without NaN", () => {
		for (const width of [12, 24, 50]) {
			const line = renderSegmentedMeter({
				label: "Board",
				segments: [
					{ value: 1, paint: (s) => s },
					{ value: 2, paint: (s) => s },
				],
				total: 5,
				summary: "5 total",
				width,
			});
			expect(visibleWidth(line)).toBe(width);
			expect(line).not.toContain("NaN");
		}
		const empty = renderSegmentedMeter({
			label: "Usage",
			segments: [],
			total: 0,
			summary: "?/?",
			width: 30,
		});
		expect(visibleWidth(empty)).toBe(30);
	});

	it("keeps repeated frame rendering cheap on an unchanged snapshot", () => {
		const agents = boardAgents();
		const view = new HomeView({
			getModel: () => ({
				version: "1.8.0",
				workdir: "/tmp/repo",
				workingCount: 1,
				waitingCount: 1,
				agents,
				selectedIndex: 3,
				nonIdleOnly: false,
				overlayOpen: false,
			}),
			getHeight: () => 28,
			onAction: () => {},
		});
		// Warm preview cache on first frame, then measure 100 cached renders.
		view.render(120);
		const start = performance.now();
		for (let i = 0; i < 100; i++) {
			view.render(120);
		}
		const elapsedMs = performance.now() - start;
		expect(elapsedMs).toBeLessThan(500);
	});
});
