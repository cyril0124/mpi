/**
 * The extension widget side panel: a right-hand column that collects the
 * above- and below-editor widgets beside the chat while it is open, so they
 * stop stacking around the composer.
 *
 * The panel is per-tab state (open flag, scroll offset, and optional dragged
 * width). It renders a framed column — a muted left border, a pinned dim title,
 * one dim section rule per widget, and a dim close hint — and windows its
 * content at the scroll offset, marking hidden rows with "↑ more"/"↓ more".
 * Wide lines wrap instead of truncating, because every row stays reachable
 * through the scroll.
 *
 * Mouse: the panel owns the wheel over its rows when no widget claims it (the
 * chat keeps its own), a left-border drag resizes the column (double-clicking
 * the border resets it to the default share), mouse events over widget rows
 * forward to the widget in its own body coordinates (supporting hover, clicks,
 * and wheel), and an unclaimed left-press drag over the body selects within the
 * panel's column only — points clamp to the panel's body cells, so chat and
 * panel never select into each other. Releasing a dragged selection copies it,
 * ANSI-clean, without the frame.
 */
import {
	type Component,
	dispatchMouseEvent,
	sliceByColumn,
	stripTerminalSequences,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { theme } from "../../../theme/theme.ts";
import { sanitizeTerminalText } from "../terminal-text.ts";

/** Below this terminal width a split would crush the chat, so the panel stays hidden. */
export const WIDGET_PANEL_MIN_TERMINAL_WIDTH = 80;
/** Share of the terminal width the open panel claims by default. */
const WIDGET_PANEL_WIDTH_RATIO = 0.33;
/** Minimum width of the default ratio-based panel column. */
const WIDGET_PANEL_DEFAULT_MIN_WIDTH = 30;
/** Minimum panel width when resized by dragging. */
export const WIDGET_PANEL_MIN_WIDTH = 20;
/** Minimum transcript columns kept beside a widened panel. */
const WIDGET_PANEL_MIN_CHAT_WIDTH = 30;
/** Gap column between the transcript and the panel in the horizontal split. */
const WIDGET_PANEL_SPLIT_GAP = 1;
/** Rows a wheel event scrolls the panel by. */
const WHEEL_SCROLL_ROWS = 3;
const PANEL_TITLE = "Widgets";
const PANEL_CLOSE_HINT = "→ to close";

/** Session state of one tab's side panel. Never persisted. */
export interface WidgetPanelTabState {
	/** Whether this tab splits the chat to show the panel. */
	open: boolean;
	/** Content row the window starts at; clamped to the overflow at render. */
	scrollOffset: number;
	/** Dragged panel width in columns; undefined tracks the default ratio. */
	width?: number;
}

export function createWidgetPanelTabState(): WidgetPanelTabState {
	return { open: false, scrollOffset: 0 };
}

/** Largest column width the panel may claim without crushing the chat beside it. */
export function widgetPanelMaxWidth(terminalWidth: number): number {
	return Math.max(WIDGET_PANEL_MIN_WIDTH, terminalWidth - WIDGET_PANEL_MIN_CHAT_WIDTH - WIDGET_PANEL_SPLIT_GAP);
}

/** Clamp a candidate panel width to the usable bounds for this terminal width. */
function clampWidgetPanelWidth(width: number, terminalWidth: number): number {
	return Math.max(WIDGET_PANEL_MIN_WIDTH, Math.min(widgetPanelMaxWidth(terminalWidth), Math.floor(width)));
}

/** Column width the open panel claims for a terminal width. */
export function widgetPanelWidth(terminalWidth: number, customWidth?: number): number {
	if (customWidth !== undefined) return clampWidgetPanelWidth(customWidth, terminalWidth);
	const fallback = Math.max(WIDGET_PANEL_DEFAULT_MIN_WIDTH, Math.floor(terminalWidth * WIDGET_PANEL_WIDTH_RATIO));
	return Math.min(widgetPanelMaxWidth(terminalWidth), fallback);
}

/** Active border-drag resize gesture. */
interface PanelResizeDrag {
	/** Terminal column where the drag began. */
	startScreenX: number;
	/** Rendered panel width when the drag began. */
	startWidth: number;
	/** True once the pointer moved horizontally; keeps a click from pinning default width. */
	moved: boolean;
}

/** A selection endpoint in the panel's painted rows, body columns only. */
interface PanelSelectionPoint {
	row: number;
	col: number;
}

/** A live panel selection, from anchor to focus, in painted-row space. */
interface PanelSelection {
	anchor: PanelSelectionPoint;
	focus: PanelSelectionPoint;
	/** Terminal cell where the press began; keeps a click from copying a single character. */
	startScreenX: number;
	startScreenY: number;
	/** True once the pointer moved to another cell during the drag. */
	moved: boolean;
}

/** Widget ownership of one painted panel row, in that widget's logical row space. */
interface PanelRowHit {
	component: Component;
	/** Logical row inside the widget's `render(bodyWidth)` output. */
	row: number;
	/** Total rows in the widget's `render(bodyWidth)` output. */
	height: number;
}

/** One painted panel row, its body cells for selection, and its widget hit target if any. */
interface PaintedPanelRow {
	row: string;
	body: string;
	hit?: PanelRowHit;
}

export interface WidgetPanelOptions {
	/** Live widget maps of the active tab, in registration order. */
	widgets: () => { above: ReadonlyMap<string, Component>; below: ReadonlyMap<string, Component> };
	/** Session state of the active tab; undefined while no tab is attached. */
	state: () => WidgetPanelTabState | undefined;
	/** Terminal column count. */
	terminalWidth: () => number;
	/** Rows the panel column spans (the chat viewport's height). */
	viewportHeight: () => number;
	/** False while an extension input owns the composer: the panel then leaves the wheel to the chat. */
	interactive: () => boolean;
	/** Copy a finished panel selection; the host reports the outcome. */
	copySelection: (text: string) => void;
}

export class WidgetPanelComponent implements Component {
	private readonly options: WidgetPanelOptions;
	/** Live selection over the painted rows; cleared whenever those rows change. */
	private selection: PanelSelection | undefined;
	/** In-progress left-border drag; cleared on release, passive move, or hide. */
	private resizeDrag: PanelResizeDrag | undefined;
	/** Highlights the left border while the pointer rests on it. */
	private borderHovered = false;
	/** Body cell text of the last painted rows, ANSI included: the selection's source. */
	private renderedBodies: string[] = [];
	/** Widget hit target per painted row; undefined on chrome rows (title, headers, markers, hint). */
	private renderedHits: Array<PanelRowHit | undefined> = [];
	/** Window offset of the last paint; a change moves every row, dropping the selection. */
	private lastOffset = 0;
	/** Column width of the last paint; a change reflows wrapped rows, dropping the selection. */
	private lastWidth = 0;

	constructor(options: WidgetPanelOptions) {
		this.options = options;
	}

	/** Whether the panel splits the chat at this terminal width. */
	isOpen(terminalWidth: number): boolean {
		return this.options.state()?.open === true && terminalWidth >= WIDGET_PANEL_MIN_TERMINAL_WIDTH;
	}

	/** Widgets keep their own styles; re-render their bodies and drop the selection. */
	invalidate(): void {
		const source = this.options.widgets();
		for (const component of [...source.above.values(), ...source.below.values()]) component.invalidate?.();
		this.selection = undefined;
	}

	/**
	 * The rendered rows always span the panel's own computed width, whatever
	 * width the layout passes: the column width comes from the terminal, so a
	 * measuring pass at another width cannot change it.
	 */
	render(_width: number): string[] {
		const state = this.options.state();
		const columns = this.options.terminalWidth();
		const panelWidth =
			state?.open === true && columns >= WIDGET_PANEL_MIN_TERMINAL_WIDTH
				? widgetPanelWidth(columns, state.width)
				: 0;
		const height = panelWidth >= 4 ? Math.max(0, Math.floor(this.options.viewportHeight())) : 0;
		if (!state || height === 0) {
			this.selection = undefined;
			this.resizeDrag = undefined;
			this.borderHovered = false;
			this.renderedBodies = [];
			this.renderedHits = [];
			return [];
		}

		const bodyWidth = Math.max(1, panelWidth - 2);
		let border = theme.fg("borderMuted", "│");
		if (this.resizeDrag) border = theme.fg("borderAccent", "┃");
		else if (this.borderHovered) border = theme.fg("border", "┃");

		// The hint needs its own row and the title its own; below that, content wins.
		const hasHint = height >= 2;
		const hasTitle = height >= 3;
		const contentHeight = height - (hasHint ? 1 : 0) - (hasTitle ? 1 : 0);
		// Each painted row keeps its body cells (border and padding aside) so the
		// selection can highlight and copy exactly what the row shows, plus the
		// owning widget row for mouse dispatch.
		const content: PaintedPanelRow[] = [];
		const ordered = [...this.options.widgets().above.entries(), ...this.options.widgets().below.entries()];
		for (const [index, [key, component]] of ordered.entries()) {
			if (index > 0) content.push(frameRow(border, "", panelWidth));
			content.push(frameRow(border, sectionHeader(key, bodyWidth), panelWidth));
			const widgetLines = component.render(bodyWidth);
			for (const [lineIndex, line] of widgetLines.entries()) {
				const hit: PanelRowHit = { component, row: lineIndex, height: widgetLines.length };
				// Wrap rather than truncate: every row stays reachable through the
				// panel's own scroll. An empty line keeps its row as a border blank.
				const wrapped = wrapTextWithAnsi(sanitizePanelLine(line), bodyWidth);
				if (wrapped.length === 0) {
					content.push(frameRow(border, "", panelWidth, hit));
					continue;
				}
				for (const part of wrapped) content.push(frameRow(border, part, panelWidth, hit));
			}
		}

		// Window at the clamped offset so a roster shrink or resize can never
		// strand the offset past the end; mark the hidden edges. The markers and
		// the pinned title/close hint replace the row they cover.
		const maxOffset = Math.max(0, content.length - contentHeight);
		const offset = Math.min(Math.max(0, Math.floor(state.scrollOffset)), maxOffset);
		state.scrollOffset = offset;
		const visible = content.slice(offset, offset + contentHeight);
		if (offset > 0 && visible.length > 0) visible[0] = frameRow(border, theme.fg("dim", "↑ more"), panelWidth);
		if (offset < maxOffset && visible.length > 0) {
			visible[visible.length - 1] = frameRow(border, theme.fg("dim", "↓ more"), panelWidth);
		}
		while (visible.length < contentHeight) visible.push(frameRow(border, "", panelWidth));
		if (hasTitle) {
			visible.unshift(frameRow(border, theme.fg("dim", truncateToWidth(PANEL_TITLE, bodyWidth, "...")), panelWidth));
		}
		if (hasHint) {
			visible.push(
				frameRow(border, theme.fg("dim", truncateToWidth(PANEL_CLOSE_HINT, bodyWidth, "...")), panelWidth),
			);
		}

		// The rows changed under the selection (scroll, roster, resize): drop it,
		// so a highlight can never point at text that is no longer there.
		if (offset !== this.lastOffset || panelWidth !== this.lastWidth) this.selection = undefined;
		this.lastOffset = offset;
		this.lastWidth = panelWidth;
		if (this.selection && this.selection.focus.row >= visible.length) this.selection = undefined;
		this.renderedBodies = visible.map((entry) => entry.body);
		this.renderedHits = visible.map((entry) => entry.hit);
		return visible.map((entry, row) => this.highlightRow(entry, row, bodyWidth));
	}

	/**
	 * The panel owns its column's mouse input: left-border drag resizes the
	 * column (double-clicking resets to default), widget rows forward events
	 * (hover, click, press, wheel) to the widget in body coordinates, the wheel
	 * falls back to scrolling the panel, and an unclaimed left-press drag on the
	 * body selects within the panel only. Capturing the press keeps drag,
	 * release, and un-dragged click coming here.
	 */
	handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.wheelDelta !== undefined) {
			const state = this.options.state();
			if (!state || !this.options.interactive()) return undefined;
			const widgetResult = this.dispatchToWidget(event);
			if (widgetResult) {
				this.selection = undefined;
				return widgetResult;
			}
			this.selection = undefined;
			state.scrollOffset = Math.max(0, state.scrollOffset + event.wheelDelta * WHEEL_SCROLL_ROWS);
			return { handled: true };
		}

		if (event.type === "move") {
			// A passive move means no button is held, so drop any drag whose release happened outside the terminal.
			const clearedDrag = this.resizeDrag !== undefined;
			this.resizeDrag = undefined;
			const hovering = this.options.interactive() && this.isBorderHit(event);
			const borderChanged = hovering !== this.borderHovered;
			this.borderHovered = hovering;
			if (hovering) return { handled: true, render: clearedDrag || borderChanged };
			if (this.options.interactive()) {
				const widgetResult = this.dispatchToWidget(event);
				if (widgetResult) {
					return clearedDrag || borderChanged ? { ...widgetResult, render: true } : widgetResult;
				}
			}
			return clearedDrag || borderChanged ? { handled: true, render: true } : undefined;
		}

		if (!this.options.interactive()) {
			const hadDrag = this.resizeDrag !== undefined;
			this.resizeDrag = undefined;
			this.selection = undefined;
			this.borderHovered = false;
			return hadDrag ? { handled: true, render: true } : undefined;
		}

		if (event.type === "press") {
			if (event.button === "left" && this.isBorderHit(event)) {
				this.selection = undefined;
				this.resizeDrag = {
					startScreenX: Math.floor(event.screenX),
					startWidth: this.currentWidth(),
					moved: false,
				};
				return { handled: true, capture: true, render: true };
			}
			const hadSelection = this.selection?.moved === true;
			const widgetResult = this.dispatchToWidget(event);
			if (widgetResult) {
				this.selection = undefined;
				return hadSelection ? { ...widgetResult, render: true } : widgetResult;
			}
			if (event.button !== "left") return undefined;
			const point = this.clampPoint(event);
			this.selection = {
				anchor: point,
				focus: point,
				startScreenX: Math.floor(event.screenX),
				startScreenY: Math.floor(event.screenY),
				moved: false,
			};
			return { handled: true, capture: true, render: hadSelection };
		}

		if (event.type === "drag") {
			if (this.resizeDrag) {
				const changed = this.applyResizeDrag(event.screenX);
				return { handled: true, render: changed };
			}
			if (this.selection) {
				if (
					!this.selection.moved &&
					Math.floor(event.screenX) === this.selection.startScreenX &&
					Math.floor(event.screenY) === this.selection.startScreenY
				) {
					return { handled: true, render: false };
				}
				this.selection.moved = true;
				this.selection.focus = this.clampPoint(event);
				return { handled: true };
			}
			return this.dispatchToWidget(event);
		}
		if (event.type === "release") {
			if (this.resizeDrag) {
				this.applyResizeDrag(event.screenX);
				this.resizeDrag = undefined;
				return { handled: true, render: true };
			}
			if (this.selection) {
				if (!this.selection.moved) {
					this.selection = undefined;
					return { handled: true, render: false };
				}
				this.selection.focus = this.clampPoint(event);
				const text = this.selectedText();
				if (text) this.options.copySelection(text);
				return { handled: true };
			}
			return this.dispatchToWidget(event);
		}
		if (event.type === "click") {
			if (event.button === "left" && event.clickCount === 2 && this.isBorderHit(event)) {
				const state = this.options.state();
				if (!state || state.width === undefined) return { handled: true, render: false };
				state.width = undefined;
				this.selection = undefined;
				return { handled: true, render: true };
			}
			return this.dispatchToWidget(event);
		}

		return undefined;
	}

	/** Forward a mouse event landing inside widget body cells to that widget. */
	private dispatchToWidget(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		const row = Math.floor(event.y);
		if (row < 0 || row >= this.renderedHits.length) return undefined;
		const hit = this.renderedHits[row];
		if (!hit) return undefined;
		const bodyWidth = Math.max(1, this.lastWidth - 2);
		const bodyX = Math.floor(event.x) - 2;
		if (bodyX < 0 || bodyX >= bodyWidth) return undefined;
		return dispatchMouseEvent(hit.component, {
			...event,
			x: bodyX,
			y: hit.row,
			width: bodyWidth,
			height: hit.height,
		});
	}

	/** Current effective panel width for the active tab and terminal width. */
	private currentWidth(): number {
		return widgetPanelWidth(this.options.terminalWidth(), this.options.state()?.width);
	}

	/** Whether a local mouse point lands on the left resize border column. */
	private isBorderHit(event: TuiMouseEvent): boolean {
		const x = Math.floor(event.x);
		const y = Math.floor(event.y);
		return x === 0 && y >= 0 && y < this.renderedBodies.length;
	}

	/** Apply a horizontal border drag delta to the tab's custom panel width. */
	private applyResizeDrag(screenX: number): boolean {
		const drag = this.resizeDrag;
		const state = this.options.state();
		if (!drag || !state) return false;
		const columns = this.options.terminalWidth();
		if (columns < WIDGET_PANEL_MIN_TERMINAL_WIDTH) return false;
		const x = Math.floor(screenX);
		if (!drag.moved && x === drag.startScreenX) return false;
		drag.moved = true;
		const previousWidth = widgetPanelWidth(columns, state.width);
		const nextWidth = clampWidgetPanelWidth(drag.startWidth + (drag.startScreenX - x), columns);
		state.width = nextWidth;
		return nextWidth !== previousWidth;
	}

	/** A mouse point clamped into the panel's painted rows and body columns. */
	private clampPoint(event: TuiMouseEvent): PanelSelectionPoint {
		const bodyWidth = Math.max(1, this.currentWidth() - 2);
		const rows = this.renderedBodies.length;
		return {
			row: Math.max(0, Math.min(rows - 1, Math.floor(event.y))),
			// Body cell 0 sits two cells in: after the border and the padding space.
			col: Math.max(0, Math.min(bodyWidth - 1, Math.floor(event.x) - 2)),
		};
	}

	/** The selection's text: body cells only, ANSI-free, trailing blanks dropped. */
	private selectedText(): string {
		const selection = this.selection;
		if (!selection) return "";
		const bodyWidth = Math.max(1, this.currentWidth() - 2);
		const start = orderPoints(selection)[0];
		const end = orderPoints(selection)[1];
		const parts: string[] = [];
		for (let row = start.row; row <= end.row; row++) {
			const from = row === start.row ? start.col : 0;
			const to = row === end.row ? end.col + 1 : undefined;
			const body = this.renderedBodies[row] ?? "";
			parts.push(
				stripTerminalSequences(sliceByColumn(body, from, to === undefined ? bodyWidth : to - from)).trimEnd(),
			);
		}
		return parts.join("\n").replace(/[ \t]+$/gm, "");
	}

	/** One painted row with the selection's cells inverted. */
	private highlightRow(entry: { row: string; body: string }, row: number, bodyWidth: number): string {
		const selection = this.selection;
		if (!selection || !selection.moved) return entry.row;
		const [start, end] = orderPoints(selection);
		if (row < start.row || row > end.row) return entry.row;
		const from = row === start.row ? start.col : 0;
		const to = row === end.row ? Math.min(end.col, bodyWidth - 1) : bodyWidth - 1;
		if (to < from) return entry.row;
		const body = entry.body;
		const selected = sliceByColumn(body, from, to - from + 1);
		const before = from > 0 ? sliceByColumn(body, 0, from) : "";
		const after = to + 1 < bodyWidth ? sliceByColumn(body, to + 1, bodyWidth) : "";
		const target = `${before}${selected}${after}`;
		if (!target) return entry.row;
		// Function form: `$` in widget text must not read as a replacement pattern.
		return entry.row.replace(target, () => `${before}${reverseVideo(selected)}${after}`);
	}
}

