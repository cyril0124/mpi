/**
 * Centered MixCode Home launcher surface: brand header, centered editor slot,
 * clickable pre-launch meta pills (`workdir` / `model` / `thinking`), and the
 * `[ Agents (...) ]` / `[ Resume ]` actions.
 *
 * The mode owns the launch config and the real `editorContainer`; this component
 * centers that container and translates pointer coordinates into its local space.
 */
import {
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { IconMode } from "../../../../../core/mixcode/mixcode-settings.ts";
import { theme } from "../../../theme/theme.ts";
import { formatCwdForFooter } from "../../footer.ts";
import { homeDir } from "../home-dir.ts";
import { PointerHover } from "../hover/pointer-hover.ts";
import { resolveGlyphs } from "../icons.ts";
import { type MetaAction, shortModelName } from "../input-dock/input-meta.ts";
import { keyGlyphText } from "../key-hints.ts";
import { compactWorkdir, padLine } from "../layout-text.ts";
import { buildHomeStarfield, HOME_BACKDROP_CARD_GUTTER, paintHeroLogoLine, paintStarSpan } from "./home-backdrop.ts";
import { lineEnds, singleLinePreview } from "./home-model.ts";

/** Action fired by a Home launcher button (`[ Agents (...) ]` or `[ Resume ]`). */
export type HomeLauncherAction = "agents" | "resume";

/** Everything the launcher renders for one frame. */
export interface HomeLauncherModel {
	version: string;
	workdir: string;
	model: string;
	thinking: string;
	iconMode?: IconMode;
	agentCount: number;
	workingCount: number;
	waitingCount: number;
	loadingCount: number;
	/** Outdated extension packages reported at startup; absent when none. */
	packageUpdates?: readonly string[];
	/** True while a dialog owns the screen, so button capture resets. */
	overlayOpen: boolean;
	/** Enable hero logo shimmer and ambient margin stars (defaults to true). */
	animate?: boolean;
	/** Frame timestamp in milliseconds (defaults to `Date.now()`). */
	now?: number;
}

interface PillRegion {
	action: MetaAction;
	x: number;
	y: number;
	width: number;
}

interface ButtonRegion {
	action: HomeLauncherAction;
	label: string;
	x: number;
	y: number;
	width: number;
	disabled: boolean;
}

interface EditorRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

const MAX_CARD_WIDTH = 84;
const MIN_CARD_WIDTH = 20;
const WIDE_INSET_WIDTH = 80;
const WIDE_INSET = 3;
const NARROW_INSET_WIDTH = 4;
const NARROW_INSET = 1;
const ROOMY_MASTHEAD_ROWS = 18;
export const PACKAGE_UPDATE_COMMAND = "pi update --extensions";
const OPTICAL_CENTER_RATIO = 0.42;
export const HERO_LOGO_LINES = [
	"█▄ ▄█  ▀█▀  ▀▄ ▄▀  ▄▀▀▀▄  ▄▀▀▀▄  █▀▀▀▄  █▀▀▀▀",
	"█ █ █   █     █    █      █   █  █   █  █▀▀▀ ",
	"█   █  ▄█▄  ▄▀ ▀▄  ▀▄▄▄▀  ▀▄▄▄▀  █▄▄▄▀  █▄▄▄▄",
] as const;
const HERO_LOGO_MIN_WIDTH = 47;
/** Extra body rows required beyond the editor height to show the 3-row hero logo without crowding. */
const HERO_LOGO_MIN_EXTRA_ROWS = 13;

export class HomeLauncherView implements Component {
	private readonly editor: Component;
	private readonly getModel: () => HomeLauncherModel;
	private readonly getHeight: () => number | undefined;
	private readonly onMetaAction: (action: MetaAction) => void;
	private readonly onAction: (action: HomeLauncherAction) => void;
	private readonly metaHover = new PointerHover();
	private metaRegions: PillRegion[] = [];
	private buttonRegions: ButtonRegion[] = [];
	private hoveredButton: HomeLauncherAction | undefined;
	private pressedButton: HomeLauncherAction | undefined;
	private pending = false;
	private viewport = "";
	private editorRect: EditorRect | undefined;

	constructor(options: {
		editor: Component;
		getModel: () => HomeLauncherModel;
		getHeight: () => number | undefined;
		onMetaAction: (action: MetaAction) => void;
		onAction: (action: HomeLauncherAction) => void;
	}) {
		this.editor = options.editor;
		this.getModel = options.getModel;
		this.getHeight = options.getHeight;
		this.onMetaAction = options.onMetaAction;
		this.onAction = options.onAction;
	}

	/** Drop hover/press capture when the surface leaves or an overlay opens. */
	resetCapture(): void {
		this.metaHover.reset();
		this.metaRegions = [];
		this.buttonRegions = [];
		this.hoveredButton = undefined;
		this.pressedButton = undefined;
	}

	/** Dim action buttons and ignore clicks while a launcher command runs. */
	setActionPending(pending: boolean): void {
		this.pending = pending;
	}

	invalidate(): void {
		this.metaHover.reset();
		this.editor.invalidate();
	}

	render(width: number): string[] {
		if (width <= 0) {
			this.resetCapture();
			this.editorRect = undefined;
			return [];
		}
		const model = this.getModel();
		const height = this.getHeight();
		const viewport = `${width}:${height}:${model.overlayOpen}`;
		if (this.viewport !== viewport) {
			this.resetCapture();
			this.viewport = viewport;
		}

		const pageInset = width >= WIDE_INSET_WIDTH ? WIDE_INSET : width >= NARROW_INSET_WIDTH ? NARROW_INSET : 0;
		const bodyWidth = Math.max(0, width - pageInset * 2);
		const roomy = height === undefined || height >= ROOMY_MASTHEAD_ROWS;
		const topBar = renderTopBadgeBar(
			model,
			bodyWidth,
			pageInset,
			roomy,
			this.pending,
			this.hoveredButton,
			this.pressedButton,
		);

		const cardInset = width >= 60 ? 2 : width >= 20 ? 1 : 0;
		const cardWidth = Math.min(
			Math.max(1, width - cardInset * 2),
			Math.max(MIN_CARD_WIDTH, Math.min(width, MAX_CARD_WIDTH)),
		);
		const leftPad = Math.max(0, Math.floor((width - cardWidth) / 2));
		const rightPad = Math.max(0, width - leftPad - cardWidth);
		const animated = model.animate !== false && !model.overlayOpen;
		const now = animated ? (model.now ?? Date.now()) : undefined;

		const editorLines = this.editor.render(cardWidth);
		const metaLayout = layoutMetaPills(model, cardWidth);
		const resumeLayout = layoutResumeButton(cardWidth, this.pending, this.hoveredButton, this.pressedButton);
		const updateLines = renderPackageUpdateNotice(model.packageUpdates ?? [], cardWidth);

		// Reserve top dual-badge bar and bottom hint row when viewport has room for the editor.
		const includeTopBar = height === undefined || height >= editorLines.length + topBar.lines.length + 2;
		const topLines = includeTopBar
			? topBar.lines.map((line) => padLine(`${" ".repeat(pageInset)}${padLine(line, bodyWidth)}`, width))
			: [];
		const hint = renderHintLine(width, model.agentCount > 0);
		const includeHint = height === undefined || height >= editorLines.length + topLines.length + 2;
		const bodyBudget =
			height === undefined ? undefined : Math.max(0, height - topLines.length - (includeHint ? 1 : 0));
		const headerLines = renderCenterBrand(cardWidth, bodyBudget, editorLines.length, now, animated);

		// Drop decorative spacers and secondary rows gracefully on cramped terminals so the editor stays visible.
		const blocks = assembleBodyBlocks({
			headerLines,
			editorLines,
			metaLine: metaLayout.line,
			buttonLine: resumeLayout.line,
			budget: bodyBudget,
		});

		const topPad =
			bodyBudget === undefined || blocks.lines.length >= bodyBudget
				? 0
				: Math.max(0, Math.floor((bodyBudget - blocks.lines.length) * OPTICAL_CENTER_RATIO));

		const totalRows = height ?? topLines.length + topPad + blocks.lines.length + (includeHint ? 1 : 0);
		const stars = animated ? buildHomeStarfield(width, totalRows) : [];
		const leftStarCols = Math.max(0, leftPad - HOME_BACKDROP_CARD_GUTTER);
		const leftGutter = " ".repeat(leftPad - leftStarCols);
		const rightGutterWidth = Math.min(rightPad, HOME_BACKDROP_CARD_GUTTER);
		const rightGutter = " ".repeat(rightGutterWidth);
		const rightStarStart = leftPad + cardWidth + rightGutterWidth;
		const rightStarCols = Math.max(0, width - rightStarStart);

		const decorateMiddleRow = (rowIndex: number, line: string): string => {
			const leftSpan = paintStarSpan(rowIndex, 0, leftStarCols, stars, now, model.iconMode);
			const rightSpan = paintStarSpan(rowIndex, rightStarStart, rightStarCols, stars, now, model.iconMode);
			return padLine(`${leftSpan}${leftGutter}${padLine(line, cardWidth)}${rightGutter}${rightSpan}`, width);
		};

		const rendered: string[] = [...topLines];
		const bodyStartRow = topLines.length + topPad;
		for (let i = 0; i < topPad; i++) {
			const row = rendered.length;
			// Keep one clean breathing row directly above the centered content block.
			const blank =
				row < bodyStartRow - 1 ? paintStarSpan(row, 0, width, stars, now, model.iconMode) : padLine("", width);
			rendered.push(padLine(blank, width));
		}

		const editorTop = bodyStartRow + blocks.editorRowOffset;
		this.editorRect = { x: leftPad, y: editorTop, width: cardWidth, height: editorLines.length };

		const metaRow = blocks.metaRowOffset === undefined ? undefined : bodyStartRow + blocks.metaRowOffset;
		this.metaRegions =
			metaRow === undefined
				? []
				: metaLayout.regions.map((region) => ({
						action: region.action,
						x: leftPad + region.x,
						y: metaRow,
						width: region.width,
					}));

		const buttonRegions: ButtonRegion[] = [];
		if (includeTopBar && topBar.agentsRegion) buttonRegions.push(topBar.agentsRegion);
		const resumeRow = blocks.buttonRowOffset === undefined ? undefined : bodyStartRow + blocks.buttonRowOffset;
		if (resumeRow !== undefined && resumeLayout.region) {
			buttonRegions.push({
				...resumeLayout.region,
				x: leftPad + resumeLayout.region.x,
				y: resumeRow,
			});
		}
		this.buttonRegions = buttonRegions;

		for (const line of blocks.lines) {
			rendered.push(decorateMiddleRow(rendered.length, line));
		}

		// Render package updates below the launcher without pushing the centered editor off its optical anchor.
		if (updateLines.length > 0) {
			const remainingBelow =
				bodyBudget === undefined ? undefined : Math.max(0, bodyBudget - topPad - blocks.lines.length);
			const noticeBlock = fitPackageUpdateNotice(updateLines, cardWidth, remainingBelow);
			for (const line of noticeBlock) {
				rendered.push(decorateMiddleRow(rendered.length, line));
			}
		}

		const contentEndRow = rendered.length;
		const targetBodyRows = bodyBudget === undefined ? undefined : topLines.length + bodyBudget;
		if (targetBodyRows !== undefined) {
			while (rendered.length < targetBodyRows) {
				const row = rendered.length;
				// Leave one clean breathing row directly below the centered content block.
				const blank =
					row > contentEndRow ? paintStarSpan(row, 0, width, stars, now, model.iconMode) : padLine("", width);
				rendered.push(padLine(blank, width));
			}
			if (rendered.length > targetBodyRows) rendered.length = targetBodyRows;
		}
		if (includeHint) rendered.push(padLine(hint, width));

		this.metaHover.layout(
			this.metaRegions.map((region) => ({ id: region.action, x: region.x, y: region.y, width: region.width })),
		);
		return this.metaHover.paint(rendered, width);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const primary = event.button === "left";
		const passive = event.type === "move" && event.button === "none";

		const metaHit = this.metaRegions.find(
			(region) => event.y === region.y && event.x >= region.x && event.x < region.x + region.width,
		);
		if (passive) {
			const metaHoverChanged = this.metaHover.move(event.x, event.y);
			const buttonResult = this.updateButtonMouse(event);
			if (metaHit || buttonResult.consume || buttonResult.changed || metaHoverChanged) {
				return { handled: true, render: metaHoverChanged || buttonResult.changed };
			}
			return this.forwardEditorMouse(event);
		}

		const metaCleared = this.metaHover.clear();
		if (primary && event.type === "press" && metaHit && !this.pending) {
			this.pressedButton = undefined;
			this.onMetaAction(metaHit.action);
			return { handled: true, render: true };
		}

		const buttonResult = this.updateButtonMouse(event);
		if (buttonResult.action) {
			this.onAction(buttonResult.action);
			return { handled: true, render: true };
		}
		if (buttonResult.consume) {
			return { handled: true, render: buttonResult.changed || metaCleared };
		}

		const editorResult = this.forwardEditorMouse(event);
		if (editorResult) {
			return buttonResult.changed || metaCleared ? { ...editorResult, render: true } : editorResult;
		}
		return buttonResult.changed || metaCleared ? { handled: false, render: true } : undefined;
	}

	private updateButtonMouse(mouse: TuiMouseEvent): {
		consume: boolean;
		changed: boolean;
		action?: HomeLauncherAction;
	} {
		const region = this.buttonRegions.find(
			(candidate) =>
				!candidate.disabled &&
				mouse.y === candidate.y &&
				mouse.x >= candidate.x &&
				mouse.x < candidate.x + candidate.width,
		);
		const previousHover = this.hoveredButton;
		const previousPress = this.pressedButton;
		const target = region?.action;
		let action: HomeLauncherAction | undefined;
		const primary = mouse.button === "left";
		const passive = mouse.type === "move" && mouse.button === "none";
		if (primary || passive) {
			this.hoveredButton = target;
			if (mouse.type === "release") {
				if (primary && target && target === this.pressedButton && !this.pending) action = target;
				this.pressedButton = undefined;
			} else if (mouse.type === "move" || mouse.type === "drag") {
				if (target !== this.pressedButton || passive) this.pressedButton = undefined;
			} else if (mouse.type === "press" && !this.pending) {
				this.pressedButton = target;
			}
		} else {
			this.pressedButton = undefined;
		}
		return {
			consume: Boolean(previousPress || (target && (primary || passive))),
			changed: previousHover !== this.hoveredButton || previousPress !== this.pressedButton,
			action,
		};
	}

	private forwardEditorMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const rect = this.editorRect;
		if (!rect || !this.editor.handleMouse) return undefined;
		if (event.x < rect.x || event.x >= rect.x + rect.width || event.y < rect.y || event.y >= rect.y + rect.height) {
			return undefined;
		}
		return this.editor.handleMouse({
			...event,
			x: event.x - rect.x,
			y: event.y - rect.y,
		});
	}
}

