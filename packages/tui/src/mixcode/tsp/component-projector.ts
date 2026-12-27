import { Editor } from "../../components/editor.ts";
import { Input } from "../../components/input.ts";
import { type Component, Container } from "../../tui.ts";
import { projectTspControl } from "./control-projector.ts";
import { projectTspDisplay } from "./display-projector.ts";
import { projectTspPointer, sanitizeTuiRows } from "./pointer.ts";
import { isTspRenderable, type TspEvent, type TspNode, type TspRenderable, type TspRenderContext } from "./types.ts";

/** Route a host event back to the component's local ids. Non-node item values stay unchanged. */
export function dispatchScopedTspEvent(adapter: TspRenderable, event: TspEvent, prefix: string): boolean {
	if (!adapter.handleTspEvent || !event.id?.startsWith(prefix)) return false;
	return adapter.handleTspEvent({
		...event,
		id: event.id.slice(prefix.length),
		...(typeof event.item === "string" && event.item.startsWith(prefix)
			? { item: event.item.slice(prefix.length) }
			: {}),
	});
}

/** Scope node ids and the properties that refer to their children together. */
export function namespaceTspNode(node: TspNode, prefix: string): TspNode {
	return scopeNode(node, prefix, "host");
}

// A path like c0.c0.control is valid: equal indices at different depths are distinct.
function scopeNode(node: TspNode, prefix: string, scope: "host" | "child"): TspNode {
	const id = scope === "host" && node.id.startsWith(prefix) ? node.id : prefix + node.id;
	if (!node.c?.length) return id === node.id ? node : { ...node, id };
	let props = node.p;
	for (const key of ["head", "end", "foot", "selected"]) {
		const ref = props?.[key];
		if (
			typeof ref === "string" &&
			(scope === "child" || !ref.startsWith(prefix)) &&
			node.c.some((child) => child.id === ref)
		) {
			props = { ...props, [key]: prefix + ref };
		}
	}
	return { ...node, id, ...(props ? { p: props } : {}), c: node.c.map((child) => scopeNode(child, prefix, scope)) };
}

type ProjectionMode = "layer" | "display" | "interactive" | "widget" | "pointer";

/** Resolve one frame's adapter. Hosts keep their existing fallback if no child has a native view. */
export function projectTspComponent(
	component: Component,
	context: TspRenderContext,
	width: number,
	mode: ProjectionMode,
	onFocus?: (field: Component) => void,
): TspRenderable | undefined {
	if (isTspRenderable(component)) return component;
	// Pointer-only hosts never take the composer's keyboard focus.
	if (mode !== "interactive" && mode !== "layer" && (component instanceof Input || component instanceof Editor))
		return undefined;
	if (mode !== "display") {
		const control = projectTspControl(component, context, onFocus, mode === "layer" ? "layer" : "embedded");
		if (control) return control;
	}
	if (
		component instanceof Container &&
		component.render === Container.prototype.render &&
		component.handleMouse === Container.prototype.handleMouse
	) {
		if (!context.capabilities.kinds.has("col")) return undefined;
		return projectChildren(component, context, width, mode === "layer" ? "interactive" : mode, onFocus);
	}
	if ((mode === "interactive" || mode === "layer" || mode === "pointer") && component.handleMouse) {
		const pointer = projectTspPointer(component, width, context);
		if (pointer) return pointer;
	}
	const node = projectTspDisplay(component, "view", width === context.cols ? context : { ...context, cols: width });
	return node ? { renderTsp: () => node } : undefined;
}

function projectChildren(
	container: Container,
	context: TspRenderContext,
	width: number,
	mode: ProjectionMode,
	onFocus?: (field: Component) => void,
): TspRenderable | undefined {
	const adapters = container.children.map((child) => projectTspComponent(child, context, width, mode, onFocus));
	if (!adapters.some(Boolean)) return undefined;
	const kinds = context.capabilities.kinds;
	const fallbackKind = kinds.has("rows") ? "rows" : kinds.has("ansi") ? "ansi" : undefined;
	// Plain widgets need their host's line clamp and status strip. A native list beside a
	// mouse region instead needs independent targets, not a second render of the list.
	if (mode === "widget" && adapters.some((adapter) => adapter?.handleTspEvent)) {
		for (const [index, child] of container.children.entries()) {
			if (!adapters[index] && child.handleMouse && !(child instanceof Input || child instanceof Editor)) {
				adapters[index] = projectTspPointer(child, width, context);
			}
		}
	}
	if (
		adapters.some(
			(adapter, i) => !adapter && (!fallbackKind || (mode === "widget" && container.children[i]!.handleMouse)),
		)
	) {
		return undefined;
	}
	const routes = adapters.some((adapter) => adapter?.handleTspEvent)
		? new Map<string, { adapter: TspRenderable; child: Component; index: number }>()
		: undefined;
	let focusId: string | null = null;
	return {
		renderTsp(ctx) {
			const children: TspNode[] = [];
			routes?.clear();
			focusId = null;
			for (const [index, child] of container.children.entries()) {
				const adapter = adapters[index];
				const prefix = `c${index}.`;
				const rendered = adapter?.renderTsp(ctx);
				if (!rendered) {
					if (!fallbackKind) return null;
					const lines = sanitizeTuiRows(child.render(width));
					if (lines.length) {
						children.push({
							id: `${prefix}fallback`,
							k: fallbackKind,
							p: fallbackKind === "rows" ? { cols: width, lines } : { text: lines.join("\n") },
						});
					}
					continue;
				}
				const nodes = Array.isArray(rendered) ? rendered : [rendered as TspNode];
				for (const node of nodes) children.push(scopeNode(node, prefix, "child"));
				if (adapter?.handleTspEvent) routes?.set(prefix, { adapter, child, index });
				const localFocus = adapter?.getTspFocusId?.();
				if (localFocus && (!focusId || ((child instanceof Input || child instanceof Editor) && child.focused)))
					focusId = prefix + localFocus;
			}
			return { id: "group", k: "col", p: { gap: "none" }, c: children };
		},
		getTspFocusId: () => focusId,
		handleTspEvent: routes
			? (event) => {
					const id = event.id;
					if (!id) return false;
					const prefix = id.slice(0, id.indexOf(".") + 1);
					const target = routes.get(prefix);
					if (!target || container.children[target.index] !== target.child) return false;
					return dispatchScopedTspEvent(target.adapter, event, prefix);
				}
			: undefined,
	};
}
