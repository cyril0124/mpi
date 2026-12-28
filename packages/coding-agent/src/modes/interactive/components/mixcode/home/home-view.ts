/**
 * MixCode Agents overview: masthead, rounded Agents frame, 5-state grouped
 * roster, segmented status/usage meters, conversation preview, and
 * `+ New session` / `[ Resume ]` actions.
 *
 * The mode owns the data; this component owns layout and mouse hit-testing.
 * Rendered lines are exactly `width` columns wide so the surface can replace the
 * transcript inside the scroll view without shifting the layout.
 */
import {
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	HOME_BOARD_GROUPS,
	type HomeBoardGroup,
	homeBoardGroup,
	visibleRosterIndices,
} from "../../../../../core/mixcode/home/home-state.ts";
import { isWorkingStatus } from "../../../../../core/mixcode/multi-tab/types.ts";
import { getGlobalTheme, theme } from "../../../theme/theme.ts";
import { PointerHover } from "../hover/pointer-hover.ts";
import { keyGlyphText } from "../key-hints.ts";
import { compactWorkdir, padLine, windowStart } from "../layout-text.ts";
import { tabColorPaint } from "../multi-tab/tab-bar.ts";
import {
	TAB_KEEP_ALIVE_GLYPH,
	tabStatusGlyph,
	WORKING_INDICATOR_FRAMES,
	WORKING_INDICATOR_INTERVAL_MS,
} from "../multi-tab/tab-glyphs.ts";
import { paintBackground } from "../panel.ts";
import {
	cachedPreviewBlock,
	formatContextUsage,
	formatElapsed,
	formatRelativeAge,
	formatToolCallPreview,
	HOME_BOARD_GROUP_META,
	type HomeCard,
	type HomeChatMessage,
	type HomePreviewBlock,
	joinColumns,
	lineEnds,
	normalizePreviewLines,
	previewRows,
	renderSegmentedMeter,
	type SegmentedMeterSegment,
	singleLinePreview,
	wrapPreviewTail,
} from "./home-model.ts";

/** A roster card plus the transcript text its previews read. */
export interface HomeAgentEntry {
	card: HomeCard;
	messages: readonly HomeChatMessage[];
}

/** Everything the page renders for one frame. */
export interface HomeViewModel {
	version: string;
	workdir: string;
	workingCount: number;
	/** Tabs parked on an extension dialog; the board header says how many wait on the user. */
	waitingCount: number;
	agents: readonly HomeAgentEntry[];
	selectedIndex: number;
	nonIdleOnly: boolean;
	/** True while a dialog owns the screen, so the buttons drop their capture. */
	overlayOpen: boolean;
}

/** Action a button on the Agents board fires. */
export type HomeAction = "home" | "new-session" | "resume" | "toggle-keep-alive";

interface ActionRegion {
	action: HomeAction;
	label: string;
	/** Zero-based column of the label start within the rendered line. */
	x: number;
	/** Zero-based row index within this component's rendered lines. */
	y: number;
}

interface RosterRowRegion {
	id: string;
	agentIndex: number;
	x: number;
	y: number;
	width: number;
}

type BoardRow = { kind: "group"; group: HomeBoardGroup; count: number } | { kind: "item"; agentIndex: number };

/** Action button labels; the compact form is used when the full one does not fit. */
const NEW_SESSION_LABEL = " + New session ";
const NEW_SESSION_COMPACT_LABEL = " + New ";
const PREVIEW_HEIGHT_PERCENT = 28;
const MIN_PREVIEW_ROWS = 4;
const DEFAULT_PREVIEW_ROWS = 6;
/** Page insets: subtle outer margin on roomy terminals, minimal on narrow ones. */
const WIDE_INSET_WIDTH = 80;
const WIDE_INSET = 2;
const NARROW_INSET_WIDTH = 20;
const NARROW_INSET = 1;
/** Above this row budget the masthead keeps one top breathing row. */
const ROOMY_MASTHEAD_ROWS = 18;
/** Minimum box dimensions for wrapping the workspace in a rounded frame. */
const FRAME_MIN_WIDTH = 20;
const FRAME_MIN_ROWS = 6;
/** Below this row budget the table keeps only the selected row or the buttons. */
const TINY_TABLE_ROWS = 4;
/** Below this row budget the heading cannot spend a second row on the buttons. */
const TWO_ROW_HEADING_BUDGET = 5;
/** Side-by-side list/detail threshold matching a 96-column board layout. */
const SPLIT_MIN_WIDTH = 96;
const SPLIT_MIN_ROWS = 12;
/** Share of the framed interior the roster keeps when split. */
const SPLIT_LIST_SHARE = 0.42;
const SPLIT_MIN_LIST_WIDTH = 30;
const SPLIT_MAX_LIST_WIDTH = 50;
const SPLIT_MIN_DETAIL_WIDTH = 36;
/** Detail rows the peek pane shows when rendered without an explicit row budget. */
const MIN_DETAIL_ROWS = 14;
/** Columns reserved on a roster row for the status chip and its surrounding gap. */
const ROW_CHIP_RESERVE = 14;
const ROW_TITLE_RESERVE = 6;
/** Gap between the hint phrases, and the number of hints never trimmed away. */
const HINT_GAP = "  ";
const KEPT_HINTS = 2;
/** Rows the `older`/`newer` markers take when the roster is windowed. */
const ROSTER_MARKER_ROWS = 2;

/** Where the action buttons go when they cannot share a row with the heading. */
type HeadingLayout = "heading-first" | "actions-first";

/**
 * The `[ ← Home ]`, `+ New session`, and `[ Resume ]` buttons. Capture state is
 * per rendered viewport: a resize or an overlay opening resets it, so a stale
 * press can never fire against a button that moved.
 */
export class HomeActions {
	pending = false;
	private mastheadRegions: ActionRegion[] = [];
	private headingRegions: ActionRegion[] = [];
	private detailRegion?: ActionRegion & { tabId: string };
	private pressedTabId?: string;
	private hovered?: HomeAction;
	private pressed?: HomeAction;
	private viewport = "";

	/**
	 * Called once per frame before rendering; clears capture when the shape or the
	 * overlay state changed, so a press cannot survive a resize or a dialog.
	 */
	beginFrame(width: number, height: number | undefined, overlayOpen: boolean): void {
		const viewport = `${width}:${height}:${overlayOpen}`;
		if (this.viewport !== viewport) this.reset();
		this.viewport = viewport;
		this.detailRegion = undefined;
	}

	reset(): void {
		this.mastheadRegions = [];
		this.headingRegions = [];
		this.detailRegion = undefined;
		this.pressedTabId = undefined;
		this.hovered = undefined;
		this.pressed = undefined;
	}

	clearHeading(): void {
		this.headingRegions = [];
		if (this.hovered === "new-session" || this.hovered === "resume") this.hovered = undefined;
		if (this.pressed === "new-session" || this.pressed === "resume") this.pressed = undefined;
	}

	/** Render the clickable `[ ← Home ]` button beside the `AGENTS` badge on the masthead row. */
	renderHomeButton(label: string, origin: { x: number; y: number }): string {
		const regions: ActionRegion[] = [{ action: "home", label, x: origin.x, y: origin.y }];
		const previous = this.mastheadRegions[0];
		if (!previous || previous.x !== origin.x || previous.y !== origin.y || previous.label !== label) {
			if (this.hovered === "home") this.hovered = undefined;
			if (this.pressed === "home") this.pressed = undefined;
		}
		this.mastheadRegions = regions;
		return this.paint(regions[0]!);
	}

	clearMasthead(): void {
		this.mastheadRegions = [];
		if (this.hovered === "home") this.hovered = undefined;
		if (this.pressed === "home") this.pressed = undefined;
	}

