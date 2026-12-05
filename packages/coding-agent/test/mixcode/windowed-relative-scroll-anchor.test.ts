import { ScrollView, VStack } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
// The layout engine is internal to pi-tui; drive the container through the real
// scroll child path the fullscreen transcript uses.
import { renderLayoutFrame } from "../../../tui/src/layout.ts";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "../../../tui/src/tui.ts";
import { WindowedTranscript } from "../../src/modes/interactive/components/mixcode/windowed-chat/windowed-transcript.ts";

/** Message stand-in: a fixed number of rows, each naming its own content row. */
class Block implements Component {
	renders = 0;
	private readonly id: string;
	private readonly rowCount: number;

	constructor(id: string, rowCount: number) {
		this.id = id;
		this.rowCount = rowCount;
	}

	render(_width: number): string[] {
		this.renders += 1;
		return Array.from({ length: this.rowCount }, (_, index) => `${this.id}-${index}`);
	}

	invalidate(): void {}

	handleMouse(_event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return undefined;
	}
}

/** Rows every test block renders; the content-row decoder below reads the same value. */
const BLOCK_ROWS = 30;

function makeBlocks(count: number, rows: number = BLOCK_ROWS): Block[] {
	return Array.from({ length: count }, (_, index) => new Block(`b${String(index).padStart(2, "0")}`, rows));
}

