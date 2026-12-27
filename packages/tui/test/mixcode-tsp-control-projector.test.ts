import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Editor } from "../src/components/editor.ts";
import { Input } from "../src/components/input.ts";
import { SelectList } from "../src/components/select-list.ts";
import { type SettingItem, SettingsList } from "../src/components/settings-list.ts";
import { handleTspSettingsKey, projectTspControl } from "../src/mixcode/tsp/control-projector.ts";
import { normalizeTspCapabilities } from "../src/mixcode/tsp/terminal-adapter.ts";
import type { TspEvent, TspNode, TspRenderContext } from "../src/mixcode/tsp/types.ts";
import { type Component, Container } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme, defaultSelectListTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const plain = (text: string) => text;
const settingsTheme = { label: plain, value: plain, description: plain, hint: plain, cursor: "> " };

function context(...kinds: string[]): TspRenderContext {
	const capabilities = normalizeTspCapabilities({ r: "hello", v: 1, kinds });
	return { cols: 96, rows: 24, dark: true, reduceMotion: false, hour12: false, capabilities, registerBlob: () => "" };
}

const desktop = context("input", "editor", "list", "item");
const phone = { ...desktop, cols: 36, dark: false };

function project(component: Component) {
	const adapter = projectTspControl(component, desktop);
	assert.ok(adapter?.handleTspEvent);
	const render = (ctx = desktop): TspNode => {
		const result = adapter.renderTsp(ctx);
		assert.ok(result && !Array.isArray(result));
		const node = result as TspNode;
		assert.equal(node.id, "control");
		for (const child of node.c ?? []) assert.ok(child.id.startsWith("control."));
		return node;
	};
	const send = (event: TspEvent) => adapter.handleTspEvent?.({ sf: "demo", id: "control", ...event });
	return { adapter, render, send };
}

function editor() {
	return new Editor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme);
}