	/**
	 * Render the heading with the action buttons. `origin` is where this
	 * component's first cell starts inside the rendered surface, so the recorded
	 * hit regions line up with the drawn row.
	 */
	renderHeading(
		heading: string,
		width: number,
		origin: { x: number; y: number },
		maxRows: number,
		layout: HeadingLayout,
	): string[] {
		const buttons: Array<{ action: HomeAction; label: string }> = [
			{
				action: "new-session",
				label: width >= visibleWidth(NEW_SESSION_LABEL) ? NEW_SESSION_LABEL : NEW_SESSION_COMPACT_LABEL,
			},
			{ action: "resume", label: "[ Resume ]" },
		];
		if (width < visibleWidth(buttons[0]!.label)) {
			this.clearHeading();
			return heading ? [heading] : [];
		}
		if (width < visibleWidth(buttons[0]!.label) + 1 + visibleWidth(buttons[1]!.label)) buttons.pop();
		const buttonWidth = buttons.reduce((total, button) => total + visibleWidth(button.label), 0) + buttons.length - 1;
		const inline = Boolean(heading) && visibleWidth(heading) + 2 + buttonWidth <= width;
		if (!inline && heading && maxRows < 2 && layout === "heading-first") {
			this.clearHeading();
			return [heading];
		}
		const separateHeading = !inline && Boolean(heading) && maxRows >= 2;
		const startX = inline ? width - buttonWidth : 0;
		const row = separateHeading ? 1 : 0;
		let column = startX;
		const regions = buttons.map((button) => {
			const region = { ...button, x: origin.x + column, y: origin.y + row };
			column += visibleWidth(button.label) + 1;
			return region;
		});
		if (
			this.headingRegions.length !== regions.length ||
			regions.some((region, index) => {
				const previous = this.headingRegions[index];
				return previous?.x !== region.x || previous.y !== region.y || previous.label !== region.label;
			})
		) {
			this.clearHeading();
		}
		this.headingRegions = regions;
		const bar = regions.map((region) => this.paint(region)).join(" ");
		if (inline) return [heading + " ".repeat(startX - visibleWidth(heading)) + bar];
		return separateHeading ? [heading, bar] : [bar];
	}

	renderDetailRule(
		card: HomeCard,
		width: number,
		origin: { x: number; y: number },
		rule: (columns: number) => string,
	): string {
		const label = `[ Keep alive: ${card.keepAlive ? "on" : "off"} ]`;
		const remaining = width - visibleWidth(label) - 1;
		if (card.placeholder || remaining < ROW_TITLE_RESERVE) return rule(width);
		this.detailRegion = {
			action: "toggle-keep-alive",
			tabId: card.id,
			label,
			x: origin.x + remaining + 1,
			y: origin.y,
		};
		return `${rule(remaining)} ${this.paint(this.detailRegion)}`;
	}

	/** Hit-test one mouse event. Only press/release/hover transitions are reported. */
	handleMouse(mouse: TuiMouseEvent): { consume: boolean; changed: boolean; action?: HomeAction; tabId?: string } {
		const allRegions = [...this.mastheadRegions, ...this.headingRegions];
		if (this.detailRegion) allRegions.push(this.detailRegion);
		const region = allRegions.find(
			(candidate) =>
				mouse.y === candidate.y && mouse.x >= candidate.x && mouse.x < candidate.x + visibleWidth(candidate.label),
		);
		const previousHover = this.hovered;
		const previousPress = this.pressed;
		const target = region?.action;
		let action: HomeAction | undefined;
		const primary = mouse.button === "left";
		const passive = mouse.type === "move" && mouse.button === "none";
		const isRelease = mouse.type === "release";
		const isPress = mouse.type === "press";
		if (primary || passive) {
			this.hovered = target;
			if (isRelease) {
				const sameTab = target !== "toggle-keep-alive" || this.detailRegion?.tabId === this.pressedTabId;
				if (primary && target && target === this.pressed && sameTab && !this.pending) action = target;
				this.pressed = undefined;
			} else if (mouse.type === "move" || mouse.type === "drag") {
				// Leaving a pressed target cancels, even if the pointer later returns.
				if (target !== this.pressed || passive) this.pressed = undefined;
			} else if (isPress && !this.pending) {
				this.pressed = target;
				this.pressedTabId = target === "toggle-keep-alive" ? this.detailRegion?.tabId : undefined;
			}
		} else {
			this.pressed = undefined;
		}
		return {
			consume: Boolean(previousPress || (target && (primary || passive))),
			changed: previousHover !== this.hovered || previousPress !== this.pressed,
			action,
			tabId: this.pressedTabId,
		};
	}

	private paint(region: ActionRegion): string {
		const label = region.label;
		if (this.pending) return theme.fg("dim", label);
		const hovered = this.hovered === region.action;
		const pressed = this.pressed === region.action;
		const labelled = theme.bold(label);
		const accent = theme.fg("accent", labelled);
		if (region.action === "new-session") {
			if (pressed) return theme.bg("selectedBg", accent);
			// Inverse video paints over the accent; underline marks hover without it.
			return hovered ? `\x1b[7m\x1b[4m${accent}\x1b[24m\x1b[27m` : accent;
		}
		if (pressed) return `\x1b[7m${accent}\x1b[27m`;
		if (hovered) return theme.bg("selectedBg", accent);
		const inner = label.startsWith("[") && label.endsWith("]") ? label.slice(1, -1) : label;
		return `${theme.fg("borderMuted", "[")}${theme.fg("text", inner)}${theme.fg("borderMuted", "]")}`;
	}
}

/**
 * Agents board component. `getHeight` supplies the row budget the surrounding
 * scroll view currently offers, so the page fills the viewport exactly instead
 * of scrolling.
 */
export class HomeView implements Component {
	private lines: string[] = [];
	private readonly actions = new HomeActions();
	private readonly rosterHover = new PointerHover();
	private rosterRegions: RosterRowRegion[] = [];
	private pressedRosterId: string | undefined;
	private viewportWidth = 0;
	private viewportHeight: number | undefined;
	private viewportOverlayOpen = false;
	private readonly getModel: () => HomeViewModel;
	private readonly getHeight: () => number | undefined;
	private readonly onAction: (action: HomeAction) => void;
	private readonly onSelectAgent?: (agentIndex: number) => void;
	private readonly onAttachAgent?: (agentIndex: number) => void;
	private readonly onWheel?: (delta: number) => boolean;

	constructor(options: {
		getModel: () => HomeViewModel;
		getHeight: () => number | undefined;
		onAction: (action: HomeAction) => void;
		onSelectAgent?: (agentIndex: number) => void;
		onAttachAgent?: (agentIndex: number) => void;
		onWheel?: (delta: number) => boolean;
	}) {
		this.getModel = options.getModel;
		this.getHeight = options.getHeight;
		this.onAction = options.onAction;
		this.onSelectAgent = options.onSelectAgent;
		this.onAttachAgent = options.onAttachAgent;
		this.onWheel = options.onWheel;
	}

	/** Drop hover/press capture; used when Home is hidden. */
	resetCapture(): void {
		this.actions.reset();
		this.rosterHover.reset();
		this.rosterRegions = [];
		this.pressedRosterId = undefined;
	}

	/**
	 * Mark the heading buttons busy while their command runs: the labels dim and
	 * presses are ignored, so a double click cannot start two sessions.
	 */
	setActionPending(pending: boolean): void {
		this.actions.pending = pending;
	}

	invalidate(): void {
		this.lines = [];
		this.rosterHover.reset();
	}

