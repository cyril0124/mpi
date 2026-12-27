import assert from "node:assert/strict";
import test from "node:test";
import {
	Box,
	Container,
	dispatchScopedTspEvent,
	Input,
	MouseRegion,
	normalizeTspCapabilities,
	projectTspComponent,
	Text,
	type TspNode,
	type TspRenderContext,
	type TuiMouseEvent,
} from "../src/index.ts";

const context: TspRenderContext = {
	cols: 76,
	rows: 24,
	dark: true,
	reduceMotion: false,
	hour12: false,
	capabilities: normalizeTspCapabilities({ r: "hello", v: 1, kinds: ["col", "rows", "text", "input"] }),
	registerBlob: () => "unused",
};
function flatten(root: TspNode): TspNode[] {
	return [root, ...(root.c ?? []).flatMap(flatten)];
}

test("row activation keeps padding offsets, nested owners, modifiers and the press target", () => {
	const events: TuiMouseEvent[] = [];
	const root = new Container();
	root.addChild(new Text("not a button", 0, 0));
	const box = new Box(2, 1);
	box.addChild(new Text("not actionable either", 0, 0));
	box.addChild(
		new MouseRegion(new Text("alpha\n\nbeta", 0, 0), (event) => {
			events.push(event);
			return { handled: true };
		}),
	);
	root.addChild(box);
	const projection = projectTspComponent(root, context, 40, "pointer")!;
	const nodes = flatten(projection.renderTsp(context) as TspNode);
	const actions = nodes.filter((node) => node.p?.actions);
	assert.equal(actions.length, 2);
	const last = actions[1]!;
	assert.match(String(last.p?.lines), /beta/);
	const event = { ev: "action", id: `host.${last.id}`, act: "component-click", mods: ["ctrl", "shift"] };
	assert.equal(dispatchScopedTspEvent(projection, event, "other."), false);
	assert.equal(dispatchScopedTspEvent(projection, { ...event, act: "bad" }, "host."), false);
	assert.equal(dispatchScopedTspEvent(projection, { ...event, id: `host.${last.id}x` }, "host."), false);
	assert.equal(events.length, 0);
	assert.equal(dispatchScopedTspEvent(projection, event, "host."), true);
	assert.deepEqual(
		events.map((e) => e.type),
		["press", "release", "click"],
	);
	for (const e of events) {
		assert.equal(e.width, 36);
		assert.equal(e.height, 3);
		assert.equal(e.y, 2);
		assert.equal(e.x, 18);
		assert.ok(e.ctrl && e.shift && !e.alt);
	}
	root.clear();
	assert.equal(dispatchScopedTspEvent(projection, event, "host."), false);
});

test("opaque components retain row identity without enabling input, decorative rules or read-only surfaces", () => {
	const hits: number[] = [];
	const custom = {
		render: () => ["\x1b[31m────\x1b[0m", "", "\x1b[36mRetry\x1b[0m"],
		handleMouse(event: TuiMouseEvent) {
			if (event.type === "click") {
				hits.push(event.y);
				return { handled: true };
			}
		},
		invalidate() {},
	};
	assert.equal(projectTspComponent(custom, context, 34, "display"), undefined);
	assert.equal(projectTspComponent(new Input(), context, 34, "pointer"), undefined);
	const adapter = projectTspComponent(custom, context, 34, "interactive")!;
	const rows = flatten(adapter.renderTsp(context) as TspNode).filter((n) => n.p?.actions);
	assert.equal(rows.length, 1);
	assert.ok(adapter.handleTspEvent?.({ ev: "action", id: rows[0]!.id, act: "component-click" }));
	assert.deepEqual(hits, [2]);
});
