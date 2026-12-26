/**
 * Universal TSP projector for extension widgets (`setWidget(key, ...)`).
 *
 * Works identically for every third-party or built-in extension with zero plugin-specific
 * hardcoding:
 * - Converts standard ANSI SGR output + active Pi theme escapes into Tern semantic `text`
 *   spans (`wrap: "word"`) so widgets inherit Tern's Geist sans typography, calm dark/light
 *   theme colors, and never split tokens mid-word across a rigid terminal column grid.
 * - Automatically detects boxed frames, columnar tables, block-drawing charts, and
 *   background-highlighted output, routing them to Tern's reflowing `ansi` kind instead.
 * - Reuses TUI's `planInlineWidgetBlock` row-budget & hysteresis planner so tall or numerous
 *   widgets auto-collapse by priority, sync bidirectionally with `/widgets`, clamp tall
 *   single cards with a `Show N more lines` disclosure, and degrade to a 1-row summary bar
 *   under extreme height pressure.
 */

import {
	Box,
	type Component,
	Container,
	dispatchMouseEvent,
	isTspRenderable,
	type TspEvent,
	type TspNode,
	type TspRenderable,
	type TspRenderContext,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { stripAnsi } from "../../../../utils/ansi.ts";
import {
	createInlineWidgetTabState,
	type InlineWidgetEntry,
	type InlineWidgetTabState,
	planInlineWidgetBlock,
} from "../../components/mixcode/inline-widgets/inline-widgets.ts";
import { type ThemeColor, theme } from "../../theme/theme.ts";
import { namespaceTspNode } from "./chat-projector.ts";
import { sanitizeTuiRows } from "./overlay-projector.ts";

/** Visible lines shown inside an expanded section before the single-widget disclosure button. */
export const TSP_WIDGET_CARD_PREVIEW_LINES = 5;
/** TSP action name emitted when a clickable widget body row is clicked. */
export const TSP_WIDGET_ROW_CLICK_ACTION = "widget-row-click";
/** Action prefix for collapsing a single widget from a row control or context menu. */
const TSP_WIDGET_COLLAPSE_PREFIX = "widget-collapse:";
/** Action prefix for expanding a single widget from a context menu. */
const TSP_WIDGET_EXPAND_PREFIX = "widget-expand:";
/** Maximum scroll viewport height (in lines) when a single long widget body is expanded. */
const TSP_WIDGET_EXPANDED_MAX_LINES = 14;
/** Generous render width for prose widgets so `Text` containers do not pre-wrap early. */
const PROSE_WIDGET_MIN_RENDER_COLS = 160;
/** Max ANSI line span cache entries (invalidated whenever the active Pi theme changes). */
const MAX_LINE_SPAN_CACHE = 512;
/** Pure decorative horizontal rule lines (e.g. DynamicBorder) are not click targets. */
const DECORATIVE_RULE_LINE_RE = /^[─━═┄┈╌╍\-_]+$/;
/** Self-identifying leading label prefix on a single-line widget (e.g. `ps: `, `ci — `). */
const LEADING_SELF_LABEL_RE = /^[a-z0-9._-]{1,12}\s*[:—–-]\s+\S/i;
/** Priority ranking for Tern `status` strip segments so critical states stay visible when narrow. */
const WIDGET_STATUS_PRIORITY: Record<TspWidgetStatusMark, number> = {
	error: 50,
	live: 40,
	warning: 30,
	success: 20,
	idle: 10,
};
const WIDGET_STATUS_LABEL: Record<TspWidgetStatusMark, string> = {
	error: "Error",
	live: "Active",
	warning: "Warning",
	success: "OK",
	idle: "Idle",
};
const WIDGET_STATUS_TONE: Record<TspWidgetStatusMark, string> = {
	error: "error",
	live: "accent",
	warning: "warning",
	success: "success",
	idle: "neutral",
};
/** Compact drawer button switches to count-only below this dock column width. */
const COMPACT_STRIP_COLS = 64;

export interface TspWidgetItem {
	readonly id: string;
	readonly component: Component;
}

export interface TspWidgetRowHit {
	readonly component: Component;
	/** Zero-based row index inside the widget component's own `render(width)` output. */
	readonly row: number;
	/** Render width used for the component's last render, forwarded as `event.width`. */
	readonly width: number;
	/** Total row count of the component's last render, forwarded as `event.height`. */
	readonly height: number;
}

export interface TspWidgetSpan {
	readonly t: string;
	readonly s?: string;
	readonly href?: string;
}

export interface TspWidgetEventHandlers {
	readonly onToggleWidgetCollapsed?: (key: string, collapsed: boolean) => void;
}

export interface TspDockWidgetsInput {
	readonly tabId: string;
	readonly widgets: readonly TspWidgetItem[];
	readonly inlineState?: InlineWidgetTabState;
	readonly availableDockCols?: number;
	readonly context: TspRenderContext;
}

export type TspWidgetStatusMark = "live" | "error" | "warning" | "success" | "idle";

/** Extract the bare extension widget key from an `above.<key>` / `below.<key>` dock id. */
export function extractWidgetKey(id: string): string {
	if (id.startsWith("above.")) return id.slice("above.".length);
	if (id.startsWith("below.")) return id.slice("below.".length);
	return id;
}

/** Stable, TSP-safe node suffix for arbitrary extension widget keys. */
function safeWidgetIdSegment(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_");
	if (cleaned === raw && cleaned.length > 0 && cleaned.length <= 64) return cleaned;
	let hash = 2166136261;
	for (let i = 0; i < raw.length; i++) {
		hash ^= raw.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	const prefix = cleaned.slice(0, 32) || "w";
	return `${prefix}_${(hash >>> 0).toString(36)}`;
}

/**
 * Row budget for docked TSP widgets, proportional to viewport height so the
 * composer and chat transcript always keep comfortable breathing room.
 */
export function tspDockWidgetBudget(viewportRows: number): number {
	const rows = Math.max(0, Math.floor(viewportRows));
	if (rows <= 12) return 1;
	return Math.max(2, Math.min(12, Math.floor((rows - 14) * 0.45)));
}

// ============================================================================
// Universal ANSI SGR → Tern Semantic Spans Converter
// ============================================================================

const THEME_TOKEN_TO_TERN: readonly (readonly [ThemeColor, string])[] = [
	["accent", "accent"],
	["success", "success"],
	["error", "error"],
	["warning", "warning"],
	["muted", "muted"],
	["dim", "dim"],
	["text", ""],
	["mdLink", "link"],
	["mdCode", "code"],
	["mdCodeBlock", "code"],
	["mdHeading", "strong"],
	["toolTitle", "strong"],
	["toolDiffAdded", "success"],
	["toolDiffRemoved", "error"],
	["toolDiffContext", "muted"],
	["thinkingLow", "info"],
	["thinkingMedium", "accent"],
	["thinkingHigh", "warning"],
	["thinkingXhigh", "error"],
	["thinkingMax", "error"],
	["thinkingOff", "dim"],
	["thinkingMinimal", "muted"],
	["thinkingText", "muted"],
	["syntaxKeyword", "info"],
	["syntaxType", "info"],
	["syntaxString", "success"],
	["syntaxNumber", "num"],
	["syntaxFunction", "accent"],
	["syntaxComment", "muted"],
	["syntaxOperator", "muted"],
	["syntaxPunctuation", "muted"],
	["borderAccent", "accent"],
	["borderMuted", "dim"],
	["border", "muted"],
	["customMessageLabel", "accent"],
	["mdListBullet", "accent"],
	["mdQuote", "muted"],
	["mdQuoteBorder", "muted"],
	["mdLinkUrl", "muted"],
	["bashMode", "warning"],
	["userMessageText", ""],
	["customMessageText", ""],
	["toolOutput", ""],
	["syntaxVariable", ""],
];

interface ThemeAnsiLookup {
	readonly fingerprint: string;
	readonly dark: boolean;
	readonly bySgr: ReadonlyMap<string, string>;
}

let cachedThemeLookup: ThemeAnsiLookup | undefined;

function extractLeadingSgrParam(ansi: string): string | undefined {
	const match = /^\x1b\[([0-9;:]+)m/.exec(ansi);
	return match?.[1]?.replace(/:/g, ";");
}

function getActiveThemeAnsiLookup(darkFallback: boolean): ThemeAnsiLookup {
	try {
		const accentSeq = theme.fg("accent", "\u0000");
		const dimSeq = theme.fg("dim", "\u0000");
		const mutedSeq = theme.fg("muted", "\u0000");
		const successSeq = theme.fg("success", "\u0000");
		const errorSeq = theme.fg("error", "\u0000");
		const dark = theme.appearance === "dark";
		const fingerprint = `${dark ? "d" : "l"}|${accentSeq}|${dimSeq}|${mutedSeq}|${successSeq}|${errorSeq}`;
		if (cachedThemeLookup && cachedThemeLookup.fingerprint === fingerprint) {
			return cachedThemeLookup;
		}
		const bySgr = new Map<string, string>();
		for (const [token, ternToken] of THEME_TOKEN_TO_TERN) {
			const prefix = theme.fg(token, "\u0000").split("\u0000")[0] ?? "";
			const param = extractLeadingSgrParam(prefix);
			if (!param || param === "39") continue;
			if (!bySgr.has(param)) {
				bySgr.set(param, ternToken);
			}
		}
		cachedThemeLookup = { fingerprint, dark, bySgr };
		return cachedThemeLookup;
	} catch {
		const fingerprint = `fallback|${darkFallback ? "d" : "l"}`;
		if (cachedThemeLookup && cachedThemeLookup.fingerprint === fingerprint) {
			return cachedThemeLookup;
		}
		cachedThemeLookup = { fingerprint, dark: darkFallback, bySgr: new Map() };
		return cachedThemeLookup;
	}
}

function classifyRgbToTernToken(r: number, g: number, b: number, dark: boolean): string {
	const rn = r / 255;
	const gn = g / 255;
	const bn = b / 255;
	const max = Math.max(rn, gn, bn);
	const min = Math.min(rn, gn, bn);
	const delta = max - min;
	const lightness = (max + min) / 2;
	const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));

	// Neutral gray scale → plain / muted / dim relative to dark or light surface.
	if (saturation < 0.16 || delta < 0.08) {
		if (dark) {
			if (lightness < 0.42) return "dim";
			if (lightness < 0.68) return "muted";
			return "";
		}
		if (lightness > 0.64) return "dim";
		if (lightness > 0.38) return "muted";
		return "";
	}

	let hue = 0;
	if (delta !== 0) {
		if (max === rn) hue = ((gn - bn) / delta) % 6;
		else if (max === gn) hue = (bn - rn) / delta + 2;
		else hue = (rn - gn) / delta + 4;
		hue = Math.round(hue * 60);
		if (hue < 0) hue += 360;
	}

	if (hue >= 340 || hue < 20) return "error";
	if (hue < 68) return "warning";
	if (hue < 165) return "success";
	if (hue < 252) return "info";
	return "accent";
}

function classifyAnsi256ToTernToken(code: number, dark: boolean): string {
	if (code < 0 || code > 255) return "";
	if (code < 16) {
		switch (code) {
			case 0:
			case 8:
				return "dim";
			case 1:
			case 9:
				return "error";
			case 2:
			case 10:
				return "success";
			case 3:
			case 11:
				return "warning";
			case 4:
			case 12:
			case 6:
			case 14:
				return "info";
			case 5:
			case 13:
				return "accent";
			case 7:
				return "muted";
			default:
				return "";
		}
	}
	if (code >= 232) {
		const gray = 8 + (code - 232) * 10;
		return classifyRgbToTernToken(gray, gray, gray, dark);
	}
	const idx = code - 16;
	const r = Math.floor(idx / 36);
	const g = Math.floor((idx % 36) / 6);
	const b = idx % 6;
	const toChannel = (v: number) => (v === 0 ? 0 : 55 + v * 40);
	return classifyRgbToTernToken(toChannel(r), toChannel(g), toChannel(b), dark);
}

function classifyStandardFgCode(code: number): string {
	switch (code) {
		case 30:
		case 90:
			return "dim";
		case 31:
		case 91:
			return "error";
		case 32:
		case 92:
			return "success";
		case 33:
		case 93:
			return "warning";
		case 34:
		case 94:
		case 36:
		case 96:
			return "info";
		case 35:
		case 95:
			return "accent";
		case 37:
			return "muted";
		default:
			return "";
	}
}

export interface ParsedAnsiLine {
	readonly spans: readonly TspWidgetSpan[];
	readonly plain: string;
	readonly indentLevel: number;
	readonly hasBackgroundColor: boolean;
	readonly dominantTone: TspWidgetStatusMark | undefined;
}

interface SgrStyleState {
	fg: string;
	bold: boolean;
	dim: boolean;
	italic: boolean;
	strike: boolean;
	href: string;
}

function composeSpanStyle(state: SgrStyleState): string {
	const tokens: string[] = [];
	if (state.bold) tokens.push("strong");
	if (state.italic) tokens.push("em");
	if (state.strike) tokens.push("del");
	if (state.fg) {
		tokens.push(state.fg);
	} else if (state.dim && !state.strike) {
		tokens.push("dim");
	}
	return tokens.join(" ");
}

function appendSpan(out: TspWidgetSpan[], text: string, s: string, href: string): void {
	if (!text) return;
	const prev = out[out.length - 1];
	if (prev && (prev.s ?? "") === s && (prev.href ?? "") === href) {
		out[out.length - 1] = {
			t: prev.t + text,
			...(s ? { s } : {}),
			...(href ? { href } : {}),
		};
		return;
	}
	out.push({
		t: text,
		...(s ? { s } : {}),
		...(href ? { href } : {}),
	});
}

function parseSgrNumbers(raw: string): number[] {
	if (!raw) return [0];
	const normalized = raw.replace(/:/g, ";");
	const parts = normalized.split(";");
	const nums: number[] = [];
	for (const part of parts) {
		if (part === "") {
			nums.push(0);
		} else {
			const value = Number.parseInt(part, 10);
			if (Number.isFinite(value)) nums.push(value);
		}
	}
	return nums.length > 0 ? nums : [0];
}

/**
 * Convert one ANSI-styled widget line into Tern semantic spans plus layout metadata.
 * Strips leading horizontal whitespace into `indentLevel` (for clean hanging-indent wrapping).
 */
export function parseAnsiWidgetLine(line: string, dark = true, lookupOverride?: ThemeAnsiLookup): ParsedAnsiLine {
	const lookup = lookupOverride ?? getActiveThemeAnsiLookup(dark);
	const state: SgrStyleState = { fg: "", bold: false, dim: false, italic: false, strike: false, href: "" };
	const rawSpans: TspWidgetSpan[] = [];
	let hasBackgroundColor = false;
	let plain = "";

	let i = 0;
	let textStart = 0;

	const flushText = (end: number) => {
		if (end <= textStart) return;
		const chunk = line.slice(textStart, end);
		plain += chunk;
		appendSpan(rawSpans, chunk, composeSpanStyle(state), state.href);
	};

	while (i < line.length) {
		if (line.charCodeAt(i) !== 0x1b) {
			i++;
			continue;
		}
		flushText(i);
		const next = line.charCodeAt(i + 1);
		if (next === 0x5b /* [ CSI */) {
			let j = i + 2;
			while (j < line.length && (line.charCodeAt(j) < 0x40 || line.charCodeAt(j) > 0x7e)) {
				j++;
			}
			const finalByte = j < line.length ? line[j] : "";
			const body = line.slice(i + 2, j);
			if (finalByte === "m") {
				const nums = parseSgrNumbers(body);
				for (let k = 0; k < nums.length; k++) {
					const code = nums[k]!;
					if (code === 0) {
						state.fg = "";
						state.bold = false;
						state.dim = false;
						state.italic = false;
						state.strike = false;
					} else if (code === 1) {
						state.bold = true;
					} else if (code === 2) {
						state.dim = true;
					} else if (code === 3) {
						state.italic = true;
					} else if (code === 7) {
						hasBackgroundColor = true;
					} else if (code === 9) {
						state.strike = true;
					} else if (code === 22) {
						state.bold = false;
						state.dim = false;
					} else if (code === 23) {
						state.italic = false;
					} else if (code === 29) {
						state.strike = false;
					} else if (code === 39) {
						state.fg = "";
					} else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
						const mapped = lookup.bySgr.get(String(code));
						state.fg = mapped !== undefined ? mapped : classifyStandardFgCode(code);
					} else if (code === 38) {
						const mode = nums[k + 1];
						if (mode === 5 && k + 2 < nums.length) {
							const n = nums[k + 2]!;
							const key = `38;5;${n}`;
							const mapped = lookup.bySgr.get(key);
							state.fg = mapped !== undefined ? mapped : classifyAnsi256ToTernToken(n, lookup.dark);
							k += 2;
						} else if (mode === 2 && k + 4 < nums.length) {
							// Handle optional colorspace slot when colon-delimited (`38:2::r:g:b`)
							const hasColorSpace = body.includes("::") && k + 5 < nums.length;
							const offset = hasColorSpace ? 1 : 0;
							const r = nums[k + 2 + offset]!;
							const g = nums[k + 3 + offset]!;
							const b = nums[k + 4 + offset]!;
							const key = `38;2;${r};${g};${b}`;
							const mapped = lookup.bySgr.get(key);
							state.fg = mapped !== undefined ? mapped : classifyRgbToTernToken(r, g, b, lookup.dark);
							k += 4 + offset;
						}
					} else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
						hasBackgroundColor = true;
					} else if (code === 48) {
						hasBackgroundColor = true;
						const mode = nums[k + 1];
						if (mode === 5) k += 2;
						else if (mode === 2) k += body.includes("::") ? 5 : 4;
					}
				}
			}
			i = j < line.length ? j + 1 : line.length;
			textStart = i;
		} else if (next === 0x5d /* ] OSC */) {
			let j = i + 2;
			let end = line.length;
			while (j < line.length) {
				const ch = line.charCodeAt(j);
				if (ch === 0x07) {
					end = j + 1;
					break;
				}
				if (ch === 0x1b && line.charCodeAt(j + 1) === 0x5c) {
					end = j + 2;
					break;
				}
				j++;
			}
			const content = line.slice(i + 2, j);
			if (content.startsWith("8;")) {
				const sep = content.indexOf(";", 2);
				const rawHref = sep >= 0 ? content.slice(sep + 1) : "";
				state.href = /^(?:https?:|mailto:|file:)/i.test(rawHref) && !/\p{Cc}/u.test(rawHref) ? rawHref : "";
			}
			i = end;
			textStart = i;
		} else if (next === 0x5f /* _ APC */) {
			let j = i + 2;
			while (j < line.length) {
				const ch = line.charCodeAt(j);
				if (ch === 0x07) {
					j++;
					break;
				}
				if (ch === 0x1b && line.charCodeAt(j + 1) === 0x5c) {
					j += 2;
					break;
				}
				j++;
			}
			i = j;
			textStart = i;
		} else {
			i += 2;
			textStart = i;
		}
	}
	flushText(line.length);

	// Convert leading whitespace and tree-rail prefixes (`│   ⎿`, `├─ `, `└─ `) into
	// clean hanging-indent levels so prose widgets look native without jagged ASCII rails.
	let leadingSpaces = 0;
	for (let p = 0; p < plain.length; p++) {
		const ch = plain[p];
		if (ch === " ") leadingSpaces++;
		else if (ch === "\t") leadingSpaces += 2;
		else break;
	}
	let indentLevel = Math.min(4, Math.floor(leadingSpaces / 2));

	let spans: TspWidgetSpan[] = rawSpans;
	let trimChars = 0;
	for (let p = 0; p < plain.length && (plain[p] === " " || plain[p] === "\t"); p++) trimChars++;

	// Only strip leading tree-rail prefixes (`├─ `, `└─ `, `│  ⎿  `) when followed by content.
	const afterSpace = plain.slice(trimChars);
	const treeBranchMatch = /^([├└]─\s+)/.exec(afterSpace);
	const treeSubMatch = /^(?:│\s+)?(⎿\s*)/.exec(afterSpace);
	let prependSubMarker = false;
	if (treeBranchMatch && afterSpace.length > treeBranchMatch[1]!.length) {
		trimChars += treeBranchMatch[1]!.length;
		indentLevel = Math.max(1, indentLevel);
	} else if (treeSubMatch && afterSpace.length > treeSubMatch[0]!.length) {
		trimChars += treeSubMatch[0]!.length;
		indentLevel = Math.min(4, Math.max(2, indentLevel + 1));
		prependSubMarker = true;
	}

	if (trimChars > 0) {
		let toTrim = trimChars;
		spans = [];
		for (const span of rawSpans) {
			if (toTrim <= 0) {
				spans.push(span);
				continue;
			}
			if (span.t.length <= toTrim) {
				toTrim -= span.t.length;
				continue;
			}
			spans.push({ ...span, t: span.t.slice(toTrim) });
			toTrim = 0;
		}
	}
	if (prependSubMarker) {
		spans = [{ t: "↳ ", s: "dim" }, ...spans];
	}

	// Trim trailing whitespace on the last span so lines don't wrap empty padding.
	if (spans.length > 0) {
		const last = spans[spans.length - 1]!;
		const trimmedEnd = last.t.trimEnd();
		if (trimmedEnd !== last.t) {
			spans = trimmedEnd ? [...spans.slice(0, -1), { ...last, t: trimmedEnd }] : spans.slice(0, -1);
		}
	}

	// Turn inline backtick tokens (`` `file.ts` ``) inside prose spans into Tern `code` chips.
	spans = enrichBacktickCodeSpans(spans);

	let dominantTone: TspWidgetStatusMark | undefined;
	for (const span of spans) {
		const s = span.s ?? "";
		if (s.includes("error")) {
			dominantTone = "error";
			break;
		}
		if (s.includes("warning") && dominantTone !== "live") dominantTone = "warning";
		else if (s.includes("accent") && !dominantTone) dominantTone = "live";
		else if (s.includes("success") && !dominantTone) dominantTone = "success";
	}

	return {
		spans,
		plain: plain.trimEnd(),
		indentLevel,
		hasBackgroundColor,
		dominantTone,
	};
}

