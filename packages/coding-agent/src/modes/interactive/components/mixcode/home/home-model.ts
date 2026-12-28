/**
 * Pure helpers for the MixCode Home page: text normalization, relative times,
 * preview-message selection, and the caches that keep a Home frame cheap.
 *
 * Rendering lives in `home-view.ts`; nothing here touches the TUI.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { bashExecutionToText } from "../../../../../core/messages.ts";
import type { HomeBoardGroup } from "../../../../../core/mixcode/home/home-state.ts";
import type { TabColorName, TabLoadingPhase, TabStatus } from "../../../../../core/mixcode/multi-tab/types.ts";
import { formatTokens } from "../../../components/footer.ts";
import { formatSecondCount, padLine } from "../layout-text.ts";

/** Longest transcript text the card summary keeps, in UTF-16 code units. */
export const HOME_PREVIEW_TEXT_LIMIT = 16_384;

/** Roster card height including its trailing blank row. */
export const AGENT_CARD_HEIGHT = 4;

/** One chat line as the Home previews need it. */
export interface HomeChatMessage {
	role: "user" | "assistant" | "tool" | "system";
	text: string;
	/** Tool name when `role === "tool"` (e.g. `read`, `edit`, `bash`). */
	toolName?: string;
}

/** One roster card. Built by the interactive mode from an `AgentTab`. */
export interface HomeCard {
	id: string;
	title: string;
	status: TabStatus;
	unread: boolean;
	/** True while an extension dialog on the tab waits on a human; the card reads `[input]`. */
	waiting?: boolean;
	color?: TabColorName;
	keepAlive?: boolean;
	placeholder?: boolean;
	/** What a `loading` card is waiting on; the chip names this phase. */
	loadingPhase?: TabLoadingPhase;
	/** ISO stamp of the current run; drives the spinner and `running <elapsed>`. */
	workingStartedAt?: string;
	/** ISO stamp of the last finished turn; drives the `Ns ago` meta suffix. */
	lastWorkedAt?: string;
	/** Working directory of the tab, shown in the conversation preview heading. */
	workdir?: string;
	/** Model label, already reduced to its last `/` segment. */
	model?: string;
	/** Context tokens, or null when unknown (e.g. right after compaction). */
	tokens: number | null;
	contextWindow: number;
}

/** A preview row: a message, or one collapsed group of consecutive tool calls. */
export type HomePreviewRow =
	| { role: "user" | "assistant"; text: string }
	| { role: "tools"; count: number; names: string[] };

/** Cached rendered conversation tail plus whether older content was clipped. */
export interface HomePreviewBlock {
	lines: string[];
	truncated: boolean;
}

// ---------------------------------------------------------------------------
// Agent messages to preview rows
// ---------------------------------------------------------------------------

/** Longest tail of a session the Home previews read. */
export const HOME_MESSAGE_LIMIT = 100;

/** Per-tab Home data: the transcript tail, its length, and its context usage. */
export interface HomeSnapshot {
	source: readonly AgentMessage[];
	length: number;
	/** Newest message object and text, so an in-place streaming update invalidates. */
	newest: AgentMessage | undefined;
	newestText: string;
	messages: HomeChatMessage[];
	tokens: number | null;
	contextWindow: number;
}

/**
 * One message in the Home preview shape, or undefined for roles the previews do
 * not show. `toolResult` and a `!command` run both read as a tool row.
 */
export function homePreviewOf(message: AgentMessage): HomeChatMessage | undefined {
	switch (message.role) {
		case "user":
		case "assistant":
		case "system":
			return { role: message.role, text: contentText(message.content) };
		case "toolResult":
			return { role: "tool", text: contentText(message.content), toolName: message.toolName };
		case "bashExecution":
			return { role: "tool", text: bashExecutionToText(message), toolName: "bash" };
		default:
			return undefined;
	}
}

/**
 * Map the newest {@link HOME_MESSAGE_LIMIT} messages to the Home preview shape.
 * The previews read the tail, and extracting text from a long session is the
 * cost this avoids.
 */
