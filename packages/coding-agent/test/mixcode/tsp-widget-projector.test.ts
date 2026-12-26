import {
	Box,
	type Component,
	Container,
	MouseRegion,
	normalizeTspCapabilities,
	Text,
	type TspNode,
	type TspRenderContext,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { createInlineWidgetTabState } from "../../src/modes/interactive/components/mixcode/inline-widgets/inline-widgets.ts";
import {
	classifyWidgetRenderMode,
	dispatchTspWidgetRowClick,
	needsMonospaceAnsi,
	parseAnsiWidgetLine,
	projectWidgetDrawerNode,
	TSP_WIDGET_CARD_PREVIEW_LINES,
	TSP_WIDGET_ROW_CLICK_ACTION,
	TspWidgetProjector,
	type TspWidgetRowHit,
	tspDockWidgetBudget,
} from "../../src/modes/interactive/mixcode/tsp/widget-projector.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";

function makeContext(cols = 120, rows = 40, dark = true, extraKinds: readonly string[] = []): TspRenderContext {
	return {
		cols,
		rows,
		dark,
		reduceMotion: false,
		hour12: false,
		registerBlob: () => "blob:test",
		capabilities: normalizeTspCapabilities({
			r: "hello",
			v: 1,
			cols,
			dark,
			hour12: false,
			kinds: [
				"col",
				"row",
				"card",
				"section",
				"status",
				"seg",
				"text",
				"ansi",
				"scroll",
				"button",
				"spacer",
				"badge",
				"rows",
				"icon",
				...extraKinds,
			],
		}),
	};
}

function makeLegacyContext(cols = 120, rows = 40, dark = true): TspRenderContext {
	return {
		cols,
		rows,
		dark,
		reduceMotion: false,
		hour12: false,
		registerBlob: () => "blob:test",
		capabilities: normalizeTspCapabilities({
			r: "hello",
			v: 1,
			cols,
			dark,
			hour12: false,
			kinds: ["col", "row", "card", "text", "ansi", "scroll", "button", "spacer", "badge", "rows", "icon"],
		}),
	};
}

function makeWidget(lines: readonly string[]): Component {
	return {
		render: () => [...lines],
		invalidate: () => {},
	};
}

function flatten(node: TspNode | undefined): TspNode[] {
	if (!node) return [];
	return [node, ...(node.c ?? []).flatMap((child) => flatten(child))];
}

beforeAll(() => {
	initTheme("dark");
});

describe("TspWidgetProjector", () => {
	it("maps active Pi theme ANSI escapes, backticks, OSC 8 links, and tree connectors into Tern semantic spans", () => {
		const taskLine = `  ${theme.fg("accent", "✳")} ${theme.fg("dim", "#1")} ${theme.fg("accent", "Fix")} ${theme.fg("dim", "(1m 28s)")}`;
		const parsedTask = parseAnsiWidgetLine(taskLine, true);
		expect(parsedTask.indentLevel).toBe(1);
		expect(parsedTask.dominantTone).toBe("live");
		expect(parsedTask.spans.some((s) => s.t.includes("✳") && (s.s ?? "").includes("accent"))).toBe(true);
		expect(parsedTask.spans.some((s) => s.t.includes("#1") && (s.s ?? "").includes("dim"))).toBe(true);

		const subLine = `   ${theme.fg("dim", "│   ⎿  Check `dock-projector.ts` and \x1b]8;;https://example.com\x07docs\x1b]8;;\x07")}`;
		const parsedSub = parseAnsiWidgetLine(subLine, true);
		expect(parsedSub.indentLevel).toBeGreaterThanOrEqual(2);
		expect(parsedSub.spans[0]).toEqual({ t: "↳ ", s: "dim" });
		expect(parsedSub.spans.some((s) => s.t === "dock-projector.ts" && s.s === "code")).toBe(true);
		expect(parsedSub.spans.some((s) => s.t === "docs" && s.href === "https://example.com")).toBe(true);

		// Completed struck-through line keeps `del` semantic token (explicit SGR 9 independent of chalk TTY level).
		const doneLine = `  ${theme.fg("success", "✔")} ${theme.fg("dim", "\x1b[9m#0 Done\x1b[29m")}`;
		const parsedDone = parseAnsiWidgetLine(doneLine, true);
		expect(parsedDone.spans.some((s) => s.t.includes("#0 Done") && (s.s ?? "").includes("del"))).toBe(true);
	});

	it("routes box-framed, block-bar, and background-highlighted widgets to ansi while keeping tree lists in prose", () => {
		const treeLines = [
			`${theme.fg("accent", "● Agents")}`,
			`${theme.fg("dim", "└─")} ${theme.fg("accent", "⠋")} ${theme.bold("Explore")} · 107.1k token (13%)`,
			`   ${theme.fg("dim", "⎿  Inspecting dock-projector.ts")}`,
		].map((l) => parseAnsiWidgetLine(l, true));
		expect(needsMonospaceAnsi(treeLines)).toBe(false);

		const boxLines = ["┌────────┬────────┐", "│ Name   │ Status │", "│ api    │ OK     │", "└────────┴────────┘"].map(
			(l) => parseAnsiWidgetLine(l, true),
		);
		expect(needsMonospaceAnsi(boxLines)).toBe(true);

		const progressLines = ["Deploy ████░░░ 62%"].map((l) => parseAnsiWidgetLine(l, true));
		expect(needsMonospaceAnsi(progressLines)).toBe(true);

		const bgLines = ["\x1b[44m Highlighted \x1b[49m"].map((l) => parseAnsiWidgetLine(l, true));
		expect(needsMonospaceAnsi(bgLines)).toBe(true);
	});

	it("deduplicates redundant bullet/key headers, formats acronyms, and clamps single long cards with pin-on-expand", () => {
		const projector = new TspWidgetProjector();
		const state = createInlineWidgetTabState(true);
		const ctx = makeContext(120, 42);

		const longAgentLines = [
			`${theme.fg("accent", "●")} ${theme.fg("accent", "Agents")}`,
			...Array.from({ length: 9 }, (_, i) => `${theme.fg("dim", "├─")} Worker-${i + 1} · 107.1k (13%)`),
		];
		const ciLines = [
			`${theme.fg("warning", "●")} ${theme.fg("warning", "CI Matrix (2 running)")}`,
			"  linux-unit ok",
		];

		const dock = projector.projectDock({
			tabId: "t1",
			widgets: [
				{ id: "above.ci-watch", component: makeWidget(ciLines) },
				{ id: "above.agents", component: makeWidget(longAgentLines) },
			],
			inlineState: state,
			context: ctx,
		});

		expect(dock?.id).toBe("mpi.dock.widgets");
		const cards = dock?.c ?? [];
		expect(cards).toHaveLength(2);

		const ciCard = cards[0]!;
		expect(ciCard.k).toBe("section");
		expect(ciCard.p?.head).toBe("mpi.w.above.ci-watch.head");
		const ciTitle = flatten(ciCard).find((n) => n.p?.role === "mpi.widget.section.title");
		const ciMeta = flatten(ciCard).find((n) => n.p?.role === "mpi.widget.section.meta");
		expect(ciTitle?.p?.text).toBe("CI Watch");
		expect(ciMeta?.p?.text).toBe("CI Matrix (2 running)");
		// Bullet header line deduplicated from body.
		expect(flatten(ciCard).filter((n) => n.p?.role === "mpi.widget.line")).toHaveLength(1);

		const agentsCard = cards[1]!;
		expect(agentsCard.k).toBe("section");
		expect(agentsCard.p?.head).toBe("mpi.w.above.agents.head");
		expect(flatten(agentsCard).find((n) => n.p?.role === "mpi.widget.section.title")?.p?.text).toBe("Agents");
		expect(agentsCard.p?.collapsed).toBe(false);
		const visibleLines = flatten(agentsCard).filter((n) => n.p?.role === "mpi.widget.line");
		expect(visibleLines).toHaveLength(TSP_WIDGET_CARD_PREVIEW_LINES);
		const moreRow = flatten(agentsCard).find((n) => n.p?.role === "mpi.widget.more");
		expect(moreRow?.p?.actions).toEqual({ click: "widget-body-more:agents" });

		// Clicking "Show more" expands into a scrollable container AND pins the card open.
		const handled = projector.handleEvent(
			{ ev: "action", id: moreRow!.id, act: "widget-body-more:agents" },
			{
				onToggleWidgetCollapsed: (key, collapsed) => {
					state.collapsed.set(key, collapsed);
					state.autoCollapsed.delete(key);
				},
			},
		);
		expect(handled).toBe(true);
		expect(state.collapsed.get("agents")).toBe(false);

		const expandedDock = projector.projectDock({
			tabId: "t1",
			widgets: [
				{ id: "above.ci-watch", component: makeWidget(ciLines) },
				{ id: "above.agents", component: makeWidget(longAgentLines) },
			],
			inlineState: state,
			context: ctx,
		});
		const expandedAgents = (expandedDock?.c ?? []).find((c) => c.p?.key === "agents")!;
		expect(expandedAgents.p?.collapsed).toBe(false);
		expect(flatten(expandedAgents).some((n) => n.k === "scroll")).toBe(true);
		expect(flatten(expandedAgents).filter((n) => n.p?.role === "mpi.widget.line")).toHaveLength(9);
		expect(flatten(expandedAgents).find((n) => n.p?.role === "mpi.widget.more")?.p?.actions).toEqual({
			click: "widget-body-less:agents",
		});
	});

	it("auto-collapses lower-priority widgets under row budget and syncs click toggle and manual /widgets collapse", () => {
		const projector = new TspWidgetProjector();
		const state = createInlineWidgetTabState(true);
		const ctx = makeContext(120, 32); // budget = Math.floor((32 - 14) * 0.45) = 8 rows
		expect(tspDockWidgetBudget(32)).toBe(8);

		const widgets = [
			{ id: "above.tasks", component: makeWidget(["● 3 tasks", "  #1 a", "  #2 b", "  #3 c"]) },
			{ id: "above.ci", component: makeWidget(["● CI", "  job 1", "  job 2", "  job 3"]) },
			{ id: "above.agents", component: makeWidget(["● Agents", "  a1", "  a2", "  a3", "  a4"]) },
		];

		const dock = projector.projectDock({ tabId: "t2", widgets, inlineState: state, context: ctx });
		const cards = dock?.c ?? [];
		expect(cards).toHaveLength(3);

		// Highest recency (last registered) stays expanded; older ones auto-collapse with `auto` indicator.
		const tasksCard = cards.find((c) => c.p?.key === "tasks")!;
		const agentsCard = cards.find((c) => c.p?.key === "agents")!;
		expect(agentsCard.p?.collapsed).toBe(false);
		expect(tasksCard.p?.collapsed).toBe(true);
		expect(state.autoCollapsed.has("tasks")).toBe(true);
		expect(flatten(tasksCard).some((n) => n.p?.role === "mpi.widget.auto")).toBe(true);

		// Clicking card header toggles state and removes the `auto` badge.
		const handledToggle = projector.handleEvent(
			{ ev: "toggle", id: tasksCard.id, collapsed: false, key: "tasks" },
			{
				onToggleWidgetCollapsed: (key, collapsed) => {
					state.collapsed.set(key, collapsed);
					state.autoCollapsed.delete(key);
				},
			},
		);
		expect(handledToggle).toBe(true);
		expect(state.collapsed.get("tasks")).toBe(false);
		expect(state.autoCollapsed.has("tasks")).toBe(false);

		// Manual `/widgets collapse tasks` keeps the 1-line card header visible without `auto` pill.
		state.collapsed.set("tasks", true);
		const afterManual = projector.projectDock({ tabId: "t2", widgets, inlineState: state, context: ctx });
		const manualTasks = (afterManual?.c ?? []).find((c) => c.p?.key === "tasks")!;
		expect(manualTasks.p?.collapsed).toBe(true);
		expect(flatten(manualTasks).some((n) => n.p?.role === "mpi.widget.auto")).toBe(false);
	});

	it("collapses to a 1-row summary bar under extreme overflow and expands into a bounded scroll container", () => {
		const projector = new TspWidgetProjector();
		const state = createInlineWidgetTabState(true);
		const ctx = makeContext(120, 36);

		const widgets = ["tasks", "agents", "ci-watch", "metrics", "logs", "deploy"].map((key) => ({
			id: `above.${key}`,
			component: makeWidget([`${theme.fg("accent", `● ${key} active`)}`, `  detail for ${key}`]),
		}));

		const dock = projector.projectDock({ tabId: "t3", widgets, inlineState: state, context: ctx });
		const summary = dock?.c?.[0];
		expect(summary?.id).toBe("mpi.dock.widgets.summary");
		expect(summary?.p?.role).toBe("mpi.widget.summary");
		expect(flatten(summary).some((n) => n.id === "mpi.dock.widgets.summary.expand")).toBe(true);
		expect(flatten(summary).some((n) => n.id === "mpi.dock.widgets.summary.drawer")).toBe(true);

		// Clicking Expand opens a bounded scrollable card stack with a Collapse bar.
		expect(
			projector.handleEvent(
				{ ev: "action", id: "mpi.dock.widgets.summary.expand", act: "widget-summary-expand" },
				{},
			),
		).toBe(true);
		const expanded = projector.projectDock({ tabId: "t3", widgets, inlineState: state, context: ctx });
		expect(expanded?.c?.[0]?.k).toBe("scroll");
		expect(expanded?.c?.[1]?.p?.role).toBe("mpi.widget.summary.collapse");

		// Clicking Collapse returns to the 1-row summary bar.
		expect(
			projector.handleEvent(
				{ ev: "action", id: "mpi.dock.widgets.summary.collapse", act: "widget-summary-collapse" },
				{},
			),
		).toBe(true);
		const collapsedBack = projector.projectDock({ tabId: "t3", widgets, inlineState: state, context: ctx });
		expect(collapsedBack?.c?.[0]?.id).toBe("mpi.dock.widgets.summary");
	});

	it("projects unclamped Geist cards, non-wrapping rows tables, and width-adaptive ansi bars for the Widgets drawer", () => {
		const ctx = makeContext(120, 40);
		const longLines = ["● Tasks", ...Array.from({ length: 8 }, (_, i) => `  #${i + 1} item`)];
		const card = projectWidgetDrawerNode({ id: "above.tasks", component: makeWidget(longLines) }, ctx);
		expect(card?.k).toBe("card");
		expect(card?.p?.collapsed).toBe(false);
		expect(flatten(card).filter((n) => n.p?.role === "mpi.widget.line")).toHaveLength(8);
		expect(flatten(card).some((n) => n.p?.role === "mpi.widget.more")).toBe(false);

		// Rigid box-drawing tables route to non-rewrapping `rows` inside a horizontal scroll wrapper
		// so dragging the drawer narrow never shatters box borders.
		const tableLines = ["┌────────────────┬────────┐", "│ Suite          │ Status │", "└────────────────┴────────┘"];
		expect(classifyWidgetRenderMode(tableLines.map((l) => parseAnsiWidgetLine(l, true)))).toBe("rigid-rows");
		const tableCard = projectWidgetDrawerNode(
			{
				id: "above.metrics",
				component: makeWidget(tableLines),
			},
			ctx,
			{ bodyCols: 22 },
		);
		const rowsScroll = flatten(tableCard).find((n) => n.p?.role === "mpi.widget.rows-scroll");
		const rowsNode = flatten(tableCard).find((n) => n.k === "rows");
		expect(rowsScroll).toBeDefined();
		expect(rowsNode?.p?.cols).toBe(27);

		// Elastic block-drawing bars without rigid frames route to `ansi` and receive the live `bodyCols`.
		let receivedWidth = 0;
		const barWidget: Component = {
			render: (w) => {
				receivedWidth = w;
				return [`Deploy ${"█".repeat(Math.max(4, w - 12))} 62%`];
			},
			invalidate: () => {},
		};
		const barCard = projectWidgetDrawerNode({ id: "above.deploy", component: barWidget }, ctx, { bodyCols: 34 });
		expect(receivedWidth).toBe(34);
		expect(flatten(barCard).some((n) => n.k === "ansi")).toBe(true);
	});

	it("forwards clicks on prose, rigid-rows, elastic-ansi, and Container/Box/MouseRegion widgets with exact row offsets", () => {
		const projector = new TspWidgetProjector();
		const state = createInlineWidgetTabState(true);
		const ctx = makeContext(120, 48);

		// 1. Prose widget with leading blank line + bullet header (mpi-bash pattern):
		//    raw row 0 = blank, raw row 1 = bullet header (eaten into card meta),
		//    raw row 2 = job 101, raw row 3 = job 102.
		const selectedJobs: number[] = [];
		const jobEvents: Array<{ type: string; y: number; width: number; shift: boolean }> = [];
		let pressedJob: number | undefined;
		const bashWidget: Component = {
			render: () => [
				"",
				`${theme.fg("dim", "○")} ${theme.fg("muted", "Jobs")} · 2 running · click to inspect`,
				`${theme.fg("dim", "├")} ⠋ 5s sleep 30 · #101`,
				`${theme.fg("dim", "└")} ⠋ 2s sleep 60 · #102`,
			],
			handleMouse: (ev: TuiMouseEvent) => {
				jobEvents.push({ type: ev.type, y: ev.y, width: ev.width, shift: ev.shift });
				if (ev.x < 0 || ev.x >= ev.width) return undefined;
				const idx = ev.y - 2;
				const runId = idx === 0 ? 101 : idx === 1 ? 102 : undefined;
				if (ev.button === "left" && ev.type === "press") {
					if (runId === undefined) return undefined;
					pressedJob = runId;
					return { handled: true, render: false };
				}
				if (ev.button === "left" && ev.type === "click") {
					const target = pressedJob ?? runId;
					pressedJob = undefined;
					if (target === undefined) return undefined;
					selectedJobs.push(target);
					return { handled: true };
				}
				return undefined;
			},
			invalidate: () => {},
		};

		// 2. Rigid-rows bordered widget (mpi-cron / mpi-loop pattern).
		const selectedCron: string[] = [];
		let pressedCron: string | undefined;
		let cronRenderWidth = 0;
		const cronWidget: Component = {
			render: (w) => {
				cronRenderWidth = w;
				return [
					"─".repeat(Math.min(w, 48)),
					" Cron (2)  ·  click or /cron to manage",
					"",
					" * daily-backup   every 1h    in 12m   4 runs",
					" * lint-check     every 5m    in 2m    9 runs",
					"─".repeat(Math.min(w, 48)),
				];
			},
			handleMouse: (ev: TuiMouseEvent) => {
				if (ev.x < 0 || ev.x >= ev.width) return undefined;
				const jobId = ev.y === 3 ? "daily-backup" : ev.y === 4 ? "lint-check" : undefined;
				if (ev.button === "left" && ev.type === "press") {
					if (!jobId) return undefined;
					pressedCron = jobId;
					return { handled: true, render: false };
				}
				if (ev.button === "left" && ev.type === "click") {
					const target = pressedCron ?? jobId;
					pressedCron = undefined;
					if (!target) return undefined;
					selectedCron.push(target);
					return { handled: true };
				}
				return undefined;
			},
			invalidate: () => {},
		};

		// 3. Elastic-ansi interactive block-bar widget.
		const clickedBars: Array<{ y: number; ctrl: boolean }> = [];
		const barWidget: Component = {
			render: () => ["Build ████░░ 66%", "Tests ██████ 100%"],
			handleMouse: (ev: TuiMouseEvent) => {
				if (ev.button === "left" && ev.type === "click") {
					clickedBars.push({ y: ev.y, ctrl: ev.ctrl });
					return { handled: true };
				}
				return undefined;
			},
			invalidate: () => {},
		};

		// 4. Static Container([Text]) must NOT become clickable; mixed Container([Text, MouseRegion]) marks only MouseRegion row clickable.
		const staticContainer = new Container();
		staticContainer.addChild(new Text("Plain line 1", 1, 0));
		staticContainer.addChild(new Text("Plain line 2", 1, 0));

		const regionClicks: Array<{ y: number; x: number }> = [];
		const mixedContainer = new Container();
		mixedContainer.addChild(new Text("Static header row", 1, 0));
		const box = new Box(2, 0);
		box.addChild(
			new MouseRegion(new Text("Click action row", 0, 0), (ev) => {
				if (ev.type === "click") {
					regionClicks.push({ y: ev.y, x: ev.x });
					return { handled: true };
				}
				return undefined;
			}),
		);
		mixedContainer.addChild(box);

		const dock = projector.projectDock({
			tabId: "t-click",
			widgets: [
				{ id: "above.mpi-bash-background", component: bashWidget },
				{ id: "below.mpi-cron-widget", component: cronWidget },
				{ id: "above.bars", component: barWidget },
				{ id: "above.static-box", component: staticContainer },
				{ id: "above.mixed-box", component: mixedContainer },
			],
			inlineState: state,
			context: ctx,
		});

		const allNodes = flatten(dock);

		// Prose widget rows carry `actions.click` and map shifted `idx` back to raw rows 2 and 3.
		const bashLines = allNodes.filter((n) => n.id.startsWith("mpi.w.above.mpi-bash-background.l."));
		expect(bashLines).toHaveLength(2);
		expect(bashLines[0]?.p?.actions).toEqual({ click: TSP_WIDGET_ROW_CLICK_ACTION });
		expect(bashLines[1]?.p?.actions).toEqual({ click: TSP_WIDGET_ROW_CLICK_ACTION });
		expect(
			projector.handleEvent(
				{ ev: "action", id: bashLines[1]!.id, act: TSP_WIDGET_ROW_CLICK_ACTION, mods: ["shift"] },
				{},
			),
		).toBe(true);
		expect(selectedJobs).toEqual([102]);
		expect(jobEvents.map((e) => e.type)).toEqual(["press", "release", "click"]);
		expect(jobEvents[0]).toMatchObject({ y: 3, shift: true });

		// Rigid-rows widget splits per line, keeps border & blank rows non-clickable, and maps job row 4 accurately.
		const cronRows = allNodes.filter((n) => /^mpi\.w\.below\.mpi-cron-widget\.rows\.\d+$/.test(n.id));
		expect(cronRows.length).toBeGreaterThanOrEqual(5);
		expect(cronRows[0]?.p?.actions).toBeUndefined(); // top border rule
		expect(cronRows[2]?.p?.actions).toBeUndefined(); // blank spacer row
		expect(cronRows[3]?.p?.actions).toEqual({ click: TSP_WIDGET_ROW_CLICK_ACTION });
		expect(cronRows[4]?.p?.actions).toEqual({ click: TSP_WIDGET_ROW_CLICK_ACTION });
		expect(cronRenderWidth).toBeGreaterThan(20);
		expect(projector.handleEvent({ ev: "action", id: cronRows[3]!.id, act: TSP_WIDGET_ROW_CLICK_ACTION }, {})).toBe(
			true,
		);
		expect(projector.handleEvent({ ev: "action", id: cronRows[4]!.id, act: TSP_WIDGET_ROW_CLICK_ACTION }, {})).toBe(
			true,
		);
		expect(selectedCron).toEqual(["daily-backup", "lint-check"]);

		// Elastic-ansi widget splits per line and forwards modifiers.
		const barLines = allNodes.filter((n) => /^mpi\.w\.above\.bars\.ansi\.\d+$/.test(n.id));
		expect(barLines).toHaveLength(2);
		expect(barLines[1]?.p?.actions).toEqual({ click: TSP_WIDGET_ROW_CLICK_ACTION });
		expect(
			projector.handleEvent(
				{ ev: "action", id: barLines[1]!.id, act: TSP_WIDGET_ROW_CLICK_ACTION, mods: ["ctrl"] },
				{},
			),
		).toBe(true);
		expect(clickedBars).toEqual([{ y: 1, ctrl: true }]);

		// Static Container([Text]) has zero clickable rows.
		const staticLines = allNodes.filter((n) => n.id.startsWith("mpi.w.above.static-box.l."));
		expect(staticLines.every((n) => n.p?.actions === undefined)).toBe(true);

		// Mixed Container([Text, Box(MouseRegion)]) marks only row 1 clickable and delivers inside Box padding.
		const mixedLines = allNodes.filter((n) => n.id.startsWith("mpi.w.above.mixed-box.l."));
		expect(mixedLines).toHaveLength(2);
		expect(mixedLines[0]?.p?.actions).toBeUndefined();
		expect(mixedLines[1]?.p?.actions).toEqual({ click: TSP_WIDGET_ROW_CLICK_ACTION });
		expect(projector.handleEvent({ ev: "action", id: mixedLines[1]!.id, act: TSP_WIDGET_ROW_CLICK_ACTION }, {})).toBe(
			true,
		);
		expect(regionClicks).toHaveLength(1);
		expect(regionClicks[0]!.y).toBe(0);
		expect(regionClicks[0]!.x).toBeGreaterThan(0);

		// Drawer projection populates `rowHits` and supports full unclamped clicking on the last job too.
		const drawerHits = new Map<string, TspWidgetRowHit>();
		const drawerCard = projectWidgetDrawerNode({ id: "below.mpi-cron-widget", component: cronWidget }, ctx, {
			bodyCols: 50,
			rowHits: drawerHits,
		});
		const drawerCronRow4 = flatten(drawerCard).find((n) => n.id === "mpi.drawer.w.below.mpi-cron-widget.rows.4");
		expect(drawerCronRow4?.p?.actions).toEqual({ click: TSP_WIDGET_ROW_CLICK_ACTION });
		const hit = drawerHits.get(drawerCronRow4!.id);
		expect(hit?.row).toBe(4);
		expect(
			dispatchTspWidgetRowClick(hit!, { ev: "action", id: drawerCronRow4!.id, act: TSP_WIDGET_ROW_CLICK_ACTION }),
		).toBe(true);
		expect(selectedCron).toEqual(["daily-backup", "lint-check", "lint-check"]);
	});

	it("projects single-line prose widgets into a native status/seg strip with all four safety guardrails and legacy fallback", () => {
		const projector = new TspWidgetProjector();
		const state = createInlineWidgetTabState(true);
		const ctx = makeContext(120, 42);

		let cancelClicks = 0;
		const statusLine = makeWidget([
			`${theme.fg("dim", "ps: ")}${theme.fg("error", "! 1 failed")}  ${theme.fg("success", "✓")} ${theme.fg("dim", "5 done")}`,
		]);
		const barePct = makeWidget([`${theme.fg("warning", "62%")}`]);
		const interactiveOneLiner: Component = {
			render: () => [`${theme.fg("accent", "⠋ Generating title")} ${theme.fg("dim", "3s")}`],
			handleMouse: (ev: TuiMouseEvent) => {
				if (ev.button === "left" && ev.type === "click") {
					cancelClicks++;
					return { handled: true };
				}
				return undefined;
			},
			invalidate: () => {},
		};
		const ansiBar = makeWidget(["Deploy ████░░ 62%"]);
		const linkedLine = makeWidget([`See \x1b]8;;https://example.com/docs\x07docs\x1b]8;;\x07`]);

		const dock = projector.projectDock({
			tabId: "t-strip",
			widgets: [
				{ id: "below.processes-status", component: statusLine },
				{ id: "above.ci", component: barePct },
				{ id: "above.mpi-auto-rename", component: interactiveOneLiner },
				{ id: "above.deploy", component: ansiBar },
				{ id: "above.guide", component: linkedLine },
			],
			inlineState: state,
			context: ctx,
		});

		const nodes = flatten(dock);

		// Guardrail 1: native `status` + `seg` strip paired with a sibling non-`seg` Drawer button.
		const bar = nodes.find((n) => n.id === "mpi.dock.widgets.bar");
		expect(bar?.k).toBe("row");
		expect(bar?.c?.map((c) => c.k)).toEqual(["status", "button"]);
		expect(bar?.c?.[1]?.p?.text).toBe("Widgets (5)");
		expect(bar?.c?.[1]?.p?.actions).toEqual({ click: "toggle-widgets" });

		// Compact dock width switches Drawer button label to count-only.
		const compactDock = projector.projectDock({
			tabId: "t-strip",
			widgets: [{ id: "below.processes-status", component: statusLine }],
			inlineState: state,
			availableDockCols: 52,
			context: ctx,
		});
		expect(flatten(compactDock).find((n) => n.id === "mpi.dock.widgets.strip.drawer")?.p?.text).toBe("1");

		// Re-project full list so hit map matches all 5 widgets.
		const fullDock = projector.projectDock({
			tabId: "t-strip",
			widgets: [
				{ id: "below.processes-status", component: statusLine },
				{ id: "above.ci", component: barePct },
				{ id: "above.mpi-auto-rename", component: interactiveOneLiner },
				{ id: "above.deploy", component: ansiBar },
				{ id: "above.guide", component: linkedLine },
			],
			inlineState: state,
			context: ctx,
		});
		const fullNodes = flatten(fullDock);
		const strip = fullNodes.find((n) => n.id === "mpi.dock.widgets.strip")!;
		const segs = strip.c ?? [];
		expect(segs.map((s) => s.k)).toEqual(["seg", "seg", "seg"]);

		// Guardrail 2: self-labeled `ps: ...` adds no redundant prefix; bare `62%` gains short `ci ` prefix.
		const psSeg = segs.find((s) => s.p?.key === "processes-status")!;
		const ciSeg = segs.find((s) => s.p?.key === "ci")!;
		const renameSeg = segs.find((s) => s.p?.key === "mpi-auto-rename")!;
		expect((psSeg.p?.spans as Array<{ t: string }>)[0]?.t).toBe("ps: ");
		expect(psSeg.p?.priority).toBeGreaterThan(renameSeg.p?.priority as number);
		expect(renameSeg.p?.priority).toBeGreaterThan(ciSeg.p?.priority as number);
		expect(psSeg.p?.min).toEqual({ w: "18ch" });
		expect(renameSeg.p?.min).toBeUndefined();
		expect(ciSeg.p?.min).toBeUndefined();
		expect((ciSeg.p?.spans as Array<{ t: string }>)[0]?.t).toBe("ci ");
		expect(psSeg.p?.hovercard).toBeDefined();

		// Guardrail 3: single-line `ansi` bar and OSC 8 link stay outside `seg` as frameless headless rows.
		const deployRow = fullNodes.find((n) => n.id === "mpi.w.above.deploy");
		const guideRow = fullNodes.find((n) => n.id === "mpi.w.above.guide");
		expect(deployRow?.p?.role).toBe("mpi.widget.headless");
		expect(flatten(deployRow).some((n) => n.k === "ansi")).toBe(true);
		expect(guideRow?.p?.role).toBe("mpi.widget.headless");
		expect(
			flatten(guideRow).some(
				(n) =>
					Array.isArray(n.p?.spans) &&
					(n.p.spans as Array<{ href?: string }>).some((s) => s.href === "https://example.com/docs"),
			),
		).toBe(true);

		// Guardrail 4: interactive `seg` forwards left-click directly; collapse/expand menu moves to/from `section`.
		expect(renameSeg.p?.actions).toMatchObject({ click: TSP_WIDGET_ROW_CLICK_ACTION });
		expect(projector.handleEvent({ ev: "action", id: renameSeg.id, act: TSP_WIDGET_ROW_CLICK_ACTION }, {})).toBe(
			true,
		);
		expect(cancelClicks).toBe(1);

		expect(
			projector.handleEvent(
				{ ev: "action", id: psSeg.id, act: "widget-collapse:processes-status" },
				{
					onToggleWidgetCollapsed: (key, collapsed) => {
						state.collapsed.set(key, collapsed);
						state.autoCollapsed.delete(key);
					},
				},
			),
		).toBe(true);
		expect(state.collapsed.get("processes-status")).toBe(true);

		const afterCollapse = projector.projectDock({
			tabId: "t-strip",
			widgets: [
				{ id: "below.processes-status", component: statusLine },
				{ id: "above.ci", component: barePct },
			],
			inlineState: state,
			context: ctx,
		});
		const collapsedPs = flatten(afterCollapse).find((n) => n.id === "mpi.w.below.processes-status")!;
		expect(collapsedPs.k).toBe("section");
		expect(collapsedPs.p?.collapsed).toBe(true);

		expect(
			projector.handleEvent(
				{ ev: "action", id: collapsedPs.id, act: "widget-expand:processes-status" },
				{
					onToggleWidgetCollapsed: (key, collapsed) => {
						state.collapsed.set(key, collapsed);
						state.autoCollapsed.delete(key);
					},
				},
			),
		).toBe(true);
		expect(state.collapsed.get("processes-status")).toBe(false);

		// Older Tern without `status`/`seg`/`section` falls back cleanly to `row` + `text` and bare `card`.
		const legacyDock = projector.projectDock({
			tabId: "t-legacy",
			widgets: [
				{ id: "below.processes-status", component: statusLine },
				{ id: "above.multi", component: makeWidget(["● Multi", "  row 1", "  row 2"]) },
			],
			inlineState: createInlineWidgetTabState(true),
			context: makeLegacyContext(120, 42),
		});
		expect(flatten(legacyDock).find((n) => n.id === "mpi.dock.widgets.strip")?.k).toBe("row");
		expect(flatten(legacyDock).find((n) => n.id === "mpi.w.below.processes-status")?.k).toBe("text");
		expect(flatten(legacyDock).find((n) => n.id === "mpi.w.above.multi")?.k).toBe("card");
		expect(flatten(legacyDock).find((n) => n.id === "mpi.w.above.multi")?.p?.variant).toBe("bare");
	});

	it("wires toggle-widgets click actions on summary label, non-interactive headless bodies, and section header drawer buttons", () => {
		const projector = new TspWidgetProjector();
		const ctx = makeContext(120, 42);
		const state = createInlineWidgetTabState(true);

		// Extreme overflow summary mode: summary label opens widgets drawer alongside the button.
		const narrowSummary = projector.projectDock({
			tabId: "t-click",
			widgets: ["jobs", "metrics", "ci", "logs", "deploy", "agents"].map((key) => ({
				id: `above.${key}`,
				component: makeWidget([`● ${key}`, `  line 1 for ${key}`, `  line 2 for ${key}`]),
			})),
			inlineState: state,
			availableDockCols: 44,
			context: makeContext(44, 24),
		});
		const summaryLabel = flatten(narrowSummary).find((n) => n.id === "mpi.dock.widgets.summary.label");
		expect(summaryLabel?.p?.actions).toEqual({ click: "toggle-widgets" });

		// Non-interactive headless ANSI row opens drawer on tap; interactive headless row keeps its own row clicks.
		const ansiBar = makeWidget(["\x1b[32m█████░░░░░\x1b[0m 50%"]);
		const interactiveAnsi: Component = {
			render: () => ["\x1b[36m████░░░░░░\x1b[0m 40% [Cancel]"],
			handleMouse: () => ({ handled: true }),
			invalidate() {},
		};
		const multiSection = makeWidget(["● Tasks", "  1. Check logs", "  2. Run suite"]);

		const dock = projector.projectDock({
			tabId: "t-click",
			widgets: [
				{ id: "above.bar", component: ansiBar },
				{ id: "above.ibar", component: interactiveAnsi },
				{ id: "above.tasks", component: multiSection },
			],
			inlineState: state,
			context: ctx,
		});
		const nodes = flatten(dock);
		const staticHeadlessBody = nodes.find((n) => n.id === "mpi.w.above.bar.body");
		const interactiveHeadlessBody = nodes.find((n) => n.id === "mpi.w.above.ibar.body");
		const sectionDrawerBtn = nodes.find((n) => n.id === "mpi.w.above.tasks.drawer");

		expect(staticHeadlessBody?.p?.actions).toEqual({ click: "toggle-widgets" });
		expect(interactiveHeadlessBody?.p?.actions).toBeUndefined();
		expect(sectionDrawerBtn?.k).toBe("button");
		expect(sectionDrawerBtn?.p?.icon).toBe("sidebar");
		expect(sectionDrawerBtn?.p?.actions).toEqual({ click: "toggle-widgets" });
	});
});