function enrichBacktickCodeSpans(spans: readonly TspWidgetSpan[]): TspWidgetSpan[] {
	let hasBacktick = false;
	for (const span of spans) {
		if (!span.href && span.t.includes("`")) {
			hasBacktick = true;
			break;
		}
	}
	if (!hasBacktick) return [...spans];

	const out: TspWidgetSpan[] = [];
	const re = /`([^`\r\n]{1,64})`/g;
	for (const span of spans) {
		if (span.href || !span.t.includes("`")) {
			out.push(span);
			continue;
		}
		let lastIndex = 0;
		re.lastIndex = 0;
		let match: RegExpExecArray | null = re.exec(span.t);
		while (match !== null) {
			if (match.index > lastIndex) {
				out.push({ ...span, t: span.t.slice(lastIndex, match.index) });
			}
			out.push({ t: match[1]!, s: "code" });
			lastIndex = match.index + match[0]!.length;
			match = re.exec(span.t);
		}
		if (lastIndex < span.t.length) {
			out.push({ ...span, t: span.t.slice(lastIndex) });
		}
	}
	return out;
}

// ============================================================================
// Box / Table Detection & Generic Header / Status Extraction
// ============================================================================

const BLOCK_GRAPHICS_RE = /[▀▁▂▃▄▅▆▇█▉▊▋▌▍▎▏▐░▒▓]/;
const BOX_FRAME_CORNER_RE = /[┌┐╭╮╰╯╔╗╚╝╠╣╦╩╬╞╡╤╧╪][─═]|[─═]{3,}|[│┃║]\s*$/;
const SPINNER_GLYPH_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✳✽◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷]/;
const LEADING_BULLET_RE = /^[●○◉◌•▸▾◆◇▪▫✦★✳✽⠋-⣿\s]+/;
const LEADING_HEADER_DOT_RE = /^\s*[●○◉◌•▸▾◆◇]/;
const TREE_CONNECTOR_PREFIX_RE = /^\s*(?:[├└│]\s*[─]?\s*|⎿\s*)+/;