function centerInWidth(text: string, width: number): { line: string; x: number } {
	const clipped = visibleWidth(text) > width ? truncateToWidth(text, width, "…") : text;
	const x = Math.max(0, Math.floor((width - visibleWidth(clipped)) / 2));
	return { line: `${" ".repeat(x)}${clipped}`, x };
}

/** Top-left dual badge bar matching the Agents page (`HOME` active, `[ Agents (...) ]` clickable). */
function renderTopBadgeBar(
	model: HomeLauncherModel,
	bodyWidth: number,
	pageInset: number,
	roomy: boolean,
	pending: boolean,
	hovered: HomeLauncherAction | undefined,
	pressed: HomeLauncherAction | undefined,
): { lines: string[]; agentsRegion: ButtonRegion | undefined } {
	const mastheadRow = roomy ? 1 : 0;
	const homeBadge = theme.bg("selectedBg", theme.fg("accent", theme.bold(" HOME ")));
	const homeBadgeWidth = visibleWidth(homeBadge);
	const gapWidth = 2;
	const brandVersion = theme.fg("dim", `MixCode v${model.version}`);
	const shortVersion = theme.fg("dim", `v${model.version}`);

	let left = homeBadge;
	let agentsRegion: ButtonRegion | undefined;
	const agentsMaxWidth = bodyWidth - homeBadgeWidth - gapWidth;
	if (agentsMaxWidth >= 10) {
		// Leave room for version on the right when formatting the Agents badge label.
		const labelBudget = Math.max(10, agentsMaxWidth - visibleWidth(shortVersion) - 2);
		const label = formatAgentsButtonLabel(model, labelBudget);
		const labelWidth = visibleWidth(label);
		if (homeBadgeWidth + gapWidth + labelWidth <= bodyWidth) {
			const disabled = model.agentCount === 0;
			const painted = paintActionButton(
				"agents",
				label,
				disabled,
				pending,
				hovered === "agents",
				pressed === "agents",
			);
			left = `${homeBadge}  ${painted}`;
			agentsRegion = {
				action: "agents",
				label,
				x: pageInset + homeBadgeWidth + gapWidth,
				y: mastheadRow,
				width: labelWidth,
				disabled,
			};
		}
	}

	const right =
		visibleWidth(left) + 2 + visibleWidth(brandVersion) <= bodyWidth
			? brandVersion
			: visibleWidth(left) + 2 + visibleWidth(shortVersion) <= bodyWidth
				? shortVersion
				: "";
	const lines = [...(roomy ? [""] : []), lineEnds(left, right, bodyWidth)];
	return { lines, agentsRegion };
}