export function mapHomeMessages(messages: readonly AgentMessage[]): HomeChatMessage[] {
	const tail = messages.length > HOME_MESSAGE_LIMIT ? messages.slice(-HOME_MESSAGE_LIMIT) : messages;
	const mapped: HomeChatMessage[] = [];
	for (const message of tail) {
		const preview = homePreviewOf(message);
		if (preview) mapped.push(preview);
	}
	return mapped;
}

// ---------------------------------------------------------------------------
// Text normalization
// ---------------------------------------------------------------------------

/**
 * Normalize transcript text for multi-line preview: keep only the newest
 * {@link HOME_PREVIEW_TEXT_LIMIT} code units, strip terminal sequences,
 * normalize line endings, trim leading/trailing blank lines, and collapse
 * runs of consecutive blank lines to a single blank line.
 */
export function normalizePreviewLines(text: string | undefined): string[] {
	const source = text ?? "";
	const bounded = source.length > HOME_PREVIEW_TEXT_LIMIT ? source.slice(-HOME_PREVIEW_TEXT_LIMIT) : source;
	const plain = stripTerminalSequences(bounded).replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
	const raw = plain.split("\n");
	const lines: string[] = [];
	let blankPending = false;
	for (const line of raw) {
		const trimmed = line.trimEnd();
		if (trimmed.length === 0) {
			if (lines.length > 0) blankPending = true;
			continue;
		}
		if (blankPending) {
			lines.push("");
			blankPending = false;
		}
		lines.push(trimmed);
	}
	return lines;
}

/**
 * Collapse transcript text to one line: terminal sequences stripped, whitespace
 * runs folded to single spaces, and only the newest {@link HOME_PREVIEW_TEXT_LIMIT}
 * code units of a long message kept, so a multi-megabyte reply cannot enter a
 * width cache.
 */
export function singleLinePreview(text: string | undefined): string {
	const source = text ?? "";
	const bounded = source.length > HOME_PREVIEW_TEXT_LIMIT ? source.slice(-HOME_PREVIEW_TEXT_LIMIT) : source;
	const plain = stripTerminalSequences(bounded).trim();
	// Avoid rebuilding already-normalized large strings on every streaming update.
	return /[^\S ]| {2}/u.test(plain) ? plain.replace(/\s+/g, " ") : plain;
}

// ---------------------------------------------------------------------------
// Time formatting
// ---------------------------------------------------------------------------

/** Coarse run length: `7s`, `2m 05s`, `1h 02m 03s`; an invalid stamp counts as zero elapsed. */
export function formatElapsed(startedAt: string | undefined, now: number): string {
	const start = startedAt ? Date.parse(startedAt) : Number.NaN;
	const totalSeconds = Number.isFinite(start) ? Math.max(0, Math.floor((now - start) / 1000)) : 0;
	return formatSecondCount(totalSeconds);
}

/** Relative age of a past stamp: `12s ago`, `3m ago`, `2h ago`, `4d ago`. */
export function formatRelativeAge(at: string | undefined, now: number): string {
	if (!at) return "";
	const parsed = Date.parse(at);
	if (!Number.isFinite(parsed)) return "";
	const seconds = Math.max(0, Math.floor((now - parsed) / 1000));
	if (seconds < 60) return `${seconds}s ago`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
	return `${Math.floor(seconds / 86_400)}d ago`;
}

/** `<used>/<limit>`, where an unknown used count prints `?`. */
export function formatContextUsage(tokens: number | null, contextWindow: number): string {
	const limit = contextWindow > 0 ? formatTokens(contextWindow) : "?";
	return `${tokens === null ? "?" : formatTokens(tokens)}/${limit}`;
}

// ---------------------------------------------------------------------------
// Preview selection
// ---------------------------------------------------------------------------

/**
 * Newest-first walk turned back into chronological order. Consecutive tool
 * calls collapse into one counted row *before* the limit check, so the count
 * stays exact even when the group is the oldest visible row.
 */