export type TspWidgetRenderMode = "prose" | "rigid-rows" | "elastic-ansi";

/**
 * Classify widget output into one of three wrap-safe rendering pipelines:
 * - `"rigid-rows"`: box frames, multi-column tables, or background-highlighted grids that
 *   shatter if soft-wrapped; rendered via non-rewrapping `rows` inside a horizontal scroll box.
 * - `"elastic-ansi"`: block-drawing bars/sparklines without rigid frames; rendered via
 *   reflowing `ansi` and re-measured at the exact container column width on resize.
 * - `"prose"`: normal text, status lists, and trees; rendered as Geist semantic `text` spans.
 */
export function classifyWidgetRenderMode(parsedLines: readonly ParsedAnsiLine[]): TspWidgetRenderMode {
	let tabularRows = 0;
	let hasBlockGraphics = false;
	for (const parsed of parsedLines) {
		if (parsed.hasBackgroundColor) return "rigid-rows";
		const plain = parsed.plain;
		if (!plain.trim()) continue;
		if (BOX_FRAME_CORNER_RE.test(plain)) return "rigid-rows";
		if (BLOCK_GRAPHICS_RE.test(plain)) hasBlockGraphics = true;
		const trimmed = plain.trim();
		const multiSpaceGaps = trimmed.match(/ {3,}/g);
		if (multiSpaceGaps && multiSpaceGaps.length >= 2) {
			tabularRows++;
		}
	}
	if (tabularRows >= 2) return "rigid-rows";
	if (hasBlockGraphics) return "elastic-ansi";
	return "prose";
}

/**
 * Decide whether a widget's output relies on monospace column geometry (box frames,
 * block-drawing bars/sparklines, aligned multi-column tables, or background fills).
 */
export function needsMonospaceAnsi(parsedLines: readonly ParsedAnsiLine[]): boolean {
	return classifyWidgetRenderMode(parsedLines) !== "prose";
}

function measureRigidCols(lines: readonly string[]): number {
	let max = 20;
	for (const line of lines) {
		const width = visibleWidth(line);
		if (width > max) max = width;
	}
	return Math.min(200, max);
}

interface AnalyzedWidget {
	readonly title: string;
	readonly headerMetaExpanded?: string;
	readonly headerMetaCollapsed?: string;
	readonly status: TspWidgetStatusMark;
	readonly bodyStartIndex: number;
}

function compactPreviewText(text: string, maxChars = 72): string {
	const cleaned = text
		.replace(TREE_CONNECTOR_PREFIX_RE, "")
		.replace(LEADING_BULLET_RE, "")
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

const UPPER_ACRONYMS = new Set([
	"ci",
	"ui",
	"ux",
	"db",
	"io",
	"id",
	"pr",
	"mr",
	"qa",
	"cd",
	"cpu",
	"gpu",
	"ram",
	"api",
	"rpc",
	"ssh",
	"sql",
	"mcp",
	"tsp",
	"tui",
	"llm",
]);

function formatWidgetTitle(key: string): string {
	const cleaned = key.trim();
	if (!cleaned) return "Widget";
	// Preserve keys that already have intentional mixed/upper casing (e.g. `CI`, `gitStatus`).
	if (/[A-Z]/.test(cleaned)) return cleaned;
	return cleaned
		.split(/[-_.\s]+/)
		.filter((part) => part.length > 0)
		.map((part) =>
			UPPER_ACRONYMS.has(part.toLowerCase()) ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1),
		)
		.join(" ");
}

function analyzeWidgetContent(key: string, parsedLines: readonly ParsedAnsiLine[]): AnalyzedWidget {
	const rawKey = key.trim() || "Widget";
	const title = formatWidgetTitle(rawKey);
	const firstPlain = parsedLines[0]?.plain.trim() ?? "";
	const firstClean = firstPlain.replace(LEADING_BULLET_RE, "").trim();

	let status: TspWidgetStatusMark = "idle";
	let hasError = false;
	let hasWarning = false;
	let hasSpinner = false;
	let hasAccent = false;
	let hasSuccess = false;
	for (const parsed of parsedLines) {
		if (SPINNER_GLYPH_RE.test(parsed.plain)) hasSpinner = true;
		if (parsed.dominantTone === "error") hasError = true;
		else if (parsed.dominantTone === "warning") hasWarning = true;
		else if (parsed.dominantTone === "live") hasAccent = true;
		else if (parsed.dominantTone === "success") hasSuccess = true;
	}
	if (hasError) status = "error";
	else if (hasSpinner || hasAccent) status = "live";
	else if (hasWarning) status = "warning";
	else if (hasSuccess) status = "success";

	let bodyStartIndex = 0;
	let headerMetaExpanded: string | undefined;
	let headerMetaCollapsed: string | undefined;

	if (parsedLines.length >= 2) {
		const lowerFirst = firstClean.toLowerCase();
		const isKeyTitleLine = lowerFirst === rawKey.toLowerCase() || lowerFirst === title.toLowerCase();
		const isBulletHeading = LEADING_HEADER_DOT_RE.test(firstPlain) && firstClean.length > 0;
		if (isKeyTitleLine) {
			bodyStartIndex = 1;
			const secondNonEmpty = parsedLines.slice(1).find((line) => line.plain.trim().length > 0);
			headerMetaCollapsed = secondNonEmpty ? compactPreviewText(secondNonEmpty.plain) : undefined;
		} else if (isBulletHeading) {
			bodyStartIndex = 1;
			headerMetaExpanded = compactPreviewText(firstClean, 84);
			headerMetaCollapsed = compactPreviewText(firstClean, 72);
		} else {
			headerMetaCollapsed = compactPreviewText(firstPlain, 72);
		}
	} else if (parsedLines.length === 1) {
		headerMetaCollapsed = compactPreviewText(firstPlain, 72);
	}

	return {
		title,
		headerMetaExpanded,
		headerMetaCollapsed,
		status,
		bodyStartIndex,
	};
}

// ============================================================================
// Widget Projector (Dock Stack + 4-Level Folding + Drawer Reuse)
// ============================================================================

