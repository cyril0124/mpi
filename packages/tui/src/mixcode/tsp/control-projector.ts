import { Editor } from "../../components/editor.ts";
import { Input } from "../../components/input.ts";
import { SelectList } from "../../components/select-list.ts";
import { type SettingItem, SettingsList } from "../../components/settings-list.ts";
import { getKeybindings } from "../../keybindings.ts";
import { type Component, Container } from "../../tui.ts";
import type { TspEvent, TspNodeProps, TspRenderable, TspRenderContext } from "./types.ts";

const id = "control";

/** Project only standard renderers. The host owns namespacing, focus routing and fallback rows. */
export function projectTspControl(
	component: Component,
	context: TspRenderContext,
	onFocus?: (field: Component) => void,
	placement: "layer" | "embedded" = "layer",
): TspRenderable | undefined {
	const { kinds } = context.capabilities;
	if (component instanceof Input && component.render === Input.prototype.render && kinds.has("input")) {
		return {
			renderTsp() {
				const { value, cursor, placeholder } = component.getTspInputSnapshot();
				return { id, k: "input", p: { text: value, cursor, placeholder } };
			},
			getTspFocusId: () => id,
			handleTspEvent: (event) => handleFieldEvent(component, event, onFocus),
		};
	}
	if (component instanceof Editor && component.render === Editor.prototype.render && kinds.has("editor")) {
		if (!component.cursorVisible || component.isShowingAutocomplete()) return undefined;
		return {
			renderTsp: () => ({
				id,
				k: "editor",
				p: { text: component.getText(), cursor: component.getTspCursorOffset() },
			}),
			getTspFocusId: () => id,
			handleTspEvent: (event) => handleFieldEvent(component, event, onFocus),
		};
	}
	const canList = kinds.has("list") && kinds.has("item");
	if (canList && component instanceof SelectList && component.render === SelectList.prototype.render) {
		return projectList(
			() => component.getTspListSnapshot(),
			"No matching commands",
			(item) => ({ label: item.label || item.value, detail: item.description }),
			(index, event) => {
				if (event.ev === "select") component.selectTspIndex(index);
				else if (event.ev === "activate") component.activateTspIndex(index);
				else return false;
				return true;
			},
		);
	}
	if (component instanceof SettingsList && component.render === SettingsList.prototype.render) {
		// Tern sizes prefs from the layer. An auto-sized overlay around it collapses to zero.
		if (placement === "layer" && kinds.has("prefs")) {
			const items = component.getTspListSnapshot()?.items;
			if (items?.length && items.every((item) => !item.submenu && item.values?.length)) {
				return projectPrefs(component);
			}
		}
		openChoices.delete(component);
		if (!canList) return undefined;
		return projectList(
			() => component.getTspListSnapshot(),
			"No matching settings",
			(item) => ({ label: item.label, detail: item.description, value: item.currentValue }),
			(_index, event, item) => {
				if (event.ev === "activate") return activateSetting(component, item);
				if (event.ev === "change" && typeof event.value === "string") {
					return activateSetting(component, item, event.value);
				}
				if (event.ev !== "select") return false;
				component.selectItem(item.id);
				return true;
			},
		);
	}
	return undefined;
}

function itemIndex(key: string): number {
	const index = Number(key.slice(id.length + 1));
	return key === `${id}.${index}` ? index : -1;
}

// Adapters are rebuilt every frame. A choice belongs to its list and the selected item, not a row number.
const openChoices = new WeakMap<SettingsList, SettingItem>();

/** Close a projected popup before normal key dispatch. Only cancellation belongs to the popup. */
export function handleTspSettingsKey(owner: Component | null, data: string): boolean {
	if (owner instanceof Container && owner.render === Container.prototype.render) {
		return owner.children.some((child) => handleTspSettingsKey(child, data));
	}
	if (!(owner instanceof SettingsList)) return false;
	const open = openChoices.get(owner);
	if (!open) return false;
	openChoices.delete(owner);
	const state = owner.getTspListSnapshot();
	return state?.items[state.selectedIndex] === open && getKeybindings().matches(data, "tui.select.cancel");
}

function activateSetting(list: SettingsList, item: SettingItem, value?: string): boolean {
	const state = list.getTspListSnapshot();
	if (!state || (value !== undefined && (item.submenu || !item.values?.includes(value)))) return false;
	openChoices.delete(list);
	list.selectItem(item.id);
	if (value === undefined) state.activate();
	else if (item.currentValue !== value) {
		list.updateValue(item.id, value);
		state.onChange.call(list, item.id, value);
	}
	return true;
}

