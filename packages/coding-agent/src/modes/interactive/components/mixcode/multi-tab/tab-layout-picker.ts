/**
 * Tab layout picker: a centered overlay that lists saved `.tabs.json` layout
 * files, browses directories, filters with fuzzy matching, and accepts direct
 * file paths with Tab completion.
 *
 * Enter loads the highlighted layout file or enters a highlighted directory;
 * Tab and Right walk into a subdirectory or complete a typed path;
 * Left and Backspace walk to the parent directory when the input is empty.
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
	WORKDIR_PICKER_HEIGHT_PERCENT,
	WORKDIR_PICKER_WIDTH_PERCENT,
	workdirWindowRows,
} from "../workdir-picker/workdir-picker.ts";
import {
	buildTabLayoutPickerView,
	completeDirectLayoutPathQuery,
	type LayoutDirectPathStatus,
	layoutRowIndexOfLabel,
	parentLayoutDir,
	readTabLayoutListing,
	type TabLayoutListing,
	type TabLayoutPickerRow,
	type TabLayoutPickerViewModel,
} from "./tab-layout-picker-model.ts";

export const TAB_LAYOUT_PICKER_WIDTH_PERCENT = WORKDIR_PICKER_WIDTH_PERCENT;
export const TAB_LAYOUT_PICKER_HEIGHT_PERCENT = WORKDIR_PICKER_HEIGHT_PERCENT;

const HINT_SEPARATOR = " \u00b7 ";
const RESERVED_HINT_ROWS = 1;
const INPUT_BAR_ROW = 2;
const PANEL_CONTENT_LEFT = 2;
const MIN_INPUT_WIDTH = 10;
const MIN_HEADER_PATH_WIDTH = 4;

export interface TabLayoutPickerOptions {
	/** Directory the picker opens on, normally `<tabsWorkdir>/.pi` (or `<tabsWorkdir>` if missing). */
	startDir: string;
	/** Rows of the terminal the picker is drawn in; its window keeps to half of them. */
	terminalRows: () => number;
	/** Called with the chosen layout JSON path; the host closes the overlay and restores it. */
	onChoose: (filePath: string) => void;
	onCancel: () => void;
}

interface RenderedRowHit {
	y: number;
	rowIndex: number;
	clickable: boolean;
}