export function previewRows(messages: readonly HomeChatMessage[], maxMessages: number): HomePreviewRow[] {
	const rows: HomePreviewRow[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "user" && message.role !== "assistant" && message.role !== "tool") continue;
		if (message.role !== "tool" && message.text.trim().length === 0) continue;
		const previous = rows[rows.length - 1];
		if (message.role === "tool" && previous?.role === "tools") {
			previous.count += 1;
			if (message.toolName) previous.names.push(message.toolName);
			continue;
		}
		if (rows.length >= maxMessages) break;
		rows.push(
			message.role === "tool"
				? { role: "tools", count: 1, names: message.toolName ? [message.toolName] : [] }
				: { role: message.role, text: message.text },
		);
	}
	rows.reverse();
	for (const row of rows) {
		if (row.role === "tools" && row.names.length > 1) row.names.reverse();
	}
	return rows;
}

/** Compact collapsed tool-call summary (`↳ 3 tools · read, edit, bash`), clipped to `width`. */
export function formatToolCallPreview(count: number, width: number, names: readonly string[] = []): string {
	const unique: string[] = [];
	for (const raw of names) {
		const clean = singleLinePreview(raw);
		if (clean && !unique.includes(clean)) unique.push(clean);
	}
	let summary: string;
	if (unique.length === 1) {
		summary = count === 1 ? `\u21b3 ${unique[0]}` : `\u21b3 ${unique[0]} \u00d7${count}`;
	} else if (unique.length > 1) {
		summary = `\u21b3 ${count} tools \u00b7 ${unique.join(", ")}`;
	} else {
		summary = count === 1 ? "\u21b3 1 tool" : `\u21b3 ${count} tools`;
	}
	return truncateToWidth(summary, width, "…");
}

/** Newest message matching `predicate`, or undefined. */
function lastMatching(
	messages: readonly HomeChatMessage[],
	predicate: (message: HomeChatMessage) => boolean,
): HomeChatMessage | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (predicate(message)) return message;
	}
	return undefined;
}

/**
 * Newest chat text to show on a card. Prefers assistant output, then a system
 * line, then the user's own text; `No output yet` when nothing matches.
 */
export function latestOutputPreview(messages: readonly HomeChatMessage[], width: number): string {
	const predicates: Array<(message: HomeChatMessage) => boolean> = [
		(message) => message.role === "assistant",
		(message) => message.role === "system",
		(message) => message.role === "user",
	];
	for (const predicate of predicates) {
		const latest = lastMatching(messages, predicate);
		if (!latest) continue;
		const text = singleLinePreview(latest.text);
		if (!text) continue;
		return truncateToWidth(text, width);
	}
	return "No output yet";
}

// ---------------------------------------------------------------------------
// Per-tab caches (the Home page re-renders every frame)
// ---------------------------------------------------------------------------

/**
 * One cached value per tab, keyed by the width it was computed at plus the
 * transcript tail it was computed from, so a streaming tail invalidates and an
 * unchanged frame reuses the result.
 */
interface PreviewCacheEntry<T> {
	width: number;
	/** Second layout input, for values that also depend on a row count. */
	rows: number | undefined;
	/** Optional visual variant token (e.g. active Theme instance) to invalidate on theme switch. */
	variant: unknown;
	messageCount: number;
	lastText: string;
	lastToolName: string | undefined;
	value: T;
}

function cachedPreview<T>(
	cache: Map<string, PreviewCacheEntry<T>>,
	tabId: string,
	messages: readonly HomeChatMessage[],
	key: { width: number; rows?: number; variant?: unknown },
	compute: () => T,
): T {
	const last = messages[messages.length - 1];
	const lastText = last?.text ?? "";
	const lastToolName = last?.toolName;
	const cached = cache.get(tabId);
	if (
		cached &&
		cached.width === key.width &&
		cached.rows === key.rows &&
		cached.variant === key.variant &&
		cached.messageCount === messages.length &&
		cached.lastText === lastText &&
		cached.lastToolName === lastToolName
	) {
		return cached.value;
	}
	const value = compute();
	cache.set(tabId, {
		width: key.width,
		rows: key.rows,
		variant: key.variant,
		messageCount: messages.length,
		lastText,
		lastToolName,
		value,
	});
	return value;
}