interface MeasuredWidget {
	readonly item: TspWidgetItem;
	readonly key: string;
	readonly safeId: string;
	readonly isTspCustom: boolean;
	readonly customNodes?: readonly TspNode[];
	readonly renderMode: TspWidgetRenderMode;
	readonly rigidCols: number;
	readonly analysis: AnalyzedWidget;
	readonly bodyLines: readonly ParsedAnsiLine[];
	readonly bodyRawLines: readonly string[];
	readonly effectiveBodyRows: number;
	readonly interactive: boolean;
	/** Width passed to the component's final `render(width)` call for this projection. */
	readonly renderCols: number;
	/** Full row count returned by that `render(width)` call before edge-blank trimming. */
	readonly totalRawRows: number;
	/** Offset from `bodyLines[idx]` to the raw component row (`leadingTrimmed + bodyStartIndex`). */
	readonly bodyRowOffset: number;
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

function isInteractiveWidgetComponent(component: Component): boolean {
	if (typeof component.handleMouse !== "function") return false;
	const container = asDelegatingContainer(component);
	if (container) {
		return container.children.some((child) => isInteractiveWidgetComponent(child));
	}
	return true;
}

function isInteractiveWidgetRow(component: Component, rawRow: number, parsedLine: ParsedAnsiLine | undefined): boolean {
	if (!isInteractiveWidgetComponent(component)) return false;
	const container = asDelegatingContainer(component);
	if (container) {
		const hit = container.componentAtRow(rawRow);
		return hit ? isInteractiveWidgetRow(hit.component, hit.offset, parsedLine) : false;
	}
	const plain = parsedLine?.plain.trim() ?? "";
	if (plain.length === 0) return false;
	if (DECORATIVE_RULE_LINE_RE.test(plain)) return false;
	return true;
}

type MousePressTarget = NonNullable<ReturnType<typeof dispatchMouseEvent>>["target"];

function dispatchToTarget(
	fallbackComponent: Component,
	target: MousePressTarget | undefined,
	event: TuiMouseEvent,
): ReturnType<typeof dispatchMouseEvent> {
	if (!target) return dispatchMouseEvent(fallbackComponent, event);
	return dispatchMouseEvent(target.component, {
		...event,
		x: event.screenX - target.originX,
		y: event.screenY - target.originY,
		width: target.width,
		height: target.height,
	});
}

/**
 * Forward a TSP row click to a TUI widget component using the same `press` -> `release` -> `click`
 * primary-button sequence that `TuiAltScreen` emits on a mouse click.
 */
export function dispatchTspWidgetRowClick(hit: TspWidgetRowHit, event: TspEvent): boolean {
	const width = Math.max(1, hit.width);
	const height = Math.max(1, hit.height);
	// Mid-row X stays inside any horizontal padding (e.g. `Box(paddingX=1)` or indented `Text`).
	const x = Math.min(width - 1, Math.floor(width / 2));
	const y = Math.max(0, Math.min(height - 1, hit.row));
	const mods = Array.isArray(event.mods) ? event.mods : [];
	const base: Omit<TuiMouseEvent, "type" | "clickCount"> = {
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

	const pressResult = dispatchMouseEvent(hit.component, { ...base, type: "press" });
	const target = pressResult?.target;
	const releaseResult = dispatchToTarget(hit.component, target, { ...base, type: "release" });
	const clickResult = dispatchToTarget(hit.component, target, { ...base, type: "click", clickCount: 1 });
	return Boolean(pressResult || releaseResult || clickResult);
}

function measureStandardWidget(options: {
	readonly item: TspWidgetItem;
	readonly key: string;
	readonly safeId: string;
	readonly proseCols: number;
	readonly monoCols: number;
	readonly isInnerOpen: boolean;
	readonly parseLine: (line: string) => ParsedAnsiLine;
}): MeasuredWidget | undefined {
	const { item, key, safeId, proseCols, monoCols, isInnerOpen, parseLine } = options;
	let renderCols = proseCols;
	let rawAll = sanitizeTuiRows(item.component.render(renderCols));
	let trimmed = trimBlankEdgeLinesWithOffset(rawAll);
	if (trimmed.lines.length === 0) return undefined;

	let parsed = trimmed.lines.map(parseLine);
	const renderMode = classifyWidgetRenderMode(parsed);
	if (renderMode !== "prose" && monoCols !== proseCols) {
		const rerenderedAll = sanitizeTuiRows(item.component.render(monoCols));
		const rerenderedTrimmed = trimBlankEdgeLinesWithOffset(rerenderedAll);
		if (rerenderedTrimmed.lines.length > 0) {
			renderCols = monoCols;
			rawAll = rerenderedAll;
			trimmed = rerenderedTrimmed;
			parsed = trimmed.lines.map(parseLine);
		}
	}

	const analysis =
		renderMode !== "prose"
			? {
					title: formatWidgetTitle(key),
					headerMetaExpanded: undefined,
					headerMetaCollapsed: firstInformativeAnsiLine(parsed),
					status: inferStatusFromParsed(parsed),
					bodyStartIndex: 0,
				}
			: analyzeWidgetContent(key, parsed);

	const bodyLines = parsed.slice(analysis.bodyStartIndex);
	const bodyRawLines = trimmed.lines.slice(analysis.bodyStartIndex);
	const rawCount = Math.max(1, bodyLines.length);
	const effectiveBodyRows =
		rawCount > TSP_WIDGET_CARD_PREVIEW_LINES + 1
			? isInnerOpen
				? Math.min(rawCount, TSP_WIDGET_EXPANDED_MAX_LINES) + 1
				: TSP_WIDGET_CARD_PREVIEW_LINES + 1
			: rawCount;

	return {
		item,
		key,
		safeId,
		isTspCustom: false,
		renderMode,
		rigidCols: renderMode === "rigid-rows" ? measureRigidCols(bodyRawLines) : 0,
		analysis,
		bodyLines,
		bodyRawLines,
		effectiveBodyRows,
		interactive: isInteractiveWidgetComponent(item.component),
		renderCols,
		totalRawRows: rawAll.length,
		bodyRowOffset: trimmed.leadingTrimmed + analysis.bodyStartIndex,
	};
}

function buildWidgetHovercard(entry: MeasuredWidget, hint: string, fullText?: string): Record<string, unknown> {
	const lines: Array<{ k: "text"; p: Record<string, unknown> }> = [
		{
			k: "text",
			p: {
				text: entry.analysis.title,
				role: "mpi.widget.hover.title",
				wrap: "word",
			},
		},
	];
	if (entry.analysis.status !== "idle") {
		lines.push({
			k: "text",
			p: {
				text: WIDGET_STATUS_LABEL[entry.analysis.status],
				tone: WIDGET_STATUS_TONE[entry.analysis.status],
				role: "mpi.widget.hover.status",
				wrap: "none",
			},
		});
	}
	if (fullText) {
		lines.push({
			k: "text",
			p: {
				text: fullText,
				role: "mpi.widget.hover.body",
				wrap: "word",
			},
		});
	}
	lines.push({
		k: "text",
		p: {
			text: hint,
			role: "mpi.widget.hover.hint",
			wrap: "word",
		},
	});
	return {
		k: "col",
		p: { role: "mpi.widget.hover", gap: "xs" },
		c: lines,
	};
}

function buildWidgetMenuItems(key: string, collapsed: boolean): Array<Record<string, unknown> | "-"> {
	return [
		{ id: "open-drawer", label: "Open in Drawer", icon: "sidebar", act: "toggle-widgets" },
		{
			id: collapsed ? "expand" : "collapse",
			label: collapsed ? "Expand" : "Collapse",
			icon: collapsed ? "expand" : "minimize",
			act: `${collapsed ? TSP_WIDGET_EXPAND_PREFIX : TSP_WIDGET_COLLAPSE_PREFIX}${key}`,
		},
	];
}

function widgetPrefixLabel(key: string): string {
	const cleaned = key.trim();
	if (!cleaned) return "";
	return cleaned.length > 18 ? `${cleaned.slice(0, 17)}…` : cleaned;
}

function segNeedsPrefix(key: string, title: string, plain: string): boolean {
	const trimmed = plain.trim();
	if (!trimmed) return false;
	if (LEADING_SELF_LABEL_RE.test(trimmed)) return false;
	const lower = trimmed.toLowerCase();
	if (lower.includes(title.toLowerCase())) return false;
	const parts = key
		.toLowerCase()
		.split(/[-_.\s]+/)
		.filter((part) => part.length >= 3 && part !== "widget");
	return !parts.some((part) => lower.includes(part));
}

function isSingleLineHeadlessCandidate(entry: MeasuredWidget, collapsed: boolean): boolean {
	if (collapsed) return false;
	if (entry.isTspCustom) return false;
	if (entry.analysis.headerMetaExpanded !== undefined) return false;
	return entry.bodyLines.length === 1;
}

function isStripEligible(entry: MeasuredWidget, collapsed: boolean): boolean {
	if (!isSingleLineHeadlessCandidate(entry, collapsed)) return false;
	if (entry.renderMode !== "prose") return false;
	const line = entry.bodyLines[0];
	if (!line || line.spans.length === 0) return false;
	// Preserve OSC 8 links on real `text` nodes because `seg` flattens click targets.
	return !line.spans.some((span) => Boolean(span.href));
}

function extractSpanPlainText(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return undefined;
	const parts: string[] = [];
	for (const part of value) {
		if (typeof part === "string") parts.push(part);
		else if (part && typeof part === "object" && typeof (part as { t?: unknown }).t === "string") {
			parts.push((part as { t: string }).t);
		}
	}
	const joined = parts.join("").trim();
	return joined.length > 0 ? joined : undefined;
}

function isWidgetStatusMark(value: unknown): value is TspWidgetStatusMark {
	return value === "idle" || value === "live" || value === "warning" || value === "error" || value === "success";
}

interface CustomWidgetEnvelope {
	readonly title: string;
	readonly meta: string | undefined;
	readonly status: TspWidgetStatusMark;
	readonly bodyNodes: readonly TspNode[];
	readonly effectiveBodyRows: number;
}

/**
 * Unwrap an optional single `section` / `card` envelope returned by a `TspRenderable` widget so
 * the Dock section and right-side Drawer card inherit its title, meta, and status dot without
 * rendering a redundant nested card.
 */
function extractCustomWidgetEnvelope(rendered: TspNode | readonly TspNode[], key: string): CustomWidgetEnvelope {
	if (!Array.isArray(rendered)) {
		const single = rendered as TspNode;
		if (single.k === "section" || single.k === "card") {
			const headText = extractSpanPlainText(single.p?.head);
			const meta = typeof single.p?.meta === "string" && single.p.meta.trim() ? single.p.meta.trim() : undefined;
			const status: TspWidgetStatusMark = isWidgetStatusMark(single.p?.mark) ? single.p.mark : "idle";
			const bodyNodes = single.c ?? [];
			return {
				title: headText ?? formatWidgetTitle(key),
				meta,
				status,
				bodyNodes,
				effectiveBodyRows: Math.min(TSP_WIDGET_CARD_PREVIEW_LINES, Math.max(1, bodyNodes.length * 2)),
			};
		}
	}
	const nodes = Array.isArray(rendered) ? (rendered as readonly TspNode[]) : [rendered as TspNode];
	return {
		title: formatWidgetTitle(key),
		meta: undefined,
		status: "idle",
		bodyNodes: nodes,
		effectiveBodyRows: Math.min(TSP_WIDGET_CARD_PREVIEW_LINES, Math.max(1, nodes.length * 2)),
	};
}

/** Dispatch a namespaced TSP event to a custom `TspRenderable` widget if its prefix matches. */
export function dispatchCustomWidgetTspEvent(
	event: TspEvent,
	handlersByPrefix: ReadonlyMap<string, TspRenderable>,
): boolean {
	if (typeof event.id !== "string") return false;
	for (const [prefix, component] of handlersByPrefix) {
		if (!event.id.startsWith(prefix)) continue;
		if (!component.handleTspEvent) return false;
		const stripped: TspEvent = {
			...event,
			id: event.id.slice(prefix.length),
			...(typeof event.item === "string" && event.item.startsWith(prefix)
				? { item: event.item.slice(prefix.length) }
				: {}),
		};
		return component.handleTspEvent(stripped);
	}
	return false;
}

export class TspWidgetProjector {
	/** Fallback per-tab collapse state when caller does not supply InteractiveMode's live state. */
	private readonly fallbackStates = new Map<string, InlineWidgetTabState>();
	/** Recency stamps per tab, matching `InlineWidgetsComponent.stamps`. */
	private readonly stampsByTab = new Map<string, Map<string, { component: Component; stamp: number }>>();
	private nextStamp = 1;
	/** Per-tab keys whose single-card line clamp (`Show N more lines`) was expanded by the user. */
	private readonly innerExpandedByTab = new Map<string, Set<string>>();
	/** Active registered widget keys per tab so stale body-more events cannot populate dead keys. */
	private readonly activeKeysByTab = new Map<string, Set<string>>();
	/** Per-tab flag when the user expanded the 1-row extreme-overflow summary bar. */
	private readonly summaryExpandedByTab = new Map<string, boolean>();
	/** Map of emitted card node id → widget key for `toggle` event routing. */
	private readonly cardKeyByNodeId = new Map<string, string>();
	/** Map of emitted clickable row node id → widget mouse hit target for row clicks. */
	private readonly rowHitByNodeId = new Map<string, TspWidgetRowHit>();
	/** Map of emitted custom `TspRenderable` widget prefix → component for event forwarding. */
	private readonly customWidgetByPrefix = new Map<string, TspRenderable>();
	/** Active tab id of the last projection (for fallback event updates). */
	private lastTabId: string | undefined;
	/** Bounded cache of parsed ANSI lines for fast 80ms spinner frames. */
	private lineCacheFingerprint = "";
	private readonly lineCache = new Map<string, ParsedAnsiLine>();

	clearTab(tabId: string): void {
		this.fallbackStates.delete(tabId);
		this.stampsByTab.delete(tabId);
		this.innerExpandedByTab.delete(tabId);
		this.activeKeysByTab.delete(tabId);
		this.summaryExpandedByTab.delete(tabId);
	}

	private getOrCreateState(tabId: string, provided?: InlineWidgetTabState): InlineWidgetTabState {
		if (provided) return provided;
		let fallback = this.fallbackStates.get(tabId);
		if (!fallback) {
			fallback = createInlineWidgetTabState(true);
			this.fallbackStates.set(tabId, fallback);
		}
		return fallback;
	}

	private stampOf(tabId: string, key: string, component: Component): number {
		let stamps = this.stampsByTab.get(tabId);
		if (!stamps) {
			stamps = new Map();
			this.stampsByTab.set(tabId, stamps);
		}
		const seen = stamps.get(key);
		if (seen && seen.component === component) return seen.stamp;
		const stamp = this.nextStamp++;
		stamps.set(key, { component, stamp });
		return stamp;
	}

	private parseLineCached(line: string, lookup: ThemeAnsiLookup): ParsedAnsiLine {
		if (this.lineCacheFingerprint !== lookup.fingerprint) {
			this.lineCache.clear();
			this.lineCacheFingerprint = lookup.fingerprint;
		}
		const cached = this.lineCache.get(line);
		if (cached) return cached;
		const parsed = parseAnsiWidgetLine(line, lookup.dark, lookup);
		if (this.lineCache.size >= MAX_LINE_SPAN_CACHE) {
			this.lineCache.clear();
		}
		this.lineCache.set(line, parsed);
		return parsed;
	}

	private measureWidgets(
		tabId: string,
		widgets: readonly TspWidgetItem[],
		context: TspRenderContext,
		availableDockCols?: number,
	): MeasuredWidget[] {
		const cols = availableDockCols ?? context.cols;
		const lookup = getActiveThemeAnsiLookup(context.capabilities.dark);
		const proseCols = Math.max(cols, PROSE_WIDGET_MIN_RENDER_COLS);
		const boxCols = Math.max(24, Math.min(cols - 6, 84));
		const innerExpanded = this.innerExpandedByTab.get(tabId);
		const out: MeasuredWidget[] = [];

		for (const item of widgets) {
			const key = extractWidgetKey(item.id);
			const safeId = safeWidgetIdSegment(item.id);

			if (isTspRenderable(item.component)) {
				const rendered = item.component.renderTsp(context);
				if (!rendered) continue;
				const envelope = extractCustomWidgetEnvelope(rendered, key);
				if (envelope.bodyNodes.length === 0) continue;
				const widgetPrefix = `mpi.w.${safeId}.`;
				const namespaced = envelope.bodyNodes.map((n) => namespaceTspNode(n, widgetPrefix));
				if (item.component.handleTspEvent) {
					this.customWidgetByPrefix.set(widgetPrefix, item.component);
				}
				out.push({
					item,
					key,
					safeId,
					isTspCustom: true,
					customNodes: namespaced,
					renderMode: "prose",
					rigidCols: 0,
					analysis: {
						title: envelope.title,
						status: envelope.status,
						...(envelope.meta ? { headerMetaExpanded: envelope.meta, headerMetaCollapsed: envelope.meta } : {}),
						bodyStartIndex: 0,
					},
					bodyLines: [],
					bodyRawLines: [],
					effectiveBodyRows: envelope.effectiveBodyRows,
					interactive: Boolean(item.component.handleTspEvent),
					renderCols: proseCols,
					totalRawRows: 0,
					bodyRowOffset: 0,
				});
				continue;
			}

			const measured = measureStandardWidget({
				item,
				key,
				safeId,
				proseCols,
				monoCols: boxCols,
				isInnerOpen: innerExpanded?.has(key) === true,
				parseLine: (line) => this.parseLineCached(line, lookup),
			});
			if (measured) out.push(measured);
		}

		// Prune stamps and expanded inner-body state for unregistered keys.
		const registered = new Set(widgets.map((w) => extractWidgetKey(w.id)));
		const stamps = this.stampsByTab.get(tabId);
		if (stamps) {
			for (const k of stamps.keys()) {
				if (!registered.has(k)) stamps.delete(k);
			}
		}
		if (innerExpanded) {
			for (const k of innerExpanded) {
				if (!registered.has(k)) innerExpanded.delete(k);
			}
			if (innerExpanded.size === 0) this.innerExpandedByTab.delete(tabId);
		}
		this.activeKeysByTab.set(tabId, registered);

		return out;
	}

	/** Project all active tab widgets into the dock `mpi.dock.widgets` node (or undefined if empty). */
	projectDock(input: TspDockWidgetsInput): TspNode | undefined {
		const { tabId, widgets, inlineState, availableDockCols, context } = input;
		this.lastTabId = tabId;
		this.cardKeyByNodeId.clear();
		this.rowHitByNodeId.clear();
		this.customWidgetByPrefix.clear();

		if (widgets.length === 0) {
			this.activeKeysByTab.delete(tabId);
			this.stampsByTab.delete(tabId);
			this.innerExpandedByTab.delete(tabId);
			this.summaryExpandedByTab.delete(tabId);
			return undefined;
		}

		const measured = this.measureWidgets(tabId, widgets, context, availableDockCols);
		if (measured.length === 0) return undefined;

		const state = this.getOrCreateState(tabId, inlineState);
		const budget = context.rows > 0 ? tspDockWidgetBudget(context.rows) : undefined;
		const dockWidth = Math.max(20, Math.min((availableDockCols ?? context.cols) - 4, 86));

		// Single-line prose widgets share one horizontal `status` row, so budget them
		// as 1 collective row instead of charging a full stacked header+body per widget.
		const stripCandidates: MeasuredWidget[] = [];
		const stackedEntries: MeasuredWidget[] = [];
		for (const entry of measured) {
			const manuallyCollapsed = state.collapsed.get(entry.key) === true;
			if (isStripEligible(entry, manuallyCollapsed)) {
				state.autoCollapsed.delete(entry.key);
				stripCandidates.push(entry);
			} else {
				stackedEntries.push(entry);
			}
		}

		// Extreme overflow guard: apply stacked header-stack checks only to stacked widgets
		// so multiple compact single-line pills on one 26px bar never trip the summary bar.
		const headerStackRows = stackedEntries.length * 2;
		const extremeByBudget =
			budget !== undefined &&
			(stackedEntries.length > budget || (stackedEntries.length >= 6 && headerStackRows >= budget));

		const stackedBudget =
			budget !== undefined ? Math.max(1, budget - (stripCandidates.length > 0 ? 1 : 0)) : undefined;
		const planEntries: InlineWidgetEntry[] = stackedEntries.map((entry, index) => ({
			key: entry.key,
			component: entry.item.component,
			order: index,
			stamp: this.stampOf(tabId, entry.key, entry.item.component),
			// Pass clamped visible row count so a single long section keeps its clamped
			// preview instead of collapsing completely to 0 lines under moderate budgets.
			lines: Array.from({ length: entry.effectiveBodyRows }, () => ""),
		}));

		const plan =
			stackedEntries.length > 0
				? planInlineWidgetBlock(state, planEntries, stackedBudget, dockWidth)
				: { bodyRows: new Map<string, number>(), autoCollapsed: new Set<string>() };

		// Extreme overflow: even a bare header stack exceeds the row budget.
		if ((stackedEntries.length > 0 && plan.bodyRows.size === 0) || extremeByBudget) {
			if (this.summaryExpandedByTab.get(tabId) === true) {
				const expandedItems = measured.map((entry) => ({
					entry,
					collapsed: state.collapsed.get(entry.key) === true,
					autoCollapsed: false,
				}));
				return {
					id: "mpi.dock.widgets",
					k: "col",
					p: { role: "mpi.dock.widgets", composerPart: "fold-row", gap: "none" },
					c: [
						{
							id: "mpi.dock.widgets.scroll",
							k: "scroll",
							p: { variant: "fade", max: { h: "12lines" }, gap: "none", role: "mpi.widget.overflow-scroll" },
							c: this.buildDockItems(tabId, expandedItems, measured.length, availableDockCols, context),
						},
						{
							id: "mpi.dock.widgets.summary.collapse",
							k: "row",
							p: {
								role: "mpi.widget.summary.collapse",
								gap: "xs",
								actions: { click: "widget-summary-collapse" },
								title: "Collapse widgets back to summary bar",
							},
							c: [
								{
									id: "mpi.dock.widgets.summary.collapse.t",
									k: "text",
									p: { text: "Collapse back to summary ▴" },
								},
							],
						},
					],
				};
			}
			return {
				id: "mpi.dock.widgets",
				k: "col",
				p: { role: "mpi.dock.widgets", composerPart: "fold-row" },
				c: [this.buildSummaryBar(measured)],
			};
		}

		// Reset summary expansion once the normal stack fits again.
		this.summaryExpandedByTab.delete(tabId);

		const plannedItems = [
			...stackedEntries.map((entry) => {
				const plannedRows = plan.bodyRows.get(entry.key) ?? 0;
				const collapsed = plannedRows === 0;
				const autoCollapsed = collapsed && plan.autoCollapsed.has(entry.key);
				return { entry, collapsed, autoCollapsed };
			}),
			...stripCandidates.map((entry) => ({ entry, collapsed: false, autoCollapsed: false })),
		];

		return {
			id: "mpi.dock.widgets",
			k: "col",
			p: { role: "mpi.dock.widgets", composerPart: "fold-row", gap: "none" },
			c: this.buildDockItems(tabId, plannedItems, measured.length, availableDockCols, context),
		};
	}

	private buildDockItems(
		tabId: string,
		items: ReadonlyArray<{
			readonly entry: MeasuredWidget;
			readonly collapsed: boolean;
			readonly autoCollapsed: boolean;
		}>,
		totalWidgetCount: number,
		availableDockCols: number | undefined,
		context: TspRenderContext,
	): TspNode[] {
		const stripItems: MeasuredWidget[] = [];
		const headlessItems: MeasuredWidget[] = [];
		const sectionItems: Array<{
			readonly entry: MeasuredWidget;
			readonly collapsed: boolean;
			readonly autoCollapsed: boolean;
		}> = [];

		for (const item of items) {
			if (isStripEligible(item.entry, item.collapsed)) {
				stripItems.push(item.entry);
			} else if (isSingleLineHeadlessCandidate(item.entry, item.collapsed)) {
				headlessItems.push(item.entry);
			} else {
				sectionItems.push(item);
			}
		}

		const out: TspNode[] = [];
		for (const item of sectionItems) {
			out.push(this.buildWidgetSection(tabId, item.entry, item.collapsed, item.autoCollapsed, context));
		}
		for (const entry of headlessItems) {
			out.push(this.buildHeadlessRow(entry, context));
		}
		if (stripItems.length > 0) {
			out.push(this.buildStatusStripRow(stripItems, totalWidgetCount, availableDockCols, context));
		}
		return out;
	}

	private buildStatusStripRow(
		entries: readonly MeasuredWidget[],
		totalWidgetCount: number,
		availableDockCols: number | undefined,
		context: TspRenderContext,
	): TspNode {
		const canUseStatus = context.capabilities.kinds.has("status") && context.capabilities.kinds.has("seg");
		const compactBar = (availableDockCols ?? context.cols) < COMPACT_STRIP_COLS;
		const segNodes = entries.map((entry) => this.buildStripSegment(entry, canUseStatus));
		const statusNode: TspNode = canUseStatus
			? {
					id: "mpi.dock.widgets.strip",
					k: "status",
					p: {
						transparent: true,
						role: "mpi.widget.strip",
						aria: "Active widgets",
						grow: 1,
						min: { w: "0ch" },
					},
					c: segNodes,
				}
			: {
					id: "mpi.dock.widgets.strip",
					k: "row",
					p: {
						role: "mpi.widget.strip.fallback",
						gap: "xs",
						align: "center",
						grow: 1,
						min: { w: "0ch" },
					},
					c: segNodes,
				};

		// Keep the Drawer button outside `status` so Tern never drops it under `.sf-drop`
		// when narrow viewports hide low-priority `seg` nodes.
		const drawerBtn: TspNode = {
			id: "mpi.dock.widgets.strip.drawer",
			k: "button",
			p: {
				icon: "sidebar",
				text: compactBar ? String(totalWidgetCount) : `Widgets (${totalWidgetCount})`,
				variant: "quiet",
				size: "sm",
				shrink: 0,
				role: "mpi.widget.strip-drawer",
				aria: `Open widgets drawer (${totalWidgetCount})`,
				title: `Open widgets drawer (${totalWidgetCount})`,
				actions: { click: "toggle-widgets" },
			},
		};

		return {
			id: "mpi.dock.widgets.bar",
			k: "row",
			p: { role: "mpi.widget.strip-wrap", gap: "xs", align: "center" },
			c: [statusNode, drawerBtn],
		};
	}

	private buildStripSegment(entry: MeasuredWidget, nativeSeg: boolean): TspNode {
		const nodeId = `mpi.w.${entry.safeId}`;
		this.cardKeyByNodeId.set(nodeId, entry.key);
		const line = entry.bodyLines[0]!;
		const plain = line.plain.trim();
		const needsPrefix = segNeedsPrefix(entry.key, entry.analysis.title, plain);
		const prefix = needsPrefix ? widgetPrefixLabel(entry.key) : "";
		const spans: TspWidgetSpan[] = prefix ? [{ t: `${prefix} `, s: "dim" }, ...line.spans] : [...line.spans];
		const rawRow = entry.bodyRowOffset;
		const clickable = entry.interactive && isInteractiveWidgetRow(entry.item.component, rawRow, line);
		if (clickable) {
			this.rowHitByNodeId.set(nodeId, {
				component: entry.item.component,
				row: rawRow,
				width: entry.renderCols,
				height: entry.totalRawRows,
			});
		}
		const hint = clickable
			? "Click to interact · Right-click for menu"
			: "Click to open Drawer · Right-click for menu";
		const hovercard = buildWidgetHovercard(entry, hint, plain);
		const menu = buildWidgetMenuItems(entry.key, false);
		const priority = WIDGET_STATUS_PRIORITY[entry.analysis.status];
		const minWidth = entry.analysis.status === "error" ? { min: { w: "18ch" } } : {};

		if (nativeSeg) {
			return {
				id: nodeId,
				k: "seg",
				p: {
					key: entry.key,
					role: "mpi.widget.seg",
					tone: WIDGET_STATUS_TONE[entry.analysis.status],
					mark: entry.analysis.status,
					priority,
					...minWidth,
					spans,
					title: `${entry.analysis.title}: ${plain}`,
					hovercard,
					actions: {
						click: clickable ? TSP_WIDGET_ROW_CLICK_ACTION : "toggle-widgets",
						menu,
					},
				},
			};
		}

		return {
			id: nodeId,
			k: "text",
			p: {
				key: entry.key,
				role: "mpi.widget.seg",
				tone: WIDGET_STATUS_TONE[entry.analysis.status],
				mark: entry.analysis.status,
				wrap: "none",
				truncate: "end",
				spans,
				title: `${entry.analysis.title}: ${plain}`,
				hovercard,
				actions: {
					click: clickable ? TSP_WIDGET_ROW_CLICK_ACTION : "toggle-widgets",
					menu,
				},
			},
		};
	}

	private buildHeadlessRow(entry: MeasuredWidget, context: TspRenderContext): TspNode {
		const nodeId = `mpi.w.${entry.safeId}`;
		this.cardKeyByNodeId.set(nodeId, entry.key);
		const bodyChildren = buildWidgetBodyChildren(nodeId, entry, true, false, context, this.rowHitByNodeId);
		const plain = entry.bodyLines[0]?.plain.trim() ?? "";
		const hint = entry.interactive
			? "Click row to interact · Right-click for menu"
			: "Click to open Drawer · Right-click for menu";
		const hovercard = buildWidgetHovercard(entry, hint, plain);
		const menu = buildWidgetMenuItems(entry.key, false);

		const bodyClickAction = entry.interactive ? undefined : { click: "toggle-widgets" };
		return {
			id: nodeId,
			k: "row",
			p: {
				key: entry.key,
				role: "mpi.widget.headless",
				tone: WIDGET_STATUS_TONE[entry.analysis.status],
				mark: entry.analysis.status,
				gap: "sm",
				align: "center",
				title: `${entry.analysis.title}: ${plain}`,
				hovercard,
				actions: { menu },
			},
			c: [
				{
					id: `${nodeId}.body`,
					k: "col",
					p: {
						role: "mpi.widget.headless.body",
						gap: "none",
						grow: 1,
						min: { w: "0ch" },
						...(bodyClickAction ? { actions: bodyClickAction } : {}),
					},
					c: bodyChildren,
				},
				{
					id: `${nodeId}.fold`,
					k: "icon",
					p: {
						name: "chev",
						role: "mpi.widget.headless.fold",
						aria: `Collapse ${entry.analysis.title}`,
						title: `Collapse ${entry.analysis.title}`,
						actions: { click: `${TSP_WIDGET_COLLAPSE_PREFIX}${entry.key}` },
					},
				},
			],
		};
	}

	private buildSummaryBar(measured: readonly MeasuredWidget[]): TspNode {
		const activeCount = measured.filter((m) => m.analysis.status === "live").length;
		const errorCount = measured.filter((m) => m.analysis.status === "error").length;
		const firstMeta = measured[0]?.analysis.headerMetaCollapsed ?? measured[0]?.analysis.title ?? "";
		const summaryParts = [`${measured.length} widget${measured.length === 1 ? "" : "s"}`];
		if (errorCount > 0) summaryParts.push(`${errorCount} error`);
		else if (activeCount > 0) summaryParts.push(`${activeCount} active`);
		const leadText = summaryParts.join(" · ");
		const statusMark: TspWidgetStatusMark = errorCount > 0 ? "error" : activeCount > 0 ? "live" : "idle";

		return {
			id: "mpi.dock.widgets.summary",
			k: "row",
			p: { role: "mpi.widget.summary", mark: statusMark, gap: "sm", align: "center" },
			c: [
				{
					id: "mpi.dock.widgets.summary.label",
					k: "text",
					p: {
						role: "mpi.widget.summary.label",
						truncate: "end",
						title: "Open widgets drawer",
						actions: { click: "toggle-widgets" },
						spans: [{ t: leadText, s: "strong" }, ...(firstMeta ? [{ t: `  ·  ${firstMeta}`, s: "muted" }] : [])],
					},
				},
				{
					id: "mpi.dock.widgets.summary.expand",
					k: "button",
					p: {
						text: "Expand",
						variant: "quiet",
						size: "sm",
						role: "mpi.widget.summary.btn",
						actions: { click: "widget-summary-expand" },
						title: "Expand widgets inline",
					},
				},
				{
					id: "mpi.dock.widgets.summary.drawer",
					k: "button",
					p: {
						icon: "sidebar",
						text: "Drawer",
						variant: "quiet",
						size: "sm",
						role: "mpi.widget.summary.btn",
						actions: { click: "toggle-widgets" },
						title: "Open widgets drawer",
					},
				},
			],
		};
	}

	private buildWidgetSection(
		tabId: string,
		entry: MeasuredWidget,
		collapsed: boolean,
		autoCollapsed: boolean,
		context: TspRenderContext,
	): TspNode {
		const sectionId = `mpi.w.${entry.safeId}`;
		const headId = `${sectionId}.head`;
		this.cardKeyByNodeId.set(sectionId, entry.key);

		const metaText = collapsed ? entry.analysis.headerMetaCollapsed : entry.analysis.headerMetaExpanded;
		const headChildren: TspNode[] = [
			{
				id: `${sectionId}.title`,
				k: "text",
				p: {
					text: entry.analysis.title,
					role: "mpi.widget.section.title",
					mark: entry.analysis.status,
					wrap: "none",
				},
			},
		];
		if (metaText) {
			headChildren.push({
				id: `${sectionId}.meta`,
				k: "text",
				p: {
					text: metaText,
					role: "mpi.widget.section.meta",
					truncate: "end",
					grow: 1,
					min: { w: "0ch" },
				},
			});
		}
		if (autoCollapsed) {
			headChildren.push({
				id: `${sectionId}.auto`,
				k: "text",
				p: {
					text: "auto",
					role: "mpi.widget.auto",
					wrap: "none",
					title: "Auto-collapsed to fit viewport; click to expand",
				},
			});
		}
		headChildren.push({
			id: `${sectionId}.drawer`,
			k: "button",
			p: {
				icon: "sidebar",
				size: "sm",
				variant: "quiet",
				role: "mpi.widget.section.drawer",
				aria: "Open widgets drawer",
				title: "Open widgets drawer",
				actions: { click: "toggle-widgets" },
			},
		});

		const hoverHint = collapsed
			? "Click to expand · Right-click for menu"
			: "Click to collapse · Right-click for menu";
		const headNode: TspNode = {
			id: headId,
			k: "row",
			p: {
				role: "mpi.widget.section.head",
				gap: "sm",
				align: "center",
				hovercard: buildWidgetHovercard(entry, hoverHint, metaText),
			},
			c: headChildren,
		};

		const children: TspNode[] = [headNode];
		if (entry.isTspCustom && entry.customNodes) {
			children.push(...entry.customNodes);
		} else {
			const isInnerOpen = this.innerExpandedByTab.get(tabId)?.has(entry.key) === true;
			children.push(...buildWidgetBodyChildren(sectionId, entry, isInnerOpen, true, context, this.rowHitByNodeId));
		}

		const canUseSection = context.capabilities.kinds.has("section");
		if (canUseSection) {
			return {
				id: sectionId,
				k: "section",
				p: {
					key: entry.key,
					role: "mpi.widget.section",
					tone: WIDGET_STATUS_TONE[entry.analysis.status],
					mark: entry.analysis.status,
					head: headId,
					collapsible: true,
					collapsed,
					actions: { menu: buildWidgetMenuItems(entry.key, collapsed) },
				},
				c: children,
			};
		}

		// Older Tern fallback without `section`: keep a bare collapsible `card`.
		return {
			id: sectionId,
			k: "card",
			p: {
				key: entry.key,
				role: "mpi.widget.section",
				variant: "bare",
				tone: WIDGET_STATUS_TONE[entry.analysis.status],
				mark: entry.analysis.status,
				head: headId,
				collapsible: true,
				collapsed,
				actions: { menu: buildWidgetMenuItems(entry.key, collapsed) },
			},
			c: children,
		};
	}

	/** Handle dock widget toggle/clamp/summary actions. Returns true when handled. */
	handleEvent(event: TspEvent, handlers: TspWidgetEventHandlers): boolean {
		if (dispatchCustomWidgetTspEvent(event, this.customWidgetByPrefix)) {
			return true;
		}
		if (event.ev === "toggle" && typeof event.id === "string" && event.id.startsWith("mpi.w.")) {
			const key = this.cardKeyByNodeId.get(event.id) ?? (typeof event.key === "string" ? event.key : undefined);
			if (!key) return false;
			const collapsed =
				typeof event.collapsed === "boolean"
					? event.collapsed
					: typeof event.open === "boolean"
						? !event.open
						: true;
			if (handlers.onToggleWidgetCollapsed) {
				handlers.onToggleWidgetCollapsed(key, collapsed);
			} else if (this.lastTabId) {
				const fallback = this.getOrCreateState(this.lastTabId);
				fallback.collapsed.set(key, collapsed);
				fallback.autoCollapsed.delete(key);
			}
			return true;
		}

		if (event.ev === "action" && typeof event.act === "string") {
			if (event.act === TSP_WIDGET_ROW_CLICK_ACTION && typeof event.id === "string") {
				const hit = this.rowHitByNodeId.get(event.id);
				if (!hit) return false;
				dispatchTspWidgetRowClick(hit, event);
				return true;
			}
			if (event.act === "widget-summary-expand" && this.lastTabId) {
				this.summaryExpandedByTab.set(this.lastTabId, true);
				return true;
			}
			if (event.act === "widget-summary-collapse" && this.lastTabId) {
				this.summaryExpandedByTab.delete(this.lastTabId);
				return true;
			}
			if (event.act.startsWith(TSP_WIDGET_COLLAPSE_PREFIX) || event.act.startsWith(TSP_WIDGET_EXPAND_PREFIX)) {
				const isCollapse = event.act.startsWith(TSP_WIDGET_COLLAPSE_PREFIX);
				const key = event.act.slice(
					isCollapse ? TSP_WIDGET_COLLAPSE_PREFIX.length : TSP_WIDGET_EXPAND_PREFIX.length,
				);
				if (!this.lastTabId || !this.activeKeysByTab.get(this.lastTabId)?.has(key)) return false;
				if (handlers.onToggleWidgetCollapsed) {
					handlers.onToggleWidgetCollapsed(key, isCollapse);
				} else {
					const fallback = this.getOrCreateState(this.lastTabId);
					fallback.collapsed.set(key, isCollapse);
					fallback.autoCollapsed.delete(key);
				}
				return true;
			}
			if (event.act.startsWith("widget-body-more:") && this.lastTabId) {
				const key = event.act.slice("widget-body-more:".length);
				if (!this.activeKeysByTab.get(this.lastTabId)?.has(key)) return false;
				let set = this.innerExpandedByTab.get(this.lastTabId);
				if (!set) {
					set = new Set();
					this.innerExpandedByTab.set(this.lastTabId, set);
				}
				set.add(key);
				// Pin the card open in inline widget state so expanding its inner body
				// does not cause the outer row budget to auto-collapse the card itself.
				if (handlers.onToggleWidgetCollapsed) {
					handlers.onToggleWidgetCollapsed(key, false);
				} else {
					const fallback = this.getOrCreateState(this.lastTabId);
					fallback.collapsed.set(key, false);
					fallback.autoCollapsed.delete(key);
				}
				return true;
			}
			if (event.act.startsWith("widget-body-less:") && this.lastTabId) {
				const key = event.act.slice("widget-body-less:".length);
				this.innerExpandedByTab.get(this.lastTabId)?.delete(key);
				return true;
			}
		}
		return false;
	}
}

export interface ProjectWidgetDrawerOptions {
	/** Target inner body width (in monospace columns) derived from the live split width. */
	readonly bodyCols?: number;
	/** Whether this drawer section is currently collapsed. */
	readonly collapsed?: boolean;
	/** Optional sink populated with clickable row hit targets emitted for this widget. */
	readonly rowHits?: Map<string, TspWidgetRowHit>;
	/** Optional sink populated with custom `TspRenderable` widget handlers keyed by ID prefix. */
	readonly customWidgets?: Map<string, TspRenderable>;
}

/**
 * Project a single widget into a clean, un-clamped section for the right-side scrollable
 * `Widgets` inspector panel:
 * - Prose widgets render wide and wrap smoothly via Geist `text` spans.
 * - Rigid box tables render via non-rewrapping `rows` inside a horizontal scroll box.
 * - Elastic progress bars / logs re-render at the exact live `bodyCols` via `ansi`.
 */
export function projectWidgetDrawerNode(
	widget: TspWidgetItem,
	context: TspRenderContext,
	options?: ProjectWidgetDrawerOptions,
): TspNode | undefined {
	const key = extractWidgetKey(widget.id);
	const safeId = safeWidgetIdSegment(widget.id);
	const cardId = `mpi.drawer.w.${safeId}`;
	const collapsed = options?.collapsed === true;

	if (isTspRenderable(widget.component)) {
		const rendered = widget.component.renderTsp(context);
		if (!rendered) return undefined;
		const envelope = extractCustomWidgetEnvelope(rendered, key);
		if (envelope.bodyNodes.length === 0) return undefined;
		const prefix = `${cardId}.`;
		if (widget.component.handleTspEvent && options?.customWidgets) {
			options.customWidgets.set(prefix, widget.component);
		}
		return {
			id: cardId,
			k: "card",
			p: {
				key,
				role: "mpi.widget.card",
				tone: envelope.status === "error" ? "error" : "neutral",
				mark: envelope.status,
				head: [{ t: envelope.title, s: "strong" }],
				...(envelope.meta ? { meta: envelope.meta } : {}),
				collapsible: true,
				collapsed,
			},
			c: envelope.bodyNodes.map((n) => namespaceTspNode(n, prefix)),
		};
	}

	const lookup = getActiveThemeAnsiLookup(context.capabilities.dark);
	const proseCols = Math.max(context.cols, PROSE_WIDGET_MIN_RENDER_COLS);
	const drawerCols = Math.max(
		20,
		Math.floor(options?.bodyCols ?? Math.max(24, Math.min(54, Math.floor(context.cols * 0.36)))),
	);
	const entry = measureStandardWidget({
		item: widget,
		key,
		safeId,
		proseCols,
		monoCols: drawerCols,
		isInnerOpen: true,
		parseLine: (line) => parseAnsiWidgetLine(line, lookup.dark, lookup),
	});
	if (!entry) return undefined;

	const children = buildWidgetBodyChildren(cardId, entry, true, false, context, options?.rowHits);
	const metaText = collapsed ? entry.analysis.headerMetaCollapsed : entry.analysis.headerMetaExpanded;
	return {
		id: cardId,
		k: "card",
		p: {
			key,
			role: "mpi.widget.card",
			tone: entry.analysis.status === "error" ? "error" : "neutral",
			mark: entry.analysis.status,
			head: [{ t: entry.analysis.title, s: "strong" }],
			...(metaText ? { meta: metaText } : {}),
			collapsible: true,
			collapsed,
		},
		c: children,
	};
}

function buildWidgetBodyChildren(
	cardId: string,
	entry: MeasuredWidget,
	isInnerOpen: boolean,
	enableClamp: boolean,
	context: TspRenderContext,
	rowHits?: Map<string, TspWidgetRowHit>,
): TspNode[] {
	const totalLines = entry.bodyLines.length;
	const needsClamp = enableClamp && totalLines > TSP_WIDGET_CARD_PREVIEW_LINES + 1;
	const canUseAnsi = context.capabilities.kinds.has("ansi");
	const canUseRows = context.capabilities.kinds.has("rows");
	const canUseScroll = context.capabilities.kinds.has("scroll");

	if (entry.renderMode === "rigid-rows" && canUseRows) {
		const visibleRaw =
			needsClamp && !isInnerOpen ? entry.bodyRawLines.slice(0, TSP_WIDGET_CARD_PREVIEW_LINES) : entry.bodyRawLines;
		const cols = entry.rigidCols || measureRigidCols(visibleRaw);
		const rowsChildren: TspNode[] = entry.interactive
			? visibleRaw.map((rawLine, idx) => {
					const rawRow = entry.bodyRowOffset + idx;
					const clickable = isInteractiveWidgetRow(entry.item.component, rawRow, entry.bodyLines[idx]);
					const nodeId = `${cardId}.rows.${idx}`;
					if (clickable && rowHits) {
						rowHits.set(nodeId, {
							component: entry.item.component,
							row: rawRow,
							width: entry.renderCols,
							height: entry.totalRawRows,
						});
					}
					return {
						id: nodeId,
						k: "rows",
						p: {
							// Keep blank separator lines (e.g. `Spacer(1)`) one monospace row tall.
							lines: [rawLine.length > 0 ? rawLine : " "],
							cols,
							role: clickable ? "mpi.widget.rows.line" : "mpi.widget.rows",
							...(clickable ? { actions: { click: TSP_WIDGET_ROW_CLICK_ACTION } } : {}),
						},
					};
				})
			: [
					{
						id: `${cardId}.rows`,
						k: "rows",
						p: {
							lines: visibleRaw,
							cols,
							role: "mpi.widget.rows",
						},
					},
				];
		const scrollWrap: TspNode = {
			id: `${cardId}.rows.scroll`,
			k: "col",
			p: {
				role: "mpi.widget.rows-scroll",
				gap: "none",
			},
			c: rowsChildren,
		};
		if (!needsClamp) return [scrollWrap];
		const bodyNode: TspNode =
			isInnerOpen && canUseScroll
				? {
						id: `${cardId}.rows.vscroll`,
						k: "scroll",
						p: {
							variant: "fade",
							max: { h: `${TSP_WIDGET_EXPANDED_MAX_LINES}lines` },
							gap: "none",
							role: "mpi.widget.scroll",
						},
						c: [scrollWrap],
					}
				: scrollWrap;
		return [
			bodyNode,
			buildClampToggleRow(cardId, entry.key, totalLines - TSP_WIDGET_CARD_PREVIEW_LINES, isInnerOpen),
		];
	}

	if (entry.renderMode !== "prose" && canUseAnsi) {
		const visibleRaw =
			needsClamp && !isInnerOpen ? entry.bodyRawLines.slice(0, TSP_WIDGET_CARD_PREVIEW_LINES) : entry.bodyRawLines;
		if (entry.interactive) {
			const ansiLineNodes: TspNode[] = visibleRaw.map((rawLine, idx) => {
				const rawRow = entry.bodyRowOffset + idx;
				const parsed = entry.bodyLines[idx];
				const nodeId = `${cardId}.ansi.${idx}`;
				if (!parsed || parsed.plain.trim().length === 0) {
					return { id: nodeId, k: "spacer", p: { size: "xs", role: "mpi.widget.blank" } };
				}
				const clickable = isInteractiveWidgetRow(entry.item.component, rawRow, parsed);
				if (clickable && rowHits) {
					rowHits.set(nodeId, {
						component: entry.item.component,
						row: rawRow,
						width: entry.renderCols,
						height: entry.totalRawRows,
					});
				}
				return {
					id: nodeId,
					k: "ansi",
					p: {
						text: rawLine,
						role: clickable ? "mpi.widget.ansi.line" : "mpi.widget.ansi",
						...(clickable ? { actions: { click: TSP_WIDGET_ROW_CLICK_ACTION } } : {}),
					},
				};
			});
			const wrapped: TspNode =
				needsClamp && isInnerOpen && canUseScroll
					? {
							id: `${cardId}.ansi.scroll`,
							k: "scroll",
							p: {
								variant: "fade",
								max: { h: `${TSP_WIDGET_EXPANDED_MAX_LINES}lines` },
								gap: "none",
								role: "mpi.widget.scroll",
							},
							c: ansiLineNodes,
						}
					: {
							id: `${cardId}.ansi.list`,
							k: "col",
							p: { role: "mpi.widget.ansi-list", gap: "none" },
							c: ansiLineNodes,
						};
			if (!needsClamp) return [wrapped];
			return [
				wrapped,
				buildClampToggleRow(cardId, entry.key, totalLines - TSP_WIDGET_CARD_PREVIEW_LINES, isInnerOpen),
			];
		}

		const ansiNode: TspNode = {
			id: `${cardId}.ansi`,
			k: "ansi",
			p: {
				text: visibleRaw.join("\n"),
				role: "mpi.widget.ansi",
			},
		};
		if (!needsClamp) return [ansiNode];
		const wrappedAnsi: TspNode =
			isInnerOpen && canUseScroll
				? {
						id: `${cardId}.ansi.vscroll`,
						k: "scroll",
						p: {
							variant: "fade",
							max: { h: `${TSP_WIDGET_EXPANDED_MAX_LINES}lines` },
							gap: "none",
							role: "mpi.widget.scroll",
						},
						c: [ansiNode],
					}
				: ansiNode;
		return [
			wrappedAnsi,
			buildClampToggleRow(cardId, entry.key, totalLines - TSP_WIDGET_CARD_PREVIEW_LINES, isInnerOpen),
		];
	}

	const visibleLines =
		needsClamp && !isInnerOpen ? entry.bodyLines.slice(0, TSP_WIDGET_CARD_PREVIEW_LINES) : entry.bodyLines;
	const lineNodes: TspNode[] = visibleLines.map((parsed, idx) => {
		const mark = parsed.indentLevel > 0 ? `indent-${parsed.indentLevel}` : undefined;
		const nodeId = `${cardId}.l.${idx}`;
		if (parsed.spans.length === 0) {
			return { id: nodeId, k: "spacer", p: { size: "xs", role: "mpi.widget.blank" } };
		}
		const rawRow = entry.bodyRowOffset + idx;
		const clickable = entry.interactive && isInteractiveWidgetRow(entry.item.component, rawRow, parsed);
		if (clickable && rowHits) {
			rowHits.set(nodeId, {
				component: entry.item.component,
				row: rawRow,
				width: entry.renderCols,
				height: entry.totalRawRows,
			});
		}
		return {
			id: nodeId,
			k: "text",
			p: {
				role: "mpi.widget.line",
				...(mark ? { mark } : {}),
				wrap: "word",
				spans: parsed.spans,
				...(clickable ? { actions: { click: TSP_WIDGET_ROW_CLICK_ACTION } } : {}),
			},
		};
	});

	if (!needsClamp) return lineNodes;

	const toggleRow = buildClampToggleRow(cardId, entry.key, totalLines - TSP_WIDGET_CARD_PREVIEW_LINES, isInnerOpen);
	if (isInnerOpen && canUseScroll) {
		return [
			{
				id: `${cardId}.scroll`,
				k: "scroll",
				p: {
					variant: "fade",
					max: { h: `${TSP_WIDGET_EXPANDED_MAX_LINES}lines` },
					gap: "none",
					role: "mpi.widget.scroll",
				},
				c: lineNodes,
			},
			toggleRow,
		];
	}
	return [
		{
			id: `${cardId}.clamp`,
			k: "col",
			p: { role: "mpi.widget.body.clamped", gap: "none" },
			c: lineNodes,
		},
		toggleRow,
	];
}

function buildClampToggleRow(cardId: string, key: string, hiddenCount: number, isOpen: boolean): TspNode {
	const label = isOpen ? "Show less ▴" : `Show ${hiddenCount} more line${hiddenCount === 1 ? "" : "s"} ▾`;
	return {
		id: `${cardId}.more`,
		k: "row",
		p: {
			role: "mpi.widget.more",
			actions: { click: `${isOpen ? "widget-body-less:" : "widget-body-more:"}${key}` },
			title: isOpen ? "Collapse widget preview" : `Show all lines of ${key}`,
		},
		c: [{ id: `${cardId}.more.t`, k: "text", p: { text: label } }],
	};
}

function trimBlankEdgeLinesWithOffset(lines: readonly string[]): {
	readonly lines: string[];
	readonly leadingTrimmed: number;
} {
	let start = 0;
	let end = lines.length;
	while (start < end && stripAnsi(lines[start]!).trim().length === 0) start++;
	while (end > start && stripAnsi(lines[end - 1]!).trim().length === 0) end--;
	return { lines: lines.slice(start, end), leadingTrimmed: start };
}

function firstInformativeAnsiLine(parsedLines: readonly ParsedAnsiLine[]): string | undefined {
	for (const parsed of parsedLines) {
		const cleaned = parsed.plain
			.replace(/[┌┐└┘╭╮╰╯╔╗╚╝╠╣╦╩╬┬┴├┤─═│┃║╞╡╤╧╪]/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		if (cleaned.length > 0) return compactPreviewText(cleaned, 72);
	}
	return undefined;
}

function inferStatusFromParsed(parsedLines: readonly ParsedAnsiLine[]): TspWidgetStatusMark {
	for (const parsed of parsedLines) {
		if (parsed.dominantTone === "error") return "error";
	}
	for (const parsed of parsedLines) {
		if (SPINNER_GLYPH_RE.test(parsed.plain) || parsed.dominantTone === "live") return "live";
	}
	for (const parsed of parsedLines) {
		if (parsed.dominantTone === "warning") return "warning";
		if (parsed.dominantTone === "success") return "success";
	}
	return "idle";
}