export class TabLayoutPickerComponent implements Component, Focusable {
	private readonly terminalRows: () => number;
	private readonly onChoose: (filePath: string) => void;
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
	private listingCache?: { dir: string; includeHidden: boolean; listing: TabLayoutListing };
	private viewCache?: { browsingDir: string; showHidden: boolean; query: string; view: TabLayoutPickerViewModel };

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(options: TabLayoutPickerOptions) {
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
		const listRowBudget = Math.max(1, workdirWindowRows(this.terminalRows()) - extraHintRows);
		const start = windowStart(this.selectedIndex, rows.length, listRowBudget);
		const end = Math.min(start + listRowBudget, rows.length);
		const divider = theme.fg("borderMuted", "─".repeat(contentWidth));

		const body: string[] = [
			this.renderHeaderRow(view.headerDir, view.layoutCount, contentWidth),
			this.renderInputRow(view.pathStatus, contentWidth),
			divider,
		];
		const hits: RenderedRowHit[] = [];

		if (rows.length === 0) {
			body.push(theme.fg("dim", this.query.trim() ? "  (nothing matches)" : "  (no saved tab layouts)"));
		} else {
			if (start > 0) body.push(theme.fg("dim", `  ... (${start} more above)`));
			for (let index = start; index < end; index++) {
				const row = rows[index]!;
				const clickable =
					row.kind === "layout" || row.kind === "dir" || (row.kind === "custom" && row.status === "ok");
				hits.push({ y: body.length + 1, rowIndex: index, clickable });
				body.push(this.renderRow(row, index === this.selectedIndex, contentWidth));
			}
			if (end < rows.length) body.push(theme.fg("dim", `  ... (${rows.length - end} more below)`));
		}

		body.push(divider, ...hints);
		this.renderedRows = hits;

		const lines = panel("Load Tabs Layout", body, width);
		const rowWidth = Math.max(1, width - 2);
		const hoverTargets: HoverTarget[] = hits
			.filter((hit) => hit.clickable)
			.map((hit) => ({ id: String(hit.rowIndex), x: 1, y: hit.y, width: rowWidth }));
		this.hover.layout(hoverTargets, String(this.hoverRevision));
		return this.hover.paint(lines, width);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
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
		if (event.y === INPUT_BAR_ROW && event.type === "press" && event.button === "left") {
			const inputResult = this.searchInput.handleMouse({
				...event,
				x: Math.max(0, event.x - PANEL_CONTENT_LEFT),
				y: 0,
			});
			return inputResult ?? repaintIfCleared();
		}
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

	private setQuery(value: string): void {
		this.searchInput.setValue(value);
		this.query = value;
		this.selectedIndex = 0;
		this.hoverRevision++;
	}

	private readListingCached(dir: string, includeHidden: boolean): TabLayoutListing {
		if (this.listingCache && this.listingCache.dir === dir && this.listingCache.includeHidden === includeHidden) {
			return this.listingCache.listing;
		}
		const listing = readTabLayoutListing(dir, includeHidden);
		this.listingCache = { dir, includeHidden, listing };
		return listing;
	}

	private view(): TabLayoutPickerViewModel {
		if (
			this.viewCache &&
			this.viewCache.browsingDir === this.browsingDir &&
			this.viewCache.showHidden === this.showHidden &&
			this.viewCache.query === this.query
		) {
			return this.viewCache.view;
		}
		const view = buildTabLayoutPickerView(this.browsingDir, this.query, this.showHidden, (dir, includeHidden) =>
			this.readListingCached(dir, includeHidden),
		);
		this.viewCache = { browsingDir: this.browsingDir, showHidden: this.showHidden, query: this.query, view };
		return view;
	}

	private move(delta: number): void {
		const count = this.view().rows.length;
		if (count === 0) return;
		this.selectedIndex = (this.selectedIndex + delta + count) % count;
	}

	private goToParent(): void {
		const parent = parentLayoutDir(this.browsingDir);
		if (!parent) return;
		const previousLabel = `${basename(this.browsingDir)}/`;
		this.browsingDir = parent;
		this.searchInput.setValue("");
		this.query = "";
		this.selectedIndex = layoutRowIndexOfLabel(this.view().rows, previousLabel);
		this.hoverRevision++;
	}

	private enterOrComplete(): void {
		const view = this.view();
		if (view.directPath) {
			const completed = completeDirectLayoutPathQuery(this.browsingDir, this.query, view.rows, this.selectedIndex);
			if (completed !== undefined) {
				this.setQuery(completed);
				return;
			}
		}
		const row = view.rows[this.selectedIndex];
		if (!row || row.kind !== "dir") return;
		this.enterDir(row.value);
	}

	private enterDir(dir: string): void {
		this.browsingDir = dir;
		this.searchInput.setValue("");
		this.query = "";
		this.selectedIndex = 0;
		this.hoverRevision++;
	}

	private choose(): void {
		const row = this.view().rows[this.selectedIndex];
		if (!row) return;
		switch (row.kind) {
			case "layout":
				this.onChoose(row.value);
				return;
			case "dir":
				this.enterDir(row.value);
				return;
			case "custom":
				if (row.status === "ok") this.onChoose(row.value);
				return;
			case "error":
				return;
		}
	}

	private renderHeaderRow(headerDir: string, layoutCount: number, contentWidth: number): string {
		const countLabel = `${layoutCount} ${layoutCount === 1 ? "layout" : "layouts"}`;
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

	private renderInputRow(pathStatus: LayoutDirectPathStatus, contentWidth: number): string {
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
			case "invalid":
				badge = theme.fg("error", "[invalid layout]");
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

	private renderRow(row: TabLayoutPickerRow, selected: boolean, contentWidth: number): string {
		const marker = selected ? ">" : " ";
		let line: string;
		switch (row.kind) {
			case "layout": {
				const label = row.matchQuery ? highlightMatches(row.label, row.matchQuery) : row.label;
				const left = `${marker} ${label}`;
				const detail = theme.fg("dim", row.detail);
				const gap = contentWidth - visibleWidth(left) - visibleWidth(detail);
				line = gap >= 2 ? `${left}${" ".repeat(gap)}${detail}` : left;
				break;
			}
			case "dir": {
				const label = row.matchQuery ? highlightMatches(row.label, row.matchQuery) : row.label;
				line = `${marker} ${theme.fg("accent", label)}`;
				break;
			}
			case "custom": {
				const status =
					row.status === "ok"
						? theme.fg("success", row.detail ?? "ok")
						: row.status === "invalid"
							? theme.fg("error", "invalid layout")
							: theme.fg("error", "not found");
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
		return paintBackground("selectedBg", padLine(clipped, contentWidth));
	}

	private renderHints(contentWidth: number): string[] {
		const groups = [
			`${primaryKeyGlyphText("tui.select.confirm")} load/open`,
			`${keyGlyphText("app.workdir.enterDir")} open`,
			`${primaryKeyGlyphText("app.workdir.parent")} up`,
			`${primaryKeyGlyphText("app.workdir.toggleHidden")} hidden`,
			`${primaryKeyGlyphText("tui.select.cancel")} close`,
		];
		return packHintGroups(groups, contentWidth).map((row) => theme.fg("dim", row));
	}
}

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