	render(width: number): string[] {
		if (width <= 0) {
			this.resetCapture();
			this.lines = [];
			return [];
		}
		const model = this.getModel();
		const height = this.getHeight();
		if (
			this.viewportWidth !== width ||
			this.viewportHeight !== height ||
			this.viewportOverlayOpen !== model.overlayOpen
		) {
			this.pressedRosterId = undefined;
			this.rosterHover.clear();
			this.viewportWidth = width;
			this.viewportHeight = height;
			this.viewportOverlayOpen = model.overlayOpen;
		}
		const rosterRegions: RosterRowRegion[] = [];
		const rendered = renderHome(model, width, height, this.actions, rosterRegions);
		if (model.overlayOpen) {
			this.rosterRegions = [];
			this.rosterHover.layout([]);
		} else {
			this.rosterRegions = rosterRegions;
			this.rosterHover.layout(
				rosterRegions.map((region) => ({ id: region.id, x: region.x, y: region.y, width: region.width })),
			);
		}
		this.lines = this.rosterHover.paint(rendered, width);
		return this.lines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const passive = event.type === "move" && event.button === "none";
		if (passive) {
			const route = this.actions.handleMouse(event);
			const hoverChanged = this.rosterHover.move(event.x, event.y);
			const rosterHit = this.findRosterRow(event.x, event.y);
			if (route.consume || route.changed || hoverChanged || rosterHit) {
				return { handled: true, render: route.changed || hoverChanged };
			}
			return undefined;
		}

		const hoverCleared = this.rosterHover.clear();
		if (event.type === "wheel" && event.wheelDelta) {
			this.pressedRosterId = undefined;
			const route = this.actions.handleMouse(event);
			const moved = this.onWheel?.(event.wheelDelta < 0 ? -1 : 1) === true;
			return { handled: true, render: moved || hoverCleared || route.changed };
		}

		const route = this.actions.handleMouse(event);
		if (route.action) {
			this.pressedRosterId = undefined;
			if (route.action === "toggle-keep-alive") {
				// The selection can change before the next frame updates the hit regions.
				const model = this.getModel();
				if (model.overlayOpen || model.agents[model.selectedIndex]?.card.id !== route.tabId) {
					return { handled: true, render: true };
				}
			}
			this.onAction(route.action);
			return { handled: true, render: true };
		}
		// `render` is only honoured on a result the dispatcher keeps, so a hover
		// change has to count as handled or the highlight never repaints.
		if (route.consume) {
			this.pressedRosterId = undefined;
			return { handled: true, render: route.changed || hoverCleared };
		}

		const hit = this.findRosterRow(event.x, event.y);
		if (event.type === "press" && event.button === "left") {
			if (hit && !this.actions.pending) {
				this.pressedRosterId = hit.id;
				return { handled: true, render: route.changed || hoverCleared };
			}
			this.pressedRosterId = undefined;
			return route.changed || hoverCleared ? { handled: true, render: true } : undefined;
		}
		if (event.type === "drag") {
			if (this.pressedRosterId !== undefined) {
				this.pressedRosterId = undefined;
				return { handled: true, render: route.changed || hoverCleared };
			}
			return route.changed || hoverCleared ? { handled: true, render: true } : undefined;
		}
		if (event.type === "release") {
			if (this.pressedRosterId !== undefined) {
				return { handled: true, render: route.changed || hoverCleared };
			}
			return route.changed || hoverCleared ? { handled: true, render: true } : undefined;
		}
		if (event.type === "click" && event.button === "left") {
			const pressedId = this.pressedRosterId;
			this.pressedRosterId = undefined;
			if (hit && !this.actions.pending && (pressedId === undefined || pressedId === hit.id)) {
				const alreadySelected = this.getModel().selectedIndex === hit.agentIndex;
				if (alreadySelected || (event.clickCount ?? 1) >= 2) {
					this.onAttachAgent?.(hit.agentIndex);
				} else {
					this.onSelectAgent?.(hit.agentIndex);
				}
				return { handled: true, render: true };
			}
			return route.changed || hoverCleared ? { handled: true, render: true } : undefined;
		}
		this.pressedRosterId = undefined;
		return route.changed || hoverCleared ? { handled: true, render: true } : undefined;
	}

