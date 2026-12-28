import {
	Container,
	Editor,
	getKeybindings,
	Input,
	normalizeTspCapabilities,
	SelectList,
	SettingsList,
	setKeybindings,
	Text,
	type TspNode,
	type TspRenderContext,
	type TUI,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { ExtensionEditorComponent } from "../../src/modes/interactive/components/extension-editor.ts";
import { ExtensionInputComponent } from "../../src/modes/interactive/components/extension-input.ts";
import { MixcodePromptEditor } from "../../src/modes/interactive/components/mixcode/input-dock/prompt-editor.ts";
import {
	buildComposerSection,
	TSP_EDITOR_NODE_ID,
	TSP_SEND_BTN_ID,
} from "../../src/modes/interactive/mixcode/tsp/dock-projector.ts";
import { TspOverlayProjector } from "../../src/modes/interactive/mixcode/tsp/overlay-projector.ts";
import {
	getEditorTheme,
	getSelectListTheme,
	getSettingsListTheme,
	initTheme,
} from "../../src/modes/interactive/theme/theme.ts";

initTheme("dark", false);

function makeContext(cols: number, dark: boolean): TspRenderContext {
	const kinds = [
		"overlay",
		"prefs",
		"col",
		"row",
		"spacer",
		"text",
		"ansi",
		"input",
		"editor",
		"list",
		"item",
		"button",
		"rows",
	];
	return {
		cols,
		rows: 40,
		dark,
		reduceMotion: false,
		hour12: false,
		capabilities: normalizeTspCapabilities({ r: "hello", v: 1, cols, dark, kinds }),
		registerBlob: () => "",
	};
}

function flatten(nodes: readonly TspNode[]): TspNode[] {
	return nodes.flatMap((node) => [node, ...flatten(node.c ?? [])]);
}

const desktop = makeContext(120, true);
const phone = makeContext(46, false);
const tui = { requestRender: vi.fn(), terminal: { rows: 40 } } as unknown as TUI;

describe("TSP component overlays", () => {
	it("uses configured chords for the composer and the external editor without stale hints when unbound", () => {
		const previous = getKeybindings();
		try {
			for (const { externalKey, submitKey, sendKeys, title, externalKeys } of [
				{
					externalKey: "ctrl+x",
					submitKey: "ctrl+enter",
					sendKeys: ["ctrl", "enter"],
					title: "Send (Ctrl+Enter)",
					externalKeys: ["ctrl", "x"],
				},
				{ externalKey: "ctrl++", submitKey: "+", sendKeys: ["+"], title: "Send (+)", externalKeys: ["ctrl", "+"] },
				{
					externalKey: undefined,
					submitKey: undefined,
					sendKeys: undefined,
					title: "Send",
					externalKeys: undefined,
				},
			] as const) {
				const bindings = new KeybindingsManager({
					"app.editor.external": externalKey ?? [],
					"tui.input.submit": submitKey ?? [],
				});
				setKeybindings(bindings);
				const editor = new MixcodePromptEditor(tui, getEditorTheme(), bindings);
				const composer = buildComposerSection({
					editor,
					editorNodeId: TSP_EDITOR_NODE_ID,
					composerFocused: true,
					context: desktop,
				}).node;
				const send = flatten([composer]).find((n) => n.id === TSP_SEND_BTN_ID)!;
				expect(send.c?.find((n) => n.k === "kbd")?.p?.keys).toEqual(sendKeys);
				expect(send.p?.title).toBe(title);
				const component = new ExtensionEditorComponent(tui, bindings, "Edit", "Draft", vi.fn(), vi.fn());
				const layer = new TspOverlayProjector().project({
					activeSelectors: [component],
					trackedOverlays: [],
					context: desktop,
				});
				const external = flatten(layer).find((n) => n.id.endsWith(".ext"))!;
				expect(external.p?.keys).toEqual(externalKeys);
			}
		} finally {
			setKeybindings(previous);
		}
	});
	it("mounts a preferences sheet directly in the layer but uses a list inside a mixed panel", () => {
		const projector = new TspOverlayProjector();
		const change = vi.fn();
		const settings = new SettingsList(
			[{ id: "mode", label: "Mode", currentValue: "A", values: ["A", "B", "C", "D", "E"] }],
			4,
			getSettingsListTheme(),
			change,
			vi.fn(),
		);
		const render = (component: Container | SettingsList) =>
			projector.project({ context: desktop, trackedOverlays: [{ component, hidden: false }] });
		const [sheet] = render(settings);
		expect(sheet?.k).toBe("prefs");
		const target = { id: sheet!.id, item: "control.0" };
		const handlers = { onCloseWidgetDrawer: vi.fn() };
		expect(projector.handleEvent({ ev: "activate", ...target }, undefined, handlers)).toBe(true);
		expect(render(settings)[0]?.p?.editing).toEqual({ row: target.item });
		expect(projector.handleEvent({ ev: "change", ...target, value: "D" }, undefined, handlers)).toBe(true);
		expect(change).toHaveBeenCalledWith("mode", "D");
		const panel = new Container();
		panel.addChild(new Text("Build", 0, 0));
		panel.addChild(settings);
		const nodes = flatten(render(panel));
		expect(nodes.some((n) => n.k === "prefs")).toBe(false);
		expect(nodes.find((n) => n.k === "item")?.p?.value).toBe("D");
		expect(projector.project({ context: phone, trackedOverlays: [], activeSelectors: [settings] })[0]?.k).toBe(
			"prefs",
		);
	});
	it("namespaces list selections and returns local item IDs only to the owning selector", () => {
		const projector = new TspOverlayProjector();
		const items = ["Alpha", "Beta", "Gamma"].map((value) => ({ value, label: value }));
		const first = new SelectList(items, 3, getSelectListTheme());
		const second = new SelectList(items, 3, getSelectListTheme());
		first.onSelect = vi.fn();
		first.onSelectionChange = vi.fn();
		second.onSelect = vi.fn();
		const handlers = { onCloseWidgetDrawer: vi.fn(), onDismissSelector: vi.fn() };
		const render = () =>
			projector.project({ context: desktop, activeSelectors: [first, second], trackedOverlays: [] });
		const [overlay] = render();
		const lists = flatten([overlay!]).filter((node) => node.k === "list");
		expect(lists).toHaveLength(2);
		const list = lists[0]!;
		expect(list.id).toMatch(/^mpi\.selector\.overlay\.s\.0\./);
		expect(lists[1]!.id).toMatch(/^mpi\.selector\.overlay\.s\.1\./);
		expect(list.p?.selected).toBe(list.c![0]!.id);
		const target = { id: list.id, item: list.c![2]!.id };
		expect(projector.handleEvent({ ev: "select", ...target }, undefined, handlers)).toBe(true);
		expect(first.onSelectionChange).toHaveBeenCalledWith(items[2]);
		expect(flatten(render()).find((node) => node.id === list.id)?.p?.selected).toBe(target.item);
		expect(projector.handleEvent({ ev: "activate", ...target }, undefined, handlers)).toBe(true);
		expect(first.onSelect).toHaveBeenCalledWith(items[2]);
		expect(second.onSelect).not.toHaveBeenCalled();
		expect(projector.handleEvent({ ev: "action", id: overlay!.id, act: "close-selector" }, undefined, handlers)).toBe(
			true,
		);
		expect(handlers.onDismissSelector).toHaveBeenCalledOnce();
	});

	it("routes native edits, restores focus after dismissal and keeps keyboard input on the same component", () => {
		const projector = new TspOverlayProjector();
		const selector = new Input();
		selector.focused = true;
		const panel = new Container();
		const field = new Input();
		field.focused = true;
		field.setValue("before");
		field.onSubmit = vi.fn();
		panel.addChild(new Text("Rename"));
		panel.addChild(field);
		const handlers = { onCloseWidgetDrawer: vi.fn(), onDismissOverlay: vi.fn() };
		const render = (hidden: boolean) =>
			projector.project({
				context: phone,
				activeSelectors: [selector],
				trackedOverlays: [{ component: panel, hidden, options: { width: "90%" } }],
			});
		const [base, overlay] = render(false);
		const background = flatten([base!]).find((node) => node.k === "input")!;
		const input = flatten([overlay!]).find((node) => node.k === "input")!;
		expect(input.id.startsWith(`${overlay!.id}.`)).toBe(true);
		expect(projector.getActiveFocusId()).toBe(input.id);
		const escapeButton = flatten([overlay!]).find((node) => node.p?.text === "Esc")!;
		const onInjectKey = vi.fn();
		expect(
			projector.handleEvent({ ev: "action", id: escapeButton.id, act: "tui-key:esc" }, undefined, {
				...handlers,
				onInjectKey,
			}),
		).toBe(true);
		expect(onInjectKey).toHaveBeenCalledWith("\x1b");
		const edit = { ev: "edit", from: 0, to: 6, text: "after", cursor: 5, len: 6 };
		expect(projector.handleEvent({ ...edit, id: background.id }, undefined, handlers)).toBe(false);
		expect(projector.handleEvent({ ...edit, id: input.id }, undefined, handlers)).toBe(true);
		expect(selector.getValue()).toBe("");
		expect(field.getValue()).toBe("after");
		field.handleInput("!");
		field.handleInput("\r");
		expect(field.onSubmit).toHaveBeenCalledWith("after!");
		expect(flatten(render(false)).find((node) => node.id === input.id)?.p?.text).toBe("after!");
		expect(projector.handleEvent({ ev: "action", id: overlay!.id, act: "close" }, undefined, handlers)).toBe(true);
		expect(handlers.onDismissOverlay).toHaveBeenCalledWith(panel);
		render(true);
		expect(projector.getActiveFocusId()).toBe(background.id);
		expect(projector.handleEvent({ ...edit, id: input.id }, undefined, handlers)).toBe(false);
	});

	it("keeps touch focus in a nested selector across frames and routes keys only to the chosen field", () => {
		const projector = new TspOverlayProjector();
		const owner = new Container();
		const group = new Container();
		const first = new Input();
		const draft = new Editor(tui, getEditorTheme());
		owner.addChild(first);
		group.addChild(draft);
		owner.addChild(group);
		const handlers = { onCloseWidgetDrawer: vi.fn() };
		const render = () =>
			flatten(projector.project({ context: phone, activeSelectors: [owner], trackedOverlays: [] }));
		const nodes = render();
		const input = nodes.find((node) => node.k === "input")!;
		const editor = nodes.find((node) => node.k === "editor")!;
		expect(projector.getActiveFocusId()).toBe(input.id);
		expect(projector.handleEvent({ ev: "focus", id: editor.id }, undefined, handlers)).toBe(true);
		expect(projector.getActiveFocusId()).toBe(editor.id);
		render();
		expect(projector.getActiveFocusId()).toBe(editor.id);
		expect(projector.handleFieldInput(null, "x")).toBe(false);
		expect(projector.handleFieldInput(group, "x")).toBe(false);
		expect(projector.handleFieldInput(owner, "A")).toBe(true);
		expect(draft.getText()).toBe("A");
		const edit = { ev: "edit", id: input.id, from: 0, to: 0, text: "name", len: 0 };
		expect(projector.handleEvent({ ...edit, len: 1 }, undefined, handlers)).toBe(false);
		expect(projector.getActiveFocusId()).toBe(editor.id);
		expect(projector.handleEvent(edit, undefined, handlers)).toBe(true);
		render();
		expect(projector.getActiveFocusId()).toBe(input.id);
		expect(projector.handleFieldInput(owner, "!")).toBe(true);
		expect(first.getValue()).toBe("name!");
		expect(projector.handleEvent({ ev: "focus", id: editor.id }, undefined, handlers)).toBe(true);
		group.removeChild(draft);
		expect(projector.handleFieldInput(owner, "x")).toBe(false);
		group.addChild(new Editor(tui, getEditorTheme()));
		render();
		expect(projector.getActiveFocusId()).toBe(input.id);
		expect(projector.handleFieldInput(owner, "x")).toBe(false);
		expect(draft.getText()).toBe("A");
	});

	it("restores a covered panel's choice but forgets it on removal and respects parent key handlers", () => {
		const projector = new TspOverlayProjector();
		const panel = new Container();
		panel.addChild(new Input());
		const second = new Input();
		panel.addChild(second);
		const cover = Object.assign(new Container(), { handleInput: vi.fn() });
		const top = new Input();
		cover.addChild(top);
		const handlers = { onCloseWidgetDrawer: vi.fn() };
		const render = (...components: Container[]) =>
			flatten(
				projector.project({
					context: desktop,
					trackedOverlays: components.map((component) => ({ component, hidden: false })),
				}),
			).filter((node) => node.k === "input");
		const [firstNode, secondNode] = render(panel);
		const focus = { ev: "focus", id: secondNode!.id };
		expect(projector.handleEvent(focus, undefined, handlers)).toBe(true);
		const topNode = render(panel, cover)[2]!;
		expect(projector.handleEvent(focus, undefined, handlers)).toBe(false);
		expect(projector.handleFieldInput(panel, "x")).toBe(false);
		expect(projector.handleEvent({ ev: "focus", id: topNode.id }, undefined, handlers)).toBe(true);
		expect(projector.handleFieldInput(cover, "\x07")).toBe(false);
		expect(cover.handleInput).not.toHaveBeenCalled();
		expect(top.getValue()).toBe("");
		render(panel);
		expect(projector.getActiveFocusId()).toBe(secondNode!.id);
		expect(projector.handleFieldInput(panel, "y")).toBe(true);
		expect(second.getValue()).toBe("y");
		render();
		expect(projector.handleFieldInput(panel, "x")).toBe(false);
		render(panel);
		expect(projector.getActiveFocusId()).toBe(firstNode!.id);
		expect(projector.handleFieldInput(panel, "x")).toBe(false);
	});

	it("keeps nested key handlers and drops the route if a sibling takes the field's position", () => {
		const projector = new TspOverlayProjector();
		const owner = new Container();
		const group = Object.assign(new Container(), { handleInput: vi.fn() });
		const field = new Input();
		group.addChild(field);
		owner.addChild(new Input());
		owner.addChild(group);
		const render = () =>
			flatten(projector.project({ context: desktop, activeSelectors: [owner], trackedOverlays: [] })).filter(
				(node) => node.k === "input",
			);
		const id = render()[1]!.id;
		const handlers = { onCloseWidgetDrawer: vi.fn() };
		expect(projector.handleEvent({ ev: "focus", id }, undefined, handlers)).toBe(true);
		expect(projector.handleFieldInput(owner, "a")).toBe(true);
		expect(group.handleInput).toHaveBeenCalledWith("a");
		expect(field.getValue()).toBe("");
		group.children.unshift(new Input());
		expect(projector.handleFieldInput(owner, "b")).toBe(false);
		const inputs = render();
		expect(projector.getActiveFocusId()).toBe(inputs[0]!.id);
		expect(projector.handleFieldInput(owner, "c")).toBe(false);
		expect(group.handleInput).toHaveBeenCalledOnce();
	});

	it("does not move focus to a non-capturing panel", () => {
		const projector = new TspOverlayProjector();
		const field = new Input();
		field.focused = true;
		const [overlay] = projector.project({
			context: desktop,
			trackedOverlays: [{ component: field, hidden: false, options: { nonCapturing: true } }],
		});
		expect(overlay!.p?.modal).toBe(false);
		const id = flatten([overlay!]).find((node) => node.k === "input")!.id;
		const handlers = { onCloseWidgetDrawer: vi.fn() };
		expect(projector.handleEvent({ ev: "focus", id }, undefined, handlers)).toBe(false);
		expect(projector.handleEvent({ ev: "edit", id, from: 0, to: 0, text: "note" }, undefined, handlers)).toBe(true);
		expect(field.getValue()).toBe("note");
		expect(projector.getActiveFocusId()).toBeNull();
		expect(projector.hasBlockingModal()).toBe(false);
	});

	it("keeps the dedicated dialog ahead of generic container projection and cancels once", () => {
		const projector = new TspOverlayProjector();
		const cancel = vi.fn();
		const dialog = new ExtensionInputComponent("Name", undefined, vi.fn(), cancel);
		const [overlay] = projector.project({ context: desktop, activeSelectors: [dialog], trackedOverlays: [] });
		expect(overlay!.p?.role).toBe("mpi.dlg.input-sheet");
		const handlers = { onCloseWidgetDrawer: vi.fn(), onDismissSelector: vi.fn() };
		expect(projector.handleEvent({ ev: "action", id: overlay!.id, act: "close" }, undefined, handlers)).toBe(true);
		expect(cancel).toHaveBeenCalledOnce();
		expect(handlers.onDismissSelector).not.toHaveBeenCalled();
	});

	it("keeps sanitized rows and phone key injection when semantic projection declines", () => {
		const projector = new TspOverlayProjector();
		const component = { renderTsp: () => null, invalidate() {}, render: () => ["a\x1b_pi:c\x07b", "hidden"] };
		const [overlay] = projector.project({
			context: phone,
			trackedOverlays: [{ component, hidden: false, options: { width: 30, maxHeight: 1 } }],
		});
		const nodes = flatten([overlay!]);
		expect(nodes.find((node) => node.k === "rows")?.p).toMatchObject({ cols: 30, lines: ["ab"] });
		const down = nodes.find((node) => node.p?.aria === "Down")!;
		const handlers = { onCloseWidgetDrawer: vi.fn(), onInjectKey: vi.fn() };
		expect(projector.handleEvent({ ev: "action", id: down.id, act: "tui-key:down" }, undefined, handlers)).toBe(true);
		expect(handlers.onInjectKey).toHaveBeenCalledWith("\x1b[B");
	});
});

describe("TSP temporary editor", () => {
	it("displays a temporary editor without stealing focus or replacing the send toolbar", () => {
		const draft = new Editor(tui, getEditorTheme());
		const editor = Object.assign(new Container(), {
			getText: () => draft.getText(),
			setText: (text: string) => draft.setText(text),
			handleInput: (data: string) => draft.handleInput(data),
		});
		editor.addChild(new Text("Edit draft"));
		editor.addChild(draft);
		editor.setText("draft");
		const { node, barNode, focusId } = buildComposerSection({
			editor,
			editorNodeId: TSP_EDITOR_NODE_ID,
			composerFocused: true,
			context: phone,
		});
		expect(node.id).toBe("mpi.composer.custom");
		expect(node.p?.composerPart).toBe("composer");
		expect(node.k).not.toBe("rows");
		expect(
			flatten([node])
				.slice(1)
				.every((child) => child.id.startsWith(`${node.id}.`)),
		).toBe(true);
		expect(flatten([node]).some((child) => child.k === "text" || child.k === "ansi")).toBe(true);
		expect(flatten([node]).some((child) => child.k === "editor" && !child.p?.disabled)).toBe(false);
		expect(focusId).toBeNull();
		expect(flatten([barNode!]).find((child) => child.id === TSP_SEND_BTN_ID)?.p?.actions).toEqual({
			click: "send-prompt",
		});
	});

	it("disables the actual composer behind an overlay so Ctrl+G stays with the overlay", () => {
		const editor = new MixcodePromptEditor(tui, getEditorTheme(), KeybindingsManager.create());
		const input = { editor, editorNodeId: TSP_EDITOR_NODE_ID, context: desktop };
		const inactive = buildComposerSection({ ...input, composerFocused: false });
		expect(inactive.focusId).toBeNull();
		expect(flatten([inactive.node]).find((node) => node.id === TSP_EDITOR_NODE_ID)?.p?.disabled).toBe(true);
		expect(buildComposerSection({ ...input, composerFocused: true }).focusId).toBe(TSP_EDITOR_NODE_ID);
	});
});