describe("projectTspControl", () => {
	it("declines custom renderers, lookalikes and missing node capabilities", () => {
		const custom = new Input();
		custom.render = () => ["masked"];
		const lookalike = { render: Input.prototype.render, invalidate() {} };
		class CustomEditor extends Editor {
			override render() {
				return ["special"];
			}
		}
		const customEditor = new CustomEditor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme);
		assert.equal(projectTspControl(custom, desktop), undefined);
		assert.equal(projectTspControl(lookalike, desktop), undefined);
		assert.equal(projectTspControl(customEditor, desktop), undefined);
		assert.equal(projectTspControl(new Input(), context("editor")), undefined);
		assert.equal(projectTspControl(editor(), context("input")), undefined);
		const locked = editor();
		locked.cursorVisible = false;
		assert.equal(projectTspControl(locked, desktop), undefined);
		const list = new SelectList([{ value: "a", label: "A" }], 3, defaultSelectListTheme);
		assert.equal(projectTspControl(list, context("list")), undefined);
		assert.equal(projectTspControl(list, context("item")), undefined);
		const settings = new SettingsList([], 3, settingsTheme, plain, () => {});
		assert.equal(projectTspControl(settings, context()), undefined);
	});

	it("requests focus only for addressed focus, successful edit and undo events", () => {
		for (const field of [new Input(), editor()]) {
			const requests: Component[] = [];
			const adapter = projectTspControl(field, desktop, (target) => requests.push(target));
			assert.ok(adapter?.handleTspEvent);
			const send = (event: TspEvent) => adapter.handleTspEvent?.({ id: "control", ...event });
			assert.equal(send({ ev: "focus", id: "other" }), false);
			assert.equal(send({ ev: "focus", focused: false }), false);
			const edit = { ev: "edit", from: 0, to: 0, text: "draft", cursor: 5 };
			assert.equal(send({ ...edit, len: 2 }), false);
			assert.equal(send({ ...edit, cursor: "5" }), false);
			assert.equal(requests.length, 0);
			assert.equal(send({ ev: "focus" }), true);
			assert.equal(send({ ev: "focus", focused: true }), true);
			assert.equal(send({ ...edit, len: 0 }), true);
			assert.equal(send({ ev: "undo" }), true);
			assert.equal(requests.length, 4);
			assert.ok(requests.every((target) => target === field));
		}
	});

	it("keeps the Input cursor, normalization, undo stack and keyboard submit on the original instance", () => {
		const input = new Input({ placeholder: "Filter" });
		const submitted: string[] = [];
		input.onSubmit = (value) => submitted.push(value);
		input.setValue("a𐐀b");
		input.handleInput("\x1b[D");
		const { adapter, render, send } = project(input);
		assert.equal(adapter.getTspFocusId?.(), "control");
		assert.equal(render().k, "input");
		assert.deepEqual(render(phone).p, { text: "a𐐀b", cursor: 3, placeholder: "Filter" });
		const edit = { ev: "edit", from: 1, to: 3, text: "x\ny", len: 4, cursor: 4 };
		assert.equal(send({ ...edit, id: "other" }), false);
		assert.equal(send({ ...edit, len: 3 }), false);
		assert.equal(send({ ...edit, from: "1" }), false);
		assert.equal(send(edit), true);
		assert.equal(input.getValue(), "axyb");
		assert.equal(render().p?.cursor, 3);
		assert.equal(send({ ev: "undo" }), true);
		input.handleInput("!");
		input.handleInput("\r");
		assert.deepEqual(submitted, ["a𐐀!b"]);
	});

	it("round-trips multiline Editor edits and restores keyboard changes through native undo", () => {
		const field = editor();
		field.setText("one\n二");
		const changes: string[] = [];
		field.onChange = (text) => changes.push(text);
		const { adapter, render, send } = project(field);
		assert.equal(adapter.getTspFocusId?.(), "control");
		assert.equal(render().k, "editor");
		assert.equal(render().p?.cursor, 5);
		assert.equal(send({ ev: "edit", from: 4, to: 5, text: "two\n3", cursor: 7, len: 5 }), true);
		assert.deepEqual(field.getCursor(), { line: 1, col: 3 });
		field.handleInput("!");
		assert.equal(render(phone).p?.text, "one\ntwo!\n3");
		assert.equal(send({ ev: "undo" }), true);
		assert.equal(send({ ev: "undo" }), true);
		assert.deepEqual(changes, ["one\ntwo\n3", "one\ntwo!\n3", "one\ntwo\n3", "one\n二"]);
	});

	it("maps filtered list items to the real selection and activates only valid targets", () => {
		const items = ["ignore", "pick.1", "pick.2", "pick.3"].map((value) => ({
			value,
			label: "Same",
			description: value,
		}));
		const list = new SelectList(items, 2, defaultSelectListTheme);
		list.setFilter("pick");
		const calls: string[] = [];
		list.onSelectionChange = (item) => calls.push(`move:${item.value}`);
		list.onSelect = (item) => calls.push(`pick:${item.value}`);
		const { render, send } = project(list);
		const node = render(phone);
		assert.equal(node.k, "list");
		assert.equal(node.c?.length, 3);
		assert.deepEqual(node.p?.max, { lines: 2 });
		assert.deepEqual(node.c?.[2]?.p?.actions, { click: "activate" });
		assert.equal(node.c?.[2]?.p?.detail, "pick.3");
		const item = node.c?.[2]?.id;
		assert.equal(send({ ev: "select", item }), true);
		assert.equal(render().p?.selected, item);
		assert.equal(send({ ev: "activate", item: `${item}junk` }), false);
		assert.equal(send({ ev: "activate", id: "another", item }), false);
		assert.equal(send({ ev: "activate", item }), true);
		list.handleInput("\x1b[B");
		list.handleInput("\r");
		assert.deepEqual(calls, ["move:pick.3", "pick:pick.3", "move:pick.1", "pick:pick.1"]);
		list.setFilter("none");
		assert.equal(send({ ev: "activate", item }), false);
		assert.equal(render().p?.selected, undefined);
	});

	it("uses native enum choices, keeping a popup and keyboard selection across host frames", () => {
		const ctx = context("prefs", "list", "item");
		const changes: string[] = [];
		const values = ["A", "B", "C", "D", "E"];
		const list = new SettingsList(
			[
				{ id: "size", label: "Size", section: "View", currentValue: "A", values },
				{ id: "mode", label: "Mode", section: "View", currentValue: "B", values },
			],
			3,
			settingsTheme,
			(key, value) => changes.push(`${key}:${value}`),
			() => changes.push("cancel"),
		);
		const adapter = projectTspControl(list, ctx);
		assert.ok(adapter);
		const node = adapter.renderTsp(ctx) as TspNode;
		assert.equal(node.k, "prefs");
		const sections = node.p?.sections as { title: string; rows: { id: string; control: unknown }[] }[];
		assert.equal(sections[0].title, "View");
		const row = sections[0].rows[1];
		assert.deepEqual(row.control, {
			k: "choice",
			value: "B",
			options: values.map((value) => ({ value, label: value })),
		});
		const target = { id: node.id, item: row.id };
		assert.ok(adapter.handleTspEvent?.({ ev: "activate", ...target }));
		const next = projectTspControl(list, ctx)!;
		assert.deepEqual((next.renderTsp(ctx) as TspNode).p?.editing, { row: row.id });
		assert.ok(next.handleTspEvent?.({ ev: "action", id: node.id, act: "close", value: row.id }));
		assert.equal((next.renderTsp(ctx) as TspNode).p?.editing, undefined);
		assert.equal(next.handleTspEvent?.({ ev: "change", ...target, value: "F" }), false);
		assert.ok(next.handleTspEvent?.({ ev: "change", ...target, value: "E" }));
		list.handleInput("\r");
		assert.equal(project(list).render().c?.[1]?.p?.value, "A");
		assert.ok(next.handleTspEvent?.({ ev: "action", id: node.id, act: "close" }));
		assert.deepEqual(changes, ["mode:E", "mode:A", "cancel"]);
	});

	it("keeps the open choice local to its owner and consumes only the first Escape", () => {
		const ctx = context("prefs");
		let cancellations = 0;
		const list = new SettingsList(
			["Color", "Font"].map((id) => ({ id, label: id, currentValue: "A", values: ["A", "B", "C", "D", "E"] })),
			2,
			settingsTheme,
			() => {},
			() => cancellations++,
		);
		const owner = new Container();
		owner.addChild(list);
		const render = () => projectTspControl(list, ctx)!.renderTsp(ctx) as TspNode;
		const open = () =>
			projectTspControl(list, ctx)!.handleTspEvent?.({ ev: "activate", id: "control", item: "control.0" });
		assert.ok(open());
		assert.equal(handleTspSettingsKey(new Container(), "\x1b"), false);
		assert.deepEqual(render().p?.editing, { row: "control.0" });
		assert.equal(handleTspSettingsKey(owner, "\x1b"), true);
		assert.equal(render().p?.editing, undefined);
		assert.equal(cancellations, 0);
		assert.equal(handleTspSettingsKey(owner, "\x1b"), false);
		list.handleInput("\x1b");
		assert.equal(cancellations, 1);
		assert.ok(open());
		assert.equal(handleTspSettingsKey(list, "\x1b[B"), false);
		list.handleInput("\x1b[B");
		assert.equal(render().p?.focus, "control.1");
		assert.equal(render().p?.editing, undefined);
		assert.ok(open());
		list.handleInput("\x1b");
		assert.equal(cancellations, 2);
	});

	it("shares SettingsList filtering, validated changes, cycling and submenu ownership with the keyboard", () => {
		const changes: string[] = [];
		const items: SettingItem[] = [
			{ id: "a", label: "Layout", currentValue: "narrow", values: ["narrow", "wide"] },
			{ id: "b", label: "Color", currentValue: "blue", values: ["blue", "red", "green"] },
			{
				id: "c",
				label: "Contrast",
				currentValue: "default",
				submenu: (_, done) => {
					const input = new Input();
					input.onSubmit = done;
					return input;
				},
			},
		];
		const list = new SettingsList(
			items,
			3,
			settingsTheme,
			(id, value) => changes.push(`${id}:${value}`),
			() => {},
			{
				enableSearch: true,
			},
		);
		list.handleInput("co");
		assert.equal(projectTspControl(list, context("prefs")), undefined);
		const { adapter, render, send } = project(list);
		const node = render();
		assert.equal(node.k, "list");
		assert.equal(node.c?.length, 2);
		const color = node.c?.find((child) => child.p?.label === "Color")?.id;
		const contrast = node.c?.find((child) => child.p?.label === "Contrast")?.id;
		assert.equal(send({ ev: "select", item: contrast }), true);
		assert.equal(render().p?.selected, contrast);
		assert.equal(send({ ev: "change", item: color, value: "unknown" }), false);
		assert.equal(send({ ev: "change", item: color, value: "green" }), true);
		assert.equal(render(phone).p?.selected, color);
		list.handleInput("\r");
		assert.equal(send({ ev: "activate", item: color }), true);
		assert.equal(render().c?.find((child) => child.id === color)?.p?.value, "red");
		assert.equal(send({ ev: "activate", item: contrast }), true);
		assert.equal(projectTspControl(list, desktop), undefined);
		assert.equal(adapter.renderTsp(desktop), null);
		assert.equal(send({ ev: "activate", item: color }), false);
		list.handleInput("high");
		list.handleInput("\r");
		assert.equal(render().p?.selected, contrast);
		assert.deepEqual(changes, ["b:green", "b:blue", "b:red", "c:high"]);
	});
});
