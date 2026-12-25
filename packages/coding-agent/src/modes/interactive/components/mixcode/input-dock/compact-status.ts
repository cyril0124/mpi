/**
 * Right-aligned status strip for the borderless compact composer row.
 *
 * Working status, background-tab markers, context usage, and mode/scroll badges
 * share the trailing empty cells of the composer's last visible row and yield
 * in priority order whenever typed text or the caret moves near them.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { type ZenStatusMarker, zenStatusDots } from "../multi-tab/zen-status.ts";

/** Minimum empty cells kept between composer text/caret and right-aligned status. */
export const COMPACT_STATUS_MIN_GAP = 2;

const SEGMENT_GAP = "  ";
const SEGMENT_GAP_WIDTH = SEGMENT_GAP.length;

export interface CompactStatusInput {
	/** Rendered full working status (e.g. `⠋ Working...`), empty when idle. */
	statusFull?: string;
	/** Spinner-only fallback while a turn runs, empty when idle. */
	statusSpinner?: string;
	/** Background agent tab markers, in tab order. */
	statusMarkers?: readonly ZenStatusMarker[];
	/** Styled short model name (e.g. `claude-sonnet-4-6`), empty when absent. */
	model?: string;
	/** Styled context reading (e.g. `12.3k/200k` or meter bar), empty when absent. */
	context?: string;
	/** Styled mode or scroll badges (e.g. ` VIM `, ` SHELL `, `↑ 2`), empty when none. */
	badges?: string;
	/** Wall clock for background working markers; defaults to `Date.now()`. */
	now?: number;
}

type StatusSlot = "badges" | "statusFull" | "statusSpinner" | "dots" | "model" | "context";

interface MeasuredSegment {
	readonly text: string;
	readonly width: number;
}

const RUNNING_PLANS: readonly (readonly StatusSlot[])[] = [
	["badges", "statusFull", "dots", "model", "context"],
	["statusFull", "dots", "model", "context"],
	["badges", "statusFull", "dots", "context"],
	["statusFull", "dots", "context"],
	["badges", "statusFull", "context"],
	["statusFull", "context"],
	["badges", "statusFull"],
	["statusFull"],
	["badges", "statusSpinner", "dots", "context"],
	["statusSpinner", "dots", "context"],
	["badges", "statusSpinner", "context"],
	["statusSpinner", "context"],
	["badges", "statusSpinner", "dots"],
	["statusSpinner", "dots"],
	["badges", "statusSpinner"],
	["statusSpinner"],
];

const IDLE_PLANS: readonly (readonly StatusSlot[])[] = [
	["badges", "dots", "model", "context"],
	["badges", "dots", "context"],
	["badges", "context"],
	["badges", "dots"],
	["badges"],
	["dots", "context"],
	["context"],
	["dots"],
	["model"],
];

/**
 * Pick the richest status combination that fits within `maxWidth` cells,
 * returning an empty string when nothing fits.
 *
 * While a turn runs, the active status outranks every other segment (full
 * message first, then spinner). Background dots try to drop `[+N]` to share
 * space with context before yielding, and context outranks dots when they
 * cannot both fit.
 */
export function resolveCompactStatus(maxWidth: number, input: CompactStatusInput): string {
	if (maxWidth <= 0) return "";

	const fixed: Record<Exclude<StatusSlot, "dots">, MeasuredSegment | undefined> = {
		badges: measureSegment(input.badges),
		statusFull: measureSegment(input.statusFull),
		statusSpinner: measureSegment(input.statusSpinner),
		model: measureSegment(input.model),
		context: measureSegment(input.context),
	};
	const markers = input.statusMarkers ?? [];
	const plans = fixed.statusFull || fixed.statusSpinner ? RUNNING_PLANS : IDLE_PLANS;

	for (const plan of plans) {
		const candidate = formatPlan(plan, maxWidth, fixed, markers, input.now);
		if (candidate !== undefined) return candidate;
	}
	return "";
}

/**
 * Paint 1 compact composer row of exact width `visibleWidth(prefix) + innerWidth`,
 * placing the resolved status in the trailing empty cells when at least
 * {@link COMPACT_STATUS_MIN_GAP} cells remain after the rightmost text or caret.
 */
