import type { ScrollView } from "./components/scroll-view.ts";
import { allocateStackSizes, visibleStackEntries } from "./components/stack.ts";
import { getLayoutNode } from "./layout-node.ts";
import { getWindowedNode, type ScrollLineProvider } from "./mixcode/windowed-node.ts";
import { cropKittyImageLine, getKittyImageMetadata, getMaxKittyImageRows, isImageLine } from "./terminal-image.ts";
import { type Component, CURSOR_MARKER, compositeTuiLine } from "./tui.ts";
import {
	extractAnsiCode,
	getActiveBackgroundAnsi,
	getGraphemeCellRange,
	sliceByColumn,
	visibleWidth,
} from "./utils.ts";

const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

/**
 * Rows rendered above and below the viewport of a windowed scroll child.
 *
 * Keeps a 1-row scroll from re-rendering the neighbouring block and lets the
 * Kitty cropper read the row just above the viewport. 20 rows balance that
 * against the cost of every window render.
 */
export const WINDOW_OVERSCAN_LINES = 20;

export interface LayoutRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface LayoutBox {
	component: Component;
	rect: LayoutRect;
	clip: LayoutRect;
	children: LayoutBox[];
	parent?: LayoutBox;
	lines?: readonly string[];
	lineOffset?: number;
	scrollView?: ScrollView;
	/** Random access to a scroll view's content; present only for scroll boxes. */
	lineProvider?: ScrollLineProvider;
	layer: number;
}

/** Component output by width, as rendered for one layout frame. */
export type LayoutRenderCache = Map<Component, Map<number, readonly string[]>>;

export interface LayoutFrame {
	root: LayoutBox;
	width: number;
	height: number;
	lines: string[];
	primaryScrollView?: ScrollView;
	/** Output of every component this frame rendered; pass it to a later frame whose content did not change. */
	renderCache: LayoutRenderCache;
}

export interface ScrollbarGeometry {
	column: number;
	trackTop: number;
	trackHeight: number;
	thumbTop: number;
	thumbHeight: number;
	maxScrollTop: number;
}

interface LayoutContext {
	viewport: { width: number; height: number };
	renderCache: LayoutRenderCache;
	/** Output of an earlier frame with the same content; entries are copied into `renderCache` when used. */
	reusableOutput: LayoutRenderCache | undefined;
	requestRender: () => void;
	primaryScrollView: ScrollView | undefined;
}

function intersect(a: LayoutRect, b: LayoutRect): LayoutRect {
	const x = Math.max(a.x, b.x);
	const y = Math.max(a.y, b.y);
	const right = Math.min(a.x + a.width, b.x + b.width);
	const bottom = Math.min(a.y + a.height, b.y + b.height);
	return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

function renderCached(context: LayoutContext, component: Component, width: number): readonly string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	let widths = context.renderCache.get(component);
	if (!widths) {
		widths = new Map<number, readonly string[]>();
		context.renderCache.set(component, widths);
	}
	let lines = widths.get(safeWidth);
	if (!lines) {
		lines = context.reusableOutput?.get(component)?.get(safeWidth) ?? component.render(safeWidth);
		widths.set(safeWidth, lines);
	}
	return lines;
}

function measureHeight(context: LayoutContext, component: Component, width: number): number {
	return renderCached(context, component, width).length;
}

function measureWidth(context: LayoutContext, component: Component, width: number): number {
	return renderCached(context, component, width).reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
}

function withParent(box: LayoutBox, parent: LayoutBox): LayoutBox {
	box.parent = parent;
	return box;
}

function translateBox(box: LayoutBox, deltaY: number): void {
	box.rect.y += deltaY;
	for (const child of box.children) translateBox(child, deltaY);
}

function updateClips(box: LayoutBox, parentClip: LayoutRect): void {
	box.clip = intersect(parentClip, box.rect);
	for (const child of box.children) updateClips(child, box.clip);
}

/**
 * Wrap a scroll view's child box in its viewport box: record it as the primary
 * scroll view when it is the first one, then link the child to its parent and
 * clamp the child clips. The plain and windowed paths differ only in the child
 * box and line provider they pass in; this assembly is shared.
 */
function assembleScrollBox(
	context: LayoutContext,
	component: Component,
	scrollView: ScrollView,
	rect: LayoutRect,
	childClip: LayoutRect,
	childBox: LayoutBox,
	lineProvider: ScrollLineProvider,
): LayoutBox {
	if (scrollView.primary || !context.primaryScrollView) context.primaryScrollView = scrollView;
	const box: LayoutBox = {
		component,
		rect,
		clip: childClip,
		children: [childBox],
		scrollView,
		lineProvider,
		layer: 0,
	};
	childBox.parent = box;
	updateClips(childBox, childClip);
	return box;
}

