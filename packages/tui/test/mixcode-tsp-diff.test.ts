import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TspDocumentDiffer } from "../src/mixcode/tsp/diff.ts";
import type { TspNode } from "../src/mixcode/tsp/types.ts";

function turn(id: string, text: string): TspNode {
	return { id, k: "col", c: [{ id: `${id}.body`, k: "md", p: { text, tone: undefined } }] };
}

describe("TSP incremental document updates", () => {
	it("streams past settled history, edits an earlier turn, and recovers an evicted block", () => {
		const differ = new TspDocumentDiffer("conversation");
		const history = Array.from({ length: 1024 }, (_, i) => turn(String(i), "history"));
		const settleIds = history.map((node) => node.id);
		const frame = (text: string) => ({ main: [...history, turn("live", text)], settleIds });
		differ.diff(frame("a"));
		assert.deepEqual(differ.diff(frame("ab")), [["text", "live.body", "append", "b"]]);
		history[63] = turn("63", "edited");
		const doc = frame("abc");
		assert.deepEqual(differ.diff(doc), [
			["text", "63.body", "replace", "edited"],
			["text", "live.body", "append", "c"],
			["settle", "63"],
		]);
		differ.markGone(["63"]);
		assert.deepEqual(differ.diff(doc), [
			["add", "63", "main", "64", { id: "63", k: "col", c: [{ id: "63.body", k: "md", p: { text: "edited" } }] }],
			["settle", "63"],
		]);
		assert.deepEqual(differ.diff(frame("abc")), []);
	});

	it("does not emit partial text updates before a later reorder, duplicate or kind change", () => {
		const differ = new TspDocumentDiffer("conversation");
		const a = turn("a", "one");
		const b = turn("b", "two");
		const c = turn("c", "three");
		const edited = turn("a", "one more");
		const settleIds = ["a", "b", "c"];
		differ.diff({ main: [a, b, c], settleIds });
		assert.deepEqual(differ.diff({ main: [edited, c, b], settleIds }), [
			["move", "b", "main", null],
			["text", "a.body", "append", " more"],
			["settle", "a"],
		]);
		const remaining = ["a", "c"];
		assert.deepEqual(differ.diff({ main: [edited, c, c], settleIds: remaining }), [["del", "b"]]);
		const replacement = { id: "c", k: "md", p: { text: "changed" } };
		assert.deepEqual(differ.diff({ main: [edited, replacement], settleIds: remaining }), [
			["del", "c"],
			["add", "c", "main", null, replacement],
			["settle", "c"],
		]);
	});
});
