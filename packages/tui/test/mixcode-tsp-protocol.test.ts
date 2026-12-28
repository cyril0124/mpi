import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import {
	encodeTspBlob,
	encodeTspFrame,
	encodeTspMessage,
	encodeTspOpenSurface,
	hasParameterPrefix,
	normalizeTspCapabilities,
	parseTspIncoming,
	probeTspSupport,
	TspInputDemux,
	TspTerminalAdapter,
} from "../src/mixcode/tsp/index.ts";
import type { ProgramStatus } from "../src/program-status.ts";
import { ProcessTerminal, type Terminal } from "../src/terminal.ts";

class FakeInnerTerminal implements Terminal {
	written: string[] = [];
	onInput?: (data: string) => void;
	onResize?: () => void;
	columns = 120;
	rows = 40;
	kittyProtocolActive = true;
	stopped = false;
	drained = false;
	restoreOnExit?: (before: string, after: string) => void;

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.onInput = onInput;
		this.onResize = onResize;
	}
	stop(): void {
		this.stopped = true;
	}
	async drainInput(): Promise<void> {
		this.drained = true;
	}
	write(data: string): void {
		this.written.push(data);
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

describe("TSP protocol framing and chunking", () => {
	it("splits oversized messages at safe UTF-8 boundaries without parameter-shaped chunk prefixes", () => {
		// Construct a body whose chunk boundary would fall right before `x=1;foo`.
		const pad = `"${"a".repeat(208)}"`;
		const body = `${pad}x=1;${"中文🙂".repeat(40)}`;
		const wire = encodeTspMessage("f", body, { apcLimit: 256, chunkId: "k1" });
		const chunks = wire.split("\x1b\\").filter((s) => s.length > 0);
		assert.ok(chunks.length >= 2, "expected multiple chunks");

		let reassembled = "";
		for (let i = 0; i < chunks.length; i++) {
			const raw = chunks[i]!;
			assert.ok(raw.startsWith("\x1b_tsp;f;c=k1;"), `chunk ${i} header mismatch: ${raw.slice(0, 24)}`);
			const afterCid = raw.slice("\x1b_tsp;f;c=k1;".length);
			let payload = afterCid;
			if (i < chunks.length - 1) {
				assert.ok(afterCid.startsWith("m=1;"), `non-final chunk ${i} missing m=1`);
				payload = afterCid.slice(4);
			} else {
				assert.ok(!afterCid.startsWith("m=1;"), "final chunk must not carry m=1");
			}
			assert.equal(hasParameterPrefix(payload), false, `chunk ${i} starts with parameter-shaped text`);
			reassembled += payload;
		}
		assert.equal(reassembled, body);
	});

	it("rejects invalid framing parameters and omits invalid optional MIME metadata", () => {
		const invalid: Record<string, string>[] = [
			{ "a;b": "c" },
			{ a: "" },
			{ a: "a b" },
			{ a: "abc;def" },
			{ a: "\x1b" },
			{ m: "1" },
			{ c: "x" },
		];
		for (const params of invalid) {
			assert.throws(() => encodeTspMessage("q", "{}", { params }), /parameter/i);
		}
		assert.throws(() => encodeTspMessage("f", "x".repeat(500), { apcLimit: 256, chunkId: "x;y" }), /chunk/i);
		assert.throws(
			() => encodeTspMessage("f", "x".repeat(500), { apcLimit: 256, params: { a: "a".repeat(250) } }),
			/limit/i,
		);
		assert.equal(encodeTspBlob(Uint8Array.of(65), "image/png; charset=utf-8").wire, "\x1b_tsp;b;QQ==\x1b\\");
	});

	it("content-addresses blobs by lowercase hex SHA-256 and preserves mime only on first chunk", () => {
		const bytes = new Uint8Array(1024);
		bytes.fill(0xab);
		const { id, wire } = encodeTspBlob(bytes, "image/png", 400);
		assert.match(id, /^[0-9a-f]{64}$/);
		const chunks = wire.split("\x1b\\").filter(Boolean);
		assert.ok(chunks.length > 1);
		assert.ok(chunks[0]!.includes("mime=image/png;"));
		assert.ok(!chunks[1]!.includes("mime=image/png;"));
	});

	it("parses APC and Windows OSC 877 incoming TSP replies and events", () => {
		const r = parseTspIncoming('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern"}\x1b\\');
		assert.equal(r?.kind, "reply");
		const e = parseTspIncoming('\x1b]877;tsp;e;{"ev":"ack","sf":"s1","s":3}\x07');
		assert.equal(e?.kind, "event");
		assert.equal(e?.kind === "event" ? e.event.ev : "", "ack");
		const withParams = parseTspIncoming('\x1b_tsp;e;foo=bar;{"ev":"ack","sf":"s1","s":4}\x1b\\');
		assert.equal(withParams?.kind, "event");
		assert.equal(withParams?.kind === "event" ? withParams.event.s : 0, 4);
	});

	it("never exceeds apcLimit per chunk and encodes inline only when explicitly set", () => {
		const body = "a=1;".repeat(200) + "🙂中文".repeat(80);
		const apcLimit = 256;
		const wire = encodeTspMessage("f", body, { apcLimit, chunkId: "lim1" });
		const chunks = wire.split("\x1b\\").filter(Boolean);
		assert.ok(chunks.length > 2);
		for (const chunk of chunks) {
			assert.ok(chunk.startsWith("\x1b_"));
			const apcPayload = chunk.slice(2);
			assert.ok(
				Buffer.byteLength(apcPayload, "utf8") <= apcLimit,
				`chunk APC payload ${Buffer.byteLength(apcPayload, "utf8")} exceeded limit ${apcLimit}`,
			);
			assert.ok(!apcPayload.includes("\uFFFD"), "chunk must not contain replacement character from split UTF-8");
		}
		const openWithoutInline = encodeTspOpenSurface({ id: "s1", mode: "screen", chat: true });
		assert.ok(!openWithoutInline.includes('"inline"'));
		const openWithInline = encodeTspOpenSurface({ id: "s1", mode: "screen", chat: true, inline: true });
		assert.ok(openWithInline.includes('"inline":true'));
	});
});

describe("TspInputDemux O(n) streaming behavior", () => {
	it("separates split TSP APC frames while preserving keys, OSC 7501, and ignoring bracketed pastes", () => {
		const passthrough: string[] = [];
		const events: unknown[] = [];
		const demux = new TspInputDemux({
			onPassthrough: (chunk) => passthrough.push(chunk),
			onTsp: (msg) => events.push(msg),
		});

		const osc7501 = "\x1b]7501;?\x1b\\";
		const tspEvent = '\x1b_tsp;e;{"ev":"edit","sf":"mpi-main","id":"ed","from":0,"to":0,"text":"hi"}\x1b\\';
		const pastedFakeTsp = '\x1b[200~\x1b_tsp;e;{"ev":"send","sf":"mpi-main","id":"ed","text":"pwn"}\x1b\\\x1b[201~';
		const combined = `a${osc7501}${tspEvent}${pastedFakeTsp}b`;

		// Feed in tiny 3-byte slices to stress split markers and split ST terminators.
		for (let i = 0; i < combined.length; i += 3) {
			demux.push(combined.slice(i, i + 3));
		}
		demux.flushPending();

		assert.equal(events.length, 1);
		assert.equal((events[0] as { kind: string; event: { ev: string } }).event.ev, "edit");
		assert.equal(passthrough.join(""), `a${osc7501}${pastedFakeTsp}b`);
	});

	it("parses a 64KB TSP event in linear O(n) time (< 25ms)", () => {
		let received = 0;
		const demux = new TspInputDemux({
			onPassthrough: () => {},
			onTsp: () => {
				received += 1;
			},
		});
		const bigText = "x".repeat(64 * 1024);
		const frame = `\x1b_tsp;e;${JSON.stringify({ ev: "edit", sf: "mpi-main", id: "ed", from: 0, to: 0, text: bigText })}\x1b\\`;

		const t0 = performance.now();
		for (let i = 0; i < frame.length; i += 1024) {
			demux.push(frame.slice(i, i + 1024));
		}
		const elapsedMs = performance.now() - t0;

		assert.equal(received, 1);
		assert.ok(elapsedMs < 25, `expected O(n) parse < 25ms, got ${elapsedMs.toFixed(2)}ms`);
	});

	it("decodes multi-byte UTF-8 Buffers split across chunk boundaries cleanly", () => {
		const passthrough: string[] = [];
		const events: unknown[] = [];
		const demux = new TspInputDemux({
			onPassthrough: (chunk) => passthrough.push(chunk),
			onTsp: (msg) => events.push(msg),
		});
		const payload = Buffer.from(
			'中\x1b_tsp;e;{"ev":"edit","sf":"s1","id":"ed","from":0,"to":0,"text":"🙂中文"}\x1b\\文',
			"utf8",
		);
		// Feed 1 byte at a time so every multi-byte UTF-8 character is split across Buffer boundaries.
		for (let i = 0; i < payload.length; i++) {
			demux.push(payload.subarray(i, i + 1));
		}
		demux.flushPending();
		assert.equal(passthrough.join(""), "中文");
		assert.equal(events.length, 1);
		assert.equal((events[0] as { kind: string; event: { text: string } }).event.text, "🙂中文");
	});

	it("reassembles chunked incoming TSP replies and events (c=<id>;m=1)", () => {
		const received: unknown[] = [];
		const demux = new TspInputDemux({
			onPassthrough: () => {},
			onTsp: (msg) => received.push(msg),
		});
		demux.push('\x1b_tsp;e;c=e1;m=1;{"ev":"edit","sf":"s1","id":"ed","from":0,"to":0,\x1b\\');
		assert.equal(received.length, 0);
		demux.push('\x1b_tsp;e;c=e1;"text":"reassembled"}\x1b\\');
		assert.equal(received.length, 1);
		assert.equal((received[0] as { kind: string; event: { text: string } }).event.text, "reassembled");

		demux.push('\x1b_tsp;r;c=r1;m=1;{"r":"blobs",\x1b\\');
		demux.push('\x1b_tsp;r;c=r1;"have":["abc"]}\x1b\\');
		assert.equal(received.length, 2);
		assert.deepEqual((received[1] as { kind: string; reply: { have: string[] } }).reply.have, ["abc"]);
	});

	it("recovers from malformed APC sequences via CAN/SUB without wedging input", () => {
		const passthrough: string[] = [];
		const events: unknown[] = [];
		const demux = new TspInputDemux({
			onPassthrough: (chunk) => passthrough.push(chunk),
			onTsp: (msg) => events.push(msg),
		});

		// CAN (\x18) aborts an unterminated APC sequence so subsequent input and events work.
		demux.push('\x1b_tsp;e;{"ev":"broken\x18ok\x1b_tsp;e;{"ev":"ack","sf":"s1","s":1}\x1b\\');
		// SUB (\x1a) also aborts an unterminated OSC 877 sequence.
		demux.push('\x1b]877;tsp;e;{"ev":"broken\x1a!');
		assert.equal(passthrough.join(""), "ok!");
		assert.equal(events.length, 1);
	});

	it("accepts single and assembled UTF-8 events above 2 MiB without leaking split tails", () => {
		const keys: string[] = [];
		const events: string[] = [];
		const demux = new TspInputDemux({
			onPassthrough: (chunk) => keys.push(chunk),
			onTsp: (msg) => {
				if (msg.kind === "event") events.push(msg.event.ev);
			},
		});
		const part = "界".repeat(360_000);
		const ack = '\x1b_tsp;e;{"ev":"ack","sf":"s1","s":2}\x1b\\';
		const start = '\x1b_tsp;e;{"ev":"send","text":"';
		const end = '"}\x1b\\';
		demux.push(`${start + part + part + end}a${ack}`);
		demux.push(`\x1b_tsp;e;c=a;m=1;{"ev":"send","text":"${part}\x1b\\`);
		demux.push(`\x1b_tsp;e;c=a;${part}${end}b${ack}`);
		demux.push(start + part);
		demux.push(`${part + end}c${ack}`);
		demux.push(`${start + part + part}\x1b[Arest${ack}`);
		demux.push(start + part + part);
		demux.push('tail"}\x1b');
		demux.push("\\d");
		assert.deepEqual(events, ["send", "ack", "send", "ack", "send", "ack", "ack", "send"]);
		assert.equal(keys.join(""), "abc\x1b[Arestd");
	});

	it("discards oversized controls through split ST or BEL, then resumes keys and events", () => {
		const keys: string[] = [];
		const events: string[] = [];
		const demux = new TspInputDemux({
			onPassthrough: (chunk) => keys.push(chunk),
			onTsp: (msg) => {
				if (msg.kind === "event") events.push(msg.event.ev);
			},
		});
		const block = "界".repeat(1024 * 1024);
		for (const header of ["\x1b_tsp;", "\x1b]877;tsp;"]) {
			demux.push(`${header}e;{"ev":"send","text":"`);
			for (let i = 0; i < 8; i++) demux.push(block);
			demux.push('tail"}');
			if (header === "\x1b_tsp;") {
				demux.push("\x1b");
				demux.flushPending();
				demux.push("\\a");
			} else {
				demux.push("\x07b");
			}
			demux.push('\x1b_tsp;e;{"ev":"ack","sf":"s1","s":2}\x1b\\');
		}
		assert.deepEqual(events, ["ack", "ack"]);
		assert.equal(keys.length, 2);
		assert.equal(keys.join(""), "ab");
	});

	it("drops interrupted assemblies and skips the last chunk of an oversized message", () => {
		const demux = new TspInputDemux({
			onPassthrough: () => assert.fail("unexpected key"),
			onTsp: () => assert.fail("unexpected TSP message"),
		});
		demux.push('\x1b_tsp;e;c=a;m=1;{"ev":\x1b\\');
		demux.push('\x1b_tsp;e;c=b;m=1;{"ev":\x1b\\');
		demux.push('\x1b_tsp;e;c=a;{"ev":"send"}\x1b\\');
		demux.push(`\x1b_tsp;e;c=d;m=1;${" ".repeat(24 * 1024 * 1024)}\x1b\\`);
		demux.push('\x1b_tsp;e;c=d;{"ev":"send"}\x1b\\');
		const chunk = `\x1b_tsp;e;c=c;m=1;${"界".repeat(1024 * 1024)}\x1b\\`;
		for (let i = 0; i < 9; i++) demux.push(chunk);
		demux.push('\x1b_tsp;e;c=c;{"ev":"send"}\x1b\\');
	});

	it("ignores unknown TSP verbs without swallowing other controls or inspecting paste", () => {
		const keys: string[] = [];
		const demux = new TspInputDemux({
			onPassthrough: (chunk) => keys.push(chunk),
			onTsp: () => assert.fail("unexpected TSP message"),
		});
		const unknown = '\x1b_tsp;z;{"ev":"send"}\x1b\\\x1b]877;tsp;Z;{}\x07';
		const ordinary = "\x1b_Gi=1;OK\x1b\\\x1b]877;other\x07\x1b[A";
		const paste = `\x1b[200~${unknown}\x1b[201~`;
		for (const char of ordinary + unknown + paste) demux.push(char);
		assert.equal(keys.join(""), ordinary + paste);
	});

	it("exits bracketed paste mode when PASTE_END is split across chunks", () => {
		const passthrough: string[] = [];
		const events: unknown[] = [];
		const demux = new TspInputDemux({
			onPassthrough: (chunk) => passthrough.push(chunk),
			onTsp: (msg) => events.push(msg),
		});
		demux.push("\x1b[200~hello\x1b[20");
		demux.push('1~\x1b_tsp;e;{"ev":"ack","sf":"s1","s":7}\x1b\\z');
		assert.equal(passthrough.join(""), "\x1b[200~hello\x1b[201~z");
		assert.equal(events.length, 1);
		assert.equal((events[0] as { kind: string; event: { s: number } }).event.s, 7);
	});
});

describe("probeTspSupport and TspTerminalAdapter", () => {
	function makeFakeStream() {
		const stdin = Object.assign(new EventEmitter(), {
			isTTY: true,
			isRaw: false,
			setRawMode(mode: boolean) {
				this.isRaw = mode;
			},
			setEncoding() {},
			resume() {},
			pause() {},
		});
		const writes: string[] = [];
		const stdout = {
			isTTY: true,
			write(data: string) {
				writes.push(data);
			},
		};
		return { stdin, stdout, writes };
	}

	it("detects TSP when hello reply arrives before DA1", async () => {
		const stream = makeFakeStream();
		const promise = probeTspSupport({ env: {}, stream, timeoutMs: 200 });
		assert.ok(stream.writes[0]?.includes('\x1b_tsp;q;{"q":"hello"'));
		assert.ok(stream.writes[0]?.endsWith("\x1b[c"));

		stream.stdin.emit(
			"data",
			'\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":["col","md","editor"],"features":["styles","flow"],"apc":65536,"credits":2,"cols":100,"dark":true}\x1b\\\x1b[?62;52;c',
		);

		const result = await promise;
		assert.equal(result.supported, true);
		assert.equal(result.capabilities?.cols, 100);
		assert.equal(result.capabilities?.features.has("styles"), true);
	});

	it("hands typeahead to the next reader once, excluding only the actual probe replies", async () => {
		const stream = makeFakeStream();
		const probe = probeTspSupport({ env: {}, stream, timeoutMs: 200 });
		const paste = "\x1b[200~inside\x1b[?62;c\x1b[201~";
		stream.stdin.emit("data", `ab${paste}\x1b[1;5C`);
		stream.stdin.emit("data", '\x1b_tsp;r;{"r":"hello","v":1}\x1b\\中\x1b[?62;');
		stream.stdin.emit("data", "52;cx\x1b[B\x1b");
		const result = await probe;
		assert.equal(result.reason, "hello-and-da1");
		const expected = `ab${paste}\x1b[1;5C中x\x1b[B\x1b`;
		assert.equal(result.pendingInput, expected);
		const inner = new FakeInnerTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: result.capabilities!,
			pendingInput: result.pendingInput,
		});
		const keys: string[] = [];
		adapter.start(
			(key) => keys.push(key),
			() => {},
		);
		inner.onInput?.("[C");
		adapter.pauseForSuspend();
		adapter.resumeAfterSuspend();
		inner.onInput?.("!");
		adapter.stop();
		assert.equal(keys.join(""), `${expected}[C!`);
		assert.equal(stream.stdin.listenerCount("data"), 0);
		assert.equal(stream.stdin.isRaw, false);
	});

	it("keeps typeahead on timeout and treats DA1 before hello as the v1 fallback sentinel", async () => {
		const stream = makeFakeStream();
		const first = probeTspSupport({ env: {}, stream, timeoutMs: 20 });
		stream.stdin.emit("data", 'before\x1b[?1;cafter\x1b_tsp;r;{"r":"hello","v":1}\x1b\\!');
		assert.deepEqual(await first, { supported: false, reason: "da1-without-hello", pendingInput: "beforeafter!" });
		const second = probeTspSupport({ env: {}, stream, timeoutMs: 10 });
		stream.stdin.emit("data", "draft\x1b");
		assert.deepEqual(await second, { supported: false, reason: "timeout", pendingInput: "draft\x1b" });
	});

	it("ignores malformed wire capabilities without turning controls into keys or losing valid updates", async () => {
		const stream = makeFakeStream();
		const probe = probeTspSupport({ env: {}, stream, timeoutMs: 200 });
		for (const fields of [
			{ kinds: 123 },
			{ features: [1] },
			{ v: 2 },
			{ credits: 0 },
			{ apc: -1 },
			{ cols: 1.2 },
			{ dark: "false" },
			{ cell: { w: 0, h: 9 } },
		]) {
			stream.stdin.emit("data", `\x1b_tsp;r;${JSON.stringify({ r: "hello", v: 1, ...fields })}\x1b\\`);
		}
		stream.stdin.emit("data", "\x1b[?62;c");
		assert.deepEqual(await probe, { supported: false, reason: "da1-without-hello" });
		const inner = new FakeInnerTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, cols: 100 }),
		});
		const keys: string[] = [];
		let resizes = 0;
		adapter.start(
			(data) => keys.push(data),
			() => resizes++,
		);
		try {
			inner.onInput?.('\x1b_tsp;r;{"r":"hello","v":2,"cols":1}\x1b\\');
			inner.onInput?.('\x1b_tsp;e;{"ev":"resize","cols":-10}\x1b\\');
			inner.onInput?.('\x1b_tsp;e;{"ev":"resize","cols":81,"cell":{"w":"bad","h":17}}\x1b\\');
			inner.onInput?.('\x1b_tsp;e;{"ev":"features","features":[9]}\x1b\\');
			assert.equal(adapter.columns, 100);
			assert.equal(adapter.capabilities.features.size, 0);
			inner.onInput?.('z\x1b_tsp;e;{"ev":"resize","cols":88,"cell":{"w":8.5,"h":17}}\x1b\\');
			assert.equal(resizes, 1);
			assert.equal(adapter.columns, 88);
			assert.equal(adapter.capabilities.cell?.w, 8.5);
			assert.deepEqual(keys, ["z"]);
		} finally {
			adapter.stop();
		}
	});

	it("falls back immediately when DA1 answers without a TSP reply", async () => {
		const stream = makeFakeStream();
		const promise = probeTspSupport({ env: {}, stream, timeoutMs: 10 });
		stream.stdin.emit("data", "draft\x1b[?62;c");
		const result = await promise;
		assert.equal(result.supported, false);
		assert.equal(result.reason, "da1-without-hello");
		assert.equal(result.pendingInput, "draft");
	});

	it("disables TSP when TERN_TSP=0 or inside tmux without @tern-tsp", async () => {
		const stream = makeFakeStream();
		const disabled = await probeTspSupport({ env: { TERN_TSP: "0" }, stream });
		assert.equal(disabled.supported, false);
		assert.equal(stream.writes.length, 0);

		let restored = false;
		const noTmux = await probeTspSupport({
			env: { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%1" },
			stream,
			tmuxOps: {
				showTernTspOption: () => "",
				setAllowSetTitle: () => {
					restored = true;
				},
			},
		});
		assert.equal(noTmux.supported, false);
		assert.equal(restored, false);
	});

	it("supports tmux @tern-tsp handshake and restores allow-set-title on adapter stop", async () => {
		const stream = makeFakeStream();
		const tmuxCalls: string[] = [];
		const tmuxOps = {
			showTernTspOption: () => "1",
			setAllowSetTitle: (pane: string, value: "off" | "unset") => {
				tmuxCalls.push(`${pane}:${value}`);
			},
		};
		const probePromise = probeTspSupport({
			env: { TMUX: "/tmp/tmux/1", TMUX_PANE: "%4" },
			stream,
			tmuxOps,
			timeoutMs: 200,
		});
		// In tmux mode, hello must not carry DA1.
		assert.ok(!stream.writes[0]?.endsWith("\x1b[c"));
		stream.stdin.emit("data", 'one\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","cols":90}\x1b\\two');
		const res = await probePromise;
		assert.equal(res.pendingInput, "onetwo");
		assert.equal(res.supported, true);
		assert.deepEqual(tmuxCalls, ["%4:off"]);

		const inner = new FakeInnerTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: res.capabilities!,
			tmuxPaneToRestore: res.tmuxPaneToRestore,
			tmuxOps,
		});
		const keys: string[] = [];
		const events: string[] = [];
		let resizes = 0;
		adapter.onTspEvent((ev) => events.push(ev.ev));
		adapter.start(
			(k) => keys.push(k),
			() => {
				resizes += 1;
			},
		);
		inner.onInput?.('x\x1b_tsp;e;{"ev":"resize","cols":140}\x1b\\y');
		assert.equal(keys.join(""), "xy");
		assert.deepEqual(events, ["resize"]);
		assert.equal(resizes, 1);
		assert.equal(adapter.capabilities.cols, 140);

		adapter.stop();
		assert.deepEqual(tmuxCalls, ["%4:off", "%4:unset"]);
		assert.equal(inner.stopped, true);
	});

	it("wraps a real ProcessTerminal without recursion and demuxes TSP ahead of StdinBuffer", () => {
		const origWrite = process.stdout.write.bind(process.stdout);
		const origSetRaw = process.stdin.setRawMode;
		process.stdout.write = (() => true) as typeof process.stdout.write;
		process.stdin.setRawMode = undefined as unknown as typeof process.stdin.setRawMode;
		const inner = new ProcessTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, cols: 100 }),
		});
		const keys: string[] = [];
		const events: string[] = [];
		adapter.onTspEvent((ev) => events.push(ev.ev));
		try {
			adapter.start(
				(data) => keys.push(data),
				() => {},
			);
			// Simulate raw stdin containing both keypresses and a TSP event.
			process.stdin.emit("data", 'a\x1b_tsp;e;{"ev":"ack","sf":"s1","s":1}\x1b\\b');
			assert.equal(keys.join(""), "ab");
			assert.deepEqual(events, ["ack"]);
		} finally {
			adapter.stop();
			process.stdout.write = origWrite;
			process.stdin.setRawMode = origSetRaw;
		}
	});

	it("invokes beforeDrainHook before inner drainInput so TSP closes surfaces before draining", async () => {
		const order: string[] = [];
		const inner = new FakeInnerTerminal();
		inner.drainInput = async () => {
			order.push("inner-drain");
		};
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1 }),
		});
		adapter.setBeforeDrainHook(() => order.push("close-surfaces"));
		await adapter.drainInput();
		assert.deepEqual(order, ["close-surfaces", "inner-drain"]);
	});

	it("encodes valid JSON frames via encodeTspFrame", () => {
		const wire = encodeTspFrame("s1", 1, [["set", "n1", { text: "hello" }]]);
		assert.ok(wire.startsWith("\x1b_tsp;f;"));
		assert.ok(wire.endsWith("\x1b\\"));
		const caps = normalizeTspCapabilities({ r: "hello", v: 1 });
		assert.equal(caps.credits, 2);
	});

	it("waits for delayed DA1 after hello so DA1 does not leak into stdin", async () => {
		const stream = makeFakeStream();
		const promise = probeTspSupport({ env: {}, stream, timeoutMs: 300 });
		stream.stdin.emit("data", '\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","cols":100}\x1b\\');

		let settled = false;
		void promise.then(() => {
			settled = true;
		});
		// Wait past the old 50ms race window; probe must still be listening for DA1.
		await new Promise((r) => setTimeout(r, 70));
		assert.equal(settled, false);

		stream.stdin.emit("data", "\x1b[?62;52;c");
		const result = await promise;
		assert.equal(result.supported, true);
		assert.equal(result.reason, "hello-and-da1");
	});

	it("reflects TSP resize in adapter.columns, supports double start(), non-ProcessTerminal suspend, and restoreOnExit", () => {
		const tmuxCalls: string[] = [];
		const hooks: string[] = [];
		const inner = new FakeInnerTerminal();
		let restoreCalled = false;
		inner.restoreOnExit = () => {
			restoreCalled = true;
		};
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, cols: 110 }),
			tmuxPaneToRestore: "%9",
			tmuxOps: {
				showTernTspOption: () => "1",
				setAllowSetTitle: (pane, value) => tmuxCalls.push(`${pane}:${value}`),
			},
		});
		adapter.setBeforeDrainHook(() => hooks.push("close"));
		const keys: string[] = [];
		adapter.start(
			(d) => keys.push(d),
			() => {},
		);
		// Calling start() twice must be idempotent.
		adapter.start(
			(d) => keys.push(d),
			() => {},
		);
		assert.equal(adapter.columns, 110);
		inner.onInput?.('\x1b_tsp;e;{"ev":"resize","cols":150}\x1b\\');
		assert.equal(adapter.columns, 150);

		// pauseForSuspend / resumeAfterSuspend work uniformly on non-ProcessTerminal terminals.
		inner.stopped = false;
		adapter.pauseForSuspend();
		assert.equal(inner.stopped, true);
		adapter.resumeAfterSuspend();
		inner.onInput?.("k");
		assert.equal(keys.join(""), "k");

		// restoreOnExit closes surfaces and restores tmux allow-set-title.
		adapter.restoreOnExit("", "");
		assert.deepEqual(hooks, ["close"]);
		assert.deepEqual(tmuxCalls, ["%9:unset"]);
		assert.equal(restoreCalled, true);
		adapter.stop();
		// Already restored in restoreOnExit; stop() must not call tmux unset twice.
		assert.deepEqual(tmuxCalls, ["%9:unset"]);
	});
});
