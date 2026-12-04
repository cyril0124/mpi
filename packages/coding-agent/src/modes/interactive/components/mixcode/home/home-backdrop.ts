/**
 * Ambient Home launcher animation: a diagonal specular shimmer across the 3-row
 * `MIXCODE` hero logo plus sparse, slow-breathing stars painted strictly inside
 * blank margin spans outside the centered card, top badge bar, and hint row.
 */
import type { IconMode } from "../../../../../core/mixcode/mixcode-settings.ts";
import { theme } from "../../../theme/theme.ts";

/** Minimum terminal size that enables the ambient starfield backdrop. */
export const HOME_BACKDROP_MIN_WIDTH = 70;
export const HOME_BACKDROP_MIN_HEIGHT = 18;

/** Redraw cadence while the Home launcher animation runs (~10 FPS). */
export const HOME_BACKDROP_REDRAW_INTERVAL_MS = 100;

/** Full logo shimmer cycle (sweep plus calm rest beat). */
export const HOME_LOGO_SHIMMER_PERIOD_MS = 4200;
/** Duration of one diagonal left-to-right glint pass across the hero logo. */
export const HOME_LOGO_SHIMMER_SWEEP_MS = 1800;

/** Horizontal breathing gutter kept clear around the centered card column. */
export const HOME_BACKDROP_CARD_GUTTER = 3;

const SHIMMER_DIAGONAL_SLOPE = 2.2;
const SHIMMER_PEAK_RADIUS = 1.6;
const SHIMMER_SHOULDER_RADIUS = 3.8;
const STAR_CELL_AREA = 95;
const MIN_STARS = 14;
const MAX_STARS = 32;

export interface HomeStar {
	readonly x: number;
	readonly y: number;
	readonly phase: number;
	readonly periodMs: number;
	readonly bright: boolean;
}

let cachedStarfield: { key: string; stars: readonly HomeStar[] } | undefined;

/**
 * Paint one row of the 3-row `MIXCODE` hero logo. When animated, a smooth
 * diagonal highlight glides across the block letters every cycle and then rests
 * in a calm accent tone.
 */
export function paintHeroLogoLine(line: string, rowIndex: number, now: number | undefined, animated: boolean): string {
	if (!animated || now === undefined) {
		return theme.fg("accent", theme.bold(line));
	}
	const elapsed = ((now % HOME_LOGO_SHIMMER_PERIOD_MS) + HOME_LOGO_SHIMMER_PERIOD_MS) % HOME_LOGO_SHIMMER_PERIOD_MS;
	if (elapsed >= HOME_LOGO_SHIMMER_SWEEP_MS) {
		return theme.fg("accent", line);
	}
	const chars = Array.from(line);
	const total = chars.length;
	if (total === 0) return "";
	const progress = elapsed / HOME_LOGO_SHIMMER_SWEEP_MS;
	// Smoothstep easing gives a soft acceleration and deceleration across the letters.
	const eased = progress * progress * (3 - 2 * progress);
	const sweepMin = -SHIMMER_SHOULDER_RADIUS - SHIMMER_DIAGONAL_SLOPE * 2;
	const sweepMax = total + SHIMMER_SHOULDER_RADIUS;
	const waveCenter = sweepMin + eased * (sweepMax - sweepMin);

	let out = "";
	for (let col = 0; col < total; col++) {
		const ch = chars[col]!;
		if (ch === " ") {
			out += " ";
			continue;
		}
		const distance = Math.abs(col - rowIndex * SHIMMER_DIAGONAL_SLOPE - waveCenter);
		if (distance <= SHIMMER_PEAK_RADIUS) {
			out += theme.bold(theme.fg("text", ch));
		} else if (distance <= SHIMMER_SHOULDER_RADIUS) {
			out += theme.bold(theme.fg("accent", ch));
		} else {
			out += theme.fg("accent", ch);
		}
	}
	return out;
}

/**
 * Deterministic star positions for `(width, height)`, cached across frames so
 * rendering does zero random allocation and stars stay anchored during motion.
 */
