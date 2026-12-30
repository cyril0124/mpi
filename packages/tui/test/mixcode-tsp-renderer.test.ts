import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { CombinedAutocompleteProvider } from "../src/autocomplete.ts";
import { Editor, type EditorTheme } from "../src/components/editor.ts";
import {
	encodeTspBlob,
	hashTspBlob,
	normalizeTspCapabilities,
	TspDocumentDiffer,
	type TspFrameOp,
	type TspNode,
	type TspRegionDocument,
	TspTerminalAdapter,
	TuiTspRenderer,
} from "../src/mixcode/tsp/index.ts";
import type { ProgramStatus } from "../src/program-status.ts";
import type { Terminal } from "../src/terminal.ts";

class MockTerminal implements Terminal {
	written: string[] = [];
	onInput?: (data: string) => void;
	onResize?: () => void;
	columns = 100;
	rows = 30;
	kittyProtocolActive = true;
	orderLog: string[] = [];

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.onInput = onInput;
		this.onResize = onResize;
	}
	stop(): void {
		this.orderLog.push("stop");
	}
	async drainInput(): Promise<void> {
		this.orderLog.push("drain");
	}
	write(data: string): void {
		this.written.push(data);
		if (data.startsWith("\x1b_tsp;x;")) this.orderLog.push("close-x");
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(_status: ProgramStatus): void {}
}

function parseFrames(
	written: readonly string[],
): Array<{ verb: string; body: Record<string, unknown>; rawLen: number }> {
	const out: Array<{ verb: string; body: Record<string, unknown>; rawLen: number }> = [];
	for (const chunk of written) {
		const parts = chunk.split("\x1b\\").filter(Boolean);
		for (const part of parts) {
			if (!part.startsWith("\x1b_tsp;")) continue;
			const rest = part.slice(6);
			const semi = rest.indexOf(";");
			const verb = rest.slice(0, semi);
			const body = JSON.parse(rest.slice(semi + 1)) as Record<string, unknown>;
			out.push({ verb, body, rawLen: part.length + 2 });
		}
	}
	return out;
}

