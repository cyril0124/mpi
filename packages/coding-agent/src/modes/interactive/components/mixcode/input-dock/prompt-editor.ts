/**
 * The default prompt editor, wrapped in the input card.
 *
 * The editor underneath draws two flat rules; this subclass renders it three columns
 * narrower, turns those rules into the card's rounded edges, frames every body row with
 * the side borders and holds the body one column off the left border. The frame colour is
 * the editor's own `borderColor`, so vim mode, bash mode and the thinking level keep the
 * colours they had.
 *
 * Autocomplete rows stay outside the card, indented to the column the body starts in: they
 * belong to the editor's menu, not to its body.
 */
import {
	Editor,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { TspComposerImages } from "../../../mixcode/tsp/composer-images.ts";
import { theme } from "../../../theme/theme.ts";
import { CustomEditor } from "../../custom-editor.ts";
import type { StatusIndicator } from "../../status-indicator.ts";
import type { ZenStatusMarker } from "../multi-tab/zen-status.ts";
import { composeCompactRow, resolveCompactStatus } from "./compact-status.ts";
import {
	CARD_EDGE_CHROME_COLUMNS,
	cardInnerWidth,
	LABEL_ROOM_MAX,
	renderBottomEdge,
	renderTopEdge,
} from "./editor-card.ts";

/**
 * Narrowest width that keeps the card readable. The card needs two corners, two
 * dashes of frame and room for the working status, which outlives every other
 * label while a turn runs; below this the plain editor is kept.
 */
const MIN_CARD_WIDTH = 10;

/** Left bar glyph and 2-cell prefix (`▎ `) for the borderless compact composer. */
const COMPACT_BAR_GLYPH = "▎";
const COMPACT_PREFIX_WIDTH = 2;
const COMPACT_PREFIX_SPACE = " ".repeat(COMPACT_PREFIX_WIDTH);
/** Narrowest width where the compact bar leaves room for a cursor cell. */
const MIN_COMPACT_WIDTH = 4;

export interface EditorCardChrome {
	/** Tab or session name shown on the right of the top edge. */
	title: string;
	/** Exact usage for the top edge, e.g. `12.3k/200k`; empty hides it. */
	contextText: string;
	/** Paint the context text as a warning: usage is close to the model's limit. */
	contextWarning?: boolean;
	vimMode?: boolean;
	/** Zen focus mode: the tab bar is hidden behind this agent. */
	zenMode?: boolean;
	/** Compact mode: borderless composer with right-aligned status. */
	compactMode?: boolean;
	/** Pre-styled short model name for compact mode. */
	compactModel?: string;
	/** Pre-styled context meter bar for compact mode; falls back to `contextText` when omitted. */
	compactContextMeter?: string;
	/** Background agent tab markers shown in the compact composer's right-aligned status. */
	compactStatusMarkers?: readonly ZenStatusMarker[];
	/** The draft starts with `!`, so it runs as a shell command. */
	shellMode?: boolean;
}

type PromptRenderLayout = { kind: "plain" } | { kind: "card" } | { kind: "compact"; bodyRows: number };

/** NUL-wrapped sentinel identifying the rendered bottom edge among the body rows. */
const SENTINEL = "\u0000";

/** Columns of space between a side border and the body's first cell. */
const BODY_INSET = 1;
/** One body inset as spaces, for the rows that carry no side border of their own. */
const BODY_INSET_TEXT = " ".repeat(BODY_INSET);

export class MixcodePromptEditor extends CustomEditor {
	private chrome: () => EditorCardChrome = () => ({ title: "", contextText: "" });
	/** The embedded working status, tracked because the base class keeps it private. */
	private status: StatusIndicator | undefined;
	private hiddenAbove = 0;
	private hiddenBelow = 0;
	private bottomSentinel = "";
	/** True while the carded or compact render is running, so the base top border is skipped. */
	private cardRendering = false;
	/** Layout used by the last render, so mouse clicks translate to the base editor's rows. */
	private lastRenderLayout: PromptRenderLayout = { kind: "plain" };

	private imageOwner?: () => object;
	private imageCwd?: () => string;
	private readonly drafts = new WeakMap<object, TspComposerImages>();

	enableTspImages(owner: () => object, cwd: () => string): void {
		this.imageOwner = owner;
		this.imageCwd = cwd;
	}

	get tspImages(): TspComposerImages | undefined {
		return this.imageOwner ? this.imagesFor(this.imageOwner()) : undefined;
	}

	imagesFor(owner: object): TspComposerImages | undefined {
		if (!this.imageCwd) return undefined;
		let draft = this.drafts.get(owner);
		if (!draft) {
			draft = new TspComposerImages(this, this.imageCwd);
			this.drafts.set(owner, draft);
		}
		return draft;
	}

	override handleInput(data: string): void {
		const draft = this.tspImages;
		if (draft?.deferInput(data)) return;
		if (
			draft &&
			!this.shouldBlockEditorInput?.() &&
			(data.startsWith("\x1b[200~") || draft.hasImages(this.getText())) &&
			!this.chrome().vimMode
		) {
			if (
				data.startsWith("\x1b[200~") &&
				data.endsWith("\x1b[201~") &&
				!this.getText().trimStart().startsWith("!") &&
				draft.pastePaths(data.slice(6, -6))
			) {
				this.tui.requestRender();
				return;
			}
			if (draft.handleDelete(data)) return;
		}
		super.handleInput(data);
	}

	/** Live card labels; read once per frame, so a caller can hand over current state. */
	setCardChrome(provider: () => EditorCardChrome): void {
		this.chrome = provider;
	}

	/** TSP snapshot of editor text, UTF-16 caret offset, chrome, and active autocomplete menu. */
	getTspEditorSnapshot(): {
		readonly text: string;
		readonly cursorOffset: number;
		readonly placeholder: string;
		readonly vimMode: boolean;
		readonly shellMode: boolean;
		readonly shellExcludeFromContext: boolean;
		readonly sendable: boolean;
		readonly autocomplete?: {
			readonly prefix: string;
			readonly selectedIndex: number;
			readonly items: readonly { readonly value: string; readonly label: string; readonly description?: string }[];
		};
	} {
		const lines = this.getLines();
		const { line, col } = this.getCursor();
		let cursorOffset = 0;
		for (let i = 0; i < line && i < lines.length; i++) {
			cursorOffset += lines[i]!.length + 1;
		}
		cursorOffset += Math.min(col, lines[line]?.length ?? 0);
		const chrome = this.chrome();
		const acList = this.getTspAutocompleteList();
		let autocomplete:
			| {
					readonly prefix: string;
					readonly selectedIndex: number;
					readonly items: readonly {
						readonly value: string;
						readonly label: string;
						readonly description?: string;
					}[];
			  }
			| undefined;
		if (acList) {
			const selected = acList.getSelectedItem();
			const rawItems = acList as unknown as {
				filteredItems?: Array<{ value: string; label: string; description?: string }>;
				selectedIndex?: number;
			};
			const items = Array.isArray(rawItems.filteredItems) ? rawItems.filteredItems : selected ? [selected] : [];
			autocomplete = {
				prefix: this.getTspAutocompletePrefix(),
				selectedIndex: typeof rawItems.selectedIndex === "number" ? rawItems.selectedIndex : 0,
				items,
			};
		}
		const text = this.getText();
		const shellMode = Boolean(chrome.shellMode) || text.trimStart().startsWith("!");
		const shellExcludeFromContext = shellMode && text.trimStart().startsWith("!!");
		return {
			text,
			cursorOffset,
			placeholder: this.getPlaceholder?.() ?? "",
			vimMode: Boolean(chrome.vimMode),
			shellMode,
			shellExcludeFromContext,
			sendable: !this.disableSubmit && !this.tspImages?.busy && !this.shouldBlockEditorInput?.() && !autocomplete,
			...(autocomplete ? { autocomplete } : {}),
		};
	}

	/** Apply a TSP native `edit` event (`from`/`to` UTF-16 offsets) to this editor. */
	handleTspEdit(from: number, to: number, text: string, cursor?: number, expectedLen?: number): boolean {
		const applied = this.applyTspRangeEdit(from, to, text, cursor, expectedLen);
		this.tui.requestRender();
		return applied;
	}

	/** Apply a TSP native `undo` event to this editor. */
	handleTspUndo(): void {
		this.applyTspUndo();
		this.tui.requestRender();
	}

	/** Submit editor text via TSP using full paste-marker expansion and undo-stack reset. */
	handleTspSubmit(text?: string): void {
		if (this.disableSubmit) return;
		this.submitTspText(text);
		this.tui.requestRender();
	}

	/** Apply an item picked from the TSP caret-anchored autocomplete overlay. */
	handleTspAutocompleteSelect(index: number, mode: "confirm" | "fill" = "confirm"): boolean {
		if (mode === "fill") {
			const outcome = this.handleTspAutocompleteConfirm(index);
			if (outcome === "submit") {
				this.onChange?.(this.getText());
			}
			return outcome !== "none";
		}
		const applied = this.applyTspAutocompleteIndex(index);
		if (applied) this.tui.requestRender();
		return applied;
	}

	/** Apply an autocomplete item without auto-submitting so callers (e.g. Home Launcher) can route submission. */
	handleTspAutocompleteConfirm(index: number): "none" | "applied" | "submit" {
		const acList = this.getTspAutocompleteList();
		const snap = this.getTspEditorSnapshot().autocomplete;
		if (!acList || !snap || !Number.isInteger(index) || index < 0 || index >= snap.items.length) {
			return "none";
		}
		acList.setSelectedIndex(index);
		const outcome = this.confirmAutocomplete();
		if (outcome !== "none") this.tui.requestRender();
		return outcome;
	}

	/** Dismiss any open autocomplete popup without triggering outer escape handlers. */
	dismissTspAutocomplete(): void {
		if (this.isShowingAutocomplete()) {
			Editor.prototype.handleInput.call(this, "\x1b");
			this.tui.requestRender();
		}
	}

	/** Exit shell (`!` / `!!`) mode by stripping the leading bang prefix while keeping typed text. */
	exitTspShellMode(): boolean {
		const text = this.getText();
		const match = /^(\s*)(!!?)/.exec(text);
		if (!match) return false;
		const bangStart = match[1]!.length;
		const bangLen = match[2]!.length;
		const cursor = this.getTspCursorOffset();
		const nextCursor = cursor <= bangStart ? cursor : Math.max(bangStart, cursor - bangLen);
		this.applyTspRangeEdit(bangStart, bangStart + bangLen, "", nextCursor);
		this.dismissTspAutocomplete();
		this.tui.requestRender();
		return true;
	}

	/** Insert a literal newline at the caret (used by the fullscreen TSP draft sheet). */
	handleTspDraftNewline(): void {
		const offset = this.getTspCursorOffset();
		this.applyTspRangeEdit(offset, offset, "\n", offset + 1);
		this.dismissTspAutocomplete();
		this.tui.requestRender();
	}

	/**
	 * Forward raw editing keys from the fullscreen TSP draft sheet straight to the base
	 * `Editor`, bypassing app-level shortcuts and invisible autocomplete menus.
	 */
	handleTspDraftInput(data: string): void {
		const draft = this.tspImages;
		if (draft?.deferInput(data)) return;
		if (
			draft &&
			!this.shouldBlockEditorInput?.() &&
			(data.startsWith("\x1b[200~") || draft.hasImages(this.getText())) &&
			!this.chrome().vimMode
		) {
			if (
				data.startsWith("\x1b[200~") &&
				data.endsWith("\x1b[201~") &&
				!this.getText().trimStart().startsWith("!") &&
				draft.pastePaths(data.slice(6, -6))
			) {
				this.tui.requestRender();
				return;
			}
			if (draft.handleDelete(data)) return;
		}
		this.dismissTspAutocomplete();
		Editor.prototype.handleInput.call(this, data);
		this.dismissTspAutocomplete();
		this.tui.requestRender();
	}

	override setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void {
		super.setWorkingStatusIndicator(indicator);
		this.status = indicator;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		this.hiddenAbove = hiddenLineCount;
		// The card builds its own top edge and discards this row, so the working
		// status it would embed here is drawn once, by the card, instead of twice.
		if (this.cardRendering) return this.borderColor("─".repeat(Math.max(0, width)));
		return super.renderTopBorder(width, hiddenLineCount);
	}

	protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
		this.hiddenBelow = hiddenLineCount;
		this.bottomSentinel = `${SENTINEL}${super.renderBottomBorder(width, hiddenLineCount)}${SENTINEL}`;
		return this.bottomSentinel;
	}

	override render(width: number): string[] {
		const chrome = this.chrome();
		// Vim mode locks the composer to a reading surface: a caret would claim the
		// typing the modal surface swallows.
		this.cursorVisible = !chrome.vimMode;
		if (chrome.compactMode) return this.renderCompact(width, chrome);
		if (width < MIN_CARD_WIDTH) return this.renderPlain(width);

		const innerWidth = cardInnerWidth(width, BODY_INSET);
		const captured = this.renderInnerLines(innerWidth);
		if (!captured) return this.renderPlain(width);

		this.lastRenderLayout = { kind: "card" };
		const { body, completion } = captured;
		const frame = this.borderColor;

		const title = theme.fg("accent", chrome.title);
		const context = chrome.contextText ? theme.fg(chrome.contextWarning ? "warning" : "dim", chrome.contextText) : "";
		// A status in the title slot leaves the edge no separate mode label.
		const { label, asTitle } = this.topLabel(width, chrome);
		const top = renderTopEdge(width, asTitle ? label : title, context, frame, asTitle ? "" : label);

		const hint = !chrome.vimMode && this.hiddenBelow > 0 ? theme.fg("dim", `↓ ${this.hiddenBelow} more`) : "";
		const bottom = renderBottomEdge(width, hint, frame);

		const side = frame("│");
		return [
			top,
			...body.map((line) => `${side}${BODY_INSET_TEXT}${theme.fg("text", line)}${side}`),
			bottom,
			// The menu carries no side border, so it repeats the inset itself to start its
			// first cell where the body's starts.
			...completion.map((line) => `${BODY_INSET_TEXT} ${line} `),
		];
	}

	/**
	 * The card and compact bar shift the editing surface right (and compact drops
	 * the top and bottom border rows), so clicks are translated before the base
	 * editor sees them.
	 */
	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		switch (this.lastRenderLayout.kind) {
			case "plain":
				return super.handleMouse(event);
			case "card":
				return super.handleMouse({
					...event,
					x: event.x - 1 - BODY_INSET,
					width: cardInnerWidth(event.width, BODY_INSET),
				});
			case "compact": {
				const bodyRows = this.lastRenderLayout.bodyRows;
				// Base Editor expects row 0 = top border, rows 1..bodyRows = body,
				// row bodyRows+1 = bottom border, rows bodyRows+2.. = autocomplete.
				const y = event.y < bodyRows ? event.y + 1 : event.y + 2;
				return super.handleMouse({
					...event,
					x: event.x - COMPACT_PREFIX_WIDTH,
					y,
					width: Math.max(1, event.width - COMPACT_PREFIX_WIDTH),
				});
			}
		}
	}

	/**
	 * Borderless compact layout: 1-column colored left bar, no top/bottom borders,
	 * and an auto-yielding right-aligned status on the last visible body row.
	 */
	private renderCompact(width: number, chrome: EditorCardChrome): string[] {
		if (width < MIN_COMPACT_WIDTH) return this.renderPlain(width);
		const innerWidth = Math.max(1, width - COMPACT_PREFIX_WIDTH);
		const captured = this.renderInnerLines(innerWidth);
		if (!captured) return this.renderPlain(width);

		const { body, completion } = captured;
		this.lastRenderLayout = { kind: "compact", bodyRows: body.length };
		const prefix = `${this.borderColor(COMPACT_BAR_GLYPH)} `;
		const paintBody = (text: string) => theme.fg("text", text);
		const lastRow = body.length - 1;
		const context =
			chrome.compactContextMeter ??
			(chrome.contextText ? theme.fg(chrome.contextWarning ? "warning" : "dim", chrome.contextText) : "");
		const activeStatus = this.embedWorkingStatus ? this.status : undefined;
		const statusFull = activeStatus ? activeStatus.renderInBorder(innerWidth) : "";
		const statusSpinner = activeStatus ? activeStatus.renderSpinnerInBorder(innerWidth) : "";
		const badges = this.compactBadgeText(chrome);

		const renderedBody = body.map((line, index) => {
			if (index !== lastRow) return `${prefix}${paintBody(line)}`;
			return composeCompactRow(prefix, line, innerWidth, paintBody, (maxWidth) =>
				resolveCompactStatus(maxWidth, {
					statusFull,
					statusSpinner,
					statusMarkers: chrome.compactStatusMarkers,
					model: chrome.compactModel,
					context,
					badges,
				}),
			);
		});
		return [...renderedBody, ...completion.map((line) => `${COMPACT_PREFIX_SPACE}${line}`)];
	}

	private renderPlain(width: number): string[] {
		this.lastRenderLayout = { kind: "plain" };
		return super.render(width).map(withoutSentinel);
	}

	/** Render the base editor at `innerWidth` and split out its body and completion rows. */
	private renderInnerLines(innerWidth: number): { body: string[]; completion: string[] } | undefined {
		this.cardRendering = true;
		let lines: string[];
		try {
			lines = super.render(innerWidth);
		} finally {
			this.cardRendering = false;
		}
		const bottomIndex = lines.indexOf(this.bottomSentinel, 1);
		// No bottom edge means the base editor changed shape; callers fall back unframed.
		if (bottomIndex < 0) return undefined;
		return {
			body: lines.slice(1, bottomIndex),
			completion: lines.slice(bottomIndex + 1),
		};
	}

	/** Mode and scroll badges carried by the compact right-aligned status. */
	private compactBadgeText(chrome: EditorCardChrome): string {
		const base = this.badgeText(chrome);
		if (chrome.vimMode || this.hiddenBelow <= 0) return base;
		const below = theme.fg("dim", `↓ ${this.hiddenBelow}`);
		return base ? `${base} ${below}` : below;
	}

	/**
	 * Left side of the top edge: the mode badges, the working status while a turn
	 * runs, and both while they fit together.
	 *
	 * The status degrades rather than disappearing: the message first, then the
	 * spinner, then a truncated spinner. The badges are dropped before the status,
	 * because a turn in flight is what this row is there to report, and when the
	 * status still cannot share the edge with the name it takes the name's slot.
	 */
	private topLabel(width: number, chrome: EditorCardChrome): { label: string; asTitle: boolean } {
		const badges = this.badgeText(chrome);
		if (!this.embedWorkingStatus || !this.status) return { label: badges, asTitle: false };
		const available = Math.max(0, width - CARD_EDGE_CHROME_COLUMNS);
		// One column more is left to the edge's own spacing around the status text.
		const statusWidth = Math.max(1, width - CARD_EDGE_CHROME_COLUMNS - 1);
		const full = this.status.renderInBorder(statusWidth);
		const spinner = this.status.renderSpinnerInBorder(statusWidth);
		// Richest layout first: badges beside the message, the message, badges beside
		// the spinner, then the spinner alone.
		const candidates: string[] = [];
		for (const part of [full, spinner]) {
			if (visibleWidth(part) === 0) continue;
			if (badges) candidates.push(`${badges} ${part}`);
			candidates.push(part);
		}
		for (const candidate of candidates) {
			if (labelFits(candidate, chrome.title, available)) return { label: candidate, asTitle: false };
		}
		// Title slot: the edge keeps ` label ` while the corners and one dash fit.
		const room = available - 2;
		if (room < 1 || visibleWidth(spinner) === 0) return { label: badges, asTitle: false };
		return {
			label: visibleWidth(spinner) <= room ? spinner : truncateToWidth(spinner, room, ""),
			asTitle: true,
		};
	}

	/** Mode badges for the top edge: vim, shell or zen mode, and the hidden-row count. */
	private badgeText(chrome: EditorCardChrome): string {
		const badges: string[] = [];
		if (chrome.vimMode) badges.push(theme.bg("selectedBg", theme.fg("borderAccent", theme.bold(" VIM "))));
		else if (chrome.shellMode) badges.push(theme.bg("selectedBg", theme.fg("bashMode", theme.bold(" SHELL "))));
		if (chrome.zenMode) badges.push(theme.fg("dim", "· ZEN"));
		if (this.hiddenAbove > 0) badges.push(theme.fg("dim", `↑ ${this.hiddenAbove}`));
		return badges.join(" ");
	}
}

/** The sentinel is a row marker for the carded path only; it must never reach the screen. */
function withoutSentinel(line: string): string {
	return line.replaceAll(SENTINEL, "");
}

/** True when a left label still leaves room for the title and its dashes. */
function labelFits(label: string, title: string, available: number): boolean {
	const padded = visibleWidth(label) + 2;
	const titleRoom = Math.min(visibleWidth(title), LABEL_ROOM_MAX);
	return padded + titleRoom + 1 <= available;
}
