import { type LayoutFrame, renderLayoutFrame } from "../layout.ts";
import { isImageLine } from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import { sliceByColumn, visibleWidth } from "../utils.ts";

const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const FALLBACK_VIEWPORT_ROWS = 24;

export interface AltScreenSurfaceSource {
	readonly root: Component;
	readonly terminalColumns: number;
	readonly terminalRows: number;
	readonly altScreenActive: boolean;
	getCurrentLayout(): LayoutFrame | undefined;
	renderNow(): void;
	requestRender(): void;
	resolveFakeCursors(lines: readonly string[]): string[];
	applyLineResets(lines: string[]): string[];
}

/**
 * Render the active fullscreen viewport without composited overlays for off-band inspection.
 * Flushes and reads the live layout frame when `width` matches the active terminal so scroll
 * and panel caches stay aligned; custom widths lay out one frame and schedule a live resync.
 */
export function renderAltScreenSurface(source: AltScreenSurfaceSource, width: number): string[] {
	const viewportWidth = Math.max(1, Math.floor(width));
	const viewportHeight = source.terminalRows > 0 ? Math.floor(source.terminalRows) : FALLBACK_VIEWPORT_ROWS;
	const liveColumns = source.terminalColumns > 0 ? Math.floor(source.terminalColumns) : 0;
	const matchesLiveTerminal = source.altScreenActive && viewportWidth === liveColumns;

	let rawLines: readonly string[] | undefined;
	if (matchesLiveTerminal) {
		source.renderNow();
		rawLines = source.getCurrentLayout()?.lines;
	}

	if (!rawLines) {
		// Off-band snapshot: ignore layout-time invalidation callbacks.
		rawLines = renderLayoutFrame(source.root, viewportWidth, viewportHeight, () => {}).lines;
		if (source.altScreenActive) {
			// Custom-width layout mutates shared child render caches; resync the live terminal frame.
			source.requestRender();
		}
	}

	const strippedLines = rawLines.map((line) => line.replace(OSC133_ZONE_PREFIX, ""));
	const resolvedLines = source.resolveFakeCursors(strippedLines);
	const resetLines = source.applyLineResets(resolvedLines);

	return resetLines.map((line) => {
		if (isImageLine(line) || visibleWidth(line) <= viewportWidth) return line;
		return sliceByColumn(line, 0, viewportWidth, true);
	});
}