/**
 * Centered Home brand above the composer: 3-row block `MIXCODE` logo plus subtle
 * subtitle when width and vertical budget permit; degrades to one line on narrow,
 * short, or selector-expanded viewports so the editor never loses space or shifts
 * when package updates appear below.
 */
function renderCenterBrand(
	width: number,
	bodyBudget: number | undefined,
	editorRows: number,
	now: number | undefined,
	animated: boolean,
): string[] {
	const fitsHeroWidth = width >= HERO_LOGO_MIN_WIDTH;
	const fitsHeroHeight = bodyBudget === undefined || bodyBudget >= editorRows + HERO_LOGO_MIN_EXTRA_ROWS;
	if (fitsHeroWidth && fitsHeroHeight) {
		return [
			...HERO_LOGO_LINES.map(
				(row, rowIndex) => centerInWidth(paintHeroLogoLine(row, rowIndex, now, animated), width).line,
			),
			centerInWidth(theme.fg("dim", "MixCode / HOME"), width).line,
		];
	}
	const brand = `${theme.fg("accent", theme.bold("MixCode"))} ${theme.fg("dim", "/ HOME")}`;
	return [centerInWidth(brand, width).line];
}

function renderPackageUpdateNotice(packages: readonly string[], width: number): string[] {
	if (packages.length === 0) return [];
	const instruction =
		theme.fg("muted", "Package updates are available. Run ") + theme.fg("accent", PACKAGE_UPDATE_COMMAND);
	return [
		truncateToWidth(theme.fg("warning", theme.bold("Package Updates Available")), width, "…"),
		truncateToWidth(instruction, width, "…"),
		theme.fg("muted", "Packages:"),
		...packages.map((name) => truncateToWidth(`- ${singleLinePreview(name)}`, width, "…")),
	];
}