function viewport(blocks: readonly Block[], height: number, estimate = 4) {
	const transcript = new WindowedTranscript({
		blocks: () => blocks,
		estimatedBlockHeight: estimate,
	});
	const scrollView = new ScrollView(transcript, { follow: "end", primary: true });
	const root = new VStack([
		{ component: scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
		{ component: new Block("dock", 1), basis: "auto", grow: 0, shrink: 0 },
	]);
	const frame = () => renderLayoutFrame(root, 24, height, () => {});
	return {
		transcript,
		scrollView,
		frame,
		render: () => frame().lines.map((line) => line.trimEnd()),
	};
}

/** Global content row of the viewport's first line, decoded from the block line ids. */
function topContentRow(lines: readonly string[]): number {
	const match = lines[0]?.match(/^b(\d+)-(\d+)$/);
	if (!match) throw new Error(`unexpected top line: ${lines[0]}`);
	return Number(match[1]) * BLOCK_ROWS + Number(match[2]);
}

describe("windowed relative scroll anchoring", () => {
	it("moves exactly the requested rows while measuring estimated blocks (vim ctrl+u paging)", () => {
		// Far more content than one window, so paging up keeps walking into blocks that were
		// never measured and still carry the 4-row estimate.
		const blocks = makeBlocks(40, 30);
		const { render, scrollView } = viewport(blocks, 12);

		render();
		render();
		let previous = topContentRow(render());

		for (let press = 1; press <= 10; press += 1) {
			scrollView.scrollBy(-10);
			const current = topContentRow(render());
			expect(current, `press ${press} moved ${previous - current} rows`).toBe(previous - 10);
			previous = current;
		}
	});

	it("keeps the relative move exact after the height table resets", () => {
		// A surface swap (tab switch, Home) drops the measured heights; the transcript the
		// reader returns to estimates every never-measured block again.
		const blocks = makeBlocks(40, 30);
		const { transcript, render, scrollView } = viewport(blocks, 12);

		render();
		render();
		transcript.invalidate();
		render();
		let previous = topContentRow(render());

		for (let press = 1; press <= 10; press += 1) {
			scrollView.scrollBy(-10);
			const current = topContentRow(render());
			expect(current, `press ${press} moved ${previous - current} rows`).toBe(previous - 10);
			previous = current;
		}
	});

	it("still reaches the real top instead of the estimated one", () => {
		const blocks = makeBlocks(40, 30);
		const { render, scrollView } = viewport(blocks, 12);

		render();
		render();

		// 40 blocks x 30 rows: the real top is ~1190 rows above the end, far above the
		// estimate-based range (4 rows per unmeasured block). Paging must keep moving
		// exactly 10 rows per press until the real top, not pin at the estimated one.
		let previous = topContentRow(render());
		let presses = 0;
		while (previous > 0 && presses < 200) {
			scrollView.scrollBy(-10);
			const current = topContentRow(render());
			expect(current, `press ${presses + 1} moved ${previous - current} rows`).toBe(Math.max(0, previous - 10));
			previous = current;
			presses += 1;
		}
		expect(previous).toBe(0);
		expect(presses).toBeGreaterThanOrEqual(100);
	});

	it("clears the relative delta on an absolute jump", () => {
		const blocks = makeBlocks(40, 30);
		const { scrollView, render } = viewport(blocks, 12);

		render();
		render();

		// An absolute jump resolves in the table's own coordinates and must not carry a
		// pending relative delta into the next frame; the relative move after it is exact.
		scrollView.scrollBy(-10);
		scrollView.scrollTo(300);
		const jumped = topContentRow(render());
		scrollView.scrollBy(-10);
		expect(topContentRow(render())).toBe(jumped - 10);
	});

	it("keeps a standstill press at an end from moving the next press", () => {
		const blocks = makeBlocks(40, 30);
		const { render, scrollView } = viewport(blocks, 12);

		render();
		render();

		// Walk to the top, then press up twice more: nothing is left above, and the stale
		// no-op requests must not add up into the next real move.
		for (let press = 0; press < 200; press += 1) scrollView.scrollBy(-10);
		render();
		expect(topContentRow(render())).toBe(0);

		scrollView.scrollBy(-10);
		expect(topContentRow(render())).toBe(0);

		scrollView.scrollBy(10);
		expect(topContentRow(render())).toBe(10);
	});

	it("scrolls down continuously through unmeasured blocks without snapping to the bottom", () => {
		// Tall unmeasured blocks above short tail blocks: downward scrolling must measure
		// ahead of the viewport instead of clamping against the 4-row estimate and snapping
		// to the newest output.
		const rowCounts = [...Array.from({ length: 38 }, () => 30), 2, 2];
		const blocks = rowCounts.map((rows, index) => new Block(`b${String(index).padStart(2, "0")}`, rows));
		const offsets: number[] = [];
		let totalRealRows = 0;
		for (const rows of rowCounts) {
			offsets.push(totalRealRows);
			totalRealRows += rows;
		}
		const decodeRow = (lines: readonly string[]): number => {
			const match = lines[0]?.match(/^b(\d+)-(\d+)$/);
			if (!match) throw new Error(`unexpected top line: ${lines[0]}`);
			return offsets[Number(match[1])]! + Number(match[2]);
		};

		const { render, scrollView } = viewport(blocks, 12);
		render();
		scrollView.scrollToStart();
		let previous = decodeRow(render());
		expect(previous).toBe(0);

		const viewportHeight = scrollView.viewportHeight;
		const maxRealTop = totalRealRows - viewportHeight;
		let presses = 0;
		while (previous < maxRealTop && presses < 200) {
			scrollView.scrollBy(10);
			const lines = render();
			const current = decodeRow(lines);
			const expected = Math.min(maxRealTop, previous + 10);
			expect(current, `press ${presses + 1} jumped from ${previous} to ${current}`).toBe(expected);
			previous = current;
			presses += 1;
		}
		expect(previous).toBe(maxRealTop);
	});

	it("keeps batched upward scrolls exact when crossing the estimated top boundary", () => {
		// Tall unmeasured blocks at the top (real 60 rows each, estimated 4 rows each):
		// once estimated scrollTop drops below 25, real content still has 80+ rows above.
		// Four batched scrollBy(-10) presses before render must move 40 real rows instead
		// of clearing pendingRelativeDelta on the clamped call and jumping to row 0.
		const rowCounts = [60, 60, 60, ...Array.from({ length: 30 }, () => 30)];
		const blocks = rowCounts.map((rows, index) => new Block(`b${String(index).padStart(2, "0")}`, rows));
		const offsets: number[] = [];
		let totalRealRows = 0;
		for (const rows of rowCounts) {
			offsets.push(totalRealRows);
			totalRealRows += rows;
		}
		const decodeRow = (lines: readonly string[]): number => {
			const match = lines[0]?.match(/^b(\d+)-(\d+)$/);
			if (!match) throw new Error(`unexpected top line: ${lines[0]}`);
			return offsets[Number(match[1])]! + Number(match[2]);
		};

		const { render, scrollView } = viewport(blocks, 41);
		render();
		let previous = decodeRow(render());
		while (scrollView.scrollTop > 25) {
			scrollView.scrollBy(-10);
			previous = decodeRow(render());
		}
		expect(previous).toBeGreaterThanOrEqual(60);

		scrollView.scrollBy(-10);
		scrollView.scrollBy(-10);
		scrollView.scrollBy(-10);
		scrollView.scrollBy(-10);
		expect(decodeRow(render())).toBe(previous - 40);
	});

	it("measures unmeasured blocks skipped by a large downward batch instead of counting estimates", () => {
		// Unmeasured 0-row and tall blocks between the anchor and the new window start must
		// be measured before placing the moved view, so batched ctrl+d moves exact real rows.
		const rowCounts = [15, 25, 3, 2, 0, 7, 12, 3, 8, 0, 0, 20, 32, 0, 17, 30, 30];
		const blocks = rowCounts.map((rows, index) => new Block(`b${String(index).padStart(2, "0")}`, rows));
		const realLines: string[] = [];
		for (let index = 0; index < rowCounts.length; index += 1) {
			for (let row = 0; row < rowCounts[index]!; row += 1) {
				realLines.push(`b${String(index).padStart(2, "0")}-${row}`);
			}
		}

		const { render, scrollView } = viewport(blocks, 17);
		render();
		scrollView.scrollToStart();
		render();
		for (let press = 0; press < 3; press += 1) {
			scrollView.scrollBy(3);
			render();
		}
		expect(realLines.indexOf(render()[0]!)).toBe(9);

		for (let press = 0; press < 6; press += 1) scrollView.scrollBy(10);
		const lines = render();
		expect(lines.slice(0, scrollView.viewportHeight)).toEqual(realLines.slice(69, 69 + scrollView.viewportHeight));
	});

	it("keeps exact tail rows and anchor rows across measurement resets and same-frame scrolls", () => {
		// Resetting at the content end must paint the full tail with no blank rows even when
		// unmeasured blocks near the end expand the virtual total during collection.
		const rowCounts = [0, 113, 17, 12, 26, 1, 20, 2, 2, 3, 3, 1, 1, 27, 0];
		const blocks = rowCounts.map((rows, index) => new Block(`b${String(index).padStart(2, "0")}`, rows));
		const realLines: string[] = [];
		for (let index = 0; index < rowCounts.length; index += 1) {
			for (let row = 0; row < rowCounts[index]!; row += 1) {
				realLines.push(`b${String(index).padStart(2, "0")}-${row}`);
			}
		}

		const { transcript, render, scrollView } = viewport(blocks, 57);
		render();
		const vh = scrollView.viewportHeight;
		const maxRealTop = realLines.length - vh;

		transcript.resetMeasurements();
		expect(render().slice(0, vh)).toEqual(realLines.slice(maxRealTop, maxRealTop + vh));

		// Resetting while anchored below consecutive short/empty blocks must still hold the
		// exact row and apply a relative scroll queued on the same frame.
		scrollView.scrollToStart();
		render();
		scrollView.scrollBy(10);
		render();
		transcript.resetMeasurements();
		scrollView.scrollBy(10);
		expect(render().slice(0, vh)).toEqual(realLines.slice(20, 20 + vh));
	});

	it("keeps batched downward scrolls exact when crossing the estimated bottom boundary", () => {
		const rowCounts = [...Array.from({ length: 38 }, () => 30), 2, 2];
		const blocks = rowCounts.map((rows, index) => new Block(`b${String(index).padStart(2, "0")}`, rows));
		const offsets: number[] = [];
		let totalRealRows = 0;
		for (const rows of rowCounts) {
			offsets.push(totalRealRows);
			totalRealRows += rows;
		}
		const decodeRow = (lines: readonly string[]): number => {
			const match = lines[0]?.match(/^b(\d+)-(\d+)$/);
			if (!match) throw new Error(`unexpected top line: ${lines[0]}`);
			return offsets[Number(match[1])]! + Number(match[2]);
		};

		const { transcript, render, scrollView } = viewport(blocks, 12);
		render();
		scrollView.scrollToStart();
		render();
		transcript.resetMeasurements();
		render();

		// Scroll down until near the estimated bottom while unmeasured tall blocks remain below.
		let previous = decodeRow(render());
		const maxRealTop = totalRealRows - scrollView.viewportHeight;
		while (previous < 150) {
			scrollView.scrollBy(10);
			previous = decodeRow(render());
		}
		expect(maxRealTop - previous).toBeGreaterThan(500);

		// Fire multiple downward scrolls in one tick (exceeding the estimated remaining rows).
		scrollView.scrollBy(10);
		scrollView.scrollBy(10);
		scrollView.scrollBy(10);
		const current = decodeRow(render());
		expect(current).toBe(previous + 30);
	});

	it("keeps every frame continuous across mixed short, tall, and zero-height unmeasured blocks", () => {
		// Realistic mix: empty containers (0 rows), short tool calls / spacers (1-2 rows),
		// and tall replies (25-30 rows).
		const rowCounts = [
			0, 0, 30, 30, 30, 30, 30, 30, 30, 30, 1, 0, 2, 1, 0, 1, 2, 1, 1, 0, 2, 1, 2, 1, 1, 2, 1, 0, 2, 1, 1, 2, 1, 30,
			0, 1, 2, 30, 30, 30,
		];
		const blocks = rowCounts.map((rows, index) => new Block(`b${String(index).padStart(2, "0")}`, rows));
		const realLines: string[] = [];
		for (let index = 0; index < rowCounts.length; index += 1) {
			for (let row = 0; row < rowCounts[index]!; row += 1) {
				realLines.push(`b${String(index).padStart(2, "0")}-${row}`);
			}
		}

		const { render, scrollView } = viewport(blocks, 12);
		render();
		const viewportHeight = scrollView.viewportHeight;
		const maxRealTop = realLines.length - viewportHeight;

		// Jump to top, then walk down 3 rows at a time through the entire transcript.
		scrollView.scrollToStart();
		let expected = 0;
		expect(render().slice(0, viewportHeight)).toEqual(realLines.slice(0, viewportHeight));

		for (let step = 1; expected < maxRealTop; step += 1) {
			scrollView.scrollBy(3);
			expected = Math.min(maxRealTop, expected + 3);
			const painted = render().slice(0, viewportHeight);
			expect(painted, `down step ${step} expected row ${expected}`).toEqual(
				realLines.slice(expected, expected + viewportHeight),
			);
		}

		// Reset measurements at the bottom, then walk all the way back up 3 rows at a time.
		const { transcript, render: renderUp, scrollView: scrollUp } = viewport(blocks, 12);
		renderUp();
		transcript.resetMeasurements();
		renderUp();
		expected = maxRealTop;
		for (let step = 1; expected > 0; step += 1) {
			scrollUp.scrollBy(-3);
			expected = Math.max(0, expected - 3);
			const painted = renderUp().slice(0, viewportHeight);
			expect(painted, `up step ${step} expected row ${expected}`).toEqual(
				realLines.slice(expected, expected + viewportHeight),
			);
		}
	});
});
