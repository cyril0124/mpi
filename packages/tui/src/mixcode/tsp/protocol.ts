/**
 * Tern Surface Protocol (TSP) wire encoding, chunking, and content-addressed blobs.
 *
 * Framing: `ESC _ tsp;<verb>[;<key>=<value>]*;<body> ESC \`
 */

import { createHash } from "node:crypto";
import type { TspEvent, TspFrameOp, TspOpenSurfaceOptions, TspReply } from "./types.ts";

export const TSP_APC_PREFIX = "\x1b_tsp;";
export const TSP_ST = "\x1b\\";
export const TSP_DEFAULT_APC_LIMIT = 65_536;

export type TspSendVerb = "q" | "o" | "f" | "b" | "s" | "x";
export type TspRecvVerb = "r" | "e";

const PARAM_KEY = /^[A-Za-z0-9_-]+$/;

function isValidParamValue(value: string): boolean {
	return /^[!-:<-~]+$/.test(value);
}

/**
 * Returns true if `segment` starts with a parameter-shaped `key=value;` prefix
 * that Tern's parser would consume as a message parameter instead of body bytes.
 */
export function hasParameterPrefix(segment: string): boolean {
	const semi = segment.indexOf(";");
	if (semi <= 0) return false;
	const head = segment.slice(0, semi);
	const eq = head.indexOf("=");
	if (eq <= 0 || eq === head.length - 1) return false;
	const key = head.slice(0, eq);
	const value = head.slice(eq + 1);
	if (!PARAM_KEY.test(key)) return false;
	return isValidParamValue(value);
}

function isParamKeyByte(b: number): boolean {
	return (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39) || b === 0x5f || b === 0x2d;
}

function isParamValueByte(b: number): boolean {
	return b >= 0x21 && b <= 0x7e && b !== 0x3b;
}

function hasParameterPrefixAt(source: Buffer | string, start: number): boolean {
	const len = source.length;
	const codeAt = typeof source === "string" ? (i: number) => source.charCodeAt(i) : (i: number) => source[i]!;
	let i = start;
	while (i < len && isParamKeyByte(codeAt(i))) i++;
	if (i === start || i >= len || codeAt(i) !== 0x3d /* = */) return false;
	i++;
	const valStart = i;
	while (i < len && isParamValueByte(codeAt(i))) i++;
	return i > valStart && i < len && codeAt(i) === 0x3b /* ; */;
}

/**
 * Find a byte-safe split point <= `maxBytes` inside `utf8` that never splits a
 * multi-byte UTF-8 sequence and never leaves the next chunk starting with a
 * parameter-shaped `key=value;` segment.
 */
function findSafeChunkEnd(utf8: Buffer, offset: number, maxBytes: number): number {
	const remaining = utf8.length - offset;
	if (remaining <= maxBytes) return utf8.length;

	const limitEnd = offset + maxBytes;
	let end = limitEnd;
	// Step back off UTF-8 continuation bytes so we land on a character boundary <= limitEnd.
	while (end > offset && (utf8[end]! & 0xc0) === 0x80) {
		end--;
	}
	if (end === offset) {
		// Single character exceeds maxBytes; take the complete character so we still make progress.
		end = offset + 1;
		while (end < utf8.length && (utf8[end]! & 0xc0) === 0x80) {
			end++;
		}
		return end;
	}

	// Ensure the next chunk does not start with `key=value;`.
	let probe = end;
	while (probe > offset) {
		if (!hasParameterPrefixAt(utf8, probe)) {
			return probe;
		}
		probe--;
		while (probe > offset && (utf8[probe]! & 0xc0) === 0x80) {
			probe--;
		}
	}

	// Never exceed limitEnd; return the UTF-8 safe boundary `end` (<= limitEnd).
	return end;
}