/** Normalize anchor/focus into start/end in row-major order. */
function orderPoints(selection: PanelSelection): [PanelSelectionPoint, PanelSelectionPoint] {
	const { anchor, focus } = selection;
	return anchor.row < focus.row || (anchor.row === focus.row && anchor.col <= focus.col)
		? [anchor, focus]
		: [focus, anchor];
}

/** Reverse-video wrap that survives the segment's own SGR codes. */
function reverseVideo(text: string): string {
	let result = "\x1b[7m";
	let index = 0;
	while (index < text.length) {
		const code = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(text.slice(index));
		if (code) {
			result += code[0];
			if (code[0].endsWith("m")) result += "\x1b[7m";
			index += code[0].length;
			continue;
		}
		result += text[index];
		index += 1;
	}
	return `${result}\x1b[27m`;
}

/** One bordered panel row plus its body cells, padded to the full column width. */
function frameRow(border: string, body: string, panelWidth: number, hit?: PanelRowHit): PaintedPanelRow {
	const row = `${border} ${body}`;
	const padding = panelWidth - visibleWidth(row);
	return { row: padding > 0 ? row + " ".repeat(padding) : row, body, ...(hit === undefined ? {} : { hit }) };
}

/** `─ <key> ───` rule heading one panel section. */
function sectionHeader(key: string, bodyWidth: number): string {
	const label = truncateToWidth(sanitizePanelLine(key).trim(), Math.max(1, bodyWidth - 4), "...");
	const rule = "─".repeat(Math.max(0, bodyWidth - visibleWidth(label) - 3));
	return theme.fg("dim", `─ ${label} ${rule}`);
}

/** One rendered widget line, reduced to printable text plus SGR colours. */
function sanitizePanelLine(line: string): string {
	return sanitizeTerminalText(line)
		.replace(/[\r\n\t]+/g, " ")
		.trimEnd();
}
