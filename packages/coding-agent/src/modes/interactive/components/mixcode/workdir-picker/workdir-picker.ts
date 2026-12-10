/**
 * Workdir picker: a centered overlay that browses directories, filters with
 * fuzzy matching, and accepts direct paths with live Tab completion and
 * existence checks.
 *
 * Enter always applies the highlighted row (row 0 is `. (Use current directory)`
 * when unfiltered); Tab and Right walk into a subdirectory or complete a typed
 * path; Left and Backspace walk to the parent when the input is empty.
 */
import { basename } from "node:path";
import {
	type Component,
	type Focusable,
	getKeybindings,
	Input,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { theme } from "../../../theme/theme.ts";
import { formatCwdForFooter } from "../../footer.ts";
import { homeDir } from "../home-dir.ts";
import { type HoverTarget, PointerHover } from "../hover/pointer-hover.ts";
import { keyGlyphText, primaryKeyGlyphText } from "../key-hints.ts";
import { compactWorkdir, padLine, windowStart } from "../layout-text.ts";
import { paintBackground, panel, panelContentWidth } from "../panel.ts";
import { highlightMatches } from "../search-highlight.ts";
import {
	buildWorkdirView,
	completeDirectPathQuery,
	type DirectPathStatus,
	parentWorkdir,
	readWorkdirListing,
	rowIndexOfLabel,
	type WorkdirListing,
	type WorkdirRow,
	type WorkdirViewModel,
} from "./workdir-picker-model.ts";

/** Picker width as a share of the terminal. */
export const WORKDIR_PICKER_WIDTH_PERCENT = 78;

/** Share of the terminal height the picker may take, its frame included. */
export const WORKDIR_PICKER_HEIGHT_PERCENT = 80;

/** Columns a hint row spends on the separator between two actions. */
const HINT_SEPARATOR = " \u00b7 ";

/** Hint rows the layout reserves before borrowing from the list window. */
const RESERVED_HINT_ROWS = 1;

/** Overlay row index of the input bar inside the framed panel (border=0, header=1, input=2). */
const INPUT_BAR_ROW = 2;

/** Left border (1) plus horizontal panel padding (1), where body content columns start. */
const PANEL_CONTENT_LEFT = 2;

/** Minimum columns reserved for the input field before dropping the status badge on narrow panels. */
const MIN_INPUT_WIDTH = 10;

/** Minimum columns kept for the compacted path in the header and current-directory detail column. */
const MIN_HEADER_PATH_WIDTH = 4;
const MIN_DETAIL_PATH_WIDTH = 8;

/**
 * Listing rows one window holds: at most half the terminal, never fewer than 5. The
 * window is the listing's own budget; the panel frame sits on top of it inside the
 * overlay's height.
 */
export function workdirWindowRows(terminalRows: number): number {
	return Math.max(5, Math.floor(terminalRows / 2));
}

export interface WorkdirPickerOptions {
	/** Directory the picker opens on, normally the active tab's workdir. */
	startDir: string;
	/** Rows of the terminal the picker is drawn in; its window keeps to half of them. */
	terminalRows: () => number;
	/** The directory to move the tab into; the host closes the overlay and applies it. */
	onChoose: (dir: string) => void;
	onCancel: () => void;
}

interface RenderedRowHit {
	/** 0-based row in overlay coordinates, including the top border. */
	y: number;
	rowIndex: number;
	clickable: boolean;
}

export class WorkdirPickerComponent implements Component, Focusable {
	private readonly terminalRows: () => number;
	private readonly onChoose: (dir: string) => void;
	private readonly onCancel: () => void;
	private readonly searchInput: Input;
	private readonly hover = new PointerHover();
	private browsingDir: string;
	private query = "";
	private showHidden = false;
	private selectedIndex = 0;
	private _focused = false;
	private lastWidth = 0;
	private hoverRevision = 0;
	private renderedRows: RenderedRowHit[] = [];
	/** Listing of the last directory read, reused across filter keystrokes. */
	private listingCache?: { dir: string; includeHidden: boolean; listing: WorkdirListing };
	/** Derived view for the last `(browsingDir, showHidden, query)`. */
	private viewCache?: { browsingDir: string; showHidden: boolean; query: string; view: WorkdirViewModel };

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(options: WorkdirPickerOptions) {
		this.browsingDir = options.startDir;
		this.terminalRows = options.terminalRows;
		this.onChoose = options.onChoose;
		this.onCancel = options.onCancel;
		this.searchInput = new Input({
			prompt: "> ",
			placeholder: "filter or path (~/, /...)",
			placeholderStyle: (text) => theme.fg("dim", text),
		});
		this.searchInput.onSubmit = () => this.choose();
		this.searchInput.onEscape = () => this.onCancel();
	}

	/** Drop caches and hover targets on resize or redraw invalidation. */
	invalidate(): void {
		this.listingCache = undefined;
		this.viewCache = undefined;
		this.hover.reset();
		this.searchInput.invalidate?.();
	}

	render(width: number): string[] {
		this.lastWidth = width;
		const contentWidth = panelContentWidth(width);
		const view = this.view();
		const rows = view.rows;
		if (rows.length > 0 && this.selectedIndex >= rows.length) {
			this.selectedIndex = rows.length - 1;
		}
		const hints = this.renderHints(contentWidth);
		const extraHintRows = Math.max(0, hints.length - RESERVED_HINT_ROWS);
		// Read per render, so a resize while the picker is open re-windows it.
		const listRowBudget = Math.max(1, workdirWindowRows(this.terminalRows()) - extraHintRows);
		const start = windowStart(this.selectedIndex, rows.length, listRowBudget);
		const end = Math.min(start + listRowBudget, rows.length);
		const divider = theme.fg("borderMuted", "─".repeat(contentWidth));

		const body: string[] = [
			this.renderHeaderRow(view.headerDir, view.dirCount, contentWidth),
			this.renderInputRow(view.pathStatus, contentWidth),
			divider,
		];
		const hits: RenderedRowHit[] = [];

		if (rows.length === 0) {
			body.push(theme.fg("dim", this.query.trim() ? "  (nothing matches)" : "  (no subdirectories)"));
		} else {
			if (start > 0) body.push(theme.fg("dim", `  ... (${start} more above)`));
			for (let index = start; index < end; index++) {
				const row = rows[index]!;
				// Overlay y = body index + 1 because the panel's top border occupies line 0.
				const clickable = row.kind === "current" || row.kind === "dir" || (row.kind === "custom" && row.exists);
				hits.push({ y: body.length + 1, rowIndex: index, clickable });
				body.push(this.renderRow(row, index === this.selectedIndex, contentWidth));
			}
			if (end < rows.length) body.push(theme.fg("dim", `  ... (${rows.length - end} more below)`));
		}

		body.push(divider, ...hints);
		this.renderedRows = hits;

		const lines = panel("Change Workdir", body, width);
		const rowWidth = Math.max(1, width - 2);
		const hoverTargets: HoverTarget[] = hits
			.filter((hit) => hit.clickable)
			.map((hit) => ({ id: String(hit.rowIndex), x: 1, y: hit.y, width: rowWidth }));
		this.hover.layout(hoverTargets, String(this.hoverRevision));
		return this.hover.paint(lines, width);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		// Passive motion only moves the hover highlight; it never changes selection.
		if (event.type === "move" && event.button === "none") {
			return { handled: true, render: this.hover.move(event.x, event.y) };
		}
		const cleared = this.hover.clear();
		const repaintIfCleared = (): TuiMouseEventResult | undefined =>
			cleared ? { handled: true, render: true } : undefined;
		if (event.type === "wheel" && event.wheelDelta) {
			this.move(event.wheelDelta < 0 ? -1 : 1);
			return { handled: true, render: true };
		}
		// Forward left presses on the input row so clicking places the text cursor.
		if (event.y === INPUT_BAR_ROW && event.type === "press" && event.button === "left") {
			const inputResult = this.searchInput.handleMouse({
				...event,
				x: Math.max(0, event.x - PANEL_CONTENT_LEFT),
				y: 0,
			});
			return inputResult ?? repaintIfCleared();
		}
		// Claim press so the compositor synthesizes a click on release inside the same row.
		if (event.type === "press") return { handled: true };
		if (event.type !== "click" || event.button !== "left") return repaintIfCleared();
		if (event.x < 1 || event.x > this.lastWidth - 2) return repaintIfCleared();

		const hit = this.renderedRows.find((candidate) => candidate.y === event.y && candidate.clickable);
		if (!hit) return repaintIfCleared();
		this.selectedIndex = hit.rowIndex;
		this.choose();
		return { handled: true };
	}

	handleInput(data: string): void {
		const keybindings = getKeybindings();
		if (keybindings.matches(data, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		if (keybindings.matches(data, "tui.select.up")) {
			this.move(-1);
			return;
		}
		if (keybindings.matches(data, "tui.select.down")) {
			this.move(1);
			return;
		}
		if (keybindings.matches(data, "app.workdir.toggleHidden")) {
			this.showHidden = !this.showHidden;
			this.selectedIndex = 0;
			this.hoverRevision++;
			return;
		}
		if (keybindings.matches(data, "app.workdir.clearQuery")) {
			this.setQuery("");
			return;
		}
		if (keybindings.matches(data, "tui.select.confirm")) {
			this.choose();
			return;
		}
		// When the input is empty, parent/enter keys and Backspace navigate directories.
		// While typing, arrow keys stay with the text cursor unless bound to another key.
		const inputEmpty = this.query.length === 0;
		if (
			keybindings.matches(data, "app.workdir.parent") &&
			(inputEmpty || !keybindings.matches(data, "tui.editor.cursorLeft"))
		) {
			this.goToParent();
			return;
		}
		if (inputEmpty && keybindings.matches(data, "tui.editor.deleteCharBackward")) {
			this.goToParent();
			return;
		}
		if (
			keybindings.matches(data, "app.workdir.enterDir") &&
			(inputEmpty || !keybindings.matches(data, "tui.editor.cursorRight"))
		) {
			this.enterOrComplete();
			return;
		}

		this.searchInput.handleInput(data);
		const nextQuery = this.searchInput.getValue();
		if (nextQuery !== this.query) {
			this.query = nextQuery;
			this.selectedIndex = 0;
			this.hoverRevision++;
		}
	}

	private listing(dir: string, includeHidden: boolean): WorkdirListing {
		const cache = this.listingCache;
		if (cache && cache.dir === dir && cache.includeHidden === includeHidden) {
			return cache.listing;
		}
		const listing = readWorkdirListing(dir, includeHidden);
		this.listingCache = { dir, includeHidden, listing };
		return listing;
	}

	private view(): WorkdirViewModel {
		const cache = this.viewCache;
		if (
			cache &&
			cache.browsingDir === this.browsingDir &&
			cache.showHidden === this.showHidden &&
			cache.query === this.query
		) {
			return cache.view;
		}
		const view = buildWorkdirView(this.browsingDir, this.query, this.showHidden, (dir, includeHidden) =>
			this.listing(dir, includeHidden),
		);
		this.viewCache = {
			browsingDir: this.browsingDir,
			showHidden: this.showHidden,
			query: this.query,
			view,
		};
		return view;
	}

	private setQuery(query: string): void {
		this.searchInput.setValue(query);
		this.query = this.searchInput.getValue();
		this.selectedIndex = 0;
		this.hoverRevision++;
	}

	/** Move the highlight by `delta` rows, wrapping around the list. */
	private move(delta: number): void {
		const count = this.view().rows.length;
		if (count === 0) {
			this.selectedIndex = 0;
			return;
		}
		this.selectedIndex = (this.selectedIndex + delta + count) % count;
		this.hoverRevision++;
	}

	/** Walk up one directory, keeping the directory just left under the highlight. */
	private goToParent(): void {
		const parent = parentWorkdir(this.browsingDir);
		if (parent === undefined) return;
		const leaving = basename(this.browsingDir);
		this.browsingDir = parent;
		this.searchInput.setValue("");
		this.query = "";
		this.selectedIndex = rowIndexOfLabel(this.view().rows, `${leaving}/`);
		this.hoverRevision++;
	}

	/** Complete a direct path or enter the highlighted directory. */
	private enterOrComplete(): void {
		const view = this.view();
		if (view.directPath) {
			const completed = completeDirectPathQuery(this.browsingDir, this.query, view.rows, this.selectedIndex);
			if (completed !== undefined && completed !== this.query) {
				this.setQuery(completed);
				return;
			}
		}
		const row = view.rows[this.selectedIndex];
		if (!row || row.kind !== "dir") return;
		this.browsingDir = row.value;
		this.searchInput.setValue("");
		this.query = "";
		this.selectedIndex = 0;
		this.hoverRevision++;
	}

	/** Apply the highlighted row; invalid and error rows stay open for editing. */
	private choose(): void {
		const row = this.view().rows[this.selectedIndex];
		if (!row) return;
		switch (row.kind) {
			case "current":
			case "dir":
				this.onChoose(row.value);
				return;
			case "custom":
				if (row.exists) this.onChoose(row.value);
				return;
			case "error":
				return;
		}
	}

	private renderHeaderRow(headerDir: string, dirCount: number, contentWidth: number): string {
		const countLabel = `${dirCount} ${dirCount === 1 ? "dir" : "dirs"}`;
		const hiddenLabel = this.showHidden ? theme.fg("accent", "[hidden:on]") : theme.fg("dim", "[hidden:off]");
		const right = `${theme.fg("dim", countLabel)}  ${hiddenLabel}`;
		const rightWidth = visibleWidth(right);
		const prefix = theme.fg("dim", "Path: ");
		const prefixWidth = visibleWidth(prefix);
		const pathBudget = Math.max(MIN_HEADER_PATH_WIDTH, contentWidth - prefixWidth - rightWidth - 2);
		const displayPath = compactWorkdir(formatCwdForFooter(headerDir, homeDir()), pathBudget);
		const left = `${prefix}${theme.fg("accent", displayPath)}`;
		const gap = Math.max(1, contentWidth - visibleWidth(left) - rightWidth);
		if (visibleWidth(left) + gap + rightWidth <= contentWidth) {
			return `${left}${" ".repeat(gap)}${right}`;
		}
		return truncateToWidth(left, contentWidth, "");
	}

	private renderInputRow(pathStatus: DirectPathStatus, contentWidth: number): string {
		let badge = "";
		switch (pathStatus.kind) {
			case "none":
				break;
			case "ok":
				badge = theme.fg("success", "[ok]");
				break;
			case "partial":
				badge = theme.fg("dim", `[${pathStatus.matchCount} match]`);
				break;
			case "missing":
				badge = theme.fg("error", "[not found]");
				break;
		}
		const badgeWidth = visibleWidth(badge);
		if (!badge || contentWidth < badgeWidth + MIN_INPUT_WIDTH) {
			return this.searchInput.render(contentWidth)[0] ?? "";
		}
		const inputWidth = contentWidth - badgeWidth - 1;
		const renderedInput = this.searchInput.render(inputWidth)[0] ?? "";
		const gap = Math.max(1, contentWidth - visibleWidth(renderedInput) - badgeWidth);
		return `${renderedInput}${" ".repeat(gap)}${badge}`;
	}

	private renderRow(row: WorkdirRow, selected: boolean, contentWidth: number): string {
		const marker = selected ? ">" : " ";
		let line: string;
		switch (row.kind) {
			case "current": {
				const left = `${marker} ${row.label}`;
				const detail = theme.fg(
					"dim",
					compactWorkdir(row.detail, Math.max(MIN_DETAIL_PATH_WIDTH, contentWidth - visibleWidth(left) - 2)),
				);
				const gap = contentWidth - visibleWidth(left) - visibleWidth(detail);
				line = gap >= 2 ? `${left}${" ".repeat(gap)}${detail}` : left;
				break;
			}
			case "dir": {
				const label = row.matchQuery ? highlightMatches(row.label, row.matchQuery) : row.label;
				line = `${marker} ${label}`;
				break;
			}
			case "custom": {
				const status = row.exists ? theme.fg("success", "ok") : theme.fg("error", "not found");
				const left = `${marker} ${row.label}`;
				const gap = contentWidth - visibleWidth(left) - visibleWidth(status);
				line = gap >= 2 ? `${left}${" ".repeat(gap)}${status}` : `${left}  ${status}`;
				break;
			}
			case "error": {
				line = `${marker} ${row.label}  ${theme.fg("error", row.error)}`;
				break;
			}
		}
		const clipped = truncateToWidth(line, contentWidth, "");
		if (!selected) return clipped;
		// Re-open the selected background after inner resets so fuzzy-match highlights
		// cannot punch holes in the selected row bar.
		return paintBackground("selectedBg", padLine(clipped, contentWidth));
	}

	private renderHints(contentWidth: number): string[] {
		const groups = [
			`${primaryKeyGlyphText("tui.select.confirm")} set`,
			`${keyGlyphText("app.workdir.enterDir")} open`,
			`${primaryKeyGlyphText("app.workdir.parent")} up`,
			`${primaryKeyGlyphText("app.workdir.toggleHidden")} hidden`,
			`${primaryKeyGlyphText("tui.select.cancel")} close`,
		];
		return packHintGroups(groups, contentWidth).map((row) => theme.fg("dim", row));
	}
}

/**
 * Pack whole action hints into rows of at most `contentWidth` columns so no row
 * breaks mid-label on narrow terminals.
 */
function packHintGroups(groups: readonly string[], contentWidth: number): string[] {
	const rows: string[] = [];
	let row = "";
	for (const group of groups) {
		if (row === "") {
			row = group;
			continue;
		}
		const candidate = `${row}${HINT_SEPARATOR}${group}`;
		if (visibleWidth(candidate) <= contentWidth) {
			row = candidate;
			continue;
		}
		rows.push(row);
		row = group;
	}
	if (row !== "") rows.push(row);
	return rows;
}
