import {
	Container,
	MouseRegion,
	normalizeTspCapabilities,
	SelectList,
	Text,
	type TspNode,
	type TspRenderable,
	type TspRenderContext,
} from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import {
	dispatchCustomWidgetTspEvent,
	projectWidgetDrawerNode,
	TspWidgetProjector,
} from "../../src/modes/interactive/mixcode/tsp/widget-projector.ts";

function nodes(root: TspNode): TspNode[] {
	return [root, ...(root.c ?? []).flatMap(nodes)];
}

it("routes a nested stock list in both widget hosts without changing the compact status strip", () => {
	const context: TspRenderContext = {
		cols: 70,
		rows: 44,
		dark: true,
		hour12: false,
		reduceMotion: false,
		registerBlob: () => "unused",
		capabilities: normalizeTspCapabilities({
			r: "hello",
			v: 1,
			kinds: [
				"list",
				"item",
				"text",
				"col",
				"row",
				"section",
				"scroll",
				"rows",
				"spacer",
				"status",
				"seg",
				"button",
			],
		}),
	};
	const plain = (s: string) => s;
	const list = new SelectList(
		["A", "B", "C"].map((value) => ({ value, label: value })),
		3,
		{ selectedPrefix: plain, selectedText: plain, scrollInfo: plain, noMatch: plain, description: plain },
	);
	const picks: string[] = [];
	list.onSelect = (item) => picks.push(item.value);
	const component = new Container();
	component.addChild(new Text("Choose", 0, 0));
	component.addChild(list);
	component.addChild({ render: () => ["▂▃▇"], invalidate() {} });
	const hits: number[] = [];
	component.addChild(
		new MouseRegion(new Text("Open details", 0, 0), (event) => {
			if (event.type === "click") hits.push(event.y);
			return { handled: true };
		}),
	);
	const widget = { id: "above.arbitrary", component };
	const projector = new TspWidgetProjector();
	const dock = projector.projectDock({
		context,
		tabId: "one",
		widgets: [widget, { id: "below.compact", component: new Text("Ready", 1, 0) }],
	})!;
	expect(nodes(dock).some((n) => n.k === "seg")).toBe(true);
	const handlers = new Map<string, TspRenderable>();
	const drawer = projectWidgetDrawerNode(widget, context, { customWidgets: handlers, bodyCols: 32 })!;
	for (const [root, index] of [
		[dock, 1],
		[drawer, 2],
	] as const) {
		const tree = nodes(root);
		const select = tree.find((n) => n.k === "list")!;
		expect(select.p?.selected).toEqual(select.c?.[0]?.id);
		expect(tree.find((n) => n.k === "rows")?.p?.lines).toEqual(["▂▃▇"]);
		const action = tree.find((node) => node.p?.role === "mpi.component.click")!;
		const click = { ev: "action", id: action.id, act: "component-click" };
		expect(root === dock ? projector.handleEvent(click, {}) : dispatchCustomWidgetTspEvent(click, handlers)).toBe(
			true,
		);
		const event = { ev: "activate", sf: "s", id: select.id, item: select.c![index]!.id };
		expect(root === dock ? projector.handleEvent(event, {}) : dispatchCustomWidgetTspEvent(event, handlers)).toBe(
			true,
		);
	}
	expect(hits).toEqual([0, 0]);
	expect(picks).toEqual(["B", "C"]);
});
