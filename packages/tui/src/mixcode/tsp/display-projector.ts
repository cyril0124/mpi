import { Image } from "../../components/image.ts";
import { Loader } from "../../components/loader.ts";
import { Markdown } from "../../components/markdown.ts";
import { Spacer } from "../../components/spacer.ts";
import { Text } from "../../components/text.ts";
import { getCellDimensions } from "../../terminal-image.ts";
import type { Component } from "../../tui.ts";
import { stripTerminalSequences } from "../../utils.ts";
import type { TspNode, TspRenderContext } from "./types.ts";

/** Return undefined when the host must retain the component's classic rendering. */
export function projectTspDisplay(component: Component, id: string, context: TspRenderContext): TspNode | undefined {
	const { kinds } = context.capabilities;
	if (component instanceof Loader) {
		if (component.render !== Loader.prototype.render || !kinds.has("spinner")) return undefined;
		const { running, custom, frame, message } = component.getTspLoaderSnapshot();
		if (!running || custom || message.includes("\x1b") || message.includes("\n")) return undefined;
		const snapshot = component.getTspTextSnapshot();
		if (
			snapshot.customBgFn ||
			snapshot.text.includes("\x1b]") ||
			stripTerminalSequences(snapshot.text) !== `${frame} ${message}`
		) {
			return undefined;
		}
		return padded(
			{ id, k: "spinner", p: { label: message } },
			textPadding(snapshot.paddingX, context.cols),
			1,
			0,
			kinds,
		);
	}
	if (component instanceof Text && component.render === Text.prototype.render) {
		const snapshot = component.getTspTextSnapshot();
		if (snapshot.customBgFn || !snapshot.text.trim()) return undefined;
		const paddingX = textPadding(snapshot.paddingX, context.cols);
		const { paddingY } = snapshot;
		const text = snapshot.text.replace(/\t/g, "   ");
		const k = text.includes("\x1b") ? "ansi" : "text";
		return padded({ id, k, p: { text } }, paddingX, paddingY, paddingY, kinds);
	}
	if (component instanceof Markdown && component.render === Markdown.prototype.render) {
		const snapshot = component.getTspMarkdownSnapshot();
		const { theme, options, defaultTextStyle } = snapshot;
		if (
			defaultTextStyle ||
			theme.resolveLink ||
			theme.showLinkUrls ||
			options.transform ||
			options.preserveBackslashEscapes ||
			options.preserveOrderedListMarkers ||
			options.renderLatex === false
		)
			return undefined;
		if (!snapshot.text.trim() || snapshot.text.includes("\x1b")) return undefined;
		const { paddingX, paddingY } = snapshot;
		const text = snapshot.text.replace(/\t/g, "   ");
		return padded({ id, k: "md", p: { text, icons: true } }, paddingX, paddingY, paddingY, kinds);
	}
	if (component instanceof Spacer && component.render === Spacer.prototype.render && kinds.has("spacer")) {
		return spacer(id, component.render(context.cols).length);
	}
	if (component instanceof Image && component.render === Image.prototype.render && kinds.has("image")) {
		const { base64Data, mimeType, options } = component.getTspImageSnapshot();
		const maxWidth = Math.max(1, Math.min(context.cols - 2, options.maxWidthCells ?? 60));
		const cell = getCellDimensions();
		const maxHeight = options.maxHeightCells ?? Math.max(1, Math.ceil((maxWidth * cell.widthPx) / cell.heightPx));
		if (!["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"].includes(mimeType)) return undefined;
		const bytes = Buffer.from(base64Data, "base64");
		if (!bytes.length) return undefined;
		return {
			id,
			k: "image",
			p: {
				blob: context.registerBlob(bytes, mimeType),
				alt: options.filename ?? "Image",
				max: { w: `${maxWidth}ch`, h: `${maxHeight}lines` },
				actions: { click: "zoom" },
			},
		};
	}
	return undefined;
}

function textPadding(padding: number, width: number): number {
	return Math.min(padding, Math.max(0, Math.floor((width - 1) / 2)));
}

function spacer(id: string, lines: number): TspNode {
	return { id, k: "spacer", p: { size: "none", min: { h: `${lines}lines` } } };
}

function padded(
	leaf: TspNode,
	x: number,
	top: number,
	bottom: number,
	kinds: ReadonlySet<string>,
): TspNode | undefined {
	if (!kinds.has(leaf.k)) return undefined;
	if (!x && !top && !bottom) return leaf;
	if (!kinds.has("spacer") || (x && !kinds.has("row")) || ((top || bottom) && !kinds.has("col"))) return undefined;

	const { id } = leaf;
	let content = { ...leaf, id: `${id}.content` };
	if (x) {
		const p = { size: "none", min: { w: `${x}ch` } };
		content = {
			id: top || bottom ? `${id}.row` : id,
			k: "row",
			p: { gap: "none" },
			c: [
				{ id: `${id}.left`, k: "spacer", p },
				{ ...content, p: { ...content.p, grow: 1 } },
				{ id: `${id}.right`, k: "spacer", p },
			],
		};
	}
	if (!top && !bottom) return content;
	const c = [spacer(`${id}.top`, top), content];
	if (bottom) c.push(spacer(`${id}.bottom`, bottom));
	return { id, k: "col", p: { gap: "none" }, c };
}