function startBlobRenderer(t: TestContext, blobQueryFallbackMs: number) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const previousDir = process.env.TERN_BLOB_DIR;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tsp-blobs-"));
	process.env.TERN_BLOB_DIR = dir;
	t.after(() => {
		if (previousDir === undefined) delete process.env.TERN_BLOB_DIR;
		else process.env.TERN_BLOB_DIR = previousDir;
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const inner = new MockTerminal();
	const adapter = new TspTerminalAdapter(inner, {
		capabilities: normalizeTspCapabilities({ r: "hello", v: 1 }),
	});
	const renderer = new TuiTspRenderer(adapter, false, undefined, { blobQueryFallbackMs });
	let blobs: Uint8Array[] = [];
	renderer.setSurfaceProvider({
		buildInlineDocument(ctx) {
			for (const bytes of blobs) ctx.registerBlob(bytes, "image/png");
			return { main: [] };
		},
	});
	renderer.start();
	t.after(() => renderer.stop());
	return {
		renderer,
		render(...bytes: Uint8Array[]) {
			blobs = bytes;
			renderer.renderNow();
		},
		reply(...have: string[]) {
			inner.onInput?.(`\x1b_tsp;r;${JSON.stringify({ r: "blobs", have })}\x1b\\`);
		},
		queries: () => parseFrames(inner.written.filter((w) => w.startsWith("\x1b_tsp;q;"))).map((f) => f.body),
		sent: () => inner.written.filter((w) => w.startsWith("\x1b_tsp;b;")),
	};
}

describe("TuiTspRenderer incremental diff, flow control, and lifecycle", () => {
	it("streams 50 deltas over a 200-message transcript using only O(delta) text append ops", () => {
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, credits: 2, cols: 100 }),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, { surfaceId: "s1" });

		const history: TspNode[] = Array.from({ length: 200 }, (_, i) => ({
			id: `m.${i}`,
			k: "md",
			p: { text: `Message ${i}: ${"lorem ipsum ".repeat(8)}`, chatPart: i % 2 === 0 ? "prompt" : "reply" },
		}));
		let streamText = "Initial";
		const buildDoc = (): TspRegionDocument => ({
			main: [...history, { id: "stream.0", k: "md", p: { text: streamText, chatPart: "reply" } }],
			dock: [{ id: "ed", k: "editor", p: { text: "", composerPart: "composer" } }],
			focusId: "ed",
			settleIds: history.map((n) => n.id),
		});

		renderer.setSurfaceProvider({ buildInlineDocument: buildDoc });
		renderer.start();
		renderer.renderNow();
		// Ack initial frame.
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"s1","s":1}\x1b\\');

		const startWriteCount = inner.written.length;
		for (let i = 0; i < 50; i++) {
			const delta = ` token-${i}`;
			streamText += delta;
			renderer.renderNow();
			const seq = 2 + i;
			inner.onInput?.(`\x1b_tsp;e;{"ev":"ack","sf":"s1","s":${seq}}\x1b\\`);
		}

		const streamFrames = parseFrames(inner.written.slice(startWriteCount)).filter((f) => f.verb === "f");
		assert.equal(streamFrames.length, 50);
		for (let i = 0; i < streamFrames.length; i++) {
			const ops = streamFrames[i]!.body.ops as TspFrameOp[];
			assert.deepEqual(ops, [["text", "stream.0", "append", ` token-${i}`]]);
			assert.ok(streamFrames[i]!.rawLen < 120, `streaming frame too large: ${streamFrames[i]!.rawLen}`);
		}
	});

	it("respects credits=2 backpressure, coalesces queued renders, and flushes on ack", () => {
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, credits: 2 }),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, { surfaceId: "s1" });

		let counter = 0;
		renderer.setSurfaceProvider({
			buildInlineDocument: () => ({
				main: [{ id: "t", k: "text", p: { text: `v${counter}` } }],
			}),
		});
		renderer.start();

		// Frame 1 & 2 fill credits=2.
		counter = 1;
		renderer.renderNow();
		counter = 2;
		renderer.renderNow();
		// Frame 3 & 4 must coalesce while credits are exhausted.
		counter = 3;
		renderer.renderNow();
		counter = 4;
		renderer.renderNow();

		let frames = parseFrames(inner.written).filter((f) => f.verb === "f");
		assert.equal(frames.length, 2);

		// One ack releases one credit and sends the coalesced v4 state in a single frame.
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"s1","s":1}\x1b\\');
		frames = parseFrames(inner.written).filter((f) => f.verb === "f");
		assert.equal(frames.length, 3);
		assert.deepEqual(frames[2]!.body.ops, [["text", "t", "replace", "v4"]]);
	});

	it("supports screen-over-inline, suspend/resume, reveal, and sends x before drainInput on exit", async () => {
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, credits: 2 }),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "inline-1",
			screenSurfaceId: "home-1",
		});

		renderer.setSurfaceProvider({
			buildInlineDocument: () => ({ main: [{ id: "m1", k: "text", p: { text: "chat" } }] }),
			buildScreenDocument: () => ({ main: [{ id: "h1", k: "text", p: { text: "home" } }] }),
		});

		renderer.start();
		renderer.renderNow();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"inline-1","s":1}\x1b\\');

		// Open & close Home screen surface without resending inline document.
		const beforeHomeFrames = parseFrames(inner.written).filter(
			(f) => f.verb === "f" && f.body.sf === "inline-1",
		).length;
		renderer.openScreenSurface("Home");
		renderer.renderNow();
		renderer.closeScreenSurface();
		renderer.renderNow();
		const afterHomeFrames = parseFrames(inner.written).filter(
			(f) => f.verb === "f" && f.body.sf === "inline-1",
		).length;
		assert.equal(afterHomeFrames, beforeHomeFrames, "inline document must not be resent after screen surface closes");

		// Reveal + suspend + resume + force-render must NOT re-add `main` (which causes duplicate-id errors in Tern).
		renderer.revealNode("m1", "start");
		renderer.renderNow();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"inline-1","s":2}\x1b\\');
		renderer.suspendSurface();
		renderer.resumeSurface();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"inline-1","s":3}\x1b\\');
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"inline-1","s":4}\x1b\\');
		const beforeForceRender = parseFrames(inner.written).length;
		renderer.renderNow(true);
		const afterForceFrames = parseFrames(inner.written).slice(beforeForceRender);
		assert.equal(
			afterForceFrames.some((f) => f.verb === "f" && JSON.stringify(f.body.ops).includes('["add","main"')),
			false,
			"requestRender(true)/renderNow(true) while surface is open must not re-add root regions",
		);

		const all = parseFrames(inner.written);
		assert.ok(all.some((f) => f.verb === "o" && f.body.mode === "screen"));
		assert.ok(all.some((f) => f.verb === "x" && f.body.id === "home-1" && f.body.keep === false));
		assert.ok(all.some((f) => f.verb === "f" && JSON.stringify(f.body.ops).includes('"suspend"')));
		assert.ok(all.some((f) => f.verb === "f" && JSON.stringify(f.body.ops).includes('"resume"')));
		assert.ok(all.some((f) => f.verb === "f" && JSON.stringify(f.body.ops).includes('"reveal"')));

		// Exit must send close (x) before drainInput before stop.
		inner.orderLog = [];
		await renderer.stopAndDrain(true);
		assert.deepEqual(inner.orderLog, ["close-x", "drain", "stop"]);
	});

	it("waits for suspend ack in suspendSurfaceAndDrain so ack frames never leak into $EDITOR", async () => {
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, credits: 2 }),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, { surfaceId: "mpi-main" });
		renderer.setSurfaceProvider({
			buildInlineDocument: () => ({ main: [{ id: "m1", k: "text", p: { text: "chat" } }] }),
		});
		renderer.start();
		renderer.renderNow();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-main","s":1}\x1b\\');

		let done = false;
		const p = renderer.suspendSurfaceAndDrain(500, 10).then(() => {
			done = true;
		});

		// Suspend frame (s:2) has been sent, but ack hasn't arrived yet -> must still be waiting.
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(done, false);

		// Deliver Tern's suspend ack -> resolves cleanly after brief quiet window.
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-main","s":2}\x1b\\');
		await p;
		assert.equal(done, true);
		renderer.resumeSurface();
	});

	it("handles cumulative acks without credit leaks and recovers credits + SIGTSTP ownership across suspend/resume", () => {
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, credits: 2 }),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "inline-cum",
			screenSurfaceId: "screen-cum",
		});
		assert.equal(renderer.getInlineSurfaceId(), "inline-cum");
		assert.equal(renderer.getScreenSurfaceId(), "screen-cum");

		let text = "v0";
		renderer.setSurfaceProvider({
			buildInlineDocument: () => ({ main: [{ id: "n1", k: "text", p: { text } }] }),
		});
		renderer.setSuspendSignalHandler(() => {});
		const beforeListeners = process.listeners("SIGTSTP").length;
		renderer.start();
		assert.equal(process.listeners("SIGTSTP").length, beforeListeners + 1);

		// Send 2 frames (s:1, s:2) exhausting credits=2, then queue v3.
		text = "v1";
		renderer.renderNow();
		text = "v2";
		renderer.renderNow();
		text = "v3";
		renderer.renderNow();
		assert.equal(parseFrames(inner.written).filter((f) => f.verb === "f").length, 2);

		// Single cumulative ack for s:2 must release BOTH credits (not just 1).
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"inline-cum","s":2}\x1b\\');
		assert.equal(parseFrames(inner.written).filter((f) => f.verb === "f").length, 3);
		// Second credit is also free, so v4 sends immediately without waiting for another ack.
		text = "v4";
		renderer.renderNow();
		assert.equal(parseFrames(inner.written).filter((f) => f.verb === "f").length, 4);

		// Sync suspendSurface releases SIGTSTP listener and sets isSuspended() = true.
		renderer.suspendSurface();
		assert.equal(renderer.isSuspended(), true);
		assert.equal(process.listeners("SIGTSTP").length, beforeListeners);

		// Resume without ever receiving the suspend ack -> credits must NOT deadlock.
		renderer.resumeSurface();
		assert.equal(renderer.isSuspended(), false);
		assert.equal(process.listeners("SIGTSTP").length, beforeListeners + 1);
		text = "v5";
		renderer.renderNow();
		const afterResume = parseFrames(inner.written).filter((f) => f.verb === "f");
		assert.ok(afterResume.some((f) => JSON.stringify(f.body.ops).includes('"v5"')));

		renderer.stop();
		assert.equal(process.listeners("SIGTSTP").length, beforeListeners);
	});

	it("keeps screenSeq monotonic on reopen so stale acks cannot corrupt new screen surface credits", () => {
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, credits: 1 }),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "in-1",
			screenSurfaceId: "sc-1",
		});
		let label = "a";
		renderer.setSurfaceProvider({
			buildInlineDocument: () => ({ main: [{ id: "m1", k: "text", p: { text: "inline" } }] }),
			buildScreenDocument: () => ({ main: [{ id: "s1", k: "text", p: { text: label } }] }),
		});
		renderer.start();
		renderer.openScreenSurface("Home");
		renderer.renderNow(); // s:1 on sc-1 (unacked)
		renderer.closeScreenSurface();

		// Reopen screen surface; next frame gets s:2 (monotonic).
		label = "b";
		renderer.openScreenSurface("Home");
		renderer.renderNow(); // s:2 on sc-1
		label = "c";
		renderer.renderNow(); // blocked because credits=1 and s:2 is in-flight

		const beforeStaleAck = parseFrames(inner.written).filter((f) => f.verb === "f" && f.body.sf === "sc-1").length;
		// Stale ack s:1 from closed surface must NOT unlock s:2's credit.
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"sc-1","s":1}\x1b\\');
		const afterStaleAck = parseFrames(inner.written).filter((f) => f.verb === "f" && f.body.sf === "sc-1").length;
		assert.equal(afterStaleAck, beforeStaleAck);

		// Real ack s:2 unlocks pending frame c (s:3).
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"sc-1","s":2}\x1b\\');
		const afterRealAck = parseFrames(inner.written).filter((f) => f.verb === "f" && f.body.sf === "sc-1");
		assert.equal(afterRealAck.length, beforeStaleAck + 1);
		assert.equal(afterRealAck[afterRealAck.length - 1]!.body.s, 3);
		renderer.stop();
	});

	it("respects explicit features: [] for stylesheets and emits sheets on late setSurfaceProvider()", () => {
		const innerNoStyles = new MockTerminal();
		const adapterNoStyles = new TspTerminalAdapter(innerNoStyles, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, features: [] }),
		});
		const r1 = new TuiTspRenderer(adapterNoStyles, false, undefined, { surfaceId: "s-no" });
		r1.setSurfaceProvider({
			buildInlineDocument: () => ({ main: [] }),
			getStylesheets: () => [{ name: "base", css: ".a { color: red; }" }],
		});
		r1.start();
		assert.equal(parseFrames(innerNoStyles.written).filter((f) => f.verb === "s").length, 0);
		r1.stop();

		// Late setSurfaceProvider() while surface is already open emits stylesheets immediately.
		const innerLate = new MockTerminal();
		const adapterLate = new TspTerminalAdapter(innerLate, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, features: ["styles"] }),
		});
		const r2 = new TuiTspRenderer(adapterLate, false, undefined, { surfaceId: "s-late" });
		r2.start();
		assert.equal(parseFrames(innerLate.written).filter((f) => f.verb === "s").length, 0);
		r2.setSurfaceProvider({
			buildInlineDocument: () => ({ main: [] }),
			getStylesheets: () => [{ name: "late", css: ".b { color: blue; }" }],
		});
		const sheets = parseFrames(innerLate.written).filter((f) => f.verb === "s");
		assert.equal(sheets.length, 1);
		assert.equal(sheets[0]!.body.name, "late");
		r2.stop();
	});

	it("confirms TERN_BLOB_DIR blobs via r:blobs and resends missing blobs in-band", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tsp-blobs-"));
		const prevBlobDir = process.env.TERN_BLOB_DIR;
		process.env.TERN_BLOB_DIR = tmpDir;
		try {
			const inner = new MockTerminal();
			const adapter = new TspTerminalAdapter(inner, {
				capabilities: normalizeTspCapabilities({ r: "hello", v: 1 }),
			});
			const renderer = new TuiTspRenderer(adapter, false, undefined, {
				surfaceId: "b1",
				blobQueryFallbackMs: 0,
			});
			const bytes1 = new Uint8Array([1, 2, 3, 4]);
			const bytes2 = new Uint8Array([5, 6, 7, 8]);
			let id1 = "";
			let id2 = "";
			renderer.setSurfaceProvider({
				buildInlineDocument: (ctx) => {
					id1 = ctx.registerBlob(bytes1, "image/png");
					id2 = ctx.registerBlob(bytes2, "image/png");
					return { main: [{ id: "img", k: "text", p: { text: `${id1}:${id2}` } }] };
				},
			});
			renderer.start();
			renderer.renderNow();

			// Both blobs queried via q:blobs, neither sent in-band yet.
			assert.equal(inner.written.filter((w) => w.startsWith("\x1b_tsp;q;")).length, 2);
			assert.equal(inner.written.filter((w) => w.startsWith("\x1b_tsp;b;")).length, 0);

			// Tern confirms id1 -> no in-band blob for id1.
			inner.onInput?.(`\x1b_tsp;r;{"r":"blobs","have":[${JSON.stringify(id1)}]}\x1b\\`);
			assert.equal(inner.written.filter((w) => w.startsWith("\x1b_tsp;b;")).length, 0);

			// Tern replies empty have for id2 -> must resend id2 in-band via tsp;b.
			inner.onInput?.('\x1b_tsp;r;{"r":"blobs","have":[]}\x1b\\');
			const bFrames = inner.written.filter((w) => w.startsWith("\x1b_tsp;b;"));
			assert.equal(bFrames.length, 1);
			assert.ok(bFrames[0]!.includes("mime=image/png;"));
			renderer.stop();
		} finally {
			if (prevBlobDir === undefined) delete process.env.TERN_BLOB_DIR;
			else process.env.TERN_BLOB_DIR = prevBlobDir;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("matches out-of-order blob confirmations only to pending IDs", (t) => {
		const { render, reply, queries, sent } = startBlobRenderer(t, 100);
		const first = Buffer.from("first");
		const second = Buffer.from("second");
		const future = Buffer.from("future");
		render(first, second, first);
		reply(hashTspBlob(second), hashTspBlob(second), hashTspBlob(future));
		assert.deepEqual(sent(), []);
		reply(hashTspBlob(first));
		render(first, second, future);
		assert.deepEqual(
			queries(),
			[first, second, future].map((bytes) => ({ q: "blobs", ids: [hashTspBlob(bytes)] })),
		);
		t.mock.timers.tick(100);
		assert.deepEqual(sent(), [encodeTspBlob(future, "image/png").wire]);
	});

	it("ignores late and empty replies while each blob waits for its own deadline", (t) => {
		const { render, reply, queries, sent } = startBlobRenderer(t, 100);
		const first = Buffer.from("first");
		const second = Buffer.from("second");
		const firstWire = encodeTspBlob(first, "image/png").wire;
		const secondWire = encodeTspBlob(second, "image/png").wire;
		render(first);
		t.mock.timers.tick(60);
		render(first, second);
		reply();
		assert.deepEqual(sent(), []);
		t.mock.timers.tick(40);
		assert.deepEqual(sent(), [firstWire]);
		reply(hashTspBlob(first));
		reply();
		t.mock.timers.tick(59);
		assert.deepEqual(sent(), [firstWire]);
		t.mock.timers.tick(1);
		assert.deepEqual(sent(), [firstWire, secondWire]);
		reply(hashTspBlob(second));
		render(first, second);
		t.mock.timers.tick(100);
		assert.equal(queries().length, 2);
		assert.deepEqual(sent(), [firstWire, secondWire]);
	});

	it("does not guess which zero-delay query an empty reply belongs to", (t) => {
		const { render, reply, sent } = startBlobRenderer(t, 0);
		const first = Buffer.from("first");
		const second = Buffer.from("second");
		render(first, second);
		reply();
		assert.deepEqual(sent(), []);
		reply(hashTspBlob(second));
		t.mock.timers.tick(1);
		assert.deepEqual(sent(), [encodeTspBlob(first, "image/png").wire]);
	});

	it("discards pending blob queries on stop and starts fresh timers on restart", (t) => {
		const { renderer, render, reply, queries, sent } = startBlobRenderer(t, 100);
		const first = Buffer.from("first");
		const second = Buffer.from("second");
		render(first, second);
		t.mock.timers.tick(50);
		renderer.stop();
		reply(hashTspBlob(first));
		renderer.start();
		render(first);
		assert.equal(queries().length, 3);
		t.mock.timers.tick(50);
		assert.deepEqual(sent(), []);
		renderer.stop();
		t.mock.timers.tick(100);
		assert.deepEqual(sent(), []);
	});

	it("records outgoing and incoming messages in surface-play JSONL format", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tsp-rec-"));
		const recordPath = path.join(tmpDir, "session.jsonl");
		try {
			const inner = new MockTerminal();
			const adapter = new TspTerminalAdapter(inner, {
				capabilities: normalizeTspCapabilities({ r: "hello", v: 1 }),
			});
			const renderer = new TuiTspRenderer(adapter, false, undefined, { surfaceId: "rec-1", recordPath });
			renderer.setSurfaceProvider({
				buildInlineDocument: () => ({ main: [{ id: "m1", k: "text", p: { text: "hi" } }] }),
			});
			renderer.start();
			renderer.renderNow();
			inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"rec-1","s":1}\x1b\\');
			renderer.stop();

			const lines = fs
				.readFileSync(recordPath, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as Record<string, unknown>);
			assert.ok(lines.length >= 3);
			for (const entry of lines) {
				assert.equal(typeof entry.t, "number");
				assert.ok(entry.dir === "out" || entry.dir === "in");
				assert.equal(typeof entry.verb, "string");
				assert.equal(typeof entry.params, "object");
				assert.ok("body" in entry);
			}
			assert.ok(lines.some((e) => e.dir === "out" && e.verb === "o"));
			assert.ok(lines.some((e) => e.dir === "out" && e.verb === "f"));
			assert.ok(lines.some((e) => e.dir === "in" && e.verb === "e"));
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("clears the previous meter value and marks when context becomes unknown with compaction off", () => {
		const differ = new TspDocumentDiffer("s1");
		const meter = { id: "context", k: "meter", p: { total: "200K", label: "?" } };
		differ.diff({
			main: [],
			dock: [
				{
					...meter,
					p: { ...meter.p, value: 0.12, label: "12%", marks: [{ at: 0.92, icon: "context.compaction" }] },
				},
			],
		});
		const ops = differ.diff({ main: [], dock: [meter] });
		assert.deepEqual(ops, [["set", "context", { value: null, marks: null, label: "?" }]]);
	});

	it("differ handles doc text ops, cross-region del-before-add, settle invalidation, and gone regions", () => {
		const differ = new TspDocumentDiffer("s1");

		// Initial mount with doc node (no text prop yet) and a settled container.
		let ops = differ.diff({
			main: [
				{ id: "d1", k: "doc", p: {} },
				{ id: "box", k: "col", c: [{ id: "child", k: "text", p: { text: "one" } }] },
			],
			dock: [{ id: "mover", k: "text", p: { text: "in-dock" } }],
			settleIds: ["box", "child"],
			focusId: "mover",
		});
		assert.ok(ops.some((op) => op[0] === "settle" && op[1] === "box"));
		assert.ok(ops.some((op) => op[0] === "focus" && op[1] === "mover"));

		// 1) Adding text where prevText was undefined on `doc` emits `text replace`.
		// 2) Mutating `child` invalidates both `child` and ancestor `box` so `settle` is re-emitted.
		// 3) Moving `mover` from `dock` to `main` emits `del mover` BEFORE `add mover`.
		ops = differ.diff({
			main: [
				{ id: "d1", k: "doc", p: { text: "hello" } },
				{ id: "box", k: "col", c: [{ id: "child", k: "text", p: { text: "two" } }] },
				{ id: "mover", k: "text", p: { text: "in-dock" } },
			],
			dock: [],
			settleIds: ["box", "child"],
		});
		assert.ok(ops.some((op) => op[0] === "text" && op[1] === "d1" && op[2] === "replace" && op[3] === "hello"));
		const delIdx = ops.findIndex((op) => op[0] === "del" && op[1] === "mover");
		const addIdx = ops.findIndex((op) => op[0] === "add" && op[1] === "mover");
		assert.ok(delIdx !== -1 && addIdx !== -1 && delIdx < addIdx, "del must precede add across regions");
		assert.ok(
			ops.some((op) => op[0] === "settle" && op[1] === "box"),
			"mutated ancestor must re-emit settle",
		);
		assert.ok(
			ops.some((op) => op[0] === "settle" && op[1] === "child"),
			"mutated node must re-emit settle",
		);

		// 4) markGone on a region ID evicts the region so next diff re-adds `main`.
		differ.markGone(["main"]);
		ops = differ.diff({
			main: [{ id: "d1", k: "doc", p: { text: "hello" } }],
			dock: [],
		});
		assert.ok(ops.some((op) => op[0] === "add" && op[1] === "main"));
	});

	function createTspEditor() {
		const theme: EditorTheme = {
			borderColor: (s) => s,
			selectList: {
				selectedPrefix: (s) => s,
				selectedText: (s) => s,
				description: (s) => s,
				scrollInfo: (s) => s,
				noMatch: (s) => s,
			},
		};
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1 }),
		});
		const renderer = new TuiTspRenderer(adapter);

		class TestTspEditor extends Editor {
			edit(from: number, to: number, text: string, cursor?: number, expectedLen?: number): boolean {
				return this.applyTspRangeEdit(from, to, text, cursor, expectedLen);
			}
			pickAc(index: number): boolean {
				return this.applyTspAutocompleteIndex(index);
			}
			submitTsp(text?: string): void {
				this.submitTspText(text);
			}
			injectPaste(content: string): void {
				this.handleInput(`\x1b[200~${content}\x1b[201~`);
			}
		}

		return new TestTspEditor(renderer, theme);
	}

	it("continues a TSP file search after accepting a directory without the trigger", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const editor = createTspEditor();
		const provider = new CombinedAutocompleteProvider([], process.cwd());
		const requests: string[] = [];
		editor.setAutocompleteProvider({
			getSuggestions: async (lines, line, col) => {
				const prefix = lines[line]!.slice(0, col);
				requests.push(prefix);
				const value = prefix === "@sr" ? "@src/" : "@src/main.ts";
				return { prefix, items: [{ value, label: value, trigger: "@" }] };
			},
			applyCompletion: (...args) => provider.applyCompletion(...args),
		});
		assert.ok(editor.edit(0, 0, "@sr"));
		t.mock.timers.tick(20);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.ok(editor.pickAc(0));
		assert.equal(editor.getText(), "src/");
		assert.ok(editor.edit(4, 4, "m"));
		t.mock.timers.tick(20);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(requests, ["@sr", "@src/m"]);
		assert.ok(editor.pickAc(0));
		assert.equal(editor.getText(), "src/main.ts ");
	});

	it("Editor TSP bridge enforces expectedLen, explicit cursor, surrogate safety, and paste preservation", () => {
		const editor = createTspEditor();
		editor.setText("a🙂b");

		// Stale expectedLen must be rejected without modifying text.
		assert.equal(editor.edit(0, 0, "X", undefined, 999), false);
		assert.equal(editor.getText(), "a🙂b");

		// Collapsed insertion landing between high & low surrogate snaps off surrogate half.
		assert.equal(editor.edit(2, 2, "X", undefined, 4), true);
		assert.equal(editor.getText(), "aX🙂b");

		// Explicit cursor is honored and clamped.
		assert.equal(editor.edit(0, 0, "", 2, 5), true);
		assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });

		// Deleting half of a surrogate pair expands to remove the whole pair cleanly.
		assert.equal(editor.edit(2, 3, "", undefined, 5), true);
		assert.equal(editor.getText(), "aXb");

		// Out-of-bounds autocomplete index returns false when no menu is open.
		assert.equal(editor.pickAc(0), false);

		// Paste marker preserved and expanded when submitTspText receives matching text.
		editor.setText("");
		const bigPaste = Array.from({ length: 12 }, (_, i) => `line-${i}`).join("\n");
		editor.injectPaste(bigPaste);
		const markerText = editor.getText();
		assert.ok(markerText.includes("[paste #1"));

		let submitted = "";
		editor.onSubmit = (val) => {
			submitted = val;
		};
		editor.submitTsp(markerText);
		assert.equal(submitted, bigPaste);
	});

	it("differ handles sibling reorders in O(n) and re-emits nodes after markGone on reused arrays", () => {
		const differ = new TspDocumentDiffer("s1");
		const applyOrder = (ids: string[], ops: readonly TspFrameOp[]): string[] => {
			const order = [...ids];
			for (const op of ops) {
				if (op[0] === "del") {
					const idx = order.indexOf(op[1]);
					if (idx !== -1) order.splice(idx, 1);
				} else if (op[0] === "add" && op[1] === "main") {
					order.length = 0;
					for (const child of op[4].c ?? []) order.push(child.id);
				} else if (op[0] === "add" && op[2] === "main") {
					const before = op[3];
					const idx = before === null ? order.length : order.indexOf(before);
					if (idx === -1) order.push(op[1]);
					else order.splice(idx, 0, op[1]);
				} else if (op[0] === "move" && op[2] === "main") {
					const cur = order.indexOf(op[1]);
					if (cur !== -1) order.splice(cur, 1);
					const before = op[3];
					const idx = before === null ? order.length : order.indexOf(before);
					if (idx === -1) order.push(op[1]);
					else order.splice(idx, 0, op[1]);
				}
			}
			return order;
		};

		const make = (id: string, text = id): TspNode => ({ id, k: "text", p: { text } });
		const initial = [make("a"), make("b"), make("c"), make("d"), make("e")];
		let live = applyOrder([], differ.diff({ main: initial, settleIds: ["a", "b", "c", "d", "e"] }));
		assert.deepEqual(live, ["a", "b", "c", "d", "e"]);

		// Same array reference short-circuits with zero ops.
		assert.deepEqual(differ.diff({ main: initial, settleIds: ["a", "b", "c", "d", "e"] }), []);

		// Evicting a node via `gone` must invalidate cached raw-array and settle shortcuts.
		differ.markGone(["c"]);
		const afterGoneOps = differ.diff({ main: initial, settleIds: ["a", "b", "c", "d", "e"] });
		assert.ok(afterGoneOps.some((op) => op[0] === "add" && op[1] === "c"));
		assert.ok(afterGoneOps.some((op) => op[0] === "settle" && op[1] === "c"));

		// Reverse + delete `b` + insert `x` and `y` in one frame.
		const reordered = [make("e"), make("x"), make("d"), make("a"), make("y"), make("c")];
		const reorderOps = differ.diff({ main: reordered });
		live = applyOrder(live, reorderOps);
		assert.deepEqual(live, ["e", "x", "d", "a", "y", "c"]);
	});

	it("remounts the active inline surface atomically after gone and resumes incremental input", (t) => {
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, features: ["styles", "adopt"], credits: 1 }),
		});
		const renderer = new TuiTspRenderer(adapter);
		let draft = "before";
		renderer.setSurfaceProvider({
			getStylesheets: () => [{ name: "base", css: ".chat { color: red; }" }],
			buildInlineDocument: () => ({
				main: [{ id: "chat", k: "md", p: { text: "History" } }],
				dock: [{ id: "input", k: "editor", p: { text: draft } }],
				focusId: "input",
				stylesheets: [{ name: "draft", css: ".draft { color: blue; }" }],
			}),
		});
		renderer.start();
		t.after(() => renderer.stop());
		renderer.switchInlineSurface("mpi-tab-13");
		renderer.renderNow();
		draft = "pending";
		renderer.renderNow();
		const before = inner.written.length;
		inner.onInput?.('\x1b_tsp;e;{"ev":"resize","sf":"mpi-tab-13","cols":74}\x1b\\');
		inner.onInput?.('\x1b_tsp;e;{"ev":"gone","sf":"mpi-tab-13","ids":["mpi-tab-13"]}\x1b\\');
		renderer.renderNow();
		assert.equal(inner.written.length, before + 1);
		const reopened = parseFrames(inner.written.slice(before));
		assert.deepEqual(
			reopened.map((m) => m.verb),
			["o", "s", "s", "f"],
		);
		assert.equal(reopened[0]!.body.mode, "inline");
		assert.equal(reopened[0]!.body.id, "mpi-tab-13");
		const frame = reopened.at(-1)!.body;
		assert.equal(frame.s, 2);
		const ops = frame.ops as TspFrameOp[];
		assert.ok(ops.some((op) => op[0] === "add" && op[1] === "main"));
		assert.ok(ops.some((op) => op[0] === "add" && op[1] === "dock" && op[4].c?.[0]?.p?.text === draft));
		assert.ok(ops.some((op) => op[0] === "focus" && op[1] === "input"));

		draft += "!";
		renderer.renderNow();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-tab-13","s":1}\x1b\\');
		assert.equal(inner.written.length, before + 1);
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-tab-13","s":2}\x1b\\');
		assert.deepEqual(parseFrames(inner.written.slice(before + 1))[0]?.body.ops, [["text", "input", "append", "!"]]);
	});

	it("keeps Home on top across delayed inline acks and rebuilds a lost tab only when Home closes", (t) => {
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, features: ["adopt"], credits: 1 }),
		});
		const renderer = new TuiTspRenderer(adapter);
		let text = "working";
		renderer.setSurfaceProvider({
			buildInlineDocument: () => ({ main: [{ id: "chat", k: "md", p: { text } }] }),
			buildScreenDocument: () => ({ main: [{ id: "home", k: "text", p: { text } }] }),
		});
		renderer.start();
		t.after(() => renderer.stop());
		renderer.switchInlineSurface("mpi-tab-10");
		renderer.renderNow();
		text = "busy";
		renderer.renderNow();
		renderer.openScreenSurface("Home");
		renderer.renderNow();
		const before = inner.written.length;
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-tab-10","s":1}\x1b\\');
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-screen","s":1}\x1b\\');
		inner.onInput?.('\x1b_tsp;e;{"ev":"gone","sf":"mpi-tab-10","ids":["mpi-tab-10"]}\x1b\\');
		text = "done";
		renderer.renderNow();
		assert.deepEqual(
			parseFrames(inner.written.slice(before)).map((m) => m.body.sf),
			["mpi-screen"],
		);
		renderer.closeScreenSurface();
		renderer.renderNow();
		assert.deepEqual(
			parseFrames(inner.written.slice(before)).map((m) => m.verb),
			["f", "x", "o", "f"],
		);
		renderer.switchInlineSurface("mpi-main");
		renderer.renderNow();
		assert.equal(parseFrames(inner.written).at(-1)?.body.sf, "mpi-main");
	});

	it("does not adopt a discarded outgoing tab or reopen a surface during shutdown", (t) => {
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, features: ["adopt"] }),
		});
		const renderer = new TuiTspRenderer(adapter);
		renderer.setSurfaceProvider({ buildInlineDocument: () => ({ main: [{ id: "body", k: "text" }] }) });
		renderer.start();
		t.after(() => renderer.stop());
		renderer.renderNow();
		renderer.switchInlineSurface("other");
		inner.onInput?.('\x1b_tsp;e;{"ev":"gone","sf":"mpi-main","ids":["mpi-main"]}\x1b\\');
		renderer.renderNow();
		const before = inner.written.length;
		renderer.switchInlineSurface("mpi-main");
		renderer.renderNow();
		assert.equal(parseFrames(inner.written.slice(before))[0]?.body.mode, "inline");
		inner.onInput?.('\x1b_tsp;e;{"ev":"gone","sf":"mpi-main","ids":["mpi-main"]}\x1b\\');
		const lost = inner.written.length;
		renderer.stop();
		renderer.renderNow();
		assert.deepEqual(parseFrames(inner.written.slice(lost)), []);
	});

	it("restores independent inline reading offsets without overriding explicit jumps or blocking a lost report", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				kinds: ["scroll", "el"],
				features: ["styles", "adopt", "scroll"],
				credits: 2,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, { surfaceId: "a" });
		const history: TspNode[] = Array.from({ length: 50 }, (_, i) => ({
			id: `reply.${i}`,
			k: "md",
			p: { text: "A long reply" },
		}));
		let status = "running";
		renderer.setSurfaceProvider({
			buildInlineDocument: () => ({
				main: history,
				layer: [],
				dock: [{ id: "status", k: "text", p: { text: status } }],
			}),
		});
		renderer.start();
		t.after(() => renderer.stop());
		const send = (event: Record<string, unknown>) => inner.onInput?.(`\x1b_tsp;e;${JSON.stringify(event)}\x1b\\`);
		const frames = () => parseFrames(inner.written.splice(0));
		const ack = () => send({ ev: "ack", sf: renderer.getInlineSurfaceId(), s: renderer.getInlineSurfaceSeq() });
		const leave = (next: string, blockedSeq?: number) => {
			const sf = renderer.getInlineSurfaceId();
			renderer.switchInlineSurface(next);
			renderer.renderNow();
			if (blockedSeq !== undefined) {
				assert.deepEqual(frames(), []);
				send({ ev: "ack", sf, s: blockedSeq - 1 });
				send({ ev: "ack", sf, s: blockedSeq });
			}
			const outgoing = frames();
			assert.equal(outgoing.length, 1);
			assert.equal(outgoing[0]?.body.sf, sf);
			const op = (outgoing[0]?.body.ops as TspFrameOp[])[0];
			assert.equal(op?.[0], "scroll");
			return (top: number | "end") => {
				const view = top === "end" ? { w: 10, h: 5000 } : { w: 5, h: top + 10 };
				send({ ev: "scroll", sf, id: op[1], value: { view } });
				renderer.renderNow();
			};
		};
		renderer.renderNow();
		ack();
		frames();
		for (status of ["streaming.1", "streaming.2"]) renderer.renderNow();
		assert.equal(frames().length, 2);
		const reportA = leave("b", renderer.getInlineSurfaceSeq());
		reportA(915);
		ack();
		renderer.renderNow();
		frames();
		const reportB = leave("a");
		reportA(123);
		assert.deepEqual(frames(), []);
		reportB(475);
		const restored = frames();
		assert.ok(restored.some(({ body }) => body.adopt === true && body.id === "a"));
		assert.ok(restored.some(({ body }) => String(body.css).includes("915px")));
		// Tern may acknowledge the activation and a streaming update in a single draw.
		status = "finished";
		renderer.renderNow();
		ack();
		renderer.renderNow();
		const reveal = frames().flatMap(({ body }) => (body.ops as TspFrameOp[]) ?? []);
		assert.ok(reveal.some((op) => op[0] === "reveal" && op[2] === "start"));
		ack();
		renderer.renderNow();
		frames();
		const pinned = leave("b");
		renderer.revealNode("reply.20");
		pinned("end");
		assert.deepEqual(
			frames().flatMap(({ body }) => ((body.ops as TspFrameOp[]) ?? []).filter((op) => op[0] === "reveal")),
			[["reveal", "reply.20", "start"]],
		);
		ack();
		leave("a");
		t.mock.timers.tick(1000);
		renderer.renderNow();
		const fallback = frames();
		assert.ok(fallback.some(({ body }) => body.id === "a" && body.adopt === true));
		assert.ok(!fallback.some(({ body }) => String(body.css).includes("915px")));
	});

	it("switches inline surfaces with adopt:true without resending main and recovers cleanly on gone", () => {
		const inner = new MockTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				features: ["styles", "adopt", "settle"],
				credits: 4,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, { surfaceId: "mpi-main" });
		const historyA: TspNode[] = Array.from({ length: 40 }, (_, i) => ({
			id: `a.${i}`,
			k: "md",
			p: { text: `Tab A message ${i}` },
		}));
		const historyB: TspNode[] = Array.from({ length: 40 }, (_, i) => ({
			id: `b.${i}`,
			k: "md",
			p: { text: `Tab B message ${i}` },
		}));
		let current: "a" | "b" = "a";
		renderer.setSurfaceProvider({
			getStylesheets: () => [{ name: "mpi-main", css: ".x { color: var(--fg); }" }],
			buildInlineDocument: () => ({
				main: current === "a" ? historyA : historyB,
				dock: [{ id: "dk", k: "text", p: { text: `dock-${current}` } }],
				layer: [{ id: "ly", k: "text", p: { text: `layer-${current}` } }],
				settleIds: (current === "a" ? historyA : historyB).map((n) => n.id),
			}),
		});
		renderer.start();
		renderer.renderNow();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-main","s":1}\x1b\\');

		// First switch to tab B opens a fresh inline surface `mpi-tab-1` with o + s + f in one atomic write.
		const beforeColdSwitch = inner.written.length;
		current = "b";
		assert.equal(renderer.switchInlineSurface("mpi-tab-1"), true);
		assert.equal(renderer.getInlineSurfaceId(), "mpi-tab-1");
		assert.equal(
			inner.written.length,
			beforeColdSwitch,
			"surface switch defers `o` until its first frame so `o` + `s` + `f` land atomically",
		);
		renderer.renderNow();
		assert.equal(inner.written.length, beforeColdSwitch + 1, "cold open must emit o + s + f in one PTY write");
		const coldMsgs = parseFrames(inner.written.slice(beforeColdSwitch));
		assert.deepEqual(
			coldMsgs.map((m) => m.verb),
			["o", "s", "f"],
		);

		// Switching back to tab A adopts `mpi-main`: `o` and `f` land in one write, `main` is NOT resent.
		const beforeAdopt = inner.written.length;
		current = "a";
		assert.equal(renderer.switchInlineSurface("mpi-main"), true);
		assert.equal(renderer.getInlineSurfaceId(), "mpi-main");
		assert.equal(inner.written.length, beforeAdopt);
		renderer.renderNow();
		assert.equal(inner.written.length, beforeAdopt + 1, "warm adopt must emit o + f in one PTY write");

		const adoptMsgs = parseFrames(inner.written.slice(beforeAdopt));
		const adoptOpen = adoptMsgs.find((m) => m.verb === "o");
		assert.deepEqual(adoptOpen?.body.id, "mpi-main");
		assert.equal(adoptOpen?.body.adopt, true);
		assert.equal(
			adoptMsgs.some((m) => m.verb === "s"),
			false,
			"adopted surface should keep existing stylesheet",
		);
		const adoptFrame = adoptMsgs.find((m) => m.verb === "f");
		const adoptOps = (adoptFrame?.body.ops as TspFrameOp[]) ?? [];
		assert.equal(
			adoptOps.some((op) => op[0] === "add" && op[1] === "main"),
			false,
			"adopted surface must not re-add main",
		);
		assert.equal(
			adoptOps.some((op) => op[0] === "del"),
			false,
			"adopted surface must not delete previous tab nodes",
		);
		assert.ok(adoptOps.some((op) => op[0] === "add" && op[1] === "dock"));
		assert.ok(adoptOps.some((op) => op[0] === "add" && op[1] === "layer"));
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-main","s":2}\x1b\\');

		// Rapid switch A -> B -> A before a frame renders skips any redundant `o` and keeps B adoptable.
		const beforeBounce = inner.written.length;
		assert.equal(renderer.switchInlineSurface("mpi-tab-1"), true);
		assert.equal(renderer.switchInlineSurface("mpi-main"), true);
		renderer.renderNow();
		assert.equal(
			inner.written.length,
			beforeBounce,
			"switching away and back before render must not emit redundant open or frame ops",
		);

		// Simulate Tern evicting `mpi-tab-1` before we adopt it back -> `gone` without `sf` triggers atomic fresh reopen.
		const beforeEvictedAdopt = inner.written.length;
		current = "b";
		renderer.switchInlineSurface("mpi-tab-1");
		renderer.renderNow();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-tab-1","s":1}\x1b\\');
		inner.onInput?.('\x1b_tsp;e;{"ev":"gone","ids":["mpi-tab-1"]}\x1b\\');
		const beforeRecoverWrite = inner.written.length;
		renderer.renderNow();
		assert.equal(
			inner.written.length,
			beforeRecoverWrite + 1,
			"evicted adopt recovery must emit fresh o + s + f in one PTY write",
		);

		const recoverMsgs = parseFrames(inner.written.slice(beforeEvictedAdopt));
		const freshReopen = recoverMsgs.find(
			(m) => m.verb === "o" && m.body.id === "mpi-tab-1" && m.body.mode === "inline",
		);
		assert.ok(freshReopen, "must reopen evicted surface fresh after gone");
		const recoverFrame = recoverMsgs.filter((m) => m.verb === "f" && m.body.sf === "mpi-tab-1").at(-1);
		const recoverOps = (recoverFrame?.body.ops as TspFrameOp[]) ?? [];
		assert.ok(
			recoverOps.some((op) => op[0] === "add" && op[1] === "main"),
			"fresh reopen must resend full main region",
		);
	});
});
