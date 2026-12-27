import { Box } from "../../components/box.ts";
import { type Component, Container, dispatchMouseEvent, retargetMouseEvent, type TuiMouseEvent } from "../../tui.ts";
import { stripTerminalSequences } from "../../utils.ts";
import type { TspEvent, TspNode, TspRenderable, TspRenderContext } from "./types.ts";

export interface TspRowHit {
	readonly component: Component;
	readonly row: number;
	readonly width: number;
	readonly height: number;
}

/** Tern supplies a node id, not a column. Aim inside the row and preserve the target captured on press. */
export function dispatchTspRowClick(hit: TspRowHit, event: TspEvent): boolean {
	const width = Math.max(1, hit.width);
	const height = Math.max(1, hit.height);
	const x = Math.floor(width / 2);
	const y = Math.max(0, Math.min(height - 1, hit.row));
	const mods = Array.isArray(event.mods) ? event.mods : [];
	const press: TuiMouseEvent = {
		type: "press",
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height,
		shift: mods.includes("shift"),
		alt: mods.includes("alt"),
		ctrl: mods.includes("ctrl"),
	};
	const target = dispatchMouseEvent(hit.component, press)?.target;
	const local = target ? retargetMouseEvent(press, target) : press;
	const receiver = target?.component ?? hit.component;
	const release = dispatchMouseEvent(receiver, { ...local, type: "release" });
	const click = dispatchMouseEvent(receiver, { ...local, type: "click", clickCount: 1 });
	return Boolean(target || release || click);
}

interface DelegatingContainer extends Component {
	readonly children: readonly Component[];
	componentAtRow(row: number): { component: Component; offset: number } | undefined;
}

function asDelegatingContainer(component: Component): DelegatingContainer | undefined {
	if (component instanceof Container && component.handleMouse === Container.prototype.handleMouse) {
		return component;
	}
	if (component instanceof Box && component.handleMouse === Box.prototype.handleMouse) {
		return component;
	}
	// Feature-detect Container/Box instances loaded from another module realm (e.g. jiti extensions).
	const proto = Object.getPrototypeOf(component) as { constructor?: { name?: string } } | null;
	const ctorName = proto?.constructor?.name;
	const candidate = component as Partial<DelegatingContainer>;
	if (
		(ctorName === "Container" || ctorName === "Box") &&
		!Object.hasOwn(component, "handleMouse") &&
		Array.isArray(candidate.children) &&
		typeof candidate.componentAtRow === "function"
	) {
		return candidate as DelegatingContainer;
	}
	return undefined;
}

export function hasTspMouseTarget(component: Component): boolean {
	if (typeof component.handleMouse !== "function") return false;
	const container = asDelegatingContainer(component);
	if (container) {
		return container.children.some((child) => hasTspMouseTarget(child));
	}
	return true;
}

export function isTspMouseRow(component: Component, row: number, label: string): boolean {
	if (!label || /^[─━═┄┈╌╍\-_]+$/.test(label)) return false;
	let owner = component;
	let container = asDelegatingContainer(owner);
	while (container) {
		const hit = container.componentAtRow(row);
		if (!hit) return false;
		owner = hit.component;
		row = hit.offset;
		container = asDelegatingContainer(owner);
	}
	return !!owner.handleMouse;
}

/** Only issue actions for painted rows that belong to a concrete mouse handler. */
export function projectTspPointer(
	component: Component,
	width: number,
	context: TspRenderContext,
): TspRenderable | undefined {
	const kinds = context.capabilities.kinds;
	if (!kinds.has("col") || !kinds.has("rows") || !hasTspMouseTarget(component)) return undefined;
	let rows: TspNode[] = [];
	return {
		renderTsp() {
			const lines = sanitizeTuiRows(component.render(width));
			rows = lines.map((line, row) => {
				const label = stripTerminalSequences(line).trim();
				const clickable = isTspMouseRow(component, row, label);
				return {
					id: `line.${row}`,
					k: "rows",
					p: {
						cols: width,
						lines: [line || " "],
						...(clickable
							? {
									role: "mpi.component.click",
									...(lines.length === 1 ? { mark: "single" } : {}),
									aria: label,
									actions: { click: "component-click" },
								}
							: {}),
					},
				};
			});
			return { id: "lines", k: "col", p: { gap: "none", role: "mpi.component.rows" }, c: rows };
		},
		handleTspEvent(event) {
			if (event.ev !== "action" || event.act !== "component-click" || !event.id) return false;
			const row = Number(event.id.slice(5));
			const node = rows[row];
			if (node?.id !== event.id || !node.p?.actions) return false;
			return dispatchTspRowClick({ component, width, row, height: rows.length }, event);
		},
	};
}

/** Strip Pi's APC cursor markers without losing SGR or OSC 8 links. */
export function sanitizeTuiRows(lines: readonly string[]): string[] {
	return lines.map((line) => line.replace(/\x1b_[\s\S]*?(?:\x07|\x1b\\|\x9c)/g, ""));
}