/** ASCII counterpart to `findSafeChunkEnd` that slices the string directly without a UTF-8 Buffer copy. */
function findSafeAsciiChunkEnd(body: string, offset: number, maxChars: number): number {
	const remaining = body.length - offset;
	if (remaining <= maxChars) return body.length;
	const end = offset + maxChars;
	let probe = end;
	while (probe > offset) {
		if (!hasParameterPrefixAt(body, probe)) {
			return probe;
		}
		probe--;
	}
	return end;
}

let chunkSequenceCounter = 0;

function nextChunkId(): string {
	chunkSequenceCounter = (chunkSequenceCounter + 1) % 1_679_616;
	return `c${chunkSequenceCounter.toString(36)}`;
}

/**
 * Encode one TSP message, automatically splitting into `c=<id>;m=1` chunks when
 * the APC payload exceeds `apcLimit`.
 */
export function encodeTspMessage(
	verb: TspSendVerb,
	body: string,
	options?: {
		readonly params?: Readonly<Record<string, string>>;
		readonly apcLimit?: number;
		readonly chunkId?: string;
	},
): string {
	const apcLimit = Math.max(256, options?.apcLimit ?? TSP_DEFAULT_APC_LIMIT);
	const paramPairs: string[] = [];
	if (options?.params) {
		for (const [key, value] of Object.entries(options.params)) {
			if (!PARAM_KEY.test(key) || !isValidParamValue(value) || key === "c" || key === "m") {
				throw new Error("Invalid TSP parameter");
			}
			paramPairs.push(`${key}=${value}`);
		}
	}
	if (options?.chunkId !== undefined && !isValidParamValue(options.chunkId)) {
		throw new Error("Invalid TSP chunk parameter");
	}
	const paramPrefix = paramPairs.length > 0 ? `${paramPairs.join(";")};` : "";
	const bodyByteLen = Buffer.byteLength(body, "utf8");
	// Exact APC payload overhead (inside `ESC _` ... `ESC \`) for unchunked frame: `tsp;<verb>;<params>`.
	const singleHeaderBytes = Buffer.byteLength(`tsp;${verb};${paramPrefix}`, "utf8");

	if (singleHeaderBytes + bodyByteLen <= apcLimit) {
		return `${TSP_APC_PREFIX}${verb};${paramPrefix}${body}${TSP_ST}`;
	}

	const cid = options?.chunkId ?? nextChunkId();
	const out: string[] = [];
	const isAscii = bodyByteLen === body.length;
	const utf8 = isAscii ? undefined : Buffer.from(body, "utf8");
	const totalLen = isAscii ? body.length : utf8!.length;
	let offset = 0;
	let chunkIndex = 0;

	while (offset < totalLen) {
		// Exact header for this chunk assuming non-final (`m=1;` is 4 bytes longer than final).
		const baseHeaderParams: string[] = [`c=${cid}`, "m=1"];
		if (chunkIndex === 0 && paramPairs.length > 0) {
			baseHeaderParams.push(...paramPairs);
		}
		const nonFinalHeaderBytes = Buffer.byteLength(`tsp;${verb};${baseHeaderParams.join(";")};`, "utf8");
		// Check whether all remaining bytes fit into a final chunk (without `m=1;`).
		const finalHeaderParams: string[] = [`c=${cid}`];
		if (chunkIndex === 0 && paramPairs.length > 0) {
			finalHeaderParams.push(...paramPairs);
		}
		const finalHeaderBytes = Buffer.byteLength(`tsp;${verb};${finalHeaderParams.join(";")};`, "utf8");

		let end: number;
		if (finalHeaderBytes + (totalLen - offset) <= apcLimit) {
			end = totalLen;
		} else {
			const maxBodyBytes = apcLimit - nonFinalHeaderBytes;
			if (maxBodyBytes < 4) throw new RangeError("TSP parameters exceed the APC limit");
			end = isAscii
				? findSafeAsciiChunkEnd(body, offset, maxBodyBytes)
				: findSafeChunkEnd(utf8!, offset, maxBodyBytes);
		}

		const isLast = end >= totalLen;
		const piece = isAscii ? body.slice(offset, end) : utf8!.subarray(offset, end).toString("utf8");
		const headerParams = isLast ? finalHeaderParams : baseHeaderParams;
		out.push(`${TSP_APC_PREFIX}${verb};${headerParams.join(";")};${piece}${TSP_ST}`);
		offset = end;
		chunkIndex++;
	}

	return out.join("");
}