function layoutComponent(
	context: LayoutContext,
	component: Component,
	x: number,
	y: number,
	width: number,
	height: number | undefined,
	clip: LayoutRect,
): LayoutBox {
	const safeWidth = Math.max(1, Math.floor(width));
	const node = getLayoutNode(component);
	if (!node || node.type === "windowed") {
		// A nested windowed component has no viewport to window against; render it whole.
		const lines = renderCached(context, component, safeWidth);
		const allocatedHeight = height === undefined ? lines.length : Math.max(0, Math.floor(height));
		let lineOffset = 0;
		if (lines.length > allocatedHeight && allocatedHeight > 0) {
			const cursorLine = lines.findIndex((line) => line.includes(CURSOR_MARKER));
			if (cursorLine >= allocatedHeight) lineOffset = cursorLine - allocatedHeight + 1;
		}
		return {
			component,
			rect: { x, y, width: safeWidth, height: allocatedHeight },
			clip: intersect(clip, { x, y, width: safeWidth, height: allocatedHeight }),
			children: [],
			lines,
			lineOffset,
			layer: 0,
		};
	}

	if (node.type === "scroll") {
		const previousScrollTop = node.state.scrollTop;
		const contentWidth = node.state.getContentWidth(safeWidth);
		const windowed = getWindowedNode(node.component);
		if (windowed) {
			// The child renders on demand, so the layout never materializes it whole: it
			// reports a virtual line count and paints only the window it is asked for.
			const estimatedTotal = Math.max(0, Math.floor(windowed.state.lineCount(contentWidth)));
			const viewportHeight = height === undefined ? estimatedTotal : Math.max(0, Math.floor(height));
			// Clamp against the estimate first, to learn where the caller is.
			node.state.updateLayout(estimatedTotal, viewportHeight, context.requestRender);
			const requestedScrollTop = node.state.scrollTop;

			// The child measures what it paints and reports the offset and total it
			// settled on. Those win over the estimate, so the scroll range and the rows
			// agree with each other from this frame on. A relative move carries its delta,
			// because the child's absolute row numbers move while it measures.
			const relativeDelta = node.state.consumeRelativeScrollDelta();
			const renderedWindow = windowed.state.renderWindow(
				contentWidth,
				requestedScrollTop,
				viewportHeight,
				WINDOW_OVERSCAN_LINES,
				node.state.isFollowSuspended,
				relativeDelta,
			);
			const scrollView = node.state as ScrollView;
			// MIXCODE: The measured total is authoritative before applying a resize anchor. Applying
			// the old clamp first can discard a valid reflow-adjusted offset.
			node.state.updateLayout(renderedWindow.total, viewportHeight, context.requestRender);
			if (renderedWindow.scrollTop !== scrollView.scrollTop) scrollView.scrollTo(renderedWindow.scrollTop);

			const rect = { x, y, width: safeWidth, height: viewportHeight };
			const childClip = intersect(clip, rect);
			// The child box spans the whole content the window measured while carrying only
			// the rendered lines, so mouse rows stay in content coordinates and painting is
			// clipped to the viewport like the full-render path.
			const childBox: LayoutBox = {
				component: node.component,
				rect: { x, y: y - renderedWindow.scrollTop, width: contentWidth, height: renderedWindow.total },
				clip: childClip,
				children: [],
				lines: renderedWindow.lines,
				lineOffset: -renderedWindow.start,
				layer: 0,
			};
			return assembleScrollBox(context, component, scrollView, rect, childClip, childBox, {
				lineCount: () => Math.max(0, Math.floor(windowed.state.lineCount(contentWidth))),
				getLines: (start, count) => windowed.state.getLines(contentWidth, start, count),
				materialize: () => windowed.state.materialize(contentWidth),
			});
		}
		const childBox = layoutComponent(
			context,
			node.component,
			x,
			y - previousScrollTop,
			contentWidth,
			undefined,
			clip,
		);
		const contentHeight = childBox.rect.height;
		const viewportHeight = height === undefined ? contentHeight : Math.max(0, Math.floor(height));
		node.state.updateLayout(contentHeight, viewportHeight, context.requestRender);
		translateBox(childBox, previousScrollTop - node.state.scrollTop);
		const scrollView = node.state as ScrollView;
		const rect = { x, y, width: safeWidth, height: viewportHeight };
		const childClip = intersect(clip, rect);
		return assembleScrollBox(context, component, scrollView, rect, childClip, childBox, {
			lineCount: () => contentHeight,
			getLines: (start, count) =>
				renderCached(context, node.component, contentWidth).slice(start, start + Math.max(0, count)),
		});
	}

	const entries = visibleStackEntries(node.entries, context.viewport);
	const gapTotal = Math.max(0, entries.length - 1) * node.gap;
	if (node.type === "vstack") {
		const intrinsicHeights = entries.map((entry) =>
			typeof entry.basis === "number" ? entry.basis : measureHeight(context, entry.component, safeWidth),
		);
		const sizes = allocateStackSizes(entries, intrinsicHeights, height, node.gap);
		const naturalHeight = sizes.reduce((sum, size) => sum + size, 0) + gapTotal;
		const allocatedHeight = height === undefined ? naturalHeight : Math.max(0, Math.floor(height));
		const rect = { x, y, width: safeWidth, height: allocatedHeight };
		const box: LayoutBox = {
			component,
			rect,
			clip: intersect(clip, rect),
			children: [],
			layer: 0,
		};
		let childY = y;
		for (let index = 0; index < entries.length; index++) {
			box.children.push(
				withParent(
					layoutComponent(context, entries[index]!.component, x, childY, safeWidth, sizes[index]!, box.clip),
					box,
				),
			);
			childY += sizes[index]! + node.gap;
		}
		return box;
	}

	const intrinsicWidths = entries.map((entry) =>
		typeof entry.basis === "number" ? entry.basis : measureWidth(context, entry.component, safeWidth),
	);
	const widths = allocateStackSizes(entries, intrinsicWidths, safeWidth, node.gap);
	// MIXCODE: A stretched child is given the full height, so its own height is never read. Measuring
	// it anyway renders the child whole, which costs a windowed child (a scroll view that
	// paints only its window) the entire document on every frame.
	const needsIntrinsicHeights = height === undefined || node.align !== "stretch";
	const intrinsicHeights = entries.map((entry, index) =>
		needsIntrinsicHeights ? measureHeight(context, entry.component, Math.max(1, widths[index]!)) : 0,
	);
	const allocatedHeight =
		height === undefined
			? intrinsicHeights.reduce((max, childHeight) => Math.max(max, childHeight), 0)
			: Math.max(0, height);
	const rect = { x, y, width: safeWidth, height: allocatedHeight };
	const box: LayoutBox = {
		component,
		rect,
		clip: intersect(clip, rect),
		children: [],
		layer: 0,
	};
	let childX = x;
	for (let index = 0; index < entries.length; index++) {
		const naturalChildHeight = intrinsicHeights[index]!;
		const childHeight = node.align === "stretch" ? allocatedHeight : Math.min(allocatedHeight, naturalChildHeight);
		let childY = y;
		if (node.align === "center") childY += Math.floor((allocatedHeight - childHeight) / 2);
		else if (node.align === "end") childY += allocatedHeight - childHeight;
		const childWidth = widths[index]!;
		if (childWidth === 0) {
			box.children.push({
				component: entries[index]!.component,
				rect: { x: childX, y: childY, width: 0, height: childHeight },
				clip: { x: childX, y: childY, width: 0, height: 0 },
				children: [],
				parent: box,
				layer: 0,
			});
		} else {
			box.children.push(
				withParent(
					layoutComponent(context, entries[index]!.component, childX, childY, childWidth, childHeight, box.clip),
					box,
				),
			);
		}
		childX += childWidth + node.gap;
	}
	return box;
}

