import assert from "node:assert";
import { describe, it } from "node:test";
import { countGraphemes } from "../src/mixcode/text-metrics.ts";
import { getGraphemeSegmenter } from "../src/utils.ts";

function referenceCount(text: string): number {
	let count = 0;
	for (const _ of getGraphemeSegmenter().segment(text)) count++;
	return count;
}

describe("countGraphemes", () => {
	it("matches Intl.Segmenter across standalone, non-ASCII, and complex grapheme clusters", () => {
		const samples = [
			"",
			"hello world 123",
			"│ a → 中文 ✓ │",
			"привет мир Ελληνικά かな カナ ＦＵＬＬ",
			"e\u0301",
			"→e\u0301→",
			"→ж\u0483→",
			"ж\u0483ж\u0483ж\u0483",
			"x👨\u200d❤y",
			"👨\u200d👩\u200d👧\u200d👦",
			"🇺🇸🇨🇳",
			"👍🏽",
			"a\u00adb",
			"line1\nline2\r\nline3\tend",
			"❤\ufe0f ❤\ufe0e ❤❤",
			"한글 한",
			`${"你好 привет hello ".repeat(200)}🚀\u200d🔥`,
		];

		for (const sample of samples) {
			assert.strictEqual(countGraphemes(sample), referenceCount(sample), `mismatch for ${JSON.stringify(sample)}`);
		}
	});
});