function projectPrefs(list: SettingsList): TspRenderable {
	let items = list.getTspListSnapshot()?.items;
	return {
		renderTsp() {
			const state = list.getTspListSnapshot();
			if (!state) return null;
			items = state.items;
			const sections: { title?: string; rows: TspNodeProps[] }[] = [];
			for (const [index, item] of items.entries()) {
				if (item.submenu || !item.values?.length) return null;
				const title = state.search?.value.trim() ? undefined : item.section;
				let section = sections.at(-1);
				if (!section || section.title !== title) {
					section = { title, rows: [] };
					sections.push(section);
				}
				const options = item.values.map((value) => ({ value, label: value }));
				section.rows.push({
					id: `${id}.${index}`,
					label: item.label,
					hint: item.description,
					control: { k: "choice", value: item.currentValue, options },
				});
			}
			const focus = `${id}.${state.selectedIndex}`;
			const open = openChoices.get(list);
			const editing = open && open === items[state.selectedIndex] ? { row: focus } : undefined;
			if (open && !editing) openChoices.delete(list);
			return {
				id,
				k: "prefs",
				p: { sections, focus, editing, query: state.search?.value, cursor: state.search?.cursor },
			};
		},
		handleTspEvent(event) {
			if (event.id !== id || !items) return false;
			const state = list.getTspListSnapshot();
			if (state?.items !== items) return false;
			if (event.ev === "action" && event.act === "close") {
				if (event.value === undefined) {
					openChoices.delete(list);
					state.onCancel.call(list);
					return true;
				}
				return event.value === `${id}.${state.selectedIndex}` && openChoices.delete(list);
			}
			if (typeof event.item !== "string") return false;
			const index = itemIndex(event.item);
			const item = items[index];
			if (!item) return false;
			if (event.ev === "change" && typeof event.value === "string") return activateSetting(list, item, event.value);
			if (event.ev !== "select" && event.ev !== "activate") return false;
			list.selectItem(item.id);
			if (event.ev === "activate") openChoices.set(list, item);
			else openChoices.delete(list);
			return true;
		},
	};
}

function handleFieldEvent(component: Input | Editor, event: TspEvent, onFocus?: (field: Component) => void): boolean {
	if (event.id !== id) return false;
	if (event.ev === "focus") {
		if (!onFocus || event.focused === false) return false;
	} else if (event.ev === "undo") {
		component.applyTspUndo();
	} else if (event.ev === "edit") {
		const { from, to, text, cursor, len } = event;
		if (typeof from !== "number" || typeof to !== "number" || typeof text !== "string") return false;
		if (cursor !== undefined && typeof cursor !== "number") return false;
		if (len !== undefined && typeof len !== "number") return false;
		if (!component.applyTspRangeEdit(from, to, text, cursor, len)) return false;
	} else {
		return false;
	}
	onFocus?.(component);
	return true;
}

interface ListSnapshot<Item> {
	readonly items: readonly Item[];
	readonly selectedIndex: number;
	readonly maxVisible: number;
	readonly search?: { readonly value: string };
}

function projectList<Item>(
	snapshot: () => ListSnapshot<Item> | undefined,
	empty: string,
	props: (item: Item) => TspNodeProps,
	handleItem: (index: number, event: TspEvent, item: Item) => boolean,
): TspRenderable | undefined {
	let items = snapshot()?.items;
	if (!items) return undefined;
	return {
		renderTsp() {
			const state = snapshot();
			if (!state) return null;
			items = state.items;
			const children = items.map((item, index) => ({
				id: `${id}.${index}`,
				k: "item",
				p: { ...props(item), actions: { click: "activate" } },
			}));
			return {
				id,
				k: "list",
				p: {
					selected: children[state.selectedIndex]?.id,
					max: { lines: state.maxVisible },
					filter: state.search?.value,
					empty,
				},
				c: children,
			};
		},
		handleTspEvent(event) {
			if (event.id !== id || typeof event.item !== "string") return false;
			// A keyboard filter may have replaced the visible items since this frame was drawn.
			if (!items || items !== snapshot()?.items) return false;
			const index = itemIndex(event.item);
			const item = items[index];
			if (!item) return false;
			return handleItem(index, event, item);
		},
	};
}