function replaceScrollbarCell(
	line: string,
	column: number,
	totalWidth: number,
	replacement: string,
	preserveTargetBackground: boolean,
): string {
	if (isImageLine(line)) return line;

	const graphemeRange = getGraphemeCellRange(line, column);
	const start = graphemeRange?.start ?? column;
	const end = graphemeRange?.end ?? column + 1;
	const before = sliceByColumn(line, 0, start, true);
	const target = sliceByColumn(line, start, end - start, true);
	const after = sliceByColumn(line, end, Math.max(0, totalWidth - end), true);

	let targetPrefix = "";
	let targetIndex = 0;
	while (targetIndex < target.length) {
		const ansi = extractAnsiCode(target, targetIndex);
		if (!ansi) break;
		targetPrefix += ansi.code;
		targetIndex += ansi.length;
	}
	const beforePadding = " ".repeat(Math.max(0, start - visibleWidth(before)));
	const cellPaddingBefore = " ".repeat(Math.max(0, column - start));
	const cellPaddingAfter = " ".repeat(Math.max(0, end - column - 1));
	const targetStyle = `\x1b[0m\x1b]8;;\x07${preserveTargetBackground ? getActiveBackgroundAnsi(targetPrefix) : ""}`;
	return `${before}${beforePadding}${targetStyle}${cellPaddingBefore}${replacement}${cellPaddingAfter}${after}`;
}

