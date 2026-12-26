import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeTspCapabilities, TspTerminalAdapter } from "../src/mixcode/tsp/terminal-adapter.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const b64 = (text: string) => Buffer.from(text).toString("base64");
const osc = (body: string) => `\x1b]5522;type=read:${body}\x1b\\`;
function offer(types: string, pw = b64("test-only")): string {
	return osc(`status=OK:pw=${pw}`) + osc(`status=DATA:mime=Lg==:pw=${pw};${b64(types)}`) + osc(`status=DONE:pw=${pw}`);
}

function harness() {
	const inner = new VirtualTerminal();
	const writes: string[] = [];
	inner.write = (data) => writes.push(data);
	const adapter = new TspTerminalAdapter(inner, { capabilities: normalizeTspCapabilities({ r: "hello", v: 1 }) });
	const output: string[] = [];
	const images: Uint8Array[] = [];
	let focus = "chat";
	adapter.setPasteTarget(() => {
		const owner = focus;
		return {
			isCurrent: () => owner === focus,
			isCancel: (key) => key === "cancel-command",
			text: (text) => output.push(`${owner}:${text}`),
			image:
				owner === "chat"
					? (bytes, mime) => {
							images.push(bytes);
							output.push(mime);
							return true;
						}
					: undefined,
			error: (message) => output.push(`error:${message}`),
		};
	});
	adapter.onTspEvent((event) => output.push(event.ev));
	adapter.start(
		(data) => output.push(data),
		() => {},
	);
	const send = (wire: string) => inner.sendInput(wire);
	const request = (index: number) => {
		const wire = writes.filter((w) => w.startsWith("\x1b]5522;"))[index]!;
		assert.match(wire, /:name=[A-Za-z0-9+/=]+/);
		assert.match(wire, /:pw=dGVzdC1vbmx5/);
		const id = /:id=([\w.-]+)/.exec(wire)?.[1];
		assert.ok(id);
		return { id, wire };
	};
	return {
		adapter,
		writes,
		send,
		output,
		images,
		request,
		setFocus: (next: string) => {
			focus = next;
		},
	};
}

describe("Tern OSC 5522 paste over the TSP terminal", () => {
	it("orders overlapping reads, UTF-8 fragments, keys and send without blocking frame acknowledgements", () => {
		const h = harness();
		assert.ok(h.writes.includes("\x1b[?5522h"));
		for (const char of offer("text/plain image/jpeg image/png\n")) h.send(char);
		const image = h.request(0);
		assert.ok(image.wire.includes(`;${b64("image/png")}`));
		h.send("x");
		h.send(offer("text/plain"));
		h.send('\x1b_tsp;e;{"ev":"ack","sf":"mpi-main","s":2}\x1b\\\r');
		const text = h.request(1);
		assert.notEqual(text.id, image.id);
		h.send('\x1b_tsp;e;{"ev":"send","sf":"mpi-main","id":"ed","text":""}\x1b\\');
		h.send(osc(`id=${text.id}:status=OK`));
		for (const byte of Buffer.from("中文"))
			h.send(osc(`id=${text.id}:status=DATA:mime=${b64("text/plain")};${Buffer.from([byte]).toString("base64")}`));
		h.send(osc(`id=${text.id}:status=DONE`));
		assert.deepEqual(h.output, ["ack"]);
		const bytes = Buffer.alloc(4096 * 513 + 17, 197);
		h.send(osc(`id=${image.id}:status=OK`));
		for (let i = 0; i < bytes.length; i += 4096) {
			const packet = osc(
				`id=${image.id}:status=DATA:mime=${b64("image/png")};${bytes.subarray(i, i + 4096).toString("base64")}`,
			);
			h.send(packet.slice(0, 81));
			h.send(packet.slice(81, -1));
			h.send(packet.slice(-1));
		}
		h.send(osc(`id=${image.id}:status=DONE`));
		assert.deepEqual(h.images, [bytes]);
		assert.deepEqual(h.output, ["ack", "image/png", "x", "chat:中文", "\r", "send"]);
		h.adapter.stop();
		assert.equal(h.writes.at(-1), "\x1b[?5522l");
	});

	it("treats bracketed data literally and requests only text for a dialog", () => {
		const h = harness();
		const literal = `\x1b[200~${offer("image/png")}\x1b[201~`;
		h.send(literal);
		assert.equal(h.output.join(""), literal);
		assert.deepEqual(h.writes, ["\x1b[?5522h"]);
		h.output.length = 0;
		h.setFocus("dialog");
		h.send(offer("image/png text/plain").replaceAll("\x1b\\", "\x07"));
		const { id, wire } = h.request(0);
		assert.ok(wire.includes(`;${b64("text/plain")}`));
		h.send(
			osc(`id=${id}:status=OK`) +
				osc(`id=${id}:status=DATA:mime=${b64("text/plain")};${b64("hello")}`) +
				osc(`id=${id}:status=DONE`),
		);
		assert.deepEqual(h.output, ["dialog:hello"]);
		h.adapter.stop();
	});

	it("cancels a pending paste on focus loss and never submits a partial draft on failure", () => {
		const h = harness();
		h.send(offer("image/png"));
		const first = h.request(0).id;
		h.send("\r");
		h.send(osc(`id=${first}:status=EPERM`));
		assert.equal(h.output.length, 1);
		assert.match(h.output[0]!, /^error:/);
		h.output.length = 0;
		h.send(offer("image/png"));
		const second = h.request(1).id;
		h.send("cancel-command");
		h.send(osc(`id=${second}:status=EPERM`));
		assert.equal(h.output.length, 1);
		assert.match(h.output[0]!, /^error:/);
		h.output.length = 0;
		h.send(offer("text/plain"));
		const third = h.request(2).id;
		h.send("queued");
		h.setFocus("dialog");
		h.send(osc(`id=${third}:status=OK`));
		h.send(osc(`id=${third}:status=DATA:mime=${b64("text/plain")};${b64("draft")}`));
		h.send(osc(`id=${third}:status=DONE`));
		h.send("next");
		assert.deepEqual(h.output, ["next"]);
		h.adapter.stop();
	});

	it("discards unrelated replies, failed reads and pending data across suspend and resume", () => {
		const h = harness();
		h.send(offer("image/png"));
		const { id } = h.request(0);
		h.send(osc("id=unrelated:status=DONE"));
		h.send("a");
		h.send(osc(`id=${id}:status=EPERM`));
		assert.match(h.output[0]!, /^error:/);
		assert.equal(h.output[1], "a");
		h.send(offer("image/png"));
		const pending = h.request(1).id;
		h.adapter.pauseForSuspend();
		assert.equal(h.writes.at(-1), "\x1b[?5522l");
		h.adapter.resumeAfterSuspend();
		assert.equal(h.writes.at(-1), "\x1b[?5522h");
		h.send(osc(`id=${pending}:status=OK`));
		h.send(osc(`id=${pending}:status=DONE`));
		h.send("b");
		assert.deepEqual(h.output.slice(1), ["a", "b"]);
		assert.equal(h.images.length, 0);
		h.adapter.stop();
	});
});