function fitPackageUpdateNotice(lines: readonly string[], width: number, budget: number | undefined): string[] {
	if (lines.length === 0) return [];
	if (budget === undefined) return ["", ...lines];
	// Need at least one blank separator row plus one notice line.
	const available = budget - 1;
	if (available <= 0) return [];
	if (available >= lines.length) return ["", ...lines];
	if (available === 1) {
		return [
			"",
			truncateToWidth(theme.fg("warning", `Package updates available · ${PACKAGE_UPDATE_COMMAND}`), width, "…"),
		];
	}
	return [
		"",
		...lines.slice(0, available - 1),
		truncateToWidth(theme.fg("warning", `… more package updates · ${PACKAGE_UPDATE_COMMAND}`), width, "…"),
	];
}

function layoutMetaPills(
	model: HomeLauncherModel,
	width: number,
): { line: string; regions: Array<{ action: MetaAction; x: number; width: number }> } {
	const glyphs = resolveGlyphs(model.iconMode);
	const rawWorkdir = formatCwdForFooter(model.workdir, homeDir());
	const shortModel = shortModelName(model.model);
	const thinkingText = ` ${glyphs.thinking} ${model.thinking} `;
	const gap = "  ";
	const gapWidth = visibleWidth(gap);

	// Try full model, then short model name, compacting the workdir to fit within the card width.
	const modelCandidates = [` ${glyphs.model} ${model.model} `, ` ${glyphs.model} ${shortModel} `, shortModel];
	let chosenModel = modelCandidates[modelCandidates.length - 1]!;
	let chosenThinking = thinkingText;
	let chosenWorkdir = "";

	for (let i = 0; i < modelCandidates.length; i++) {
		const candidateModel = modelCandidates[i]!;
		const candidateThinking = i === modelCandidates.length - 1 ? model.thinking : thinkingText;
		const used = visibleWidth(candidateModel) + visibleWidth(candidateThinking) + gapWidth * 2;
		const workdirBudget = width - used;
		if (workdirBudget >= visibleWidth(rawWorkdir) + 2) {
			chosenModel = candidateModel;
			chosenThinking = candidateThinking;
			chosenWorkdir = ` ${rawWorkdir} `;
			break;
		}
		if (workdirBudget >= 8) {
			chosenModel = candidateModel;
			chosenThinking = candidateThinking;
			chosenWorkdir = ` ${compactWorkdir(rawWorkdir, workdirBudget - 2)} `;
			break;
		}
	}

	const items: Array<{ action: MetaAction; text: string }> = [];
	if (chosenWorkdir) items.push({ action: "workdir", text: theme.fg("accent", chosenWorkdir) });
	items.push({ action: "models", text: theme.fg("accent", theme.bold(chosenModel)) });
	items.push({ action: "thinking", text: theme.fg("accent", theme.bold(chosenThinking)) });

	// Drop the trailing item only if the terminal is narrower than the bare labels.
	let joined = items.map((item) => item.text).join(gap);
	while (items.length > 1 && visibleWidth(joined) > width) {
		items.pop();
		joined = items.map((item) => item.text).join(gap);
	}
	if (visibleWidth(joined) > width) {
		const single = truncateToWidth(items[0]!.text, width, "…");
		const startX = Math.max(0, Math.floor((width - visibleWidth(single)) / 2));
		return {
			line: `${" ".repeat(startX)}${single}`,
			regions: [{ action: items[0]!.action, x: startX, width: visibleWidth(single) }],
		};
	}

	const startX = Math.max(0, Math.floor((width - visibleWidth(joined)) / 2));
	const regions: Array<{ action: MetaAction; x: number; width: number }> = [];
	let cursor = startX;
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const itemWidth = visibleWidth(item.text);
		regions.push({ action: item.action, x: cursor, width: itemWidth });
		cursor += itemWidth + (i < items.length - 1 ? gapWidth : 0);
	}
	return { line: `${" ".repeat(startX)}${joined}`, regions };
}

