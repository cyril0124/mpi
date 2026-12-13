import { getGraphemeSegmenter } from "../utils.ts";

/**
 * Whether a UTF-16 unit always forms a grapheme cluster on its own: printable ASCII, Latin, Greek,
 * Cyrillic, punctuation, arrows, box drawing, symbols, kana, CJK ideographs and fullwidth forms.
 * Matches the standalone ranges in `utils.ts` (no combining marks, joiners, variation selectors,
 * Hangul jamo, controls, or surrogates).
 */
function isStandaloneGraphemeUnit(code: number): boolean {
	if (code >= 0x20 && code <= 0x7e) return true;
	if (code >= 0xa0 && code <= 0x2ff) return code !== 0xad;
	// Greek and Cyrillic, without the Cyrillic combining marks U+0483..U+0489.
	if (code >= 0x370 && code <= 0x52f) return code < 0x483 || code > 0x489;
	if (code >= 0x2010 && code <= 0x2bff) {
		// Line and bidi controls, invisible operators and combining marks for symbols.
		return (
			!(code >= 0x2028 && code <= 0x202e) &&
			!(code >= 0x2060 && code <= 0x206f) &&
			!(code >= 0x20d0 && code <= 0x20ff)
		);
	}
	return (
		(code >= 0x3040 && code <= 0x3096) ||
		(code >= 0x30a0 && code <= 0x30ff) ||
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0xff01 && code <= 0xff60)
	);
}

function countSegmented(slice: string): number {
	let count = 0;
	for (const _ of getGraphemeSegmenter().segment(slice)) count++;
	return count;
}

/**
 * Number of grapheme clusters in `text`: what a terminal paints as one
 * character, so an emoji or a combining sequence counts once.
 */
export function countGraphemes(text: string): number {
	const len = text.length;
	if (len === 0) return 0;

	let count = 0;
	let complexStart = -1;
	for (let i = 0; i < len; i++) {
		const isOwn =
			isStandaloneGraphemeUnit(text.charCodeAt(i)) &&
			(i === 0 || isStandaloneGraphemeUnit(text.charCodeAt(i - 1))) &&
			(i + 1 === len || isStandaloneGraphemeUnit(text.charCodeAt(i + 1)));
		if (isOwn) {
			if (complexStart >= 0) {
				count += countSegmented(text.slice(complexStart, i));
				complexStart = -1;
			}
			count++;
		} else if (complexStart < 0) {
			complexStart = i;
		}
	}
	if (complexStart >= 0) {
		count += countSegmented(text.slice(complexStart));
	}
	return count;
}