export function getScrollbarGeometry(box: LayoutBox, includeHiddenAuto = false): ScrollbarGeometry | undefined {
	if (!box.scrollView || box.rect.width <= 0 || box.rect.height <= 0) return undefined;

	const contentHeight = box.lineProvider?.lineCount() ?? box.children[0]?.rect.height ?? 0;
	const trackHeight = box.rect.height;
	const canRevealHiddenAuto = includeHiddenAuto && box.scrollView.scrollbar === "auto" && contentHeight > trackHeight;
	if (!box.scrollView.isScrollbarVisible && !canRevealHiddenAuto) return undefined;

	const minThumbHeight = Math.min(2, trackHeight);
	const thumbHeight = Math.max(
		minThumbHeight,
		Math.min(trackHeight, Math.round((trackHeight * trackHeight) / contentHeight)),
	);
	const maxScrollTop = Math.max(0, contentHeight - trackHeight);
	const maxThumbTop = trackHeight - thumbHeight;
	const thumbOffset = maxScrollTop === 0 ? 0 : Math.round((box.scrollView.scrollTop / maxScrollTop) * maxThumbTop);
	const column = box.rect.x + box.rect.width - 1;
	if (column < box.clip.x || column >= box.clip.x + box.clip.width) return undefined;

	return {
		column,
		trackTop: box.rect.y,
		trackHeight,
		thumbTop: box.rect.y + thumbOffset,
		thumbHeight,
		maxScrollTop,
	};
}

function paintScrollbar(box: LayoutBox, screen: string[], totalWidth: number): void {
	const geometry = getScrollbarGeometry(box);
	if (!geometry || !box.scrollView) return;

	for (let offset = 0; offset < geometry.trackHeight; offset++) {
		const row = geometry.trackTop + offset;
		if (row < box.clip.y || row >= box.clip.y + box.clip.height || row < 0 || row >= screen.length) continue;
		const isThumb = row >= geometry.thumbTop && row < geometry.thumbTop + geometry.thumbHeight;
		const replacement = isThumb
			? box.scrollView.scrollbarThumbStyle(box.scrollView.isScrollbarActive ? "█" : "┃")
			: box.scrollView.scrollbarTrackStyle("│");
		screen[row] = replaceScrollbarCell(
			screen[row] ?? "",
			geometry.column,
			totalWidth,
			replacement,
			box.scrollView.scrollbar !== "always",
		);
	}
}

function paintBox(box: LayoutBox, screen: string[], totalWidth: number): void {
	if (box.lines) {
		const offset = box.lineOffset ?? 0;
		const firstRow = Math.max(box.rect.y, box.clip.y, 0);
		const lastRow = Math.min(box.rect.y + box.rect.height, box.clip.y + box.clip.height, screen.length);
		for (let row = firstRow; row < lastRow; row++) {
			const sourceLine = box.lines[offset + row - box.rect.y];
			if (sourceLine === undefined) continue;
			let line = sourceLine.replace(OSC133_ZONE_PREFIX, "");
			const imageMetadata = getKittyImageMetadata(line);
			if (imageMetadata) {
				const clipBottom = Math.min(screen.length, box.clip.y + box.clip.height);
				const visibleRows = Math.min(imageMetadata.rows, clipBottom - row);
				if (visibleRows < imageMetadata.rows) line = cropKittyImageLine(line, 0, visibleRows);
			}
			// Fast path: a full-width box painting onto an untouched row can use the
			// source line reference directly. Compositing here would rebuild the row
			// string through ANSI/grapheme segmentation every frame; padding is
			// unnecessary because rows are written with erase-line and the final
			// width clamp still truncates over-wide lines.
			if (box.rect.x === 0 && box.rect.width >= totalWidth && (isImageLine(line) || !screen[row])) {
				screen[row] = line;
			} else {
				screen[row] = compositeTuiLine(screen[row] ?? "", line, box.rect.x, box.rect.width, totalWidth);
			}
		}
	}
	for (const child of box.children) paintBox(child, screen, totalWidth);

	if (box.scrollView && box.lineProvider && box.scrollView.scrollTop > 0 && box.rect.height > 0) {
		// Find the nearest image line above the viewport. Placeholder rows below an
		// image line may contain padding, borders, or side-by-side text, so the search
		// is bounded by the tallest registered image instead of by row content.
		const scrollTop = box.scrollView.scrollTop;
		const minRow = Math.max(0, scrollTop - getMaxKittyImageRows());
		const imageLines = box.lineProvider.getLines(minRow, scrollTop - minRow);
		for (let imageRow = scrollTop - 1; imageRow >= minRow; imageRow--) {
			const imageLine = imageLines[imageRow - minRow] ?? "";
			if (!isImageLine(imageLine)) continue;
			const metadata = getKittyImageMetadata(imageLine);
			if (!metadata) continue;
			const hiddenRows = scrollTop - imageRow;
			if (hiddenRows < metadata.rows) {
				const visibleRows = Math.min(box.rect.height, metadata.rows - hiddenRows);
				const cropped = cropKittyImageLine(imageLine, hiddenRows, visibleRows);
				if (box.rect.x === 0 && box.rect.width >= totalWidth) screen[box.rect.y] = cropped;
			}
			break;
		}
	}

	paintScrollbar(box, screen, totalWidth);
}

