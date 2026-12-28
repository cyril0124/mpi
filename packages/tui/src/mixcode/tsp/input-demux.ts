/**
 * O(n) streaming demultiplexer that separates Tern Surface Protocol replies and
 * events (`ESC _ tsp;r|e;... ESC \` and Windows `ESC ] 877;tsp;r|e;... ST`) from
 * raw PTY stdin chunks without modifying upstream `stdin-buffer.ts`.
 *
 * Bracketed paste payloads (`ESC [ 200 ~ ... ESC [ 201 ~`) are forwarded verbatim
 * and never inspected for TSP framing, matching Tern's security contract.
 */

import { StringDecoder } from "node:string_decoder";
import { type ParsedTspIncoming, parseTspIncomingBody, parseTspIncomingRaw, type TspRecvVerb } from "./protocol.ts";

const ESC = "\x1b";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const APC_TSP_HEADER = "\x1b_tsp;";
const OSC_PASTE_HEADER = "\x1b]5522;";
const OSC_TSP_HEADER = "\x1b]877;tsp;";
const CONTROL_BOUNDARY = /[\x07\x18\x1a\x1b]/;
const DA1_REPLY = /^\x1b\[\?[\d;]*c/;
const DA1_PREFIX = /^\x1b\[\?[\d;]*$/;
/** Largest partial header we keep across chunk boundaries. */
const MAX_HEADER_LEN = OSC_TSP_HEADER.length;
// Tern sends events unchunked. Use its non-frame assembly budget as a local input limit.
const MAX_TSP_BYTES = 24 * 1024 * 1024;
const MAX_PASTE_PACKET_BYTES = 2 * 1024 * 1024;

export interface TspDemuxCallbacks {
	readonly onDeviceAttributes?: () => void;
	readonly onPastePacket?: (body: string) => void;
	readonly onPassthrough: (chunk: string) => void;
	readonly onTsp: (message: ParsedTspIncoming, raw: string) => void;
}

interface PendingChunkAssembly {
	readonly verb: TspRecvVerb;
	readonly id: string;
	body: string;
	size: number;
}

export class TspInputDemux {
	private readonly callbacks: TspDemuxCallbacks;
	private decoder = new StringDecoder("utf8");
	private mode: "normal" | "paste" | "apc-tsp" | "osc-tsp" | "osc-paste" = "normal";
	private pending = "";
	private controlBuf: string | undefined;
	private controlBytes = 0;
	private pasteTail = "";
	private assembly?: PendingChunkAssembly;

	constructor(callbacks: TspDemuxCallbacks) {
		this.callbacks = callbacks;
	}

	/** Feed raw stdin data (string or UTF-8 Buffer). */
	push(data: string | Buffer): void {
		const chunk = typeof data === "string" ? data : this.decoder.write(data);
		if (chunk.length === 0) return;

		const input = this.pending + chunk;
		this.pending = "";
		let pos = 0;

		while (pos < input.length) {
			if (this.mode === "paste") {
				const slice = input.slice(pos);
				const combined = this.pasteTail + slice;
				const endIdx = combined.indexOf(PASTE_END);
				if (endIdx === -1) {
					this.callbacks.onPassthrough(slice);
					this.pasteTail = combined.slice(Math.max(0, combined.length - (PASTE_END.length - 1)));
					return;
				}
				const endInSlice = endIdx - this.pasteTail.length + PASTE_END.length;
				const emitEnd = Math.max(0, endInSlice);
				if (emitEnd > 0) {
					this.callbacks.onPassthrough(slice.slice(0, emitEnd));
				}
				this.pasteTail = "";
				this.mode = "normal";
				pos += emitEnd;
				continue;
			}

			if (this.mode !== "normal") {
				// Escape sequences cannot occur unescaped in JSON. Recover at a new ESC
				// rather than swallowing the next key or the next frame with a broken one.
				const remaining = input.slice(pos);
				const boundary = remaining.search(CONTROL_BOUNDARY);
				const piece = boundary < 0 ? remaining : remaining.slice(0, boundary);
				const paste = this.mode === "osc-paste";
				if (this.controlBuf !== undefined) {
					this.controlBytes += Buffer.byteLength(piece);
					if (this.controlBytes > (paste ? MAX_PASTE_PACKET_BYTES : MAX_TSP_BYTES)) {
						// Keep scanning for the boundary after releasing the payload: the tail is not keyboard input.
						this.controlBuf = undefined;
						if (!paste) this.assembly = undefined;
					} else {
						this.controlBuf += piece;
					}
				}
				if (boundary < 0) return;
				if (boundary === remaining.length - 1 && remaining[boundary] === ESC) {
					this.pending = ESC;
					return;
				}
				const control = this.controlBuf;
				const osc = this.mode !== "apc-tsp";
				this.controlBuf = undefined;
				this.mode = "normal";
				pos += boundary;
				if (input[pos] === ESC && input[pos + 1] !== "\\") continue;
				const end = input[pos] === ESC ? "\x1b\\" : input[pos]!;
				pos += end.length;
				if (control !== undefined && (end.length === 2 || (osc && end === "\x07"))) {
					if (paste) {
						this.callbacks.onPastePacket?.(control.slice(OSC_PASTE_HEADER.length));
					} else {
						this.handleCompletedControlSequence(control + end);
					}
				}
				continue;
			}

			// Normal mode: scan for the next ESC in O(n).
			const escIdx = input.indexOf(ESC, pos);
			if (escIdx === -1) {
				this.callbacks.onPassthrough(input.slice(pos));
				return;
			}

			if (escIdx > pos) {
				this.callbacks.onPassthrough(input.slice(pos, escIdx));
				pos = escIdx;
			}

			const rest = input.slice(pos);

			if (rest.startsWith(PASTE_START)) {
				this.callbacks.onPassthrough(PASTE_START);
				this.mode = "paste";
				this.pasteTail = "";
				pos += PASTE_START.length;
				continue;
			}

			if (rest.startsWith(APC_TSP_HEADER)) {
				this.mode = "apc-tsp";
				this.controlBuf = APC_TSP_HEADER;
				this.controlBytes = APC_TSP_HEADER.length;
				pos += APC_TSP_HEADER.length;
				continue;
			}

			if (this.callbacks.onPastePacket && rest.startsWith(OSC_PASTE_HEADER)) {
				this.mode = "osc-paste";
				this.controlBuf = OSC_PASTE_HEADER;
				this.controlBytes = OSC_PASTE_HEADER.length;
				pos += OSC_PASTE_HEADER.length;
				continue;
			}

			if (rest.startsWith(OSC_TSP_HEADER)) {
				this.mode = "osc-tsp";
				this.controlBuf = OSC_TSP_HEADER;
				this.controlBytes = OSC_TSP_HEADER.length;
				pos += OSC_TSP_HEADER.length;
				continue;
			}

			if (this.callbacks.onDeviceAttributes) {
				const da1 = DA1_REPLY.exec(rest);
				if (da1) {
					this.callbacks.onDeviceAttributes();
					pos += da1[0].length;
					continue;
				}
				if (DA1_PREFIX.test(rest)) {
					this.pending = rest;
					return;
				}
			}

			// A partial control prefix may straddle two PTY reads.
			if (
				rest.length < MAX_HEADER_LEN &&
				(PASTE_START.startsWith(rest) ||
					APC_TSP_HEADER.startsWith(rest) ||
					OSC_TSP_HEADER.startsWith(rest) ||
					(this.callbacks.onPastePacket && OSC_PASTE_HEADER.startsWith(rest)))
			) {
				this.pending = rest;
				return;
			}

			// Regular escape sequence (CSI, Kitty key, OSC 7501, etc.): emit full chunk or ESC+next
			// together so callers without an outer StdinBuffer (e.g. non-ProcessTerminal) never see
			// `\x1b` split from `[B`.
			const nextEsc = input.indexOf(ESC, pos + 1);
			const end = nextEsc === -1 ? input.length : nextEsc;
			this.callbacks.onPassthrough(input.slice(pos, end));
			pos = end;
		}
	}

	private handleCompletedControlSequence(fullSeq: string): void {
		const raw = parseTspIncomingRaw(fullSeq);
		// Only TSP headers reach this path. Unknown verbs must never become keystrokes.
		const previous = this.assembly;
		this.assembly = undefined;
		if (!raw) return;

		const id = raw.params.c;
		const more = raw.params.m === "1";
		let body = raw.body;
		if (id) {
			// Transport permits one contiguous chunk sequence, not an open buffer per id.
			const matching = previous?.id === id && previous.verb === raw.verb ? previous : undefined;
			if (!matching && !more) return;
			const entry = matching ?? { id, verb: raw.verb, body: "", size: 0 };
			if (more) this.assembly = entry;
			if (entry.size > MAX_TSP_BYTES) return;
			entry.size += Buffer.byteLength(body);
			if (entry.size > MAX_TSP_BYTES) {
				// Retain the over-limit count until the final chunk so its tail cannot start a new event.
				entry.body = "";
				return;
			}
			entry.body += body;
			body = entry.body;
		}
		if (more) return;

		const parsed = parseTspIncomingBody(raw.verb, body);
		if (parsed) {
			this.callbacks.onTsp(parsed, fullSeq);
		}
	}

	/** Flush any buffered partial header (e.g. lone ESC from user keypress). */
	flushPending(): void {
		if (this.mode === "normal" && this.pending.length > 0) {
			const data = this.pending;
			this.pending = "";
			this.callbacks.onPassthrough(data);
		}
	}

	reset(): void {
		this.decoder = new StringDecoder("utf8");
		this.mode = "normal";
		this.pending = "";
		this.controlBuf = undefined;
		this.controlBytes = 0;
		this.pasteTail = "";
		this.assembly = undefined;
	}

	get hasPending(): boolean {
		return this.pending.length > 0 || this.controlBuf !== undefined;
	}
}
