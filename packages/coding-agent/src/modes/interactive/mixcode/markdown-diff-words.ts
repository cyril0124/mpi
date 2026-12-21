/**
 * Word-level highlighting inside a fenced `diff` block of a markdown message.
 * The syntax highlighter colors whole lines red and green; this marks the
 * words that differ between a run of removed lines and the added lines that
 * replace it, so the reader does not compare the two runs by eye.
 */
import * as Diff from "diff";
import type { Theme } from "../theme/theme.ts";

interface LineSegment {
	text: string;
	changed: boolean;
}

interface WordDiffPart {
	readonly value: string;
	readonly added?: boolean;
	readonly removed?: boolean;
}

interface BunDiffHost {
	diff?: {
		words?: (oldText: string, newText: string) => readonly WordDiffPart[];
	};
}

/** The fence languages highlight.js treats as a diff. */
const DIFF_LANGUAGES = new Set(["diff", "patch"]);

/**
 * A word diff costs time that grows with both runs, and a replacement this
 * large is read as a rewrite anyway.
 */
const MAX_RUN_CHARACTERS = 20_000;

/**
 * Below this share of unchanged letters and digits a line is a rewrite: the few
 * words it still shares with the other side are coincidences, and marking the
 * rest would cover the whole line.
 */
const MIN_UNCHANGED_SHARE = 1 / 3;

/** What a theme emits for a background token it has no color for. */
const DEFAULT_BACKGROUND = "\x1b[49m";

const WORD_CHARACTERS = /[\p{L}\p{N}_]/gu;
const VISIBLE_CHARACTERS = /\S/gu;

/**
 * Put a tinted background behind the changed words of a highlighted `diff` block.
 * `highlighted` holds one rendered line per line of `code`; lines without a
 * changed word, and blocks in any other language, are returned as they are.
 */
export function highlightDiffWords(
	code: string,
	lang: string | undefined,
	highlighted: string[],
	theme: Theme,
): string[] {
	const lines = code.split("\n");
	if (!lang || !DIFF_LANGUAGES.has(lang.toLowerCase()) || lines.length !== highlighted.length) {
		return highlighted;
	}

	const result = [...highlighted];
	let index = 0;
	while (index < lines.length) {
		const removedStart = index;
		while (index < lines.length && isChangeLine(lines, index, "-")) index++;
		const addedStart = index;
		while (index < lines.length && isChangeLine(lines, index, "+")) index++;
		if (removedStart === addedStart || addedStart === index) {
			if (removedStart === index) index++;
			continue;
		}

		const { removed, added } = wordDiffRuns(lines.slice(removedStart, addedStart), lines.slice(addedStart, index));
		for (const [offset, segments] of removed.entries()) {
			const rendered = renderSegments(segments, wordMarker(theme, "toolErrorBg"));
			if (rendered !== undefined) result[removedStart + offset] = theme.fg("toolDiffRemoved", `-${rendered}`);
		}
		for (const [offset, segments] of added.entries()) {
			const rendered = renderSegments(segments, wordMarker(theme, "toolSuccessBg"));
			if (rendered !== undefined) result[addedStart + offset] = theme.fg("toolDiffAdded", `+${rendered}`);
		}
	}
	return result;
}

/**
 * How a changed word is marked: the theme's tinted background, or inverse video
 * when the theme has none, as the system theme does on a terminal that does not
 * report its colors.
 */
function wordMarker(theme: Theme, background: "toolErrorBg" | "toolSuccessBg"): (text: string) => string {
	return theme.getBgAnsi(background) === DEFAULT_BACKGROUND
		? (text) => theme.inverse(text)
		: (text) => theme.bg(background, text);
}

/** Whether the line is a removed or added line, not the `---`/`+++` pair that names the files. */
function isChangeLine(lines: string[], index: number, sign: "-" | "+"): boolean {
	const line = lines[index];
	if (!line.startsWith(sign)) return false;
	if (sign === "-") return !(line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ "));
	return !(line.startsWith("+++ ") && index > 0 && lines[index - 1].startsWith("--- "));
}

/** Prefer Bun's native word diff when present; fall back to jsdiff on Node or older Bun. */
function diffWords(oldText: string, newText: string): readonly WordDiffPart[] {
	const bun = (globalThis as { Bun?: unknown }).Bun;
	if (typeof bun === "object" && bun !== null && "diff" in bun) {
		const diff = (bun as BunDiffHost).diff;
		if (typeof diff === "object" && diff !== null && typeof diff.words === "function") {
			return diff.words(oldText, newText);
		}
	}
	return Diff.diffWordsWithSpace(oldText, newText);
}

function pushPartLines(lines: LineSegment[][], value: string, changed: boolean): void {
	const [first, ...rest] = value.split("\n");
	if (first) lines[lines.length - 1].push({ text: first, changed });
	for (const text of rest) {
		lines.push(text ? [{ text, changed }] : []);
	}
}

/** Both sides of the word diff between two runs, split back into each side's lines. */
function wordDiffRuns(
	removedLines: string[],
	addedLines: string[],
): { removed: LineSegment[][]; added: LineSegment[][] } {
	const removedText = removedLines.map((line) => line.slice(1)).join("\n");
	const addedText = addedLines.map((line) => line.slice(1)).join("\n");
	if (removedText.length + addedText.length > MAX_RUN_CHARACTERS) {
		return { removed: [], added: [] };
	}

	const removed: LineSegment[][] = [[]];
	const added: LineSegment[][] = [[]];
	for (const part of diffWords(removedText, addedText)) {
		const changed = Boolean(part.added || part.removed);
		if (!part.added) pushPartLines(removed, part.value, changed);
		if (!part.removed) pushPartLines(added, part.value, changed);
	}
	return { removed, added };
}

/** The line with its changed words marked, or undefined when it has none worth marking. */
function renderSegments(segments: LineSegment[], mark: (text: string) => string): string | undefined {
	if (!segments.some((segment) => segment.changed) || isRewrittenLine(segments)) return undefined;

	let rendered = "";
	for (const segment of segments) {
		if (!segment.changed) {
			rendered += segment.text;
			continue;
		}
		// Marked indentation and marked spaces around a word read as part of the change.
		const [, leading, word, trailing] = segment.text.match(/^(\s*)(.*?)(\s*)$/s) ?? [];
		rendered += `${leading}${word ? mark(word) : ""}${trailing}`;
	}
	return rendered;
}

function isRewrittenLine(segments: LineSegment[]): boolean {
	// A line of punctuation only has no word characters to weigh, so its visible characters stand in.
	const weighed = segments.some((segment) => segment.text.match(WORD_CHARACTERS))
		? WORD_CHARACTERS
		: VISIBLE_CHARACTERS;
	let unchanged = 0;
	let total = 0;
	for (const segment of segments) {
		const weight = segment.text.match(weighed)?.length ?? 0;
		total += weight;
		if (!segment.changed) unchanged += weight;
	}
	return unchanged < total * MIN_UNCHANGED_SHARE;
}