	private findRosterRow(x: number, y: number): RosterRowRegion | undefined {
		return this.rosterRegions.find((region) => y === region.y && x >= region.x && x < region.x + region.width);
	}
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

/** Masthead above the rounded Agents frame, padded strictly to `width`. */
function renderHome(
	view: HomeViewModel,
	width: number,
	height: number | undefined,
	actions: HomeActions,
	rosterRegions: RosterRowRegion[],
): string[] {
	const inset = width >= WIDE_INSET_WIDTH ? WIDE_INSET : width >= NARROW_INSET_WIDTH ? NARROW_INSET : 0;
	const bodyWidth = Math.max(0, width - inset * 2);
	actions.beginFrame(width, height, view.overlayOpen);

	const roomy = height === undefined || height >= ROOMY_MASTHEAD_ROWS;
	const mastheadRow = roomy ? 1 : 0;
	const returnKey = keyGlyphText("app.home.returnHome") || "\u2190";
	const backLabel = `[ ${returnKey} Home ]`;
	const agentsBadge = theme.bg("selectedBg", theme.fg("accent", theme.bold(` AGENTS (${view.agents.length}) `)));
	const backAndGapWidth = visibleWidth(backLabel) + 2;
	let mastheadLeft = agentsBadge;
	if (backAndGapWidth + visibleWidth(agentsBadge) <= bodyWidth) {
		const backButton = actions.renderHomeButton(backLabel, { x: inset, y: mastheadRow });
		mastheadLeft = `${backButton}  ${agentsBadge}`;
	} else {
		actions.clearMasthead();
	}
	const brandVersion = theme.fg("dim", `MixCode v${view.version}`);
	const mastheadRight =
		visibleWidth(mastheadLeft) + 2 + visibleWidth(brandVersion) <= bodyWidth
			? brandVersion
			: theme.fg("dim", `v${view.version}`);

	const header = [...(roomy ? [""] : []), lineEnds(mastheadLeft, mastheadRight, bodyWidth)];
	// Keep at least four rows for the board on cramped terminals.
	const headerBudget = height === undefined ? header.length : Math.max(0, height - 4);
	if (headerBudget <= mastheadRow) actions.clearMasthead();
	const top = header.slice(0, headerBudget);
	const remainingRows = height === undefined ? undefined : Math.max(0, height - top.length);

	const useFrame = bodyWidth >= FRAME_MIN_WIDTH && (remainingRows === undefined || remainingRows >= FRAME_MIN_ROWS);

	const boardLines = useFrame
		? renderFramedBoard(
				view,
				width,
				bodyWidth,
				remainingRows,
				actions,
				{ x: inset + 2, y: top.length + 1 },
				rosterRegions,
			)
		: renderAgentViewTable(
				view,
				width,
				bodyWidth,
				remainingRows,
				actions,
				{ x: inset, y: top.length },
				rosterRegions,
			);

	return [...top, ...boardLines].map((line) => padLine(`${" ".repeat(inset)}${padLine(line, bodyWidth)}`, width));
}

/** Rounded `Agents` surface frame with a right-aligned status pill in the top border. */
function renderFramedBoard(
	view: HomeViewModel,
	terminalWidth: number,
	frameWidth: number,
	frameRows: number | undefined,
	actions: HomeActions,
	contentOrigin: { x: number; y: number },
	rosterRegions: RosterRowRegion[],
): string[] {
	const innerWidth = Math.max(1, frameWidth - 4);
	const innerBudget = frameRows === undefined ? undefined : Math.max(0, frameRows - 2);
	const innerLines = renderAgentViewTable(
		view,
		terminalWidth,
		innerWidth,
		innerBudget,
		actions,
		contentOrigin,
		rosterRegions,
	);

	const border = (text: string) => theme.fg("borderMuted", text);
	const topBorder = renderTopBoardBorder(view, frameWidth);
	const bottomBorder = border(`\u2570${"\u2500".repeat(Math.max(0, frameWidth - 2))}\u256f`);
	const framedBody = innerLines.map(
		(line) => `${border("\u2502")} ${padLine(truncateToWidth(line, innerWidth, ""), innerWidth)} ${border("\u2502")}`,
	);
	return [topBorder, ...framedBody, bottomBorder];
}

/** `╭─ Agents ─────── <status pill or workdir> ─╮`, strictly `frameWidth` columns wide. */
function renderTopBoardBorder(view: HomeViewModel, frameWidth: number): string {
	const border = (text: string) => theme.fg("borderMuted", text);
	const innerSpan = Math.max(0, frameWidth - 2);
	const titlePlain = " Agents ";
	const titleStyled = ` ${theme.bold("Agents")} `;

	const pillParts: string[] = [];
	if (view.workingCount > 0) pillParts.push(theme.fg("accent", `${view.workingCount} working`));
	if (view.waitingCount > 0) pillParts.push(theme.fg("warning", `${view.waitingCount} input`));
	if (view.nonIdleOnly) pillParts.push(theme.fg("toolTitle", "non-idle"));
	const statusPill =
		pillParts.length > 0
			? pillParts.join(theme.fg("dim", " \u00b7 "))
			: theme.fg("dim", compactWorkdir(singleLinePreview(view.workdir), Math.max(8, Math.floor(innerSpan / 2))));

	const leftChunk = `${border("\u2500")}${titleStyled}`;
	const leftWidth = 1 + visibleWidth(titlePlain);
	const pillChunk = statusPill ? ` ${statusPill} ${border("\u2500")}` : "";
	const pillWidth = statusPill ? visibleWidth(statusPill) + 3 : 0;

	if (statusPill && leftWidth + pillWidth + 1 <= innerSpan) {
		const fill = border("\u2500".repeat(innerSpan - leftWidth - pillWidth));
		return `${border("\u256d")}${leftChunk}${fill}${pillChunk}${border("\u256e")}`;
	}
	if (leftWidth <= innerSpan) {
		const fill = border("\u2500".repeat(innerSpan - leftWidth));
		return `${border("\u256d")}${leftChunk}${fill}${border("\u256e")}`;
	}
	return `${border("\u256d")}${border("\u2500".repeat(innerSpan))}${border("\u256e")}`;
}

/** Heading, grouped roster, peek pane, and bottom hint bar inside the board surface. */
function renderAgentViewTable(
	view: HomeViewModel,
	terminalWidth: number,
	width: number,
	maxRows: number | undefined,
	actions: HomeActions,
	origin: { x: number; y: number },
	rosterRegions: RosterRowRegion[],
): string[] {
	const budget = maxRows === undefined ? undefined : Math.max(0, Math.floor(maxRows));
	const visible = visibleIndices(view);
	const heading = `${theme.bold("Agents")} ${theme.fg("dim", String(visible.length))}${
		view.nonIdleOnly ? `  ${theme.bg("selectedBg", " non-idle ")}` : ""
	}`;
	const returnKey = keyGlyphText("app.home.returnHome") || "\u2190";
	const hints = [
		`${returnKey}: Home`,
		"\u2191/\u2193: select",
		"\u2192/Enter: attach",
		"Tab: cycle tabs",
		view.nonIdleOnly ? "Ctrl+F: all" : "Ctrl+F: non-idle",
	];
	const showFooterRule = budget === undefined || budget >= 5;
	const footerRows = budget === 0 ? 0 : showFooterRule ? 2 : 1;

	/** Clip recorded roster regions to rows that survive the vertical budget. */
	const clipRegions = (maxContentRows: number): void => {
		const maxY = origin.y + maxContentRows;
		let write = 0;
		for (let read = 0; read < rosterRegions.length; read++) {
			const region = rosterRegions[read]!;
			if (region.y < maxY) rosterRegions[write++] = region;
		}
		rosterRegions.length = write;
	};

	/** Pad to the row budget and place the footer rule + hints on the last rows. */
	const finish = (lines: string[]): string[] => {
		if (budget === 0) {
			rosterRegions.length = 0;
			return [];
		}
		const contentCap = budget === undefined ? lines.length : Math.max(0, budget - footerRows);
		if (budget !== undefined) clipRegions(contentCap);
		const content = budget === undefined ? [...lines] : lines.slice(0, contentCap);
		if (budget !== undefined) {
			while (content.length < contentCap) content.push("");
		}
		if (showFooterRule) content.push(theme.fg("borderMuted", "\u2500".repeat(width)));
		content.push(theme.fg("dim", hintText(hints, width)));
		return content;
	};

	if (budget !== undefined && budget < TINY_TABLE_ROWS) {
		return renderTinyTable(view, width, budget, visible, actions, origin, finish, rosterRegions, clipRegions);
	}

	const canSplitWidth = terminalWidth >= SPLIT_MIN_WIDTH && width >= SPLIT_MIN_LIST_WIDTH + 3 + SPLIT_MIN_DETAIL_WIDTH;
	const split = visible.length > 0 && canSplitWidth && (budget === undefined || budget >= SPLIT_MIN_ROWS);
	const listWidth = split ? computeSplitListWidth(width) : width;

	const headings = actions.renderHeading(
		heading,
		listWidth,
		origin,
		budget === undefined || budget >= TWO_ROW_HEADING_BUDGET ? 2 : 1,
		visible.length === 0 ? "actions-first" : "heading-first",
	);
	if (visible.length === 0) {
		return finish([
			...headings,
			theme.fg("borderMuted", "\u2500".repeat(width)),
			theme.fg("dim", view.agents.length === 0 ? "No agent sessions." : "No non-idle agents."),
		]);
	}

	const selectedIndex = visible.includes(view.selectedIndex) ? view.selectedIndex : visible[0]!;
	const selected = view.agents[selectedIndex]!;
	const contentBudget = budget === undefined ? undefined : Math.max(0, budget - footerRows);
	const bodyRows = contentBudget === undefined ? undefined : Math.max(0, contentBudget - headings.length - 1);

	if (split) {
		return finish(
			renderSplitTable(
				view,
				visible,
				selected,
				selectedIndex,
				width,
				listWidth,
				actions,
				headings,
				bodyRows,
				origin,
				rosterRegions,
			),
		);
	}
	return finish(
		renderStackedTable(
			view,
			width,
			visible,
			selected,
			selectedIndex,
			actions,
			headings,
			bodyRows,
			contentBudget,
			origin,
			rosterRegions,
		),
	);
}

function computeSplitListWidth(width: number): number {
	const maxList = Math.min(SPLIT_MAX_LIST_WIDTH, width - 3 - SPLIT_MIN_DETAIL_WIDTH);
	const preferred = Math.floor((width - 3) * SPLIT_LIST_SHARE);
	return Math.max(SPLIT_MIN_LIST_WIDTH, Math.min(preferred, maxList));
}

/** Tiny budget: the action buttons alone, or the selected row, then the hint row. */
function renderTinyTable(
	view: HomeViewModel,
	width: number,
	budget: number,
	visible: number[],
	actions: HomeActions,
	origin: { x: number; y: number },
	finish: (lines: string[]) => string[],
	rosterRegions: RosterRowRegion[],
	clipRegions: (maxContentRows: number) => void,
): string[] {
	if (budget === 0) {
		actions.clearHeading();
		rosterRegions.length = 0;
		return [];
	}
	if (visible.length > 0) actions.clearHeading();
	const selectedIndex = visible.includes(view.selectedIndex) ? view.selectedIndex : (visible[0] ?? 0);
	const rows =
		visible.length === 0
			? actions.renderHeading("", width, origin, 1, "actions-first")
			: renderGroupedRoster(view, width, Math.max(1, budget - 1), visible, selectedIndex, Date.now(), {
					origin,
					regions: rosterRegions,
				});
	if (budget === 1) {
		clipRegions(1);
		return rows.slice(0, 1);
	}
	return finish(rows);
}

/** Wide layout: grouped roster on the left, Board meter + peek details + conversation on the right. */
function renderSplitTable(
	view: HomeViewModel,
	visible: number[],
	selected: HomeAgentEntry,
	selectedIndex: number,
	width: number,
	listWidth: number,
	actions: HomeActions,
	headings: string[],
	bodyRows: number | undefined,
	origin: { x: number; y: number },
	rosterRegions: RosterRowRegion[],
): string[] {
	const now = Date.now();
	const previewWidth = width - listWidth - 3;
	const roster = renderGroupedRoster(view, listWidth, bodyRows, visible, selectedIndex, now, {
		origin: { x: origin.x, y: origin.y + headings.length + 1 },
		regions: rosterRegions,
	});
	const left = [...headings, theme.fg("borderMuted", "\u2500".repeat(listWidth)), ...roster];
	const totalRightRows =
		bodyRows === undefined
			? Math.max(left.length, MIN_DETAIL_ROWS + headings.length + 1)
			: bodyRows + headings.length + 1;
	const right = renderPeekPane(view, selected, previewWidth, totalRightRows, now, actions, {
		x: origin.x + listWidth + 3,
		y: origin.y,
	});
	while (left.length < totalRightRows) left.push("");
	while (right.length < totalRightRows) right.push("");
	return joinColumns(left, right, listWidth, previewWidth, theme.fg("borderMuted", "\u2502"));
}

/** Single column: Board meter, grouped roster, then bounded selected-agent preview under a rule. */
function renderStackedTable(
	view: HomeViewModel,
	width: number,
	visible: number[],
	selected: HomeAgentEntry,
	selectedIndex: number,
	actions: HomeActions,
	headings: string[],
	bodyRows: number | undefined,
	contentBudget: number | undefined,
	origin: { x: number; y: number },
	rosterRegions: RosterRowRegion[],
): string[] {
	const now = Date.now();
	const showBoardMeter = view.agents.length > 0 && (bodyRows === undefined || bodyRows >= 6);
	const meterRows = showBoardMeter ? 2 : 0;
	const remainingForListAndPanel = bodyRows === undefined ? undefined : Math.max(0, bodyRows - meterRows);
	const rosterNeeded = buildBoardRows(view, visible).length;
	const reservedPanel = previewSlotRows(remainingForListAndPanel);
	const naturalFree =
		remainingForListAndPanel === undefined
			? DEFAULT_PREVIEW_ROWS
			: Math.max(0, remainingForListAndPanel - rosterNeeded);
	const panelRows =
		remainingForListAndPanel === undefined
			? DEFAULT_PREVIEW_ROWS
			: Math.max(reservedPanel, naturalFree >= MIN_PREVIEW_ROWS ? naturalFree : 0);
	const rosterRows =
		remainingForListAndPanel === undefined ? undefined : Math.max(0, remainingForListAndPanel - panelRows);
	const roster = renderGroupedRoster(view, width, rosterRows, visible, selectedIndex, now, {
		origin: { x: origin.x, y: origin.y + headings.length + 1 + meterRows },
		regions: rosterRegions,
	});

	const lines = [...headings, theme.fg("borderMuted", "\u2500".repeat(width))];
	if (showBoardMeter) {
		lines.push(renderBoardMeter(view, width), "");
	}
	lines.push(...roster);
	if (panelRows > 0) {
		const availablePanel = contentBudget === undefined ? panelRows : Math.max(0, contentBudget - lines.length);
		// Give the stacked preview one breathing row below the roster when vertical space allows.
		const gap = roster.length > 0 && availablePanel > MIN_PREVIEW_ROWS ? 1 : 0;
		if (gap) lines.push("");
		lines.push(
			...renderStackedPreviewPanel(selected, width, availablePanel - gap, now, actions, {
				x: origin.x,
				y: origin.y + lines.length,
			}),
		);
	}
	return lines;
}

/** Hints joined by two spaces, dropping from the middle until the row fits; `hints` is not modified. */
function hintText(hints: readonly string[], width: number): string {
	const kept = [...hints];
	while (kept.length > KEPT_HINTS) {
		const joined = kept.join(HINT_GAP);
		if (visibleWidth(joined) <= width) return joined;
		kept.splice(Math.max(KEPT_HINTS, kept.length - 2), 1);
	}
	return truncateToWidth(kept.join(HINT_GAP), width, "");
}

/** Roster indices to draw, grouped by live board state and honouring the non-idle filter. */
function visibleIndices(view: HomeViewModel): number[] {
	return visibleRosterIndices(
		view.nonIdleOnly,
		view.agents.map((agent) => agent.card),
	);
}

/** Flatten visible indices into group headers followed by compact item rows in a single pass. */
function buildBoardRows(view: HomeViewModel, visible: readonly number[]): BoardRow[] {
	const groups = new Map<HomeBoardGroup, number[]>();
	for (const index of visible) {
		const group = homeBoardGroup(view.agents[index]!.card);
		const bucket = groups.get(group);
		if (bucket) bucket.push(index);
		else groups.set(group, [index]);
	}
	const rows: BoardRow[] = [];
	for (const group of HOME_BOARD_GROUPS) {
		const indices = groups.get(group);
		if (!indices || indices.length === 0) continue;
		rows.push({ kind: "group", group, count: indices.length });
		for (const agentIndex of indices) {
			rows.push({ kind: "item", agentIndex });
		}
	}
	return rows;
}

/** Grouped compact rows windowed around the selected item when the vertical budget is short. */
function renderGroupedRoster(
	view: HomeViewModel,
	width: number,
	budget: number | undefined,
	visible: readonly number[],
	selectedIndex: number,
	now = Date.now(),
	hitTest?: { origin: { x: number; y: number }; regions: RosterRowRegion[] },
): string[] {
	if (budget === 0) return [];
	const rows = buildBoardRows(view, visible);
	if (rows.length === 0) return [];

	const selectedRowPos = Math.max(
		0,
		rows.findIndex((row) => row.kind === "item" && row.agentIndex === selectedIndex),
	);
	const windowed = budget !== undefined && rows.length > budget;
	const markers = windowed && budget !== undefined && budget >= 2 + ROSTER_MARKER_ROWS;
	const slots = budget === undefined ? rows.length : Math.max(1, budget - (markers ? ROSTER_MARKER_ROWS : 0));
	let start = windowStart(selectedRowPos, rows.length, slots);
	// Keep the selected item's group header visible directly above it when room allows.
	if (start === selectedRowPos && start > 0 && rows[start - 1]?.kind === "group" && slots > 1) {
		start -= 1;
	}
	const end = Math.min(rows.length, start + slots);

	const lines: string[] = [];
	if (markers && start > 0) lines.push(theme.fg("dim", "\u2191 older above"));
	for (let rowIndex = start; rowIndex < end; rowIndex++) {
		const row = rows[rowIndex]!;
		if (row.kind === "group") {
			lines.push(renderGroupHeader(row.group, row.count, width));
		} else {
			const localY = lines.length;
			const agent = view.agents[row.agentIndex]!;
			if (hitTest && (budget === undefined || localY < budget)) {
				hitTest.regions.push({
					id: agent.card.id,
					agentIndex: row.agentIndex,
					x: hitTest.origin.x,
					y: hitTest.origin.y + localY,
					width,
				});
			}
			lines.push(renderCompactAgentRow(agent, width, row.agentIndex === selectedIndex, now));
		}
	}
	if (markers && end < rows.length) lines.push(theme.fg("dim", "\u2193 newer below"));
	return budget === undefined ? lines : lines.slice(0, budget);
}

/** Compact screens give rows to the roster before allocating a message preview. */
function previewSlotRows(budget: number | undefined): number {
	if (budget === undefined) return DEFAULT_PREVIEW_ROWS;
	const slot = Math.floor((budget * PREVIEW_HEIGHT_PERCENT) / 100);
	return slot >= MIN_PREVIEW_ROWS && budget >= 2 + slot ? slot : 0;
}

/** Tinted group header: `! Needs you (1)`, `● Working (2)`, etc. */
function renderGroupHeader(group: HomeBoardGroup, count: number, width: number): string {
	const meta = HOME_BOARD_GROUP_META[group];
	const paint = groupPaint(group);
	const text = `${paint(`${meta.glyph} ${meta.label}`)} ${theme.fg("dim", `(${count})`)}`;
	return padLine(truncateToWidth(text, width, ""), width);
}

/** One compact roster row: `▸ <glyph> <title>  <spinner?> <statusChip>`. */
function renderCompactAgentRow(agent: HomeAgentEntry, width: number, selected: boolean, now: number): string {
	const card = agent.card;
	const marker = selected ? theme.fg("accent", "\u25b8 ") : "  ";
	const status = statusChip(card);
	const spinner = spinnerFrame(card, now);
	const statusGroup = truncateToWidth(
		spinner ? `${spinner} ${status}` : status,
		Math.max(0, width - ROW_CHIP_RESERVE),
		"\u2026",
	);
	const keepAlive = card.keepAlive ? TAB_KEEP_ALIVE_GLYPH : "";
	const titleBudget = Math.max(1, width - visibleWidth(statusGroup) - ROW_TITLE_RESERVE - visibleWidth(keepAlive));
	const titleLabel = singleLinePreview(card.title);
	const glyph = tabStatusGlyph(card.status, card.unread, card.waiting === true);
	const titleText = `${glyph}${keepAlive} ${truncateToWidth(titleLabel, titleBudget, "\u2026")}`;
	const title = card.color ? tabColorPaint(card.color)(titleText) : titleSegment(card, titleText);
	const line = lineEnds(`${marker}${title}`, statusGroup, width);
	return selected ? paintBackground("selectedBg", line) : line;
}

// ---------------------------------------------------------------------------
// Meters and Peek Pane
// ---------------------------------------------------------------------------

/** Global `Board ████▓▓░░  N total` distribution bar across all 5 live states. */
function renderBoardMeter(view: HomeViewModel, width: number): string {
	const counts: Record<HomeBoardGroup, number> = {
		"needs-you": 0,
		working: 0,
		completed: 0,
		failed: 0,
		idle: 0,
	};
	for (const entry of view.agents) {
		counts[homeBoardGroup(entry.card)] += 1;
	}
	const segments: SegmentedMeterSegment[] = [];
	for (const group of HOME_BOARD_GROUPS) {
		if (counts[group] > 0) {
			segments.push({ value: counts[group], paint: groupPaint(group) });
		}
	}
	return renderSegmentedMeter({
		label: "Board",
		segments,
		total: view.agents.length,
		summary: `${view.agents.length} total`,
		width,
		paintLabel: (text) => theme.bold(text),
		paintSummary: (text) => theme.fg("dim", text),
		paintTrack: (text) => theme.fg("borderMuted", text),
	});
}

/** Selected agent's context usage bar: `Usage ██░░░░░░  21k/200k`. */
function renderUsageMeter(card: HomeCard, group: HomeBoardGroup, width: number): string {
	const used = card.tokens ?? 0;
	return renderSegmentedMeter({
		label: "Usage",
		segments: used > 0 ? [{ value: used, paint: groupPaint(group) }] : [],
		total: card.contextWindow,
		summary: formatContextUsage(card.tokens, card.contextWindow),
		width,
		paintLabel: (text) => theme.fg("dim", text),
		paintSummary: (text) => theme.fg("dim", text),
		paintTrack: (text) => theme.fg("borderMuted", text),
	});
}

/** Right-hand Peek Pane: global Board meter, selected status & usage, KV metadata, and live conversation tail. */
function renderPeekPane(
	view: HomeViewModel,
	agent: HomeAgentEntry,
	width: number,
	maxRows: number,
	now: number,
	actions: HomeActions,
	origin: { x: number; y: number },
): string[] {
	if (maxRows <= 0) return [];
	const card = agent.card;
	const group = homeBoardGroup(card);
	const meta = HOME_BOARD_GROUP_META[group];
	const paint = groupPaint(group);

	const header: string[] = [];
	if (view.agents.length > 0) {
		header.push(renderBoardMeter(view, width));
		header.push(
			actions.renderDetailRule(card, width, { x: origin.x, y: origin.y + header.length }, (columns) =>
				theme.fg("borderMuted", "\u2500".repeat(columns)),
			),
		);
	}

	const detail =
		card.status === "loading" && !card.waiting
			? (card.loadingPhase ?? "loading")
			: isWorkingStatus(card.status)
				? formatElapsed(card.workingStartedAt, now)
				: formatRelativeAge(card.lastWorkedAt, now);
	const statusLine = detail
		? `${paint(`${meta.glyph} ${meta.label}`)} ${theme.fg("dim", `\u00b7 ${detail}`)}`
		: paint(`${meta.glyph} ${meta.label}`);
	const titleLine = lineEnds(
		theme.bold(singleLinePreview(card.title)),
		truncateToWidth(statusLine, Math.max(0, width - 6), "\u2026"),
		width,
	);
	header.push(titleLine);

	if (card.contextWindow > 0) {
		header.push(renderUsageMeter(card, group, width));
	}

	const metaLine = renderMetaLine(card, width);
	if (metaLine) {
		header.push(metaLine);
	}

	const hasSectionRule = header.length + 1 < maxRows;
	const available = Math.max(0, maxRows - header.length - (hasSectionRule ? 1 : 0));
	const themeRef = getGlobalTheme();
	const tail =
		available > 0
			? cachedPreviewBlock(
					card.id,
					agent.messages,
					width,
					available,
					() => conversationTail(agent, width, available),
					themeRef,
				)
			: { lines: [], truncated: false };
	if (hasSectionRule) {
		header.push(renderSectionRule("Recent", width, tail.truncated ? "\u2191 earlier" : undefined));
	}
	return [...header, ...tail.lines].slice(0, maxRows);
}

/** Stacked preview below the roster: titled rule, optional Usage meter, and newest messages. */
function renderStackedPreviewPanel(
	agent: HomeAgentEntry,
	width: number,
	maxRows: number,
	now: number,
	actions: HomeActions,
	origin: { x: number; y: number },
): string[] {
	if (maxRows <= 0) return [];
	const divider = theme.fg("borderMuted", "\u2500".repeat(width));
	if (maxRows === 1) return [divider];

	const card = agent.card;
	const group = homeBoardGroup(card);
	const showUsage = maxRows >= 4 && card.contextWindow > 0;
	const msgRows = Math.max(0, maxRows - (showUsage ? 2 : 1));
	const hasMessages = msgRows > 0 && previewRows(agent.messages, 1).length > 0;
	const tail =
		hasMessages && msgRows >= 3
			? cachedPreviewBlock(
					card.id,
					agent.messages,
					width,
					msgRows,
					() => conversationTail(agent, width, msgRows),
					getGlobalTheme(),
				)
			: undefined;

	const baseRightMeta = showUsage
		? card.model
			? singleLinePreview(card.model)
			: undefined
		: card.model
			? `${singleLinePreview(card.model)} \u00b7 ${formatContextUsage(card.tokens, card.contextWindow)}`
			: formatContextUsage(card.tokens, card.contextWindow);
	const rightMeta = tail?.truncated
		? baseRightMeta
			? `${baseRightMeta} \u00b7 \u2191 earlier`
			: "\u2191 earlier"
		: baseRightMeta;

	const lines = [
		actions.renderDetailRule(card, width, origin, (columns) =>
			renderSectionRule(singleLinePreview(card.title), columns, rightMeta, { boldLabel: true }),
		),
	];

	if (showUsage) {
		lines.push(renderUsageMeter(card, group, width));
	}

	if (msgRows === 0) return lines.slice(0, maxRows);

	if (!hasMessages) {
		const recency = isWorkingStatus(card.status)
			? `running ${formatElapsed(card.workingStartedAt, now)}`
			: formatRelativeAge(card.lastWorkedAt, now);
		lines.push(theme.fg("dim", recency ? `No messages yet (${recency})` : "No messages yet"));
		return lines.slice(0, maxRows);
	}

	if (tail) {
		lines.push(...tail.lines);
		return lines.slice(0, maxRows);
	}

	for (const row of previewRows(agent.messages, msgRows)) {
		if (row.role === "user") {
			const text = truncateToWidth(singleLinePreview(row.text), Math.max(1, width - 2), "\u2026");
			lines.push(renderUserPreviewLine(text, width, true));
		} else if (row.role === "tools") {
			lines.push(theme.fg("dim", formatToolCallPreview(row.count, width, row.names)));
		} else {
			lines.push(truncateToWidth(styleInlineMarkdown(singleLinePreview(row.text), true), width, "\u2026"));
		}
	}
	return lines.slice(0, maxRows);
}

/** Newest messages wrapped to `width`, clipped to `available` rows with truncation metadata. */
function conversationTail(agent: HomeAgentEntry, width: number, available: number): HomePreviewBlock {
	if (available <= 0) return { lines: [], truncated: false };
	const rows = previewRows(agent.messages, available + 2);
	if (rows.length === 0) return { lines: [theme.fg("dim", "No messages yet")], truncated: false };

	let lastUserIndex = -1;
	for (let index = rows.length - 1; index >= 0; index--) {
		if (rows[index]!.role === "user") {
			lastUserIndex = index;
			break;
		}
	}
	const latestTurnStart = Math.max(0, lastUserIndex);

	const content: string[] = [];
	const userTextWidth = Math.max(1, width - 2);
	let truncated = rows.length > available + 1;

	for (let index = rows.length - 1; index >= 0; index--) {
		if (content.length > available) {
			truncated = true;
			break;
		}
		const row = rows[index]!;
		const nextRow = rows[index + 1];
		const isLatest = index >= latestTurnStart;
		if (
			content.length > 0 &&
			nextRow &&
			(nextRow.role === "user" || (row.role === "assistant" && nextRow.role === "assistant"))
		) {
			content.push("");
		}
		let body: string[];
		if (row.role === "user") {
			const wrapped = wrapPreviewTail(row.text, userTextWidth, available + 1);
			if (wrapped.length > available) truncated = true;
			body = wrapped.map((line) => renderUserPreviewLine(line, width, isLatest));
		} else if (row.role === "tools") {
			body = [theme.fg("dim", formatToolCallPreview(row.count, width, row.names))];
		} else {
			const formatted = formatAssistantPreviewLines(row.text, width, available + 1, isLatest);
			if (formatted.truncated) truncated = true;
			body = formatted.lines;
		}
		for (let line = body.length - 1; line >= 0; line--) {
			if (content.length > available) {
				truncated = true;
				break;
			}
			content.push(body[line]!);
		}
	}
	content.reverse();
	if (content.length > available) truncated = true;
	const sliced = content.slice(-available);
	// Avoid starting the visible preview pane with an orphaned blank turn separator.
	while (sliced.length > 1 && sliced[0] === "") {
		sliced.shift();
	}
	return { lines: sliced, truncated };
}

/** Single-line `model · workdir` metadata row for the Peek Pane header. */
function renderMetaLine(card: HomeCard, width: number): string | undefined {
	if (card.model && card.workdir) {
		const model = singleLinePreview(card.model);
		const sep = " \u00b7 ";
		const workdirBudget = Math.max(8, width - visibleWidth(model) - visibleWidth(sep));
		const workdir = compactWorkdir(singleLinePreview(card.workdir), workdirBudget);
		return truncateToWidth(`${theme.fg("muted", model)}${theme.fg("dim", `${sep}${workdir}`)}`, width, "\u2026");
	}
	if (card.model) {
		return theme.fg("muted", truncateToWidth(singleLinePreview(card.model), width, "\u2026"));
	}
	if (card.workdir) {
		return theme.fg("dim", compactWorkdir(singleLinePreview(card.workdir), width));
	}
	return undefined;
}

/** Horizontal section divider (`─ Label ────── right ─`), strictly `width` columns wide. */
function renderSectionRule(
	label: string,
	width: number,
	rightLabel?: string,
	options: { boldLabel?: boolean } = {},
): string {
	const border = (text: string) => theme.fg("borderMuted", text);
	if (width <= 4) return border("\u2500".repeat(Math.max(0, width)));
	const paintLabel = (text: string) => (options.boldLabel ? theme.bold(text) : theme.fg("dim", text));
	const rightClean = rightLabel ? singleLinePreview(rightLabel) : "";
	const rightChunk = rightClean ? ` ${theme.fg("dim", rightClean)} ${border("\u2500")}` : "";
	const rightWidth = rightClean ? visibleWidth(rightClean) + 3 : 0;

	const maxLeftWithRight = width - rightWidth - 4;
	const useRight = Boolean(rightClean) && maxLeftWithRight >= Math.max(4, visibleWidth(label));
	const labelBudget = Math.max(1, useRight ? maxLeftWithRight : width - 4);
	const clippedLabel = truncateToWidth(label, labelBudget, "\u2026");
	const leftChunk = `${border("\u2500")} ${paintLabel(clippedLabel)} `;
	const leftWidth = visibleWidth(clippedLabel) + 3;

	const used = leftWidth + (useRight ? rightWidth : 0);
	const fillWidth = Math.max(0, width - used);
	return `${leftChunk}${border("\u2500".repeat(fillWidth))}${useRight ? rightChunk : ""}`;
}

/** One line of a user message preview: crisp left bar on a calm neutral surface. */
function renderUserPreviewLine(text: string, width: number, isLatest: boolean): string {
	if (width <= 2) {
		return paintBackground("toolPendingBg", padLine(truncateToWidth(text, width, ""), width));
	}
	const bar = theme.fg(isLatest ? "accent" : "borderMuted", "\u258e ");
	const body = theme.fg(isLatest ? "userMessageText" : "muted", text);
	return paintBackground("toolPendingBg", padLine(`${bar}${body}`, width));
}

/** Wrap styled text with hanging indent / repeated left rail on continuation lines. */
function wrapWithPrefix(firstPrefix: string, contPrefix: string, text: string, width: number): string[] {
	const prefixWidth = visibleWidth(firstPrefix);
	if (prefixWidth >= width) {
		return [truncateToWidth(`${firstPrefix}${text}`, width, "\u2026")];
	}
	const bodyWidth = Math.max(1, width - prefixWidth);
	const wrapped = wrapTextWithAnsi(text, bodyWidth);
	if (wrapped.length === 0) return [firstPrefix.trimEnd()];
	return wrapped.map((chunk, index) => `${index === 0 ? firstPrefix : contPrefix}${chunk}`);
}

/** Lightweight Markdown line styling and wrapping for assistant preview text. */
function formatAssistantPreviewLines(
	text: string,
	width: number,
	maxRows: number,
	isLatest: boolean,
): HomePreviewBlock {
	if (maxRows <= 0 || width <= 0) return { lines: [], truncated: false };
	const sourceLines = normalizePreviewLines(text);
	if (sourceLines.length === 0) return { lines: [], truncated: false };
	const wrapped: string[] = [];
	let inCodeFence = false;
	let codeLang = "";
	let isFirstCodeLine = false;

	for (const line of sourceLines) {
		const trimmedStart = line.trimStart();
		if (trimmedStart.startsWith("```")) {
			if (!inCodeFence) {
				inCodeFence = true;
				codeLang = trimmedStart.slice(3).trim().split(/\s+/)[0] ?? "";
				isFirstCodeLine = true;
			} else {
				inCodeFence = false;
				codeLang = "";
				isFirstCodeLine = false;
			}
			continue;
		}
		if (line.length === 0) {
			wrapped.push("");
			continue;
		}
		if (inCodeFence) {
			const rail = theme.fg("mdCodeBlockBorder", "\u2502 ");
			const codePaint = isLatest ? (s: string) => theme.fg("mdCodeBlock", s) : (s: string) => theme.fg("muted", s);
			const codeLines = wrapWithPrefix(rail, rail, codePaint(line), width);
			if (isFirstCodeLine && codeLang && codeLines.length > 0) {
				const first = codeLines[0]!;
				const badge = theme.fg("dim", codeLang);
				if (visibleWidth(first) + 2 + visibleWidth(badge) <= width) {
					codeLines[0] = lineEnds(first, badge, width);
				}
			}
			isFirstCodeLine = false;
			wrapped.push(...codeLines);
			continue;
		}
		if (/^([-*_])\1{2,}$/.test(trimmedStart)) {
			wrapped.push(theme.fg("mdHr", "\u2500".repeat(Math.min(width, 16))));
			continue;
		}
		const heading = /^#{1,6}\s+(.*)$/.exec(line);
		if (heading) {
			const styled = isLatest
				? theme.bold(theme.fg("mdHeading", heading[1]!.trim()))
				: theme.bold(theme.fg("muted", heading[1]!.trim()));
			wrapped.push(...wrapTextWithAnsi(styled, width));
			continue;
		}
		const bullet = /^( *)[-*+]\s+(.*)$/.exec(line);
		if (bullet) {
			const indent = bullet[1]!;
			const mark = isLatest ? theme.fg("mdListBullet", "\u2022") : theme.fg("dim", "\u2022");
			wrapped.push(
				...wrapWithPrefix(`${indent}${mark} `, `${indent}  `, styleInlineMarkdown(bullet[2]!, isLatest), width),
			);
			continue;
		}
		const ordered = /^( *)(\d+\.)\s+(.*)$/.exec(line);
		if (ordered) {
			const indent = ordered[1]!;
			const num = ordered[2]!;
			const mark = isLatest ? theme.fg("mdListBullet", num) : theme.fg("dim", num);
			wrapped.push(
				...wrapWithPrefix(
					`${indent}${mark} `,
					`${indent}${" ".repeat(num.length + 1)}`,
					styleInlineMarkdown(ordered[3]!, isLatest),
					width,
				),
			);
			continue;
		}
		const quote = /^>\s?(.*)$/.exec(line);
		if (quote) {
			const rail = `${theme.fg("mdQuoteBorder", "\u2502")} `;
			const quoteText = styleInlineMarkdown(quote[1]!, false);
			wrapped.push(...wrapWithPrefix(rail, rail, quoteText, width));
			continue;
		}
		wrapped.push(...wrapTextWithAnsi(styleInlineMarkdown(line, isLatest), width));
	}
	if (wrapped.length === 0) return { lines: [], truncated: false };
	return {
		lines: wrapped.slice(-maxRows).map((line) => (line.length === 0 ? "" : line)),
		truncated: wrapped.length > maxRows,
	};
}

/** Paint inline `` `code` ``, `[label](url)`, `**bold**`, and `*italic*` spans inside one preview line. */
function styleInlineMarkdown(text: string, isLatest: boolean): string {
	const paintPlain = (s: string) => (isLatest ? s : theme.fg("muted", s));
	const paintCode = (s: string) => (isLatest ? theme.fg("mdCode", s) : theme.fg("muted", s));
	const paintLink = (s: string) => (isLatest ? theme.fg("mdLink", s) : theme.fg("muted", s));
	const paintBold = (s: string) => (isLatest ? theme.bold(s) : theme.fg("muted", theme.bold(s)));
	const paintItalic = (s: string) => (isLatest ? theme.italic(s) : theme.fg("muted", theme.italic(s)));

	if (!/[`*[]/.test(text)) return paintPlain(text);
	const codeParts = text.split(/(`[^`\n]+`)/g);
	let result = "";
	for (const part of codeParts) {
		if (!part) continue;
		if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) {
			result += paintCode(part.slice(1, -1));
			continue;
		}
		result += styleNonCodeSpans(part, paintPlain, paintLink, paintBold, paintItalic);
	}
	return result;
}

/** Style markdown links, bold, and italic spans while painting untouched text via `paintPlain`. */
function styleNonCodeSpans(
	text: string,
	paintPlain: (s: string) => string,
	paintLink: (s: string) => string,
	paintBold: (s: string) => string,
	paintItalic: (s: string) => string,
): string {
	const tokenPattern = /\[([^\]\n]+)\]\([^)\s]+\)|\*\*([^*\n]+)\*\*|(?<!\*)\*([^*\s\n](?:[^*\n]*[^*\s\n])?)\*(?!\*)/g;
	let out = "";
	let lastIndex = 0;
	for (const match of text.matchAll(tokenPattern)) {
		const index = match.index ?? 0;
		if (index > lastIndex) out += paintPlain(text.slice(lastIndex, index));
		if (match[1] !== undefined) {
			out += paintLink(match[1]);
		} else if (match[2] !== undefined) {
			out += paintBold(match[2]);
		} else if (match[3] !== undefined) {
			out += paintItalic(match[3]);
		}
		lastIndex = index + match[0].length;
	}
	if (lastIndex < text.length) out += paintPlain(text.slice(lastIndex));
	return out;
}