const summaryCache = new Map<string, PreviewCacheEntry<string>>();
const blockCache = new Map<string, PreviewCacheEntry<HomePreviewBlock>>();

/** Drop a closed tab's cached previews so the maps stay bounded by open tabs. */
export function clearHomeTabCache(tabId: string): void {
	summaryCache.delete(tabId);
	blockCache.delete(tabId);
}

/** One tab's newest output line, recomputed only when its transcript tail moved. */
export function cachedOutputPreview(
	tabId: string,
	messages: readonly HomeChatMessage[],
	width: number,
	compute: () => string,
): string {
	return cachedPreview(summaryCache, tabId, messages, { width }, compute);
}

/** One tab's wrapped preview block, recomputed only when its tail, row count, or theme moved. */
export function cachedPreviewBlock(
	tabId: string,
	messages: readonly HomeChatMessage[],
	width: number,
	rows: number,
	compute: () => HomePreviewBlock,
	variant?: unknown,
): HomePreviewBlock {
	return cachedPreview(blockCache, tabId, messages, { width, rows, variant }, compute);
}

/** Wrap a multi-line preview message to `width`, keeping its newest `rows` lines. */
export function wrapPreviewTail(text: string, width: number, rows: number): string[] {
	// `slice(-0)` is `slice(0)`, so a zero-row request would return every line.
	if (rows <= 0 || width <= 0) return [];
	const normalized = normalizePreviewLines(text);
	if (normalized.length === 0) return [];
	const wrapped: string[] = [];
	for (const line of normalized) {
		if (line.length === 0) {
			wrapped.push("");
		} else {
			wrapped.push(...wrapTextWithAnsi(line, width));
		}
	}
	return wrapped.slice(-rows);
}

// ---------------------------------------------------------------------------
// Layout primitives
// ---------------------------------------------------------------------------

/** Gap between the left and right fragments of {@link lineEnds}. */
const LINE_END_GAP = "  ";
/** Columns {@link lineEnds} keeps for the left fragment when a right one is shown. */
const LINE_END_MIN_LEFT = 2;

/**
 * Place a right-aligned fragment after a left one without letting it displace
 * the left text; the fragment is dropped when it cannot fit with a gap.
 */
export function lineEnds(left: string, right: string, width: number): string {
	const gapWidth = visibleWidth(LINE_END_GAP);
	if (!right || visibleWidth(right) + gapWidth + LINE_END_MIN_LEFT > width) return padLine(left, width);
	const leftWidth = Math.max(0, width - visibleWidth(right) - gapWidth);
	return `${padLine(truncateToWidth(left, leftWidth, "…"), leftWidth)}${LINE_END_GAP}${right}`;
}

/** Display label and glyph for each board state group. */
export const HOME_BOARD_GROUP_META: Record<HomeBoardGroup, { label: string; glyph: string }> = {
	"needs-you": { label: "Needs you", glyph: "!" },
	working: { label: "Working", glyph: "\u25cf" },
	completed: { label: "Completed", glyph: "\u2713" },
	failed: { label: "Failed", glyph: "\u2715" },
	idle: { label: "Idle", glyph: "\u25cb" },
};

/** One colored slice inside {@link renderSegmentedMeter}. */
export interface SegmentedMeterSegment {
	value: number;
	paint: (text: string) => string;
}

/** Inputs for a single-line `Label ████░░░░ Summary` progress/distribution bar. */
export interface SegmentedMeterOptions {
	label: string;
	segments: readonly SegmentedMeterSegment[];
	total: number;
	summary: string;
	width: number;
	paintLabel?: (text: string) => string;
	paintSummary?: (text: string) => string;
	paintTrack?: (text: string) => string;
}

