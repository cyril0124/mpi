import assert from "node:assert/strict";
import test from "node:test";
import {
	Container,
	CURSOR_MARKER,
	Input,
	normalizeTspCapabilities,
	projectTspComponent,
	Text,
	type TspEvent,
	type TspNode,
	type TspRenderContext,
} from "../src/index.ts";

const context: TspRenderContext = {
	cols: 80,
	rows: 40,
	dark: true,
	reduceMotion: false,
	hour12: false,
	capabilities: normalizeTspCapabilities({
		r: "hello",
		v: 1,
		kinds: ["col", "text", "rows", "input", "list", "item"],
		features: ["edit", "undo"],
	}),
	registerBlob: () => "blob",
};

function flatten(nodes: readonly TspNode[]): TspNode[] {
	return nodes.flatMap((node) => [node, ...flatten(node.c ?? [])]);
}

test("mixed containers preserve leaf-local fallbacks, custom selection ids and distinct event owners", () => {
	const received: TspEvent[] = [];
	const root = new Container();
	const widths: number[] = [];
	for (let i = 0; i < 2; i++) {
		const group = new Container();
		group.addChild(new Text(`Section ${i}`, 0, 0));
		const custom = {
			render: () => {
				throw Error("unnecessary terminal render");
			},
			invalidate() {},
			renderTsp: () => ({
				id: "choice",
				k: "list",
				p: { selected: "row" },
				c: [{ id: "row", k: "item", p: { label: "Option" } }],
			}),
			handleTspEvent(event: TspEvent) {
				received.push({ ...event, owner: i });
				return true;
			},
		};
		group.addChild(custom);
		group.addChild({
			render(width) {
				widths.push(width);
				return [`${CURSOR_MARKER}\x1b[31mchart\x1b[0m`];
			},
			invalidate() {},
		});
		root.addChild(group);
	}
	const input = new Input();
	input.focused = true;
	root.addChild(input);
	const projection = projectTspComponent(root, context, 37, "interactive");
	assert.ok(projection);
	const rendered = projection.renderTsp(context);
	assert.ok(rendered);
	const nodes = flatten(Array.isArray(rendered) ? rendered : [rendered]);
	assert.deepEqual(widths, [37, 37]);
	assert.equal(new Set(nodes.map((n) => n.id)).size, nodes.length);
	assert.equal(nodes.filter((n) => n.k === "text").length, 2);
	assert.deepEqual(nodes.find((n) => n.k === "rows")?.p?.lines, ["\x1b[31mchart\x1b[0m"]);
	const list = nodes.filter((n) => n.k === "list")[1]!;
	assert.equal(list.p?.selected, list.c?.[0]?.id);
	assert.ok(projection.handleTspEvent?.({ ev: "select", sf: "s", id: list.id, item: list.c![0]!.id }));
	assert.deepEqual(received, [{ ev: "select", sf: "s", id: "choice", item: "row", owner: 1 }]);
	const field = nodes.find((n) => n.k === "input")!;
	assert.equal(projection.getTspFocusId?.(), field.id);
	assert.ok(
		projection.handleTspEvent?.({
			ev: "edit",
			sf: "s",
			id: field.id,
			from: 0,
			to: 0,
			text: "中文",
			len: 0,
			cursor: 2,
		}),
	);
	assert.equal(input.getValue(), "中文");
	assert.equal(projection.handleTspEvent?.({ ev: "select", sf: "s", id: "unmounted", item: "row" }), false);
});

test("leave opaque renderers, explicit opt-outs and old terminals to the owning host", () => {
	class Opaque extends Container {
		override render() {
			return ["custom layout"];
		}
	}
	const opaque = new Opaque();
	opaque.addChild(new Text("hidden", 0, 0));
	assert.equal(projectTspComponent(opaque, context, 40, "interactive"), undefined);
	const explicit = Object.assign(new Container(), { renderTsp: () => null });
	assert.equal(projectTspComponent(explicit, context, 40, "display"), explicit);
	const root = new Container();
	root.addChild(new Text("body", 0, 0));
	assert.equal(
		projectTspComponent(
			root,
			{ ...context, capabilities: { ...context.capabilities, kinds: new Set(["rows"]) } },
			40,
			"display",
		),
		undefined,
	);
	let count = 0;
	const unknown = new Container();
	unknown.addChild({
		render() {
			count++;
			return ["untyped"];
		},
		invalidate() {},
	});
	assert.equal(projectTspComponent(unknown, context, 40, "display"), undefined);
	assert.equal(count, 0);
});