// ---------------------------------------------------------------------------
// Status cells and colours
// ---------------------------------------------------------------------------

/** Theme painter for each board state group. */
function groupPaint(group: HomeBoardGroup): (text: string) => string {
	switch (group) {
		case "needs-you":
			return (text) => theme.fg("warning", text);
		case "working":
			return (text) => theme.fg("accent", text);
		case "completed":
			return (text) => theme.fg("success", text);
		case "failed":
			return (text) => theme.fg("error", text);
		case "idle":
			return (text) => theme.fg("dim", text);
	}
}

/** `[input]`, `[done]`, `[error]`, the loading phase, or the status word, painted by severity. */
function statusChip(card: HomeCard): string {
	// A pending question is what the user has to act on, so it outranks every status:
	// the tab it belongs to cannot move until it is answered.
	if (card.waiting) return theme.fg("toolTitle", "[input]");
	// A tab still coming up names the phase it is on, so the row says what it waits for.
	if (card.status === "loading") return theme.fg("dim", `[${card.loadingPhase ?? "loading"}]`);
	if (card.unread && (card.status === "idle" || card.status === "done")) {
		return theme.fg("toolTitle", "[done]");
	}
	if (card.status === "error") return theme.fg("error", "[error]");
	if (isWorkingStatus(card.status)) return theme.fg("accent", "[running]");
	const text = `[${card.status}]`;
	if (card.status === "done") return theme.fg("toolTitle", text);
	return theme.fg("dim", text);
}

/** Row title colour for a tab without a `/color` of its own. */
function titleSegment(card: HomeCard, text: string): string {
	if (card.status === "error") return theme.fg("error", text);
	if (card.waiting) return theme.fg("toolTitle", text);
	if (isWorkingStatus(card.status)) return theme.fg("accent", text);
	if (card.status === "done" || card.unread) return theme.fg("success", text);
	return text;
}

/** Current braille frame while the tab works; empty for any other status. */
function spinnerFrame(card: HomeCard, now: number): string {
	if (!isWorkingStatus(card.status)) return "";
	const start = card.workingStartedAt ? Date.parse(card.workingStartedAt) : Number.NaN;
	// Without a start stamp the spinner still animates off wall-clock time.
	const elapsed = Number.isFinite(start) ? Math.max(0, now - start) : now;
	const frame =
		WORKING_INDICATOR_FRAMES[Math.floor(elapsed / WORKING_INDICATOR_INTERVAL_MS) % WORKING_INDICATOR_FRAMES.length];
	return theme.fg("accent", frame ?? WORKING_INDICATOR_FRAMES[0]!);
}