export function encodeTspHelloQuery(options?: {
	readonly app?: string;
	readonly ver?: string;
	readonly features?: readonly string[];
}): string {
	const payload: Record<string, unknown> = { q: "hello", v: [1] };
	if (options?.app) payload.app = options.app;
	if (options?.ver) payload.ver = options.ver;
	if (options?.features && options.features.length > 0) payload.features = [...options.features];
	return encodeTspMessage("q", JSON.stringify(payload));
}

export function encodeTspBlobsQuery(ids: readonly string[]): string {
	return encodeTspMessage("q", JSON.stringify({ q: "blobs", ids }));
}

export function encodeTspOpenSurface(options: TspOpenSurfaceOptions, apcLimit?: number): string {
	const payload: Record<string, unknown> = { id: options.id };
	if (options.mode !== undefined) payload.mode = options.mode;
	if (options.title !== undefined) payload.title = options.title;
	if (options.role !== undefined) payload.role = options.role;
	if (options.adopt !== undefined) payload.adopt = options.adopt;
	if (options.listen !== undefined) payload.listen = options.listen;
	if (options.closable !== undefined) payload.closable = options.closable;
	if (options.chat !== undefined) payload.chat = options.chat;
	if (options.inline !== undefined) payload.inline = options.inline;
	if (options.font !== undefined) payload.font = options.font;
	return encodeTspMessage("o", JSON.stringify(payload), { apcLimit });
}

export function encodeTspCloseSurface(id: string, keep = true, apcLimit?: number): string {
	return encodeTspMessage("x", JSON.stringify({ id, keep }), { apcLimit });
}

export function encodeTspFrame(surfaceId: string, seq: number, ops: readonly TspFrameOp[], apcLimit?: number): string {
	return encodeTspMessage("f", JSON.stringify({ sf: surfaceId, s: seq, ops }), { apcLimit });
}

export function encodeTspStylesheet(surfaceId: string, name: string, css: string, apcLimit?: number): string {
	return encodeTspMessage("s", JSON.stringify({ sf: surfaceId, name, css }), { apcLimit });
}