export function composeCompactRow(
	prefix: string,
	rawBodyLine: string,
	innerWidth: number,
	paintBody: (text: string) => string,
	resolveStatus: (maxWidth: number) => string,
): string {
	// Editor right-padding is plain spaces; an end-of-line caret ends with an
	// SGR reset, so trimming trailing spaces stops right after the caret.
	const leftRaw = rawBodyLine.replace(/ +$/, "");
	const leftWidth = visibleWidth(leftRaw);
	const rightBudget = innerWidth - leftWidth - COMPACT_STATUS_MIN_GAP;

	if (rightBudget > 0) {
		const right = resolveStatus(rightBudget);
		const rightWidth = visibleWidth(right);
		if (rightWidth > 0 && rightWidth <= rightBudget) {
			const gap = innerWidth - leftWidth - rightWidth;
			return `${prefix}${paintBody(leftRaw)}${" ".repeat(gap)}${right}`;
		}
	}
	return `${prefix}${paintBody(rawBodyLine)}`;
}

/**
 * Short toast label naming the focused tab after switching tabs in compact mode,
 * where the tab bar and card title are hidden (e.g. `2/4 · Agent-02`).
 */
export function formatCompactTabSwitchToast(
	tabs: readonly { readonly id: string; readonly title: string }[],
	activeTab: { readonly id: string; readonly title: string },
	hiddenCount = 0,
): string {
	const index = tabs.findIndex((tab) => tab.id === activeTab.id);
	const suffix = hiddenCount > 0 ? ` (+${hiddenCount} hidden)` : "";
	if (tabs.length <= 1 || index < 0) return `${activeTab.title}${suffix}`;
	return `${index + 1}/${tabs.length} · ${activeTab.title}${suffix}`;
}

/** Format a compact tab-switch toast against the inline tab strip when tabs are hidden. */
export function formatCompactInlineTabSwitchToast(
	allTabs: readonly { readonly id: string; readonly title: string }[],
	inlineIds: ReadonlySet<string>,
	activeTab: { readonly id: string; readonly title: string },
): string {
	const inlineTabs = allTabs.filter((tab) => inlineIds.has(tab.id));
	const toastTabs = inlineTabs.length > 0 ? inlineTabs : allTabs;
	return formatCompactTabSwitchToast(toastTabs, activeTab, Math.max(0, allTabs.length - toastTabs.length));
}

function formatPlan(
	plan: readonly StatusSlot[],
	maxWidth: number,
	fixed: Record<Exclude<StatusSlot, "dots">, MeasuredSegment | undefined>,
	markers: readonly ZenStatusMarker[],
	now: number | undefined,
): string | undefined {
	let fixedWidth = 0;
	let fixedCount = 0;
	let includeDots = false;

	for (const slot of plan) {
		if (slot === "dots") {
			if (markers.length > 0) includeDots = true;
			continue;
		}
		const segment = fixed[slot];
		if (!segment) {
			// A running plan cannot drop its primary active-turn slot and emit idle items instead.
			if (slot === "statusFull" || slot === "statusSpinner") return undefined;
			continue;
		}
		fixedWidth += segment.width;
		fixedCount += 1;
	}

	if (fixedCount === 0 && !includeDots) return undefined;

	let dotsText = "";
	let totalWidth = fixedWidth + Math.max(0, fixedCount - 1) * SEGMENT_GAP_WIDTH;
	if (includeDots) {
		const dotsBudget = maxWidth - fixedWidth - fixedCount * SEGMENT_GAP_WIDTH;
		const resolved = zenStatusDots(markers, dotsBudget, now);
		if (!resolved) return undefined;
		dotsText = resolved.painted;
		totalWidth = fixedWidth + resolved.width + fixedCount * SEGMENT_GAP_WIDTH;
	}

	if (totalWidth > maxWidth) return undefined;

	const parts: string[] = [];
	for (const slot of plan) {
		if (slot === "dots") {
			if (dotsText) parts.push(dotsText);
		} else {
			const segment = fixed[slot];
			if (segment) parts.push(segment.text);
		}
	}
	return parts.length > 0 ? parts.join(SEGMENT_GAP) : undefined;
}

function measureSegment(value: string | undefined): MeasuredSegment | undefined {
	if (value === undefined) return undefined;
	const width = visibleWidth(value);
	return width > 0 ? { text: value, width } : undefined;
}
