/** Pure UTF-16 range edit helper used by Editor's minimal MixCode TSP bridge. */
export interface TspRangeEditResult {
	readonly changed: boolean;
	readonly lines: string[];
	readonly cursorLine: number;
	readonly cursorCol: number;
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Clamp `offset` to `[0, text.length]` and snap off the middle of a UTF-16 surrogate pair.
 * When `roundUp` is true (end of a non-empty range), snaps forward past the low surrogate;
 * otherwise snaps backward to the high surrogate.
 */
function snapUtf16Boundary(text: string, offset: number, roundUp: boolean): number {
	const safe = Number.isFinite(offset) ? Math.floor(offset) : 0;
	const clamped = Math.max(0, Math.min(safe, text.length));
	if (clamped > 0 && clamped < text.length) {
		const prev = text.charCodeAt(clamped - 1);
		const curr = text.charCodeAt(clamped);
		if (isHighSurrogate(prev) && isLowSurrogate(curr)) {
			return roundUp ? clamped + 1 : clamped - 1;
		}
	}
	return clamped;
}

export function computeTspRangeEdit(
	full: string,
	from: number,
	to: number,
	replacement: string,
	cursor?: number,
): TspRangeEditResult {
	const clampedFrom = Math.max(0, Math.min(Number.isFinite(from) ? Math.floor(from) : 0, full.length));
	const clampedTo = Math.max(clampedFrom, Math.min(Number.isFinite(to) ? Math.floor(to) : clampedFrom, full.length));
	const start = snapUtf16Boundary(full, clampedFrom, false);
	const end = clampedTo === clampedFrom ? start : Math.max(start, snapUtf16Boundary(full, clampedTo, true));
	const isCaretMoveOnly = start === end && replacement.length === 0;
	const next = isCaretMoveOnly ? full : full.slice(0, start) + replacement + full.slice(end);
	const defaultCaret = start + (isCaretMoveOnly ? 0 : replacement.length);
	const caret =
		cursor !== undefined && Number.isFinite(cursor)
			? snapUtf16Boundary(next, cursor, false)
			: snapUtf16Boundary(next, defaultCaret, false);
	const prefix = next.slice(0, caret).split("\n");
	return {
		changed: next !== full,
		lines: next.split("\n"),
		cursorLine: prefix.length - 1,
		cursorCol: prefix[prefix.length - 1]!.length,
	};
}
