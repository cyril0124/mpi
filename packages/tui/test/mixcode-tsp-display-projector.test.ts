import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Image } from "../src/components/image.ts";
import { Loader } from "../src/components/loader.ts";
import { Markdown } from "../src/components/markdown.ts";
import { Spacer } from "../src/components/spacer.ts";
import { Text } from "../src/components/text.ts";
import { projectTspDisplay } from "../src/mixcode/tsp/display-projector.ts";
import { normalizeTspCapabilities } from "../src/mixcode/tsp/terminal-adapter.ts";
import type { TspRenderContext } from "../src/mixcode/tsp/types.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function context(...kinds: string[]): TspRenderContext {
	const capabilities = normalizeTspCapabilities({ r: "hello", v: 1, kinds, cols: 40 });
	return { ...capabilities, capabilities, rows: 24, registerBlob: () => assert.fail("unexpected blob") };
}

const identity = (s: string) => s;
const layout = ["col", "row", "spacer"];

describe("projectTspDisplay", () => {
	it("keeps unwrapped text and switches to ansi without stripping OSC 8 links or colors", () => {
		const text = new Text("alpha\t中\nbeta", 0, 0);
		const ctx = context("text", "ansi");
		assert.deepEqual(projectTspDisplay(text, "a", ctx), { id: "a", k: "text", p: { text: "alpha   中\nbeta" } });
		const linked = "\x1b[31m\x1b]8;;https://example.org\x07link\x1b]8;;\x07\x1b[0m";
		text.setText(linked);
		assert.equal(projectTspDisplay(text, "a", context("text")), undefined);
		assert.deepEqual(projectTspDisplay(text, "a", ctx), { id: "a", k: "ansi", p: { text: linked } });
		text.setCustomBgFn(identity);
		assert.equal(projectTspDisplay(text, "a", ctx), undefined);
	});

	it("retains margins on both axes or declines when a layout kind is missing", () => {
		const text = new Text("body", 2, 1);
		assert.equal(projectTspDisplay(text, "b", context("text", "row", "col")), undefined);
		const ctx = context("text", ...layout);
		const node = projectTspDisplay(text, "b", ctx);
		assert.equal(node?.id, "b");
		assert.equal(node?.k, "col");
		assert.deepEqual(
			node.c?.map((child) => child.p?.min),
			[{ h: "1lines" }, undefined, { h: "1lines" }],
		);
		const row = node.c?.[1];
		assert.equal(row?.k, "row");
		assert.deepEqual(
			row.c?.map((child) => child.p?.min),
			[{ w: "2ch" }, undefined, { w: "2ch" }],
		);
		assert.equal(row.c?.[1].p?.text, "body");
		text.setText(" \n");
		assert.equal(projectTspDisplay(text, "b", ctx), undefined);
	});

	it("uses current Markdown source, declining custom styles, transforms and embedded escapes", () => {
		const ctx = context("md");
		const md = new Markdown("# First", 0, 0, defaultMarkdownTheme);
		assert.equal(projectTspDisplay(md, "m", context("text")), undefined);
		const source = "[link](https://example.org) **bold**";
		md.setText(source);
		assert.deepEqual(projectTspDisplay(md, "m", ctx), { id: "m", k: "md", p: { text: source, icons: true } });
		md.setText("\x1b[32mhi");
		assert.equal(projectTspDisplay(md, "m", ctx), undefined);
		const styled = new Markdown(source, 0, 0, defaultMarkdownTheme, { bgColor: identity });
		assert.equal(projectTspDisplay(styled, "m", ctx), undefined);
		const transformed = new Markdown(source, 0, 0, defaultMarkdownTheme, undefined, {
			transform: () => assert.fail(),
		});
		assert.equal(projectTspDisplay(transformed, "m", ctx), undefined);
	});

	it("matches classic spacer rounding after updates", () => {
		const spacer = new Spacer(1.5);
		assert.equal(projectTspDisplay(spacer, "s", context()), undefined);
		assert.deepEqual(projectTspDisplay(spacer, "s", context("spacer"))?.p?.min, { h: "2lines" });
		spacer.setLines(0);
		assert.equal(projectTspDisplay(spacer, "s", context("spacer"))?.p?.size, "none");
	});

	it("registers the original image only after negotiation and keeps cell bounds", () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const image = new Image(
			png,
			"image/png",
			{ fallbackColor: identity },
			{ filename: "dot.png", maxWidthCells: 20, maxHeightCells: 6 },
		);
		assert.equal(projectTspDisplay(image, "i", context()), undefined);
		const node = projectTspDisplay(image, "i", {
			...context("image"),
			registerBlob(bytes, mime) {
				assert.deepEqual(bytes, Buffer.from(png, "base64"));
				assert.equal(mime, "image/png");
				return "blob-id";
			},
		});
		assert.equal(node?.k, "image");
		assert.equal(node.p?.blob, "blob-id");
		assert.equal(node.p?.alt, "dot.png");
		assert.deepEqual(node.p?.max, { w: "20ch", h: "6lines" });
		assert.equal(image.getImageId(), undefined);
	});

	it("projects the running loader with its leading blank line, not as ordinary Text", (t) => {
		const ui = new TuiMainScreen(new VirtualTerminal());
		t.mock.method(ui, "requestRender", () => {});
		const loader = new Loader(
			ui,
			(text) => `\x1b[36m${text}\x1b[39m`,
			(text) => `\x1b[90m${text}\x1b[39m`,
			"Fetching",
		);
		t.after(() => loader.stop());
		const ctx = context(...layout, "spinner", "text");
		assert.equal(projectTspDisplay(loader, "l", context(...layout, "text")), undefined);
		loader.setMessage("Indexing");
		const node = projectTspDisplay(loader, "l", ctx);
		assert.equal(node?.c?.[0].k, "spacer");
		const spinner = node?.c?.[1].c?.[1];
		assert.equal(spinner?.k, "spinner");
		assert.equal(spinner.p?.label, "Indexing");
		loader.setIndicator({ frames: [] });
		assert.equal(projectTspDisplay(loader, "l", ctx), undefined);
		const asText: Text = loader;
		asText.render = Text.prototype.render;
		assert.equal(projectTspDisplay(loader, "l", ctx), undefined);
	});

	it("declines unknown components and replacement renders without calling them", () => {
		const ctx = context("text", "md", "image", ...layout);
		const render = () => assert.fail("must not render during projection");
		const text = new Text("x", 0, 0);
		text.render = render;
		class Custom extends Spacer {
			override render = render;
		}
		for (const component of [text, new Custom(), { render, invalidate() {} }]) {
			assert.equal(projectTspDisplay(component, "x", ctx), undefined);
		}
	});
});