function formatAgentsButtonLabel(model: HomeLauncherModel, maxWidth: number): string {
	if (model.agentCount === 0) return "[ Agents (0) ]";
	const details: string[] = [];
	if (model.workingCount > 0) details.push(`${model.workingCount} working`);
	if (model.waitingCount > 0) details.push(`${model.waitingCount} input`);
	if (model.loadingCount > 0) details.push(`${model.loadingCount} loading`);
	const detailed =
		details.length > 0
			? `[ Agents (${model.agentCount}: ${details.join(", ")}) ]`
			: `[ Agents (${model.agentCount}) ]`;
	if (visibleWidth(detailed) <= maxWidth) return detailed;
	const compact = `[ Agents (${model.agentCount}) ]`;
	return visibleWidth(compact) <= maxWidth ? compact : "[ Agents ]";
}

function paintActionButton(
	action: HomeLauncherAction,
	label: string,
	disabled: boolean,
	pending: boolean,
	hovered: boolean,
	pressed: boolean,
): string {
	if (disabled || pending) return theme.fg("dim", label);
	const accented = theme.fg("accent", theme.bold(label));
	if (action === "agents") {
		if (pressed) return theme.bg("selectedBg", accented);
		return hovered ? `\x1b[7m\x1b[4m${accented}\x1b[24m\x1b[27m` : accented;
	}
	if (pressed) return `\x1b[7m${accented}\x1b[27m`;
	if (hovered) return theme.bg("selectedBg", accented);
	const inner = label.slice(1, -1);
	return `${theme.fg("borderMuted", "[")}${theme.fg("text", inner)}${theme.fg("borderMuted", "]")}`;
}

