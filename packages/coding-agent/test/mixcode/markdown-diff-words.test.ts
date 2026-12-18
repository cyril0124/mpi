import { Markdown } from "@earendil-works/pi-tui";
import chalk from "chalk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getMarkdownTheme, initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";

/**
 * Fenced `diff` blocks, rendered through the real `Markdown` component with the
 * interactive markdown theme. Each case checks which words are marked and that
 * the text under the colors is still the block that went in.
 */

function renderBlock(lang: string, code: string[]): string[] {
	const markdown = new Markdown([`\`\`\`${lang}`, ...code, "```"].join("\n"), 0, 0, getMarkdownTheme());
	return markdown.render(120).map((line) => line.trimEnd());
}

/** The texts with a tinted background on the rendered line whose text starts with `linePrefix`. */
function markedOn(rendered: string[], linePrefix: string): string[] {
	const line = rendered.find((candidate) => stripAnsi(candidate).trimStart().startsWith(linePrefix));
	if (line === undefined) throw new Error(`no rendered line starts with ${linePrefix}`);
	const token = linePrefix.startsWith("-") ? "toolErrorBg" : "toolSuccessBg";
	const [open, close] = theme.bg(token, "\0").split("\0");
	return line
		.split(open)
		.slice(1)
		.map((rest) => rest.slice(0, rest.indexOf(close)));
}

describe("markdown diff blocks", () => {
	// Without a terminal chalk drops the color codes these cases look for.
	const chalkLevel = chalk.level;
	beforeAll(() => {
		chalk.level = 3;
		initTheme("dark");
	});
	afterAll(() => {
		chalk.level = chalkLevel;
	});

	it("marks the changed words of a unified diff with file headers and inserted lines", () => {
		const code = [
			"--- a/cart.ts",
			"+++ b/cart.ts",
			"@@ -7,9 +7,12 @@",
			" export function total(items: Item[]): number {",
			"-  const prices = items.map((item) => item.price);",
			"-  const sum = prices.reduce((a, b) => a + b, 0);",
			"+  const prices = items.map((item) => item.price * item.count);",
			"+  const sum = prices.reduce((a, b) => a + b, shipping);",
			" }",
			"@@ -14,2 +14,5 @@",
			"-  const user = await loadUser(id);",
			"-  return render(user);",
			"+  const user = await loadUser(id, { cache: true });",
			"+  if (!user) {",
			"+    throw new NotFoundError(id);",
			"+  }",
			"+  return render(user, locale);",
		];

		const rendered = renderBlock("diff", code);

		expect(rendered.map((line) => stripAnsi(line).trimStart()).slice(1, -1)).toEqual(
			code.map((line) => line.trimStart()),
		);
		expect(markedOn(rendered, "--- a/cart.ts")).toEqual([]);
		expect(markedOn(rendered, "+++ b/cart.ts")).toEqual([]);
		expect(markedOn(rendered, "+  const prices")).toEqual(["* item.count"]);
		expect(markedOn(rendered, "-  const sum")).toEqual(["0"]);
		expect(markedOn(rendered, "+  const sum")).toEqual(["shipping"]);
		expect(markedOn(rendered, "+  const user")).toEqual([", { cache: true }"]);
		expect(markedOn(rendered, "+  return render")).toEqual([", locale"]);
		expect(markedOn(rendered, "+  if (!user)")).toEqual([]);
		expect(markedOn(rendered, "+    throw")).toEqual([]);
	});

	it("treats a removed line that starts with a Lua comment as a change, not a file header", () => {
		const rendered = renderBlock("diff", ["--- old limit is 10", "+-- new limit is 20"]);

		expect(markedOn(rendered, "--- old")).toEqual(["old", "10"]);
		expect(markedOn(rendered, "+-- new")).toEqual(["new", "20"]);
	});

	it("leaves rewrites, pure additions and other languages unmarked", () => {
		const marks = [theme.bg("toolErrorBg", "\0"), theme.bg("toolSuccessBg", "\0")].map((mark) => mark.split("\0")[0]);
		const rewrite = renderBlock("diff", [
			"-if (ready) {",
			"-  begin();",
			"+while (queue.length > 0) {",
			"+  process(queue.shift());",
		]);
		const addition = renderBlock("diff", [" run();", "+log();", "+flush();"]);
		const typescript = renderBlock("ts", ["-a;", "+b;"]);

		const rendered = [...rewrite, ...addition, ...typescript].join("\n");
		for (const mark of marks) expect(rendered).not.toContain(mark);
	});
});