const METER_MIN_BAR_WIDTH = 3;

/**
 * Single-line segmented meter strictly fitted to `width` columns.
 * Non-zero segments keep at least one cell when the bar has room, so a small
 * urgent slice (such as one waiting tab among many idle ones) stays visible.
 */
export function renderSegmentedMeter(options: SegmentedMeterOptions): string {
	const { label, segments, summary, width } = options;
	if (width <= 0) return "";
	const identity = (text: string) => text;
	const paintLabel = options.paintLabel ?? identity;
	const paintSummary = options.paintSummary ?? identity;
	const paintTrack = options.paintTrack ?? identity;

	const prefixPlain = label ? `${label} ` : "";
	const suffixPlain = summary ? ` ${summary}` : "";
	const barWidth = width - visibleWidth(prefixPlain) - visibleWidth(suffixPlain);
	if (barWidth < METER_MIN_BAR_WIDTH) {
		return lineEnds(label ? paintLabel(label) : "", summary ? paintSummary(summary) : "", width);
	}

	const active = segments.filter((segment) => Number.isFinite(segment.value) && segment.value > 0);
	const sum = active.reduce((acc, segment) => acc + segment.value, 0);
	const capacity = Math.max(Number.isFinite(options.total) && options.total > 0 ? options.total : 0, sum);
	const cells = new Array<number>(active.length).fill(0);

	if (capacity > 0 && sum > 0) {
		const targetFilled = Math.min(barWidth, Math.round((sum / capacity) * barWidth));
		const remainders: Array<{ index: number; frac: number }> = [];
		let assigned = 0;
		for (let index = 0; index < active.length; index++) {
			const exact = (active[index]!.value / capacity) * barWidth;
			const whole = Math.floor(exact);
			cells[index] = whole;
			assigned += whole;
			remainders.push({ index, frac: exact - whole });
		}
		// Ensure each positive segment gets at least one cell when the budget fits all of them.
		if (barWidth >= active.length) {
			for (let index = 0; index < active.length; index++) {
				if (cells[index] === 0) {
					cells[index] = 1;
					assigned += 1;
				}
			}
		}
		remainders.sort((a, b) => b.frac - a.frac);
		while (assigned < targetFilled && remainders.length > 0) {
			for (const entry of remainders) {
				if (assigned >= targetFilled) break;
				cells[entry.index]! += 1;
				assigned += 1;
			}
		}
		while (assigned > barWidth) {
			let maxIndex = 0;
			for (let index = 1; index < cells.length; index++) {
				if (cells[index]! > cells[maxIndex]!) maxIndex = index;
			}
			if (cells[maxIndex]! <= 0) break;
			cells[maxIndex]! -= 1;
			assigned -= 1;
		}
	}

	let filledTotal = 0;
	let bar = "";
	for (let index = 0; index < active.length; index++) {
		const count = cells[index]!;
		if (count <= 0) continue;
		filledTotal += count;
		bar += active[index]!.paint("\u2588".repeat(count));
	}
	const empty = Math.max(0, barWidth - filledTotal);
	if (empty > 0) bar += paintTrack("\u2591".repeat(empty));

	const left = label ? `${paintLabel(label)} ` : "";
	const right = summary ? ` ${paintSummary(summary)}` : "";
	return padLine(`${left}${bar}${right}`, width);
}

/** Two-column join used by the wide layout; the separator is one styled bar. */
export function joinColumns(
	left: readonly string[],
	right: readonly string[],
	leftWidth: number,
	rightWidth: number,
	separator: string,
): string[] {
	const rows = Math.max(left.length, right.length);
	const lines: string[] = [];
	for (let row = 0; row < rows; row++) {
		lines.push(`${padLine(left[row] ?? "", leftWidth)} ${separator} ${padLine(right[row] ?? "", rightWidth)}`);
	}
	return lines;
}
