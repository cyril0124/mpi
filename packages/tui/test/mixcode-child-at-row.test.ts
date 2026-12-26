import assert from "node:assert/strict";
import { test } from "node:test";
import { Box } from "../src/components/box.ts";
import { Text } from "../src/components/text.ts";
import { Container } from "../src/tui.ts";

test("nested hit testing tracks padding and reflow without repainting the tree", () => {
	const box = new Box(1, 1);
	const body = new Container();
	const paragraph = new Text("alpha beta gamma", 0, 0);
	const last = new Text("last", 0, 0);
	body.addChild(paragraph);
	box.addChild(body);
	box.addChild(last);
	const root = new Container();
	const group = new Container();
	group.addChild(box);
	root.addChild(group);
	root.addChild(last);
	for (const width of [40, 9, 40]) {
		const rows = root.render(width);
		const lastInsideBox = rows.length - 3;
		assert.equal(box.componentAtRow(0), undefined);
		assert.equal(box.componentAtRow(lastInsideBox - 1)?.component, body);
		assert.equal(box.componentAtRow(lastInsideBox)?.component, last);
		assert.equal(box.componentAtRow(lastInsideBox + 1), undefined);
		assert.equal(root.componentAtRow(lastInsideBox)?.component, group);
		assert.equal(root.componentAtRow(rows.length - 1)?.component, last);
		assert.equal(root.componentAtRow(rows.length), undefined);
	}
});
