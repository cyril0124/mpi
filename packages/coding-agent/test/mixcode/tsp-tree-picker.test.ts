import { getKeybindings, setKeybindings } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createTspTreePicker } from "../../src/modes/interactive/mixcode/tsp/native-pickers.ts";

function branchedPicker(restoreSelection = false) {
	const sm = SessionManager.inMemory("/tmp/tree-picker");
	const add = (content: string) => sm.appendMessage({ role: "user", content, timestamp: 1 });
	const root = add("Root");
	const fork = add("Fork");
	sm.appendCustomEntry("hidden");
	const branch = add("Alternative");
	const child = add("Needle");
	sm.branch(fork);
	const current = add("Current");
	const onSelect = vi.fn();
	const onClose = vi.fn();
	const picker = createTspTreePicker({
		roots: sm.getTree(),
		currentLeafId: current,
		initialSelectedId: restoreSelection ? child : undefined,
		onSelect,
		onClose,
	});
	const target = { sf: "mpi-main", id: picker.nodeId };
	const action = (act: string) => picker.handleEvent({ ...target, ev: "action", act });
	const items = () => picker.buildNode().p?.items as { id: string; depth: number; open?: boolean; dot?: string }[];
	return { picker, target, action, items, root, fork, branch, child, current, onSelect, onClose };
}

describe("Tern session tree", () => {
	it("restores a preview without moving the active path", () => {
		const { picker, items, root, fork, child, current } = branchedPicker(true);
		expect(picker.buildNode().p).toMatchObject({ selected: child, current: [current] });
		expect(
			items()
				.filter((row) => row.dot)
				.map((row) => row.id),
		).toEqual([root, fork, current]);
	});

	it("jumps between segment boundaries when there is nothing to fold or unfold", ({ onTestFinished }) => {
		const previous = getKeybindings();
		onTestFinished(() => setKeybindings(previous));
		setKeybindings(new KeybindingsManager());
		const { picker, target, root, branch, child, items } = branchedPicker();
		picker.handleEvent({ ...target, ev: "select", item: child });
		for (const expected of [branch, branch, root]) {
			picker.handleKey("\x1b[1;5D");
			expect(picker.buildNode().p?.selected).toBe(expected);
		}
		expect(items()[2]?.open).toBe(false);
		for (const expected of [branch, branch, child]) {
			picker.handleKey("\x1b[1;5C");
			expect(picker.buildNode().p?.selected).toBe(expected);
		}
		expect(items()[2]?.open).toBe(true);
	});

	it("indents only forks, promotes hidden parents and lights the current path independently of selection", () => {
		const { picker, items, root, fork, branch, child, current } = branchedPicker();
		expect(picker.buildNode().p).toMatchObject({ layout: "tree", current: [current], selected: current });
		picker.handleKey("\x1b[A");
		expect(items().map(({ id, depth, open, dot }) => [id, depth, open, dot])).toEqual([
			[root, 0, true, "accent"],
			[fork, 0, undefined, "accent"],
			[branch, 1, true, undefined],
			[child, 1, undefined, undefined],
			[current, 1, undefined, "accent"],
		]);
		expect(items()[2]).toMatchObject({ label: "user: Alternative" });
	});

	it("lets repeated phone taps preview a branch, folds without jumping and keeps Select available", () => {
		const { picker, items, target, action, branch, child, onSelect, onClose } = branchedPicker();
		expect(picker.buildNode().p?.tap).toBe("select");
		for (let i = 0; i < 2; i++) picker.handleEvent({ ...target, ev: "select", item: branch });
		expect(picker.buildNode().c?.[0]?.p?.text).toContain("Alternative");
		expect(picker.buildNode().p?.actions).toContainEqual(expect.objectContaining({ id: "collapse" }));
		action("collapse");
		expect(items().map((row) => row.id)).not.toContain(child);
		expect(items()[2]?.open).toBe(false);
		expect(picker.buildNode().p?.actions).toContainEqual(expect.objectContaining({ id: "expand" }));
		action("expand");
		expect(items()[3]?.id).toBe(child);
		expect(onClose).not.toHaveBeenCalled();
		expect(onSelect).not.toHaveBeenCalled();
		action("select");
		expect(onSelect).toHaveBeenCalledWith(branch);
	});

	it("searches collapsed descendants, restores folds on clear and skips hidden rows on navigation", () => {
		const { picker, target, items, action, branch, child, current, onSelect } = branchedPicker();
		picker.handleEvent({ ...target, ev: "select", item: branch });
		picker.handleKey("\x1b[D");
		expect(items()[2]?.open).toBe(false);
		picker.handleEvent({ ...target, ev: "change", value: "Needle" });
		expect(items().map((row) => row.id)).toEqual([child]);
		action("clear");
		expect(picker.buildNode().p?.selected).toBe(branch);
		picker.handleKey("\x1b[B");
		expect(picker.buildNode().p?.selected).toBe(current);
		picker.handleKey("\x1b[A");
		picker.handleKey("\x1b[C");
		expect(items()[2]?.open).toBe(true);
		picker.handleKey("\r");
		expect(onSelect).toHaveBeenCalledWith(branch);
	});

	it("keeps desktop activation on a foldable row as a jump", () => {
		const { picker, target, branch, onSelect } = branchedPicker();
		picker.handleEvent({ ...target, ev: "activate", item: branch });
		expect(onSelect).toHaveBeenCalledWith(branch);
	});
});
