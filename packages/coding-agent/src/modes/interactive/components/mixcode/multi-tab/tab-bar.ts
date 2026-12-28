/**
 * Tab bar for the multi-tab workspace: one chip per open tab, packed into rows.
 *
 * A chip's text carries its own SGR sequences, so a painter that wraps it has to
 * re-open its own sequence after every inner reset (see {@link chipPaint}).
 *
 * When the chips do not fit, findTabWindow picks the window that
 * keeps the most of them around the active tab; a bounded model can also add a
 * synthetic `more` chip that opens the full Tab Jump overlay.
 */
import {
	backgroundAnsi,
	type Component,
	foregroundAnsi,
	rgbColor,
	type TerminalColorMode,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { isWorkingStatus, type TabColorName, type TabStatus } from "../../../../../core/mixcode/multi-tab/types.ts";
import { theme } from "../../../theme/theme.ts";
import { type HoverTarget, PointerHover } from "../hover/pointer-hover.ts";
import { applyActiveTabShimmer, COLORED_SHIMMER_STYLES, THEME_SHIMMER_STYLES } from "../tab-shimmer.ts";
import { reopenAfterReset } from "../terminal-text.ts";
import { RULE_CHAR, TAB_KEEP_ALIVE_GLYPH, TAB_STATUS_GLYPHS, tabStatusGlyph, tabStatusPaint } from "./tab-glyphs.ts";
import { renderTabRuleChrome, type TabRuleChrome } from "./tab-rule-chrome.ts";
import { renderZenStatusSeparator, type ZenStatusMarker, zenStatusCluster } from "./zen-status.ts";

export interface TabBarItem {
	id: string;
	title: string;
	status: TabStatus;
	unread: boolean;
	/**
	 * True while an extension dialog on the tab waits on a human. The chip paints
	 * `?` instead of its status, because the tab cannot move until the user
	 * switches to it and answers.
	 */
	waiting?: boolean;
	/**
	 * MRU rank among the tabs the bar does not show as active: 0 is the most
	 * recently focused one. -1 marks the active surface and every tab without a
	 * rank.
	 */
	recentRank: number;
	color?: TabColorName;
	keepAlive?: boolean;
	/** Last activity recorded in the session file, in epoch milliseconds. */
	lastActivityAt?: number;
	/** Non-persisted: when this tab last took focus, starting its title shimmer. */
	activatedAt?: number;
}

export interface TabBarModel {
	tabs: readonly TabBarItem[];
	activeId: string;
	/** Optional cap for the inline recent-tab strip; the full list remains available to the jump overlay. */
	visibleTabLimit?: number;
	/** Tab explicitly selected from Tab Jump and temporarily kept in the inline strip. */
	revealedId?: string;
	/** Chip shown after the inline strip when tabs were collapsed into the jump overlay. */
	more?: { id: string; label: string };
	/**
	 * Leading surface chip (MixCode Home). Pinned to the first row and never
	 * hidden by agent-tab overflow; `label` is the bare name, without padding.
	 */
	home?: { id: string; label: string };
	/** Painter for the separator rule and the focus mark; defaults to a muted border. */
	rulePainter?: (text: string) => string;
	/** Row cap for the bar; the rest of the tabs collapse into overflow counts. */
	maxRows?: number;
	/**
	 * Zen focus mode: the chips are hidden and the separator reports the other
	 * agents' statuses instead. Absent while the bar shows its chips.
	 */
	zen?: { statusMarkers: readonly ZenStatusMarker[] };
	/**
	 * Compact mode: the tab bar drops to 0 rows while the default borderless
	 * composer carries background markers in its right-aligned status. When an
	 * extension replaces the editor (`agentChrome` set), the 1-row separator
	 * rule stays as a fallback.
	 */
	compact?: { statusMarkers: readonly ZenStatusMarker[] };
	/**
	 * Agent labels the separator rule carries while an extension's editor skin is
	 * in front (`setEditorComponent`): the chip that names the agent has no card of
	 * its own to label, so the rule does it. Absent for the default card editor.
	 */
	agentChrome?: TabRuleChrome;
}

/** Columns the labels keep at least when the zen dots share the rule with them. */
const ZEN_CHROME_MIN_WIDTH = 12;

/** Visible cells of one chip in the last rendered frame, in zero-based coordinates. */
interface ChipRect {
	id: string;
	row: number;
	start: number;
	end: number;
}

/** Marks the active chip by replacing its leading space. */
const FOCUS_MARK = "\u258c";
const FOCUS_MARK_INNER = "\u2590";
const ELLIPSIS = "\u2026";
/** A pinned Home chip is abbreviated once it would take more than this share of the row. */
const HOME_PIN_FULL_MAX_RATIO = 0.15;
/** Abbreviated pinned Home chip. */
const HOME_COMPACT_LABEL = " H ";
/** MRU ranks the bar paints as recently focused. */
export const RECENT_CHIP_RANKS = 2;
/** Synthetic chip id used by the inline `more` control. */
export const TAB_BAR_MORE_ID = "__mixcode_tab_bar_more__";

/** Muted RGB background/foreground pairs that keep chip text readable. */
const TAB_COLOR_SGR: Record<
	TabColorName,
	{ bg: readonly [number, number, number]; fg: readonly [number, number, number] }
> = {
	red: { bg: [127, 63, 69], fg: [245, 246, 248] },
	green: { bg: [62, 107, 82], fg: [245, 246, 248] },
	yellow: { bg: [173, 145, 72], fg: [24, 20, 12] },
	blue: { bg: [54, 95, 131], fg: [245, 246, 248] },
	magenta: { bg: [116, 69, 111], fg: [245, 246, 248] },
	cyan: { bg: [55, 109, 115], fg: [245, 246, 248] },
	white: { bg: [79, 86, 97], fg: [245, 246, 248] },
	gray: { bg: [96, 104, 115], fg: [245, 246, 248] },
};

const tabColorPaints: Record<TerminalColorMode, Map<TabColorName, (text: string) => string>> = {
	truecolor: new Map(),
	"256color": new Map(),
};

/** Text before the first printable cell of a painter's output (its open SGR sequence). */
function paintOpenSeq(paint: (text: string) => string): string {
	const marked = paint("\u0000");
	const index = marked.indexOf("\u0000");
	return index >= 0 ? marked.slice(0, index) : "";
}

/**
 * Chip painter that re-opens its own SGR after an inner reset. The active chip's
 * shimmer wave emits foreground, bold, and inverse resets mid-title, which would
 * otherwise strip the chip's background and text color from the rest of it.
 */
function chipPaint(base: (text: string) => string): (text: string) => string {
	const open = paintOpenSeq(base);
	if (!open) return base;
	return (text) => base(reopenAfterReset(open, text));
}

/** Chip painter for a tab color: the color's contrast pair, reset-safe. */
export function tabColorPaint(color: TabColorName): (text: string) => string {
	const mode = theme.getColorMode();
	const paints = tabColorPaints[mode];
	const cached = paints.get(color);
	if (cached) return cached;
	const { bg, fg } = TAB_COLOR_SGR[color];
	const start = backgroundAnsi(rgbColor(...bg), mode) + foregroundAnsi(rgbColor(...fg), mode);
	const paint = chipPaint((text: string) => `${start}${text}\x1b[39m\x1b[49m`);
	paints.set(color, paint);
	return paint;
}

function glyphPainter(item: TabBarItem): ((text: string) => string) | undefined {
	return tabStatusPaint(item.status, item.unread, item.waiting === true);
}

/** Paint a chip body, keeping a status color on the leading glyph. */
function paintChip(
	paint: (text: string) => string,
	body: string,
	glyph: string,
	glyphPaint?: (t: string) => string,
): string {
	const painted = paint(body);
	if (!glyphPaint) return painted;
	const open = paintOpenSeq(paint);
	const index = painted.indexOf(glyph);
	if (index < 0) return painted;
	return `${painted.slice(0, index)}${glyphPaint(glyph)}${open}${painted.slice(index + glyph.length)}`;
}

/**
 * A chip's title. The focused chip carries the shimmer wave, which supplies its
 * own brightness steps; the chip paint around it supplies the weight and color
 * of every unlit cell. An inactive completed tab stays emphasized until it is
 * focused: bold in the success color, or on a colored chip just bold, because
 * that chip's own foreground pair already has contrast.
 */
function chipTitle(item: TabBarItem, active: boolean, completed: boolean): string {
	if (active) {
		return theme.bold(
			applyActiveTabShimmer(
				item.title,
				item.activatedAt,
				Date.now(),
				item.color ? COLORED_SHIMMER_STYLES : THEME_SHIMMER_STYLES,
			),
		);
	}
	if (item.color) return completed ? theme.bold(item.title) : item.title;
	return completed ? theme.bold(theme.fg("success", item.title)) : item.title;
}

function renderChip(item: TabBarItem, active: boolean, markPainter: (text: string) => string): string {
	if (item.id === TAB_BAR_MORE_ID) {
		return theme.bg("toolPendingBg", theme.fg("muted", ` ${item.title} `));
	}
	const glyph = tabStatusGlyph(item.status, item.unread, item.waiting === true);
	const glyphPaint = glyphPainter(item);
	const completed = glyph === TAB_STATUS_GLYPHS.done;
	const body = ` ${glyph}${item.keepAlive ? TAB_KEEP_ALIVE_GLYPH : ""} ${chipTitle(item, active, completed)} `;

	if (item.color) {
		const paint = tabColorPaint(item.color);
		// A colored chip keeps its own foreground pair for the whole chip, glyph
		// included: the completion color does not clear the pair's contrast, so
		// completion shows through the glyph and a bold title only.
		if (!active) return paintChip(paint, body, glyph, undefined);
		// The colored focus mark sits inside the color pair, so the chip keeps its
		// background across the mark.
		return paintChip(paint, `${FOCUS_MARK_INNER}${body.slice(1)}`, glyph, undefined);
	}

	if (active) {
		// The completion color sits in the chip paint, not around the title, so the
		// wave's inner resets re-open into it and every unlit cell keeps it; the
		// wave colors only the lit cells.
		const titleColor = completed ? "success" : "text";
		const paint = chipPaint((text: string) => theme.bg("selectedBg", theme.fg(titleColor, text)));
		const marked = `${markPainter(FOCUS_MARK)}${body.slice(1)}`;
		return paintChip(paint, marked, glyph, glyphPaint);
	}

	const recent = item.recentRank >= 0 && item.recentRank < RECENT_CHIP_RANKS;
	const paint = (text: string) => theme.bg("toolPendingBg", theme.fg(recent ? "text" : "muted", text));
	return paintChip(paint, body, glyph, glyphPaint);
}

interface Chip {
	id: string;
	text: string;
	width: number;
}

/** Resolved chip layout for one frame: the rows to paint and the labels that frame them. */
interface ChipLayout {
	rows: Chip[][];
	/** Leading Home chip text, or undefined when Home is not pinned. */
	homeText: string | undefined;
	/** Columns before the first agent chip: the Home chip, its gutter and any left hint. */
	prefix: number;
	hiddenLeft: number;
	hiddenRight: number;
	/** Id of the pinned Home chip, or undefined. */
	homeId: string | undefined;
}

/** A candidate index window that fits, with the counts that ranked it against other windows. */
interface WindowRangeFit {
	start: number;
	end: number;
	budget: number;
	/** Per-row budget resolver used when `edgeHintsOnly` gives row 0 and last row distinct budgets. */
	budgetForRow?: (rowIndex: number) => number;
	/** Chips the window keeps visible. */
	visible: number;
	hiddenLeft: number;
	hiddenRight: number;
}

/** Shared windowing & row-packing layout used by both the TUI TabBar and the Tern TSP tab strip. */
export interface ResolvedTabBarWindow {
	readonly rows: readonly (readonly TabBarItem[])[];
	readonly compactHome: boolean;
	readonly hiddenLeft: number;
	readonly hiddenRight: number;
	readonly activeClipped: boolean;
	/** Subset of `model.tabs` selected for the inline strip (preserving tab order). */
	readonly inlineTabs: readonly TabBarItem[];
	/** Tabs omitted from the inline strip by stale age (>7d) or `visibleTabLimit`. */
	readonly omittedTabs: readonly TabBarItem[];
}

/** Partition of `model.tabs` into inline strip tabs and omitted tabs (preserving tab order). */
export interface InlineTabPartition {
	readonly inlineTabs: readonly TabBarItem[];
	readonly omittedTabs: readonly TabBarItem[];
}

/**
 * Visible cell width of one rendered chip without paying for SGR painting.
 * A leading modifier can form a grapheme with the space before the title,
 * so measure them together. The focus mark replaces one cell of padding.
 */
function chipVisibleWidth(item: TabBarItem): number {
	if (item.id === TAB_BAR_MORE_ID) return visibleWidth(` ${item.title} `);
	const glyph = tabStatusGlyph(item.status, item.unread, item.waiting === true);
	return visibleWidth(` ${glyph}${item.keepAlive ? TAB_KEEP_ALIVE_GLYPH : ""} ${item.title} `);
}

/** Optional width measurement overrides for proportional-font renderers (e.g. Tern TSP). */
export interface TabBarMeasureOptions {
	readonly chipWidth: (item: TabBarItem, isActive: boolean) => number;
	readonly homeWidth: (label: string, compact: boolean) => number;
	readonly overflowWidth: (side: "left" | "right", count: number) => number;
	readonly gap: number;
	/**
	 * When true, the left overflow chip sits on row 0 only (rather than indenting
	 * wrapped rows) and the right overflow chip sits on the last row only, giving
	 * every row the full width not occupied by an overflow chip on that row.
	 */
	readonly edgeHintsOnly?: boolean;
	/**
	 * When true, the Home chip lives in a dedicated left rail beside all wrapped
	 * rows so every row shares the same aligned left edge and width budget.
	 */
	readonly pinnedHomeRail?: boolean;
}

/** Build a per-row width budget resolver for edge-only or shared overflow hints. */
function makeRowBudgetResolver(
	rowWidth: number,
	maxRows: number,
	leftHint: number,
	rightHint: number,
	edgeHintsOnly: boolean,
): (rowIndex: number) => number {
	if (!edgeHintsOnly || maxRows <= 1) {
		const shared = Math.max(1, rowWidth - leftHint - rightHint);
		return () => shared;
	}
	const firstRow = Math.max(1, rowWidth - leftHint);
	const lastRow = Math.max(1, rowWidth - rightHint);
	const middleRow = Math.max(1, rowWidth);
	return (rowIndex: number) => {
		if (rowIndex === 0) return firstRow;
		if (rowIndex >= maxRows - 1) return lastRow;
		return middleRow;
	};
}

/**
 * Optimal window of chips that contains `preferred` and fits the width,
 * preferring more visible chips, then a smaller left/right imbalance, then
 * fewer hidden on the left.
 */
function findTabWindow(
	total: number,
	preferred: number,
	width: number,
	maxRows: number,
	prefix: number,
	widthAt: (index: number) => number,
	gap = 1,
	measureOverflow: (side: "left" | "right", count: number) => number = overflowHintWidth,
	edgeHintsOnly = false,
): WindowRangeFit | undefined {
	const maxRowBudget = Math.max(1, edgeHintsOnly ? width : width - prefix);
	const baseRightHint = measureOverflow("right", 0);
	const maxRightHint = Math.max(baseRightHint, measureOverflow("right", total - 1 - preferred));
	let best: WindowRangeFit | undefined;

	for (let start = preferred; start >= 0; start -= 1) {
		const leftHint = prefix + measureOverflow("left", start);
		const baseBudget = width - leftHint;

		// If `[start..preferred]` overflows even with zero hints, no earlier `start`
		// can fit either because row packing is monotonic in both chips and budget.
		if (leftHint > 0 && greedyMaxEnd(start, total, widthAt, maxRowBudget, maxRows, gap) < preferred) {
			break;
		}

		let noRightBudget = makeRowBudgetResolver(width, maxRows, leftHint, baseRightHint, edgeHintsOnly);
		let noRightExtent = greedyPackExtent(start, total, widthAt, noRightBudget, maxRows, gap);
		if (
			baseRightHint > 0 &&
			edgeHintsOnly &&
			maxRows > 1 &&
			noRightExtent.end >= preferred &&
			noRightExtent.rowsUsed < maxRows
		) {
			const lastRowLimit = noRightExtent.rowsUsed === 1 ? Math.max(1, baseBudget) : maxRowBudget;
			if (noRightExtent.lastRowUsed + baseRightHint > lastRowLimit) {
				noRightBudget = makeRowBudgetResolver(width, noRightExtent.rowsUsed, leftHint, baseRightHint, true);
				noRightExtent = greedyPackExtent(start, total, widthAt, noRightBudget, noRightExtent.rowsUsed, gap);
			}
		}
		const maxEnd = noRightExtent.end;
		if (maxEnd < preferred) continue;

		if (maxEnd === total - 1) {
			const candidate: WindowRangeFit = {
				start,
				end: maxEnd,
				budget: Math.max(1, baseBudget - baseRightHint),
				budgetForRow: noRightBudget,
				visible: maxEnd - start + 1,
				hiddenLeft: start,
				hiddenRight: 0,
			};
			if (prefersWindow(candidate, best)) best = candidate;
			continue;
		}

		// Right-hint width is monotonically non-increasing in `end`; testing each
		// distinct width from smallest (largest budget) to largest finds the widest
		// feasible `end` for this `start` on the first hit.
		const minRightHint = Math.max(baseRightHint, measureOverflow("right", total - 1 - maxEnd));
		for (let rightHint = minRightHint; rightHint <= maxRightHint; rightHint += 1) {
			let budgetForRow = makeRowBudgetResolver(width, maxRows, leftHint, rightHint, edgeHintsOnly);
			let extent = greedyPackExtent(start, total, widthAt, budgetForRow, maxRows, gap);
			// If `edgeHintsOnly` stopped before `maxRows` (only possible when the next chip is wider
			// than an empty row), re-pack with the right hint reserved on the actual last used row.
			if (edgeHintsOnly && maxRows > 1 && extent.end >= preferred && extent.rowsUsed < maxRows) {
				const lastRowLimit = extent.rowsUsed === 1 ? Math.max(1, baseBudget) : maxRowBudget;
				if (extent.lastRowUsed + rightHint > lastRowLimit) {
					budgetForRow = makeRowBudgetResolver(width, extent.rowsUsed, leftHint, rightHint, true);
					extent = greedyPackExtent(start, total, widthAt, budgetForRow, extent.rowsUsed, gap);
				}
			}
			const end = extent.end;
			if (end < preferred) break;
			const hiddenRight = total - 1 - end;
			if (measureOverflow("right", hiddenRight) <= rightHint) {
				const candidate: WindowRangeFit = {
					start,
					end,
					budget: Math.max(1, baseBudget - rightHint),
					budgetForRow,
					visible: end - start + 1,
					hiddenLeft: start,
					hiddenRight,
				};
				if (prefersWindow(candidate, best)) best = candidate;
				break;
			}
		}
	}
	return best;
}

/** Pack a contiguous item range into at most `maxRows` rows using the same greedy packing as TUI. */
function packTabItems(
	tabs: readonly TabBarItem[],
	start: number,
	end: number,
	widthAt: (index: number) => number,
	budget: number,
	maxRows: number,
	gap = 1,
	budgetForRow?: (rowIndex: number) => number,
): TabBarItem[][] {
	const rows: TabBarItem[][] = [];
	let row: TabBarItem[] = [];
	let used = 0;
	for (let index = start; index <= end; index += 1) {
		const item = tabs[index]!;
		const chipWidth = widthAt(index);
		const rowLimit = budgetForRow ? budgetForRow(rows.length) : budget;
		if (used > 0 && used + gap + chipWidth > rowLimit) {
			rows.push(row);
			if (rows.length >= maxRows) return rows;
			row = [];
			used = 0;
		}
		row.push(item);
		used = used === 0 ? chipWidth : used + gap + chipWidth;
	}
	if (row.length > 0) rows.push(row);
	return rows;
}

/**
 * Pure TUI-identical tab-bar windowing & multi-row packing: fits all tabs across `maxRows`
 * when possible (abbreviating an inactive Home chip before dropping tabs), otherwise picks
 * the contiguous window around the active tab that maximizes visible tabs and balances left/right overflow.
 */
export function resolveTabBarWindow(
	model: TabBarModel,
	width: number,
	maxRowsOverride?: number,
	measure?: TabBarMeasureOptions,
	prePartitioned?: InlineTabPartition,
): ResolvedTabBarWindow {
	const { inlineTabs: tabs, omittedTabs } = prePartitioned ?? partitionInlineTabs(model);
	const total = tabs.length;
	if (total === 0) {
		return {
			rows: [],
			compactHome: false,
			hiddenLeft: 0,
			hiddenRight: 0,
			activeClipped: false,
			inlineTabs: tabs,
			omittedTabs,
		};
	}
	const maxRows = Math.max(1, maxRowsOverride ?? model.maxRows ?? Number.POSITIVE_INFINITY);
	const gap = measure?.gap ?? 1;
	const measureOverflow = measure?.overflowWidth ?? overflowHintWidth;
	const baseRightHint = measureOverflow("right", 0);
	const measuredWidths = new Array<number | undefined>(total);
	const widthAt = (index: number): number => {
		let cached = measuredWidths[index];
		if (cached === undefined) {
			const item = tabs[index]!;
			cached = measure ? measure.chipWidth(item, item.id === model.activeId) : chipVisibleWidth(item);
			measuredWidths[index] = cached;
		}
		return cached;
	};

	const home = model.home;
	const homeActive = home !== undefined && model.activeId === home.id;
	const fullHomeWidth = home ? (measure ? measure.homeWidth(home.label, false) : visibleWidth(` ${home.label} `)) : 0;
	const compactHomeWidth = home ? (measure ? measure.homeWidth("H", true) : visibleWidth(HOME_COMPACT_LABEL)) : 0;
	const edgeHintsOnly = measure?.edgeHintsOnly === true;
	const pinnedHomeRail = measure?.pinnedHomeRail === true;
	const packAllWithHome = (
		homeWidth: number,
	): { readonly budgetForRow: (rowIndex: number) => number; readonly trailingRow: boolean } | undefined => {
		const prefix = home === undefined ? 0 : homeWidth + gap;
		if (width <= prefix) return undefined;
		const rowsWidth = pinnedHomeRail ? width - prefix : width;
		const rowPrefix = pinnedHomeRail ? 0 : prefix;
		if (baseRightHint > 0 && rowsWidth - rowPrefix <= baseRightHint && maxRows <= 1) return undefined;
		const budgetForRow = makeRowBudgetResolver(rowsWidth, maxRows, rowPrefix, baseRightHint, edgeHintsOnly);
		const extent = greedyPackExtent(0, total, widthAt, budgetForRow, maxRows, gap);
		if (extent.end !== total - 1) return undefined;
		if (baseRightHint > 0 && edgeHintsOnly && maxRows > 1 && extent.rowsUsed < maxRows) {
			const lastRowLimit = extent.rowsUsed === 1 ? Math.max(1, rowsWidth - rowPrefix) : rowsWidth;
			if (extent.lastRowUsed + baseRightHint > lastRowLimit) {
				// First try fitting the right chip onto the current last row by tightening its budget.
				const tightBudget = makeRowBudgetResolver(rowsWidth, extent.rowsUsed, rowPrefix, baseRightHint, true);
				if (greedyPackExtent(0, total, widthAt, tightBudget, extent.rowsUsed, gap).end === total - 1) {
					return { budgetForRow: tightBudget, trailingRow: false };
				}
				// Next try spilling the trailing tab(s) onto the spare row alongside the right chip.
				const spillRowBudget = (rowIndex: number) =>
					rowIndex === 0
						? Math.max(1, rowsWidth - rowPrefix - baseRightHint)
						: Math.max(1, rowsWidth - baseRightHint);
				if (greedyPackExtent(0, total, widthAt, spillRowBudget, extent.rowsUsed + 1, gap).end === total - 1) {
					return { budgetForRow: spillRowBudget, trailingRow: false };
				}
				// Even a single wide tab can occupy the first row while the spare row holds the trailing chip.
				if (baseRightHint <= rowsWidth) {
					return { budgetForRow, trailingRow: true };
				}
				return undefined;
			}
		}
		return { budgetForRow, trailingRow: false };
	};

	let homeWidth = fullHomeWidth;
	let compactHome = false;
	let packedAll = packAllWithHome(homeWidth);
	if (!packedAll && home && !homeActive && fullHomeWidth / Math.max(1, width) > HOME_PIN_FULL_MAX_RATIO) {
		homeWidth = compactHomeWidth;
		compactHome = true;
		packedAll = packAllWithHome(homeWidth);
	}
	const prefix = home === undefined ? 0 : homeWidth + gap;
	const rowsWidth = pinnedHomeRail ? width - prefix : width;
	const rowPrefix = pinnedHomeRail ? 0 : prefix;

	if (packedAll) {
		const packedRows = packTabItems(tabs, 0, total - 1, widthAt, rowsWidth, maxRows, gap, packedAll.budgetForRow);
		if (packedAll.trailingRow) packedRows.push([]);
		return {
			rows: packedRows,
			compactHome,
			hiddenLeft: 0,
			hiddenRight: 0,
			activeClipped: false,
			inlineTabs: tabs,
			omittedTabs,
		};
	}

	const activeIndex = tabs.findIndex((item) => item.id === model.activeId);
	const preferred = activeIndex >= 0 ? activeIndex : 0;
	const candidate =
		rowsWidth > 0
			? findTabWindow(total, preferred, rowsWidth, maxRows, rowPrefix, widthAt, gap, measureOverflow, edgeHintsOnly)
			: undefined;
	if (candidate) {
		return {
			rows: packTabItems(
				tabs,
				candidate.start,
				candidate.end,
				widthAt,
				candidate.budget,
				maxRows,
				gap,
				candidate.budgetForRow,
			),
			compactHome,
			hiddenLeft: candidate.hiddenLeft,
			hiddenRight: candidate.hiddenRight,
			activeClipped: false,
			inlineTabs: tabs,
			omittedTabs,
		};
	}

	return {
		rows: [[tabs[preferred]!]],
		compactHome,
		hiddenLeft: preferred,
		hiddenRight: total - 1 - preferred,
		activeClipped: true,
		inlineTabs: tabs,
		omittedTabs,
	};
}

/**
 * Whether `candidate` beats `best`: more visible chips first, then the smaller
 * left/right imbalance, then fewer hidden on the left.
 */
function prefersWindow(candidate: WindowRangeFit, best: WindowRangeFit | undefined): boolean {
	if (!best) return true;
	if (candidate.visible !== best.visible) return candidate.visible > best.visible;
	const candidateImbalance = Math.abs(candidate.hiddenLeft - candidate.hiddenRight);
	const bestImbalance = Math.abs(best.hiddenLeft - best.hiddenRight);
	if (candidateImbalance !== bestImbalance) return candidateImbalance < bestImbalance;
	return candidate.hiddenLeft < best.hiddenLeft;
}

/** Greedy packing extent across per-row budgets, returning last index, row count, and last row width. */
function greedyPackExtent(
	start: number,
	total: number,
	widthAt: (index: number) => number,
	budgetForRow: (rowIndex: number) => number,
	maxRows: number,
	gap = 1,
): { end: number; rowsUsed: number; lastRowUsed: number } {
	let rowCount = 1;
	let used = 0;
	let last = start - 1;
	for (let index = start; index < total; index += 1) {
		const chipWidth = widthAt(index);
		const rowLimit = budgetForRow(rowCount - 1);
		if (used > 0 && used + gap + chipWidth > rowLimit) {
			rowCount += 1;
			if (rowCount > maxRows) {
				rowCount -= 1;
				break;
			}
			const nextLimit = budgetForRow(rowCount - 1);
			if (chipWidth > nextLimit) {
				rowCount -= 1;
				break;
			}
			used = chipWidth;
		} else if (used === 0) {
			if (chipWidth > rowLimit) break;
			used = chipWidth;
		} else {
			used += gap + chipWidth;
		}
		last = index;
	}
	return { end: last, rowsUsed: last >= start ? rowCount : 0, lastRowUsed: used };
}

/**
 * Largest end index in `[start, total - 1]` that greedy row packing fits into
 * `maxRows` rows of `budget` columns, or `start - 1` when even `start` cannot fit.
 */
function greedyMaxEnd(
	start: number,
	total: number,
	widthAt: (index: number) => number,
	budget: number,
	maxRows: number,
	gap = 1,
): number {
	return greedyPackExtent(start, total, widthAt, () => budget, maxRows, gap).end;
}

/** Greedy row packing of already-rendered chips; a chip is never split. */
function packRenderedChips(chips: readonly Chip[], budget: number, maxRows: number): Chip[][] | undefined {
	const rows: Chip[][] = [];
	let row: Chip[] = [];
	let used = 0;
	for (const chip of chips) {
		if (used > 0 && used + 1 + chip.width > budget) {
			rows.push(row);
			if (rows.length >= maxRows) return undefined;
			row = [];
			used = 0;
			if (chip.width > budget) return undefined;
		} else if (used === 0 && chip.width > budget) {
			return undefined;
		}
		row.push(chip);
		used = used === 0 ? chip.width : used + 1 + chip.width;
	}
	if (row.length > 0) rows.push(row);
	return rows.length > 0 ? rows : undefined;
}

function overflowHint(side: "left" | "right", count: number): string | undefined {
	if (count <= 0) return undefined;
	return side === "left" ? ` +${count} ${ELLIPSIS} ` : ` ${ELLIPSIS} +${count}`;
}

/** Columns one overflow hint takes, its leading separator included. */
function overflowHintWidth(side: "left" | "right", count: number): number {
	if (count <= 0) return 0;
	const digits = count < 10 ? 1 : count < 100 ? 2 : count < 1000 ? 3 : String(count).length;
	// Left is ` +<n> … ` (5 fixed cells), right is ` … +<n>` (4 fixed cells).
	return (side === "left" ? 5 : 4) + digits;
}

/** Whether the full Home label would take more of the row than the pinned budget allows. */
function packedHomeNeedsAbbreviation(label: string, width: number): boolean {
	return visibleWidth(label) / Math.max(1, width) > HOME_PIN_FULL_MAX_RATIO;
}

/** Tabs older than this are omitted from the inline strip unless they need attention. */
export const TAB_HIDE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** Stale tabs are hidden once the workspace grows beyond this small-tab threshold. */
export const MIN_TABS_BEFORE_STALE_HIDE = 6;
/** Fallback cap when every tab in a large workspace is stale so the bar is never empty. */
const ALL_STALE_FALLBACK_TABS = 3;

/** Whether a tab needs attention and must stay visible even after its session goes stale. */
export function keepsStaleTabVisible(tab: TabBarItem): boolean {
	return isWorkingStatus(tab.status) || tab.waiting === true || tab.unread || tab.status === "error";
}

function tabAttentionPriority(tab: TabBarItem): number {
	if (isWorkingStatus(tab.status)) return 0;
	if (tab.waiting === true) return 1;
	if (tab.unread || tab.status === "error") return 2;
	return 3;
}

function compareTabOrder(left: TabBarItem, right: TabBarItem): number {
	const priorityDifference = tabAttentionPriority(left) - tabAttentionPriority(right);
	if (priorityDifference !== 0) return priorityDifference;
	const rightActivity = right.lastActivityAt ?? Number.POSITIVE_INFINITY;
	const leftActivity = left.lastActivityAt ?? Number.POSITIVE_INFINITY;
	if (rightActivity !== leftActivity) return rightActivity > leftActivity ? 1 : -1;
	return 0;
}

/** Max inline agent chips for a terminal width before collapsing into `⋯ N hidden`. */
export function inlineTabLimitForColumns(columns: number): number {
	return Math.max(6, Math.floor(columns / 12) * 2);
}

/**
 * Keep `targetTabId` revealed across inline cycling when it is outside the base inline strip.
 * Activating an already-inline tab (or empty/Home target) preserves the previously revealed tab.
 */
export function nextRevealedHiddenTabId(
	currentRevealedId: string | undefined,
	tabs: readonly TabBarItem[],
	targetTabId: string,
	visibleTabLimit: number | undefined,
): string | undefined {
	if (!targetTabId || !tabs.some((tab) => tab.id === targetTabId)) return currentRevealedId;
	const baseInlineIds = inlineTabIds({ tabs, activeId: "", visibleTabLimit });
	return baseInlineIds.has(targetTabId) ? currentRevealedId : targetTabId;
}

/**
 * Select which agent tabs appear in the inline strip (rendered in original tab order).
 *
 * Guarantees:
 * - Active agent tab and explicitly revealed tab are never dropped by stale-hide or limit.
 * - Working, waiting, unread, and errored tabs are never hidden behind stale-hide.
 * - An all-stale workspace falls back to the most recently active tabs instead of an empty bar.
 */
export function inlineTabIds(model: TabBarModel, now = Date.now()): ReadonlySet<string> {
	const limit = model.visibleTabLimit;
	if (limit === undefined) return new Set(model.tabs.map((tab) => tab.id));
	if (limit <= 0 || model.tabs.length === 0) return new Set();
	const pinnedIds: string[] = [];
	const activeTab = model.tabs.find((tab) => tab.id === model.activeId);
	if (activeTab) pinnedIds.push(activeTab.id);
	if (
		model.revealedId &&
		model.revealedId !== activeTab?.id &&
		model.tabs.some((tab) => tab.id === model.revealedId)
	) {
		pinnedIds.push(model.revealedId);
	}
	const pinnedSet = new Set(pinnedIds.slice(0, limit));

	const baseCandidates =
		model.tabs.length <= MIN_TABS_BEFORE_STALE_HIDE
			? model.tabs
			: model.tabs.filter(
					(tab) =>
						keepsStaleTabVisible(tab) ||
						tab.lastActivityAt === undefined ||
						now - tab.lastActivityAt <= TAB_HIDE_AFTER_MS,
				);
	const fallbackPool =
		baseCandidates.length > 0
			? baseCandidates
			: [...model.tabs].sort(compareTabOrder).slice(0, Math.min(model.tabs.length, limit, ALL_STALE_FALLBACK_TABS));
	const candidateIds = new Set(fallbackPool.map((tab) => tab.id));
	for (const id of pinnedSet) candidateIds.add(id);
	const candidates = model.tabs.filter((tab) => candidateIds.has(tab.id));
	if (candidates.length <= limit) return new Set(candidates.map((tab) => tab.id));

	const selected = new Set(pinnedSet);
	const remaining = [...candidates].filter((tab) => !selected.has(tab.id)).sort(compareTabOrder);
	for (const tab of remaining) {
		if (selected.size >= limit) break;
		selected.add(tab.id);
	}
	return selected;
}

/** Partition `model.tabs` into inline strip tabs and omitted tabs in original tab order. */
export function partitionInlineTabs(model: TabBarModel, now = Date.now()): InlineTabPartition {
	const inlineIds = inlineTabIds(model, now);
	const inlineTabs: TabBarItem[] = [];
	const omittedTabs: TabBarItem[] = [];
	for (const tab of model.tabs) {
		if (inlineIds.has(tab.id)) inlineTabs.push(tab);
		else omittedTabs.push(tab);
	}
	return { inlineTabs, omittedTabs };
}

export class TabBar implements Component {
	private readonly getModel: () => TabBarModel;
	private readonly onSelect: (id: string) => void;
	private readonly onContextMenu?: (id: string) => void;
	private hitRegions: ChipRect[] = [];
	private readonly hover = new PointerHover();
	private handledPressButton: "left" | "right" | undefined;
	/** Active tab of the last render; a switch cancels a highlight on the chip that lost focus. */
	private hoverRevision: string | undefined;

	constructor(getModel: () => TabBarModel, onSelect: (id: string) => void, onContextMenu?: (id: string) => void) {
		this.getModel = getModel;
		this.onSelect = onSelect;
		this.onContextMenu = onContextMenu;
	}

	invalidate(): void {
		this.hover.reset();
	}

	render(width: number): string[] {
		const lines = this.renderLines(width);
		this.hover.layout(this.hoverTargets(), this.hoverRevision);
		return this.hover.paint(lines, width);
	}

	/** Chip rectangles of the frame just rendered, which the pointer hit-tests against. */
	private hoverTargets(): HoverTarget[] {
		return this.hitRegions.map((region) => ({
			id: region.id,
			x: region.start,
			y: region.row,
			width: region.end - region.start + 1,
		}));
	}

	private renderLines(width: number): string[] {
		this.hitRegions = [];
		if (width <= 0) return [];
		const model = this.getModel();
		this.hoverRevision = model.activeId;
		const markPainter = model.rulePainter ?? ((text: string) => theme.fg("borderMuted", text));
		// Compact and zen both drop the tab chips. Without a replaced editor,
		// compact returns 0 rows (the borderless composer paints the markers)
		// and zen keeps the 1-row status separator. With a replaced editor
		// (`agentChrome`), both share the 1-row separator fallback.
		const collapsedMarkers = model.compact?.statusMarkers ?? model.zen?.statusMarkers;
		if (collapsedMarkers !== undefined) {
			if (!model.agentChrome) {
				return model.compact ? [] : [renderZenStatusSeparator(width, collapsedMarkers, markPainter)];
			}
			const cluster = zenStatusCluster(collapsedMarkers, markPainter, width);
			if (!cluster || width - cluster.width < ZEN_CHROME_MIN_WIDTH) {
				return [renderTabRuleChrome(width, model.agentChrome, markPainter)];
			}
			return [`${cluster.painted}${renderTabRuleChrome(width - cluster.width, model.agentChrome, markPainter)}`];
		}
		if (model.tabs.length === 0 && !model.home) return [];
		if (model.tabs.length === 0) return this.renderHomeOnly(width, model, markPainter);
		const visibleTabs = this.visibleTabs(model);
		if (visibleTabs.length === 0) return model.home ? this.renderHomeOnly(width, model, markPainter) : [];
		const maxRows = Math.max(1, model.maxRows ?? Number.POSITIVE_INFINITY);
		const layout = this.resolveChipWindow(model, visibleTabs, width, maxRows, markPainter);
		return this.assembleChipLines(width, model, layout, markPainter);
	}

	/** The Home chip when no agent tab is open: its full label, or just the rule when it does not fit. */
	private renderHomeOnly(width: number, model: TabBarModel, markPainter: (text: string) => string): string[] {
		const home = model.home!;
		const homeText = ` ${home.label} `;
		if (visibleWidth(homeText) > width) return [markPainter(RULE_CHAR.repeat(width))];
		const chip = this.renderHomeChip(homeText, model.activeId === home.id, markPainter);
		this.hitRegions.push({ id: home.id, row: 0, start: 0, end: Math.max(0, visibleWidth(homeText) - 1) });
		return [truncateToWidth(chip, width, ""), markPainter(RULE_CHAR.repeat(width))];
	}

	/** Select the inline agent tabs in their stable workspace order. */
	private visibleTabs(model: TabBarModel): readonly TabBarItem[] {
		const inlineIds = inlineTabIds(model);
		return model.tabs.filter((tab) => inlineIds.has(tab.id));
	}

	/**
	 * Cheapest chip layout that fits `width`: the packed rows when every chip fits, otherwise
	 * the window {@link findWindow} prefers (or a unified pinned-more window when `model.more`
	 * is set so `⋯ N hidden` is never pushed off-screen or duplicated beside `+N …`), and the
	 * active chip alone when nothing fits. Home abbreviates before giving chips up.
	 */
	private resolveChipWindow(
		model: TabBarModel,
		tabs: readonly TabBarItem[],
		width: number,
		maxRows: number,
		markPainter: (text: string) => string,
	): ChipLayout {
		const total = tabs.length;
		const more = model.more;
		const collapsedCount = Math.max(0, model.tabs.length - total);
		const makeMoreChip = (hiddenCount: number): Chip => {
			const label = hiddenCount === collapsedCount ? more!.label : `⋯ ${hiddenCount} hidden`;
			const item: TabBarItem = { id: more!.id, title: label, status: "idle", unread: false, recentRank: -1 };
			return { id: more!.id, text: renderChip(item, false, markPainter), width: chipVisibleWidth(item) };
		};

		// The window search may measure off-screen chips, but only visible chips need painting.
		const measuredWidths = new Array<number | undefined>(total);
		const widthAt = (index: number): number => {
			let cached = measuredWidths[index];
			if (cached === undefined) {
				cached = chipVisibleWidth(tabs[index]!);
				measuredWidths[index] = cached;
			}
			return cached;
		};
		const renderRange = (start: number, end: number): Chip[] => {
			const rendered: Chip[] = [];
			for (let index = start; index <= end; index += 1) {
				const item = tabs[index]!;
				rendered.push({
					id: item.id,
					text: renderChip(item, item.id === model.activeId, markPainter),
					width: widthAt(index),
				});
			}
			return rendered;
		};

		const home = model.home;
		const homeActive = home !== undefined && model.activeId === home.id;
		const fullHomeText = home ? ` ${home.label} ` : undefined;
		const baseMoreWidth = more ? makeMoreChip(collapsedCount).width : 0;
		const totalWithMore = more ? total + 1 : total;
		const widthAtWithMore = (index: number): number => (index < total ? widthAt(index) : baseMoreWidth);

		/** Pack all inline chips (plus the trailing `more` chip when present); undefined on overflow. */
		const packAllWithHome = (homeText: string | undefined): { prefix: number; budget: number } | undefined => {
			const prefix = homeText === undefined ? 0 : visibleWidth(homeText) + 1;
			const budget = width - prefix;
			if (budget <= 0) return undefined;
			if (totalWithMore === 0) return { prefix, budget };
			return greedyMaxEnd(0, totalWithMore, widthAtWithMore, budget, maxRows) === totalWithMore - 1
				? { prefix, budget }
				: undefined;
		};

		let homeText = fullHomeText;
		let packedAll = packAllWithHome(homeText);
		if (!packedAll && home && !homeActive && packedHomeNeedsAbbreviation(fullHomeText!, width)) {
			homeText = HOME_COMPACT_LABEL;
			packedAll = packAllWithHome(homeText);
		}
		const prefix = packedAll?.prefix ?? (homeText === undefined ? 0 : visibleWidth(homeText) + 1);

		if (packedAll) {
			const chips = total > 0 ? renderRange(0, total - 1) : [];
			if (more) chips.push(makeMoreChip(collapsedCount));
			const rows = packRenderedChips(chips, packedAll.budget, maxRows)!;
			return { rows, homeText, prefix, hiddenLeft: 0, hiddenRight: 0, homeId: home?.id };
		}

		const activeIndex = tabs.findIndex((item) => item.id === model.activeId);
		const preferred = activeIndex >= 0 ? activeIndex : 0;
		if (more && total > 0) {
			const budget = Math.max(1, width - prefix);
			const pinnedFit = this.findWindowWithMore(
				total,
				preferred,
				budget,
				maxRows,
				widthAt,
				(hiddenInWindow) => makeMoreChip(collapsedCount + hiddenInWindow).width,
			);
			if (pinnedFit) {
				const hiddenCount = collapsedCount + pinnedFit.hiddenLeft + pinnedFit.hiddenRight;
				const chips = [...renderRange(pinnedFit.start, pinnedFit.end), makeMoreChip(hiddenCount)];
				const rows = packRenderedChips(chips, budget, maxRows)!;
				return { rows, homeText, prefix, hiddenLeft: 0, hiddenRight: 0, homeId: home?.id };
			}
			// Ultra-narrow fallback: keep active chip (truncated) beside the pinned `more` chip when room allows.
			const item = tabs[preferred]!;
			const rendered = renderChip(item, item.id === model.activeId, markPainter);
			const moreChip = makeMoreChip(collapsedCount + total - 1);
			if (budget > moreChip.width + 6) {
				const maxChipWidth = budget - moreChip.width - 1;
				const chipWidth = widthAt(preferred);
				const text = chipWidth > maxChipWidth ? truncateToWidth(rendered, maxChipWidth, ELLIPSIS) : rendered;
				const finalWidth = chipWidth > maxChipWidth ? visibleWidth(text) : chipWidth;
				return {
					rows: [[{ id: item.id, text, width: finalWidth }, moreChip]],
					homeText,
					prefix,
					hiddenLeft: 0,
					hiddenRight: 0,
					homeId: home?.id,
				};
			}
		}

		const candidate = total > 0 ? findTabWindow(total, preferred, width, maxRows, prefix, widthAt) : undefined;
		if (candidate) {
			const rows = packRenderedChips(renderRange(candidate.start, candidate.end), candidate.budget, maxRows)!;
			return {
				rows,
				homeText,
				prefix,
				hiddenLeft: candidate.hiddenLeft,
				hiddenRight: candidate.hiddenRight,
				homeId: home?.id,
			};
		}

		// Nothing fits: keep the active chip alone, truncated if needed.
		const item = tabs[preferred]!;
		const rendered = renderChip(item, item.id === model.activeId, markPainter);
		const chipWidth = widthAt(preferred);
		const maxChipWidth = Math.max(1, width - prefix);
		const text = chipWidth > maxChipWidth ? truncateToWidth(rendered, maxChipWidth, ELLIPSIS) : rendered;
		const finalWidth = chipWidth > maxChipWidth ? visibleWidth(text) : chipWidth;
		return {
			rows: [[{ id: item.id, text, width: finalWidth }]],
			homeText,
			prefix,
			hiddenLeft: 0,
			hiddenRight: 0,
			homeId: home?.id,
		};
	}

	/**
	 * Optimal window `[start..end]` containing `preferred` that packs alongside a pinned
	 * trailing `⋯ N hidden` chip (whose count folds in any horizontally clipped inline tabs).
	 */
	private findWindowWithMore(
		total: number,
		preferred: number,
		budget: number,
		maxRows: number,
		widthAt: (index: number) => number,
		moreWidthForHidden: (hiddenInWindow: number) => number,
	): WindowRangeFit | undefined {
		let best: WindowRangeFit | undefined;
		for (let start = preferred; start >= 0; start -= 1) {
			const maxEnd = greedyMaxEnd(start, total, widthAt, budget, maxRows);
			if (maxEnd < preferred) break;
			for (let end = maxEnd; end >= preferred; end -= 1) {
				const hiddenLeft = start;
				const hiddenRight = total - 1 - end;
				const moreWidth = moreWidthForHidden(hiddenLeft + hiddenRight);
				const count = end - start + 2;
				const packedEnd = greedyMaxEnd(
					0,
					count,
					(offset) => (offset <= end - start ? widthAt(start + offset) : moreWidth),
					budget,
					maxRows,
				);
				if (packedEnd === count - 1) {
					const candidate: WindowRangeFit = {
						start,
						end,
						budget,
						visible: end - start + 1,
						hiddenLeft,
						hiddenRight,
					};
					if (prefersWindow(candidate, best)) best = candidate;
					break;
				}
			}
		}
		return best;
	}

	/** Paint the resolved rows, recording the hit region each chip covers. */
	private assembleChipLines(
		width: number,
		model: TabBarModel,
		layout: ChipLayout,
		markPainter: (text: string) => string,
	): string[] {
		const { rows, homeText, prefix, hiddenLeft, hiddenRight, homeId } = layout;
		const homeActive = homeId !== undefined && model.activeId === homeId;
		// Wrapped rows indent to the column where the first agent chip starts: past
		// the Home chip, its gutter, and any left-overflow hint.
		const indent = Math.max(0, Math.min(prefix + overflowHintWidth("left", hiddenLeft), width - 1));

		const lines: string[] = [];
		for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
			const isFirst = rowIndex === 0;
			const isLast = rowIndex === rows.length - 1;
			const rowChips = rows[rowIndex]!;
			let line = isFirst ? "" : " ".repeat(indent);
			let x = isFirst ? 0 : indent;
			if (isFirst && homeText !== undefined) {
				const homeChip = this.renderHomeChip(homeText, homeActive, markPainter);
				const homeWidth = visibleWidth(homeText);
				line += homeChip;
				this.hitRegions.push({ id: homeId!, row: 0, start: 0, end: Math.max(0, homeWidth - 1) });
				x += homeWidth;
			}
			const leftHint = overflowHint("left", hiddenLeft);
			if (isFirst && homeText !== undefined && (rowChips.length > 0 || leftHint !== undefined)) {
				line += " ";
				x += 1;
			}
			if (isFirst && leftHint !== undefined) {
				line += theme.fg("dim", leftHint);
				x += overflowHintWidth("left", hiddenLeft);
			}
			for (let index = 0; index < rowChips.length; index += 1) {
				const chip = rowChips[index]!;
				if (index > 0) {
					line += " ";
					x += 1;
				}
				this.hitRegions.push({ id: chip.id, row: rowIndex, start: x, end: x + chip.width - 1 });
				line += chip.text;
				x += chip.width;
			}
			const rightHint = overflowHint("right", hiddenRight);
			if (isLast && rightHint !== undefined) line += theme.fg("dim", rightHint);
			lines.push(truncateToWidth(line, width, ""));
		}
		// The rule closes the bar. A replaced editor's labels sit on it instead of a
		// bare dash row.
		lines.push(
			model.agentChrome
				? renderTabRuleChrome(width, model.agentChrome, markPainter)
				: markPainter(RULE_CHAR.repeat(width)),
		);
		return lines;
	}

	/**
	 * Home chip painter. Active Home uses the same selected background and focus
	 * mark as an active agent chip; a pinned inactive Home keeps its own accent
	 * pair so it stays distinguishable from the agent chips beside it.
	 */
	private renderHomeChip(text: string, active: boolean, markPainter: (text: string) => string): string {
		if (active) {
			const marked = `${markPainter(FOCUS_MARK)}${text.slice(1)}`;
			return theme.bg("selectedBg", theme.fg("text", theme.bold(marked)));
		}
		return theme.bg("toolPendingBg", theme.fg("accent", text));
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		// Passive motion only moves the highlight; it never activates a tab. The move is
		// always answered, so the dispatcher knows this component still owns the pointer.
		if (event.type === "move" && event.button === "none") {
			return { handled: true, render: this.hover.move(event.x, event.y) };
		}
		// Every other pointer event drops a highlight the pointer may have left behind.
		const cleared = this.hover.clear();
		const repaintIfCleared = (): TuiMouseEventResult | undefined =>
			cleared ? { handled: true, render: true } : undefined;
		if (event.type !== "click" && event.type !== "press") return repaintIfCleared();
		if (event.button !== "left" && event.button !== "right") return repaintIfCleared();
		// The terminal reports a press and a click for one gesture, and the bar can re-window
		// between them, so the press decides and the click only acts when no press did.
		const actedOnPress = this.handledPressButton === event.button;
		this.handledPressButton = undefined;
		if (event.type === "click" && actedOnPress) return repaintIfCleared() ?? { handled: true };
		const region = this.chipAt(event.x, event.y);
		if (!region) return repaintIfCleared();
		const action = event.button === "right" ? this.onContextMenu : this.onSelect;
		if (!action) return repaintIfCleared();
		if (event.button === "right" && !this.getModel().tabs.some((tab) => tab.id === region.id))
			return repaintIfCleared();
		if (event.type === "press") this.handledPressButton = event.button;
		action(region.id);
		return { handled: true };
	}

	/** Chip whose visible cells hold the pointer in the last rendered frame. */
	private chipAt(x: number, y: number): ChipRect | undefined {
		if (y < 0) return undefined;
		return this.hitRegions.find((entry) => entry.row === y && x >= entry.start && x <= entry.end);
	}
}