export function buildHomeStarfield(width: number, height: number): readonly HomeStar[] {
	if (width < HOME_BACKDROP_MIN_WIDTH || height < HOME_BACKDROP_MIN_HEIGHT) return [];
	const key = `${width}x${height}`;
	if (cachedStarfield?.key === key) return cachedStarfield.stars;

	const count = Math.max(MIN_STARS, Math.min(MAX_STARS, Math.floor((width * height) / STAR_CELL_AREA)));
	let seed = ((width * 73856093) ^ (height * 19349663) ^ 0x5f3759df) >>> 0;
	const nextRandom = (): number => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 0x100000000;
	};

	const stars: HomeStar[] = [];
	const occupied = new Set<string>();
	const maxAttempts = count * 10;
	for (let attempt = 0; attempt < maxAttempts && stars.length < count; attempt++) {
		const x = 1 + Math.floor(nextRandom() * Math.max(1, width - 2));
		const y = 1 + Math.floor(nextRandom() * Math.max(1, height - 2));
		// Keep a 1-cell buffer around every star so they never clump into noisy pairs.
		let crowded = false;
		for (let dy = -1; dy <= 1 && !crowded; dy++) {
			for (let dx = -1; dx <= 1; dx++) {
				if (occupied.has(`${x + dx}:${y + dy}`)) {
					crowded = true;
					break;
				}
			}
		}
		if (crowded) continue;
		occupied.add(`${x}:${y}`);
		const phase = nextRandom() * Math.PI * 2;
		const periodMs = 2600 + Math.floor(nextRandom() * 3400);
		const bright = nextRandom() < 0.35;
		stars.push({ x, y, phase, periodMs, bright });
	}
	stars.sort((a, b) => a.y - b.y || a.x - b.x);
	cachedStarfield = { key, stars };
	return stars;
}

/**
 * Render a pure blank horizontal span `[startCol, startCol + spanWidth)` on `row`
 * with any breathing stars that land inside it. Never touches foreground text or
 * ANSI/cursor markers because callers only pass guaranteed-blank margin spans.
 */
export function paintStarSpan(
	row: number,
	startCol: number,
	spanWidth: number,
	stars: readonly HomeStar[],
	now: number | undefined,
	iconMode: IconMode | undefined,
): string {
	if (spanWidth <= 0) return "";
	if (stars.length === 0 || now === undefined) return " ".repeat(spanWidth);
	const endCol = startCol + spanWidth;
	const ascii = iconMode === "ascii";
	let out = "";
	let cursor = startCol;

	for (const star of stars) {
		if (star.y < row) continue;
		if (star.y > row) break;
		if (star.x < startCol || star.x >= endCol) continue;
		const painted = paintStarCell(star, now, ascii);
		if (!painted) continue;
		if (star.x > cursor) out += " ".repeat(star.x - cursor);
		out += painted;
		cursor = star.x + 1;
	}
	if (cursor < endCol) out += " ".repeat(endCol - cursor);
	return out;
}

function paintStarCell(star: HomeStar, now: number, ascii: boolean): string | undefined {
	const intensity = 0.5 + 0.5 * Math.cos((now / star.periodMs) * Math.PI * 2 + star.phase);
	if (intensity < 0.32) return undefined;
	if (intensity < 0.68) {
		return theme.fg("dim", ascii ? "." : "·");
	}
	if (intensity < 0.9 || !star.bright) {
		return theme.fg("borderMuted", "+");
	}
	return theme.fg("accent", ascii ? "*" : "✦");
}

/**
 * Repaint at `HOME_BACKDROP_REDRAW_INTERVAL_MS` while the Home launcher animation
 * is visible and active; stops immediately on teardown or when `isActive()` is false.
 */
export function bindHomeBackdropRedraw(requestRender: () => void, isActive: () => boolean): () => void {
	const timer = setInterval(() => {
		if (isActive()) requestRender();
	}, HOME_BACKDROP_REDRAW_INTERVAL_MS);
	timer.unref();
	return () => clearInterval(timer);
}