/**
 * Lay out and paint one frame.
 *
 * `reusableOutput` is an earlier frame's `renderCache`; its output is used instead of calling
 * `render()`. Pass it only when no component changed since that frame, e.g. when only a scroll
 * position moved: the frame then costs O(viewport) instead of re-rendering the whole scrollable
 * document. Each frame keeps only the output it used, so reuse never accumulates across frames.
 */
export function renderLayoutFrame(
	root: Component,
	width: number,
	height: number,
	requestRender: () => void,
	reusableOutput?: LayoutRenderCache,
): LayoutFrame {
	const safeWidth = Math.max(1, Math.floor(width));
	const safeHeight = Math.max(1, Math.floor(height));
	const renderCache: LayoutRenderCache = new Map();
	const context: LayoutContext = {
		viewport: { width: safeWidth, height: safeHeight },
		renderCache,
		reusableOutput,
		requestRender,
		primaryScrollView: undefined,
	};
	const rootBox = layoutComponent(context, root, 0, 0, safeWidth, safeHeight, {
		x: 0,
		y: 0,
		width: safeWidth,
		height: safeHeight,
	});
	const lines = Array.from({ length: safeHeight }, () => "");
	paintBox(rootBox, lines, safeWidth);
	return {
		root: rootBox,
		width: safeWidth,
		height: safeHeight,
		lines,
		...(context.primaryScrollView === undefined ? {} : { primaryScrollView: context.primaryScrollView }),
		renderCache,
	};
}

function containsPoint(rect: LayoutRect, x: number, y: number): boolean {
	return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

/** Return the visual hit path from the deepest component to the layout root. */
export function getLayoutBoxesAt(frame: LayoutFrame, x: number, y: number): LayoutBox[] {
	const result: Array<{ box: LayoutBox; depth: number }> = [];
	const visit = (box: LayoutBox, depth: number): void => {
		if (!containsPoint(box.clip, x, y)) return;
		result.push({ box, depth });
		for (const child of box.children) visit(child, depth + 1);
	};
	visit(frame.root, 0);
	result.sort((a, b) => b.box.layer - a.box.layer || b.depth - a.depth);
	return result.map(({ box }) => box);
}

export function getScrollViewBox(frame: LayoutFrame, scrollView: ScrollView): LayoutBox | undefined {
	const visit = (box: LayoutBox): LayoutBox | undefined => {
		if (box.scrollView === scrollView) return box;
		for (const child of box.children) {
			const match = visit(child);
			if (match) return match;
		}
		return undefined;
	};
	return visit(frame.root);
}

export function getScrollViewsAt(frame: LayoutFrame, x: number, y: number): ScrollView[] {
	const result: Array<{ scrollView: ScrollView; depth: number }> = [];
	const visit = (box: LayoutBox, depth: number): void => {
		if (!containsPoint(box.clip, x, y)) return;
		if (box.scrollView && containsPoint(box.rect, x, y)) result.push({ scrollView: box.scrollView, depth });
		for (const child of box.children) visit(child, depth + 1);
	};
	visit(frame.root, 0);
	result.sort((a, b) => b.depth - a.depth);
	return result.map((entry) => entry.scrollView);
}
