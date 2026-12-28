import { stripTerminalSequences, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it } from "vitest";
import {
	createHomeSelection,
	moveHomeSelection,
	setHomeSurface,
	visibleRosterIndices,
} from "../../src/core/mixcode/home/home-state.ts";
import type { AgentTab } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import { type HomeCard, renderSegmentedMeter } from "../../src/modes/interactive/components/mixcode/home/home-model.ts";
import {
	type HomeAction,
	HomeView,
	type HomeViewModel,
} from "../../src/modes/interactive/components/mixcode/home/home-view.ts";
import { HomeController, type HomeControllerHost } from "../../src/modes/interactive/mixcode/home/home-controller.ts";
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
		expect(wide).toContain("deepseek-v4 · /tmp/repo");
		expect(wide).toContain("─ Recent ");
		expect(wide).toContain("▎ Check parser edge cases");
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

	it.each([44, 80, 120])(
		"toggles keep-alive for the selected deferred agent without attaching at %i columns",
		(width) => {
			const homeSelection = createHomeSelection();
			setHomeSurface(homeSelection, "agents");
			homeSelection.selectedIndex = 1;
			const tab = {
				id: "deferred",
				title: "构建任务",
				color: "cyan",
				status: "idle",
				unread: false,
				keepAlive: false,
			};
			const other = { ...tab, id: "other", title: "Background" };
			const writes: [string, boolean][] = [];
			let overlay = false;
			const controller = new HomeController({
				tabManager: {
					list: () => [tab, other],
					setKeepAlive(id: string, enabled: boolean) {
						writes.push([id, enabled]);
						tab.keepAlive = enabled;
					},
				},
				restoringTabs: [
					{ id: "pending", title: "Restoring", keepAlive: true },
					{ id: tab.id, title: tab.title },
					{ id: other.id, title: other.title },
				],
				version: "1.0.0",
				homeSelection,
				homeRoster: () => controller.roster(),
				homeRosterEntry: (agent: AgentTab) => controller.rosterEntry(agent),
				tabWaitingForInput: () => false,
				displayWorkdir: () => "/tmp/repo",
				displayOverride: () => undefined,
				ui: { hasOverlay: () => overlay, hasCapturingOverlay: () => overlay, requestRender: () => {} },
			} as unknown as HomeControllerHost);
			const view = new HomeView({
				getModel: () => controller.getViewModel(),
				getHeight: () => 26,
				onAction: (action) => void controller.runAction(action),
			});
			const frame = () =>
				view.render(width).map((line) => {
					expect(visibleWidth(line)).toBe(width);
					return stripTerminalSequences(line);
				});
			const mouse = (type: TuiMouseEvent["type"], state: string): TuiMouseEvent => {
				const lines = frame();
				const label = `[ Keep alive: ${state} ]`;
				const y = lines.findIndex((line) => line.includes(label));
				expect(y).toBeGreaterThan(0);
				const x = visibleWidth(lines[y]!.slice(0, lines[y]!.indexOf(label))) + 3;
				return {
					type,
					button: "left",
					x,
					y,
					screenX: x,
					screenY: y,
					width,
					height: 26,
					shift: false,
					alt: false,
					ctrl: false,
				};
			};
			expect(frame().join("\n")).toContain("∞ Restoring");
			view.handleMouse(mouse("press", "off"));
			const release = mouse("release", "off");
			view.handleMouse(release);
			view.handleMouse({ ...release, type: "click" });
			expect(writes).toEqual([[tab.id, true]]);
			expect(frame().join("\n")).toContain("-∞ 构建任务");
			view.handleMouse(mouse("press", "on"));
			homeSelection.selectedIndex = 2;
			view.handleMouse(release);
			homeSelection.selectedIndex = 0;
			expect(frame().join("\n")).not.toContain("Keep alive:");
			homeSelection.selectedIndex = 1;
			view.handleMouse(mouse("press", "on"));
			overlay = true;
			frame();
			view.handleMouse(release);
			overlay = false;
			expect(writes).toEqual([[tab.id, true]]);
			view.handleMouse(mouse("press", "on"));
			view.handleMouse(mouse("release", "on"));
			expect(writes).toEqual([
				[tab.id, true],
				[tab.id, false],
			]);
			expect(frame().join("\n")).not.toContain("∞ 构建任务");
		},
	);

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

	it("supports hover, click to select, re-click/double-click to attach, drag cancel, and wheel scrolling in split and stacked layouts", () => {
		const agents = boardAgents();
		let selectedIndex = 4; // wait-1 (first visual row)
		let overlayOpen = false;
		const attached: number[] = [];
		const wheelSteps: number[] = [];

		const view = new HomeView({
			getModel: () => ({
				version: "1.8.0",
				workdir: "/tmp/repo",
				workingCount: 1,
				waitingCount: 1,
				agents,
				selectedIndex,
				nonIdleOnly: false,
				overlayOpen,
			}),
			getHeight: () => 28,
			onAction: () => {},
			onSelectAgent: (index) => {
				selectedIndex = index;
			},
			onAttachAgent: (index) => {
				selectedIndex = index;
				attached.push(index);
			},
			onWheel: (delta) => {
				wheelSteps.push(delta);
				const order = visibleRosterIndices(
					false,
					agents.map((entry) => entry.card),
				);
				const pos = Math.max(0, order.indexOf(selectedIndex));
				const next = Math.max(0, Math.min(order.length - 1, pos + delta));
				if (next === pos) return false;
				selectedIndex = order[next]!;
				return true;
			},
		});

		const mouse = (
			type: TuiMouseEvent["type"],
			x: number,
			y: number,
			extra: Partial<Pick<TuiMouseEvent, "button" | "wheelDelta" | "clickCount">> = {},
		): TuiMouseEvent => ({
			type,
			button: extra.button ?? (type === "move" || type === "wheel" ? "none" : "left"),
			x,
			y,
			screenX: x,
			screenY: y,
			width: 120,
			height: 28,
			shift: false,
			alt: false,
			ctrl: false,
			...(extra.wheelDelta === undefined ? {} : { wheelDelta: extra.wheelDelta }),
			...(extra.clickCount === undefined ? {} : { clickCount: extra.clickCount }),
		});

		// Split layout (120 cols): locate roster rows and right-hand preview coordinates.
		const rawBeforeHover = view.render(120);
		const lines = rawBeforeHover.map((line) => stripTerminalSequences(line));
		const auditRow = lines.findIndex((line) => line.includes("Audit Worker"));
		const auditX = lines[auditRow]!.indexOf("Audit Worker");
		const researchRow = lines.findIndex((line) => line.includes("Research Note"));
		const researchX = lines[researchRow]!.indexOf("Research Note");
		const groupHeaderRow = lines.findIndex((line) => line.includes("Working (1)"));
		const previewRow = lines.findIndex((line) => line.includes("deepseek-v4 · /tmp/repo"));
		const previewX = lines[previewRow]!.indexOf("deepseek-v4 · /tmp/repo");

		// Hovering a roster row paints underline without changing selection, and moving within the same row stays handled.
		expect(rawBeforeHover[auditRow]).not.toContain("\x1b[4m");
		expect(view.handleMouse(mouse("move", auditX, auditRow))).toEqual({ handled: true, render: true });
		expect(selectedIndex).toBe(4);
		const rawHovered = view.render(120);
		expect(rawHovered[auditRow]).toContain("\x1b[4m");
		expect(view.handleMouse(mouse("move", auditX + 2, auditRow))).toEqual({ handled: true, render: false });

		// Leaving the row clears hover.
		expect(view.handleMouse(mouse("move", -1, -1))).toEqual({ handled: true, render: true });
		expect(view.render(120)[auditRow]).not.toContain("\x1b[4m");

		// Single click on an unselected row selects it without attaching.
		expect(view.handleMouse(mouse("press", auditX, auditRow))).toEqual({ handled: true, render: false });
		view.handleMouse(mouse("release", auditX, auditRow));
		expect(view.handleMouse(mouse("click", auditX, auditRow, { clickCount: 1 }))).toEqual({
			handled: true,
			render: true,
		});
		expect(selectedIndex).toBe(3); // Audit Worker
		expect(attached).toEqual([]);

		// Re-clicking the already-selected row attaches to it.
		view.render(120);
		view.handleMouse(mouse("press", auditX, auditRow));
		view.handleMouse(mouse("release", auditX, auditRow));
		view.handleMouse(mouse("click", auditX, auditRow, { clickCount: 1 }));
		expect(attached).toEqual([3]);

		// Double-clicking an unselected row attaches directly.
		view.handleMouse(mouse("press", researchX, researchRow));
		view.handleMouse(mouse("release", researchX, researchRow));
		view.handleMouse(mouse("click", researchX, researchRow, { clickCount: 2 }));
		expect(selectedIndex).toBe(2); // Research Note
		expect(attached).toEqual([3, 2]);

		// Pressing on a row and dragging cancels the gesture.
		view.render(120);
		view.handleMouse(mouse("press", auditX, auditRow));
		view.handleMouse(mouse("drag", auditX + 3, auditRow));
		view.handleMouse(mouse("release", auditX + 3, auditRow));
		expect(selectedIndex).toBe(2);

		// Group headers and right-hand preview cells do not claim press (preserving text selection).
		expect(view.handleMouse(mouse("press", auditX, groupHeaderRow))).toBeUndefined();
		expect(view.handleMouse(mouse("press", previewX, previewRow))).toBeUndefined();

		// Wheel down and wheel up step selection without wrapping past boundaries.
		selectedIndex = 4; // wait-1 (index 0 in visual order)
		expect(view.handleMouse(mouse("wheel", previewX, previewRow, { wheelDelta: -3 }))).toEqual({
			handled: true,
			render: false,
		});
		expect(selectedIndex).toBe(4);
		expect(view.handleMouse(mouse("wheel", auditX, auditRow, { wheelDelta: 3 }))).toEqual({
			handled: true,
			render: true,
		});
		expect(selectedIndex).toBe(3); // work-1
		expect(wheelSteps).toEqual([-1, 1]);

		// Stacked layout (80 cols, Board meter above roster) keeps click coordinates aligned.
		const stackedLines = view.render(80).map((line) => stripTerminalSequences(line));
		const stackedIdleRow = stackedLines.findIndex((line) => line.includes("Idle Session"));
		const stackedIdleX = stackedLines[stackedIdleRow]!.indexOf("Idle Session");
		view.handleMouse(mouse("press", stackedIdleX, stackedIdleRow));
		view.handleMouse(mouse("release", stackedIdleX, stackedIdleRow));
		view.handleMouse(mouse("click", stackedIdleX, stackedIdleRow, { clickCount: 1 }));
		expect(selectedIndex).toBe(0); // idle-1

		// Opening an overlay clears roster hit targets so clicks cannot land behind it.
		overlayOpen = true;
		view.render(120);
		expect(view.handleMouse(mouse("press", auditX, auditRow))).toBeUndefined();
	});

	it("clamps wheel movement and guards click selection/attach in HomeController", () => {
		const homeSelection = createHomeSelection();
		setHomeSurface(homeSelection, "agents");
		const activated: string[] = [];
		let renders = 0;
		const tabs = [
			{ id: "idle-1", status: "idle", unread: false, tab: { id: "idle-1" } as AgentTab },
			{ id: "work-1", status: "running", unread: false, tab: { id: "work-1" } as AgentTab },
			{ id: "wait-1", status: "idle", unread: false, waiting: true, tab: { id: "wait-1" } as AgentTab },
		];
		let overlay = false;
		const controller = new HomeController({
			tabManager: {} as HomeControllerHost["tabManager"],
			homeSelection,
			ui: {
				hasOverlay: () => overlay,
				hasCapturingOverlay: () => overlay,
				requestRender: () => {
					renders += 1;
				},
			} as HomeControllerHost["ui"],
			homeRoster: () => tabs,
			activateTab: async (tab: AgentTab) => {
				activated.push(tab.id);
			},
		} as unknown as HomeControllerHost);

		// Visual order is [wait-1 (2), work-1 (1), idle-1 (0)].
		homeSelection.selectedIndex = 2;
		expect(controller.handleWheel(-1)).toBe(false);
		expect(homeSelection.selectedIndex).toBe(2);

		expect(controller.handleWheel(1)).toBe(true);
		expect(homeSelection.selectedIndex).toBe(1);
		expect(controller.handleWheel(1)).toBe(true);
		expect(homeSelection.selectedIndex).toBe(0);
		// Clamped at bottom: no wrap back to wait-1.
		expect(controller.handleWheel(1)).toBe(false);
		expect(homeSelection.selectedIndex).toBe(0);

		// Non-idle filter rejects clicking hidden idle row, allows visible rows.
		homeSelection.nonIdleOnly = true;
		homeSelection.selectedIndex = 2;
		expect(controller.handleSelectIndex(0)).toBe(false);
		expect(controller.handleSelectIndex(1)).toBe(true);
		expect(homeSelection.selectedIndex).toBe(1);

		expect(controller.handleAttachIndex(2)).toBe(true);
		expect(homeSelection.selectedIndex).toBe(2);
		expect(activated).toEqual(["wait-1"]);

		// Overlay blocks wheel and clicks.
		overlay = true;
		expect(controller.handleWheel(1)).toBe(false);
		expect(controller.handleAttachIndex(1)).toBe(false);
		expect(renders).toBeGreaterThan(0);
	});

	it("renders styled message previews with calm user surfaces, semantic tool summaries, rail code blocks, and recency hierarchy", () => {
		const view = new HomeView({
			getModel: () => ({
				version: "1.10.0",
				workdir: "/tmp/repo",
				workingCount: 1,
				waitingCount: 0,
				agents: [
					{
						card: {
							id: "styled-1",
							title: "Preview Worker",
							status: "running",
							unread: false,
							model: "deepseek-v4",
							workdir: "/tmp/repo",
							tokens: 21_000,
							contextWindow: 200_000,
						},
						messages: [
							{ role: "user", text: "Old turn prompt" },
							{ role: "assistant", text: "Old turn answer" },
							{ role: "user", text: "Fix the hover bug\nin `home-view.ts`" },
							{ role: "tool", text: "read home-view.ts", toolName: "read" },
							{ role: "assistant", text: "   " },
							{ role: "tool", text: "edit home-view.ts", toolName: "edit" },
							{ role: "tool", text: "vitest home-view.test.ts", toolName: "bash" },
							{
								role: "assistant",
								text: "## Summary\n\n- Updated `hitRegion` bounds for [PR #42](https://example.com/pr/42)\n- Added **unit** tests\n\n```ts\nconst ok = true;\n```",
							},
						],
					},
				],
				selectedIndex: 0,
				nonIdleOnly: false,
				overlayOpen: false,
			}),
			getHeight: () => 26,
			onAction: () => {},
		});

		const wideRaw = view.render(120);
		expect(wideRaw.length).toBe(26);
		for (const line of wideRaw) {
			expect(visibleWidth(line)).toBe(120);
		}
		const widePlain = wideRaw.map((line) => stripTerminalSequences(line)).join("\n");
		// Title and status share one row; model and workdir share one compact row.
		expect(widePlain).toMatch(/Preview Worker\s+● Working/);
		expect(widePlain).toContain("deepseek-v4 · /tmp/repo");
		expect(widePlain).toContain("─ Recent ");
		// User lines carry the crisp left bar without `user:` hanging indent.
		expect(widePlain).toContain("▎ Fix the hover bug");
		expect(widePlain).toContain("▎ in `home-view.ts`");
		expect(widePlain).not.toContain("user:");
		expect(widePlain).not.toContain("assistant:");
		// Consecutive tools collapse across an empty assistant message into a semantic summary.
		expect(widePlain).toContain("↳ 3 tools · read, edit, bash");
		// Assistant markdown preserves line breaks, formats links/bullets, and renders code blocks on a rail without backticks.
		expect(widePlain).toContain("Summary");
		expect(widePlain).not.toContain("## Summary");
		expect(widePlain).toContain("• Updated hitRegion bounds for PR #42");
		expect(widePlain).not.toContain("https://example.com/pr/42");
		expect(widePlain).toContain("• Added unit tests");
		expect(widePlain).toContain("│ const ok = true;");
		expect(widePlain).not.toContain("```");

		// Stacked layout reclaims spare rows, shows a titled rule, and matches split styling.
		const stackedRaw = view.render(60);
		expect(stackedRaw.length).toBe(26);
		for (const line of stackedRaw) {
			expect(visibleWidth(line)).toBe(60);
		}
		const stackedPlain = stackedRaw.map((line) => stripTerminalSequences(line)).join("\n");
		expect(stackedPlain).toContain("─ Preview Worker ");
		expect(stackedPlain).toContain("▎ Fix the hover bug");
		expect(stackedPlain).toContain("↳ 3 tools · read, edit, bash");
		expect(stackedPlain).not.toContain("...");
	});
});