function layoutResumeButton(
	width: number,
	pending: boolean,
	hovered: HomeLauncherAction | undefined,
	pressed: HomeLauncherAction | undefined,
): {
	line: string;
	region: Omit<ButtonRegion, "y"> | undefined;
} {
	const label = "[ Resume ]";
	const buttonWidth = visibleWidth(label);
	if (buttonWidth > width) return { line: "", region: undefined };
	const painted = paintActionButton("resume", label, false, pending, hovered === "resume", pressed === "resume");
	const startX = Math.max(0, Math.floor((width - buttonWidth) / 2));
	return {
		line: `${" ".repeat(startX)}${painted}`,
		region: { action: "resume", label, x: startX, width: buttonWidth, disabled: false },
	};
}

function renderHintLine(width: number, hasAgents: boolean): string {
	const attachKey = hasAgents ? keyGlyphText("app.home.attach") || "\u2192" : "";
	const parts = ["Enter: new agent", ...(attachKey ? [`${attachKey}: agents`] : []), "Tab: cycle"];
	let text = parts.join("  ");
	while (parts.length > 1 && visibleWidth(text) > width) {
		parts.pop();
		text = parts.join("  ");
	}
	return theme.fg("dim", centerInWidth(text, width).line);
}

function assembleBodyBlocks(input: {
	headerLines: readonly string[];
	editorLines: readonly string[];
	metaLine: string;
	buttonLine: string;
	budget: number | undefined;
}): {
	lines: string[];
	editorRowOffset: number;
	metaRowOffset: number | undefined;
	buttonRowOffset: number | undefined;
} {
	const { headerLines, editorLines, metaLine, buttonLine, budget } = input;
	const fullRows = headerLines.length + 1 + editorLines.length + (metaLine ? 1 : 0) + (buttonLine ? 2 : 0);
	const compactRows = headerLines.length + editorLines.length + (metaLine ? 1 : 0) + (buttonLine ? 1 : 0);

	if (budget === undefined || budget >= fullRows) {
		const lines: string[] = [...headerLines, ""];
		const editorRowOffset = lines.length;
		lines.push(...editorLines);
		let metaRowOffset: number | undefined;
		if (metaLine) {
			metaRowOffset = lines.length;
			lines.push(metaLine);
		}
		let buttonRowOffset: number | undefined;
		if (buttonLine) {
			lines.push("");
			buttonRowOffset = lines.length;
			lines.push(buttonLine);
		}
		return { lines, editorRowOffset, metaRowOffset, buttonRowOffset };
	}

	if (budget >= compactRows) {
		const lines: string[] = [...headerLines];
		const editorRowOffset = lines.length;
		lines.push(...editorLines);
		let metaRowOffset: number | undefined;
		if (metaLine) {
			metaRowOffset = lines.length;
			lines.push(metaLine);
		}
		let buttonRowOffset: number | undefined;
		if (buttonLine) {
			buttonRowOffset = lines.length;
			lines.push(buttonLine);
		}
		return { lines, editorRowOffset, metaRowOffset, buttonRowOffset };
	}

	// Very cramped viewport: prioritize keeping the editor and inline selectors visible.
	const lines: string[] = [...editorLines];
	let metaRowOffset: number | undefined;
	let buttonRowOffset: number | undefined;
	if (metaLine && lines.length < budget) {
		metaRowOffset = lines.length;
		lines.push(metaLine);
	}
	if (buttonLine && lines.length < budget) {
		buttonRowOffset = lines.length;
		lines.push(buttonLine);
	}
	return { lines, editorRowOffset: 0, metaRowOffset, buttonRowOffset };
}