export function hashTspBlob(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function encodeTspBlob(
	bytes: Uint8Array,
	mime?: string,
	apcLimit?: number,
): { readonly id: string; readonly wire: string } {
	const id = hashTspBlob(bytes);
	const base64 = Buffer.from(bytes).toString("base64");
	const params = mime && isValidParamValue(mime) ? { mime } : undefined;
	return { id, wire: encodeTspMessage("b", base64, { params, apcLimit }) };
}

export interface ParsedTspRawMessage {
	readonly verb: TspRecvVerb;
	readonly params: Record<string, string>;
	readonly body: string;
}

export type ParsedTspIncoming =
	| { readonly kind: "reply"; readonly reply: TspReply }
	| { readonly kind: "event"; readonly event: TspEvent };

/**
 * Unwrap a complete incoming TSP control string (`ESC _ tsp;<r|e>[;k=v]*;<body> ESC \`
 * or Windows OSC 877 `ESC ] 877;tsp;<r|e>[;k=v]*;<body> (ESC \ | BEL)`), parsing any
 * leading `key=value;` parameters and returning the raw verb, params, and body.
 */
export function parseTspIncomingRaw(sequence: string): ParsedTspRawMessage | undefined {
	let content: string | undefined;
	if (sequence.startsWith("\x1b_tsp;") && sequence.endsWith("\x1b\\")) {
		content = sequence.slice(6, -2);
	} else if (sequence.startsWith("\x1b]877;tsp;")) {
		if (sequence.endsWith("\x1b\\")) {
			content = sequence.slice(10, -2);
		} else if (sequence.endsWith("\x07")) {
			content = sequence.slice(10, -1);
		}
	}
	if (!content || content.length < 3 || content[1] !== ";") return undefined;

	const verb = content[0];
	if (verb !== "r" && verb !== "e") return undefined;

	const params: Record<string, string> = {};
	let rest = content.slice(2);
	while (hasParameterPrefix(rest)) {
		const semi = rest.indexOf(";");
		const head = rest.slice(0, semi);
		const eq = head.indexOf("=");
		const key = head.slice(0, eq);
		const value = head.slice(eq + 1);
		params[key] = value;
		rest = rest.slice(semi + 1);
	}

	return { verb, params, body: rest };
}

function isStringList(value: unknown): boolean {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isPositiveInteger(value: unknown): boolean {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isValidCell(cell: unknown): boolean {
	if (cell === undefined) return true;
	if (!cell || typeof cell !== "object" || !("w" in cell) || !("h" in cell)) return false;
	return (
		typeof cell.w === "number" &&
		Number.isFinite(cell.w) &&
		cell.w > 0 &&
		typeof cell.h === "number" &&
		Number.isFinite(cell.h) &&
		cell.h > 0
	);
}

function isValidHello(reply: Record<string, unknown>): boolean {
	return (
		reply.v === 1 &&
		(reply.term === undefined || typeof reply.term === "string") &&
		(reply.ver === undefined || typeof reply.ver === "string") &&
		(reply.kinds === undefined || isStringList(reply.kinds)) &&
		(reply.features === undefined || isStringList(reply.features)) &&
		(reply.apc === undefined || isPositiveInteger(reply.apc)) &&
		(reply.credits === undefined || isPositiveInteger(reply.credits)) &&
		(reply.cols === undefined || isPositiveInteger(reply.cols)) &&
		isValidCell(reply.cell) &&
		(reply.dark === undefined || typeof reply.dark === "boolean") &&
		(reply.reduceMotion === undefined || typeof reply.reduceMotion === "boolean") &&
		(reply.hour12 === undefined || typeof reply.hour12 === "boolean")
	);
}

/** Parse a complete JSON body for a given incoming TSP verb (`r` or `e`). */
export function parseTspIncomingBody(verb: TspRecvVerb, body: string): ParsedTspIncoming | undefined {
	try {
		const parsed = JSON.parse(body) as Record<string, unknown>;
		if (typeof parsed !== "object" || parsed === null) return undefined;
		if (verb === "r" && typeof parsed.r === "string") {
			if (parsed.r === "hello" && !isValidHello(parsed)) return undefined;
			return { kind: "reply", reply: parsed as TspReply };
		}
		if (verb === "e" && typeof parsed.ev === "string") {
			if (parsed.ev === "resize" && (!isPositiveInteger(parsed.cols) || !isValidCell(parsed.cell))) return undefined;
			if (parsed.ev === "features" && !isStringList(parsed.features)) return undefined;
			return { kind: "event", event: parsed as TspEvent };
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/**
 * Parse a complete (unchunked) incoming TSP control string (`ESC _ tsp;<r|e>[;k=v]*;<json> ESC \`
 * or Windows OSC 877 `ESC ] 877;tsp;<r|e>[;k=v]*;<json> (ESC \ | BEL)`).
 */
export function parseTspIncoming(sequence: string): ParsedTspIncoming | undefined {
	const raw = parseTspIncomingRaw(sequence);
	if (!raw) return undefined;
	if (raw.params.m === "1") return undefined;
	return parseTspIncomingBody(raw.verb, raw.body);
}
