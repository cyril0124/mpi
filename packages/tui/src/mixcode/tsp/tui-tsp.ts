/**
 * TuiTspRenderer: Tern Surface Protocol renderer extending TuiBase.
 *
 * Keeps `mode: "regular"` so TuiMode union types need no edits, while
 * exposing `isTspRenderer()` for MixCode bridges. Manages inline + overlay screen
 * surfaces, credits flow control, blob deduplication, suspend/resume, and clean
 * exit draining.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Component, OverlayOptions, TUI, TuiMode, TuiStopOptions } from "../../tui.ts";
import { TuiBase } from "../../tui.ts";
import { TspDocumentDiffer } from "./diff.ts";
import { INLINE_SCROLL_SHEET, InlineScrollMemory } from "./inline-scroll.ts";
import {
	encodeTspBlobsQuery,
	encodeTspCloseSurface,
	encodeTspFrame,
	encodeTspMessage,
	encodeTspOpenSurface,
	encodeTspStylesheet,
	hashTspBlob,
} from "./protocol.ts";
import type { TspTerminalAdapter } from "./terminal-adapter.ts";
import {
	isTspRenderable,
	type TspEvent,
	type TspFrameOp,
	type TspNode,
	type TspOpenSurfaceOptions,
	type TspRegionDocument,
	type TspRenderContext,
	type TspReply,
} from "./types.ts";

export interface TspOverlaySnapshot {
	readonly component: Component;
	readonly options?: OverlayOptions;
	readonly hidden: boolean;
}

export interface TspSurfaceProvider {
	/** Build the main inline surface document (main / dock / layer / focusId / settleIds). */
	buildInlineDocument(context: TspRenderContext, overlays: readonly TspOverlaySnapshot[]): TspRegionDocument;
	/** Optional active screen-over-inline document (e.g. MixCode Home). */
	buildScreenDocument?(
		context: TspRenderContext,
		overlays: readonly TspOverlaySnapshot[],
	): TspRegionDocument | undefined;
	/** Optional stylesheets sent once when a surface opens. */
	getStylesheets?(): readonly { readonly name: string; readonly css: string }[];
	/** Handle incoming TSP events (edit, undo, send, select, activate, action, toggle, change...). */
	handleTspEvent?(event: TspEvent): void;
	/** Optional notification when Tern acknowledges a drawn inline surface frame. */
	onInlineFrameAck?(surfaceId: string, seq: number): void;
}

export interface TuiTspRendererOptions {
	readonly surfaceId?: string;
	readonly screenSurfaceId?: string;
	readonly title?: string;
	readonly chat?: boolean;
	readonly font?: "sans" | "mono";
	readonly recordPath?: string;
	/** Fallback delay (ms) before resending a TERN_BLOB_DIR blob in-band if Tern never replies to `q:blobs`. */
	readonly blobQueryFallbackMs?: number;
}

interface PendingBlobEntry {
	readonly bytes: Uint8Array;
	readonly mime?: string;
	timer?: ReturnType<typeof setTimeout>;
}

interface WireChunk {
	readonly wire: string;
	readonly verb: string;
	readonly params: Record<string, string>;
	readonly body: unknown;
}

interface InlineSurfaceState {
	readonly surfaceId: string;
	readonly differ: TspDocumentDiffer;
	seq: number;
	lastAckedSeq: number;
	pendingFlush: boolean;
	pendingExtraOps: TspFrameOp[];
	/** True after this surface has been opened on Tern (live or closed with `keep:true`). */
	openedOnce: boolean;
	/** True when this surface is currently closed in scrollback and can be re-opened via `adopt:true`. */
	adoptable: boolean;
	/** True while an optimistic `adopt:true` has not yet been confirmed by an ack or error. */
	pendingAdopt: boolean;
	/** True once stylesheets have been sent for this surface instance. */
	stylesSent: boolean;
	/** Last-sent dynamic per-frame stylesheets (`TspRegionDocument.stylesheets`) keyed by name. */
	readonly dynamicStyles: Map<string, string>;
}

const TSP_RENDERER_BRAND = Symbol("mixcode.tui.tsp");
const DEFAULT_BLOB_QUERY_FALLBACK_MS = 250;
/** Cap retained per-tab inline surface states in Tern's pane scrollback to stay well under the 64 MiB surface budget. */
const MAX_RETAINED_INLINE_SURFACES = 8;

export class TuiTspRenderer extends TuiBase {
	readonly [TSP_RENDERER_BRAND] = true;
	readonly mode: TuiMode = "regular";

	private readonly adapter: TspTerminalAdapter;
	private readonly defaultInlineSurfaceId: string;
	private readonly screenSurfaceId: string;
	private readonly surfaceTitle: string;
	private readonly surfaceChat: boolean;
	private readonly surfaceFont: "sans" | "mono";
	private readonly recordPath: string | undefined;
	private readonly recordStartMs = Date.now();
	private readonly blobQueryFallbackMs: number;

	private provider: TspSurfaceProvider | undefined;
	private readonly inlineSurfaces = new Map<string, InlineSurfaceState>();
	private readonly scrollMemory?: InlineScrollMemory;
	private activeInline: InlineSurfaceState;
	/** Inline surface id currently live on Tern, distinct from `activeInline` while a switch waits for its first frame. */
	private liveInlineSurfaceId: string | undefined;
	private readonly screenDiffer: TspDocumentDiffer;

	private inlineOpen = false;
	private screenOpen = false;
	private screenLiveOnTern = false;
	private screenChatMode = true;
	private screenInlineMode = true;
	private suspended = false;
	private screenWasSuspended = false;
	private screenSeq = 0;
	private screenLastAckedSeq = 0;
	private pendingScreenFlush = false;
	private pendingScreenExtraOps: TspFrameOp[] = [];
	private suspendAckWaiters: Array<{
		readonly surfaces: Map<string, number>;
		readonly resolve: () => void;
	}> = [];
	private sentBlobs = new Set<string>();
	private pendingBlobs = new Map<string, PendingBlobEntry>();
	private blobQueryTimedOut = false;
	private unsubscribeEvents: (() => void) | undefined;
	private unsubscribeReplies: (() => void) | undefined;

	constructor(
		terminal: TspTerminalAdapter,
		showHardwareCursor?: boolean,
		logDirectory?: string,
		options: TuiTspRendererOptions = {},
	) {
		super(terminal, showHardwareCursor, logDirectory);
		this.adapter = terminal;
		this.defaultInlineSurfaceId = options.surfaceId ?? "mpi-main";
		this.screenSurfaceId = options.screenSurfaceId ?? "mpi-screen";
		this.surfaceTitle = options.title ?? "mpi";
		this.surfaceChat = options.chat ?? true;
		const { features, kinds } = terminal.capabilities;
		if (
			this.surfaceChat &&
			features.has("adopt") &&
			features.has("styles") &&
			features.has("scroll") &&
			kinds.has("scroll") &&
			kinds.has("el")
		) {
			this.scrollMemory = new InlineScrollMemory();
		}
		this.surfaceFont = options.font ?? "sans";
		this.recordPath = options.recordPath ?? process.env.TERN_TSP_RECORD;
		this.blobQueryFallbackMs = options.blobQueryFallbackMs ?? DEFAULT_BLOB_QUERY_FALLBACK_MS;
		this.activeInline = this.createInlineSurfaceState(this.defaultInlineSurfaceId);
		this.inlineSurfaces.set(this.defaultInlineSurfaceId, this.activeInline);
		this.screenDiffer = new TspDocumentDiffer(this.screenSurfaceId);
	}

	private createInlineSurfaceState(surfaceId: string): InlineSurfaceState {
		return {
			surfaceId,
			differ: new TspDocumentDiffer(surfaceId),
			seq: 0,
			lastAckedSeq: 0,
			pendingFlush: false,
			pendingExtraOps: [],
			openedOnce: false,
			adoptable: false,
			pendingAdopt: false,
			stylesSent: false,
			dynamicStyles: new Map(),
		};
	}

	private get inlineSurfaceId(): string {
		return this.activeInline.surfaceId;
	}

	private get inlineDiffer(): TspDocumentDiffer {
		return this.activeInline.differ;
	}

	get capabilities() {
		return this.adapter.capabilities;
	}

	getInlineSurfaceId(): string {
		return this.activeInline.surfaceId;
	}

	getInlineSurfaceSeq(): number {
		return this.activeInline.seq;
	}

	getScreenSurfaceId(): string {
		return this.screenSurfaceId;
	}

	isSuspended(): boolean {
		return this.suspended;
	}

	/** Whether Tern supports keeping closed inline surfaces in scrollback and re-adopting them. */
	supportsInlineAdopt(): boolean {
		return this.capabilities.features.has("adopt");
	}

	private getInlineInFlight(state: InlineSurfaceState = this.activeInline): number {
		return Math.max(0, state.seq - state.lastAckedSeq);
	}

	private getScreenInFlight(): number {
		return Math.max(0, this.screenSeq - this.screenLastAckedSeq);
	}

	private supportsStyles(): boolean {
		const caps = this.capabilities;
		if (caps.hasExplicitFeatures) {
			return caps.features.has("styles");
		}
		return caps.features.has("styles") || caps.features.size === 0;
	}

	private collectStylesheets(surfaceId: string, out: WireChunk[]): void {
		if (!this.supportsStyles()) return;
		const sheets = this.provider?.getStylesheets?.() ?? [];
		for (const sheet of sheets) {
			const wire = encodeTspStylesheet(surfaceId, sheet.name, sheet.css, this.capabilities.apc);
			out.push({ wire, verb: "s", params: {}, body: { sf: surfaceId, name: sheet.name, css: sheet.css } });
		}
	}

	private emitStylesheets(surfaceId: string): void {
		const chunks: WireChunk[] = [];
		this.collectStylesheets(surfaceId, chunks);
		this.writeWireBatch(chunks);
	}

	setSurfaceProvider(provider: TspSurfaceProvider | undefined): void {
		this.provider = provider;
		if (this.inlineOpen && this.liveInlineSurfaceId === this.activeInline.surfaceId) {
			this.emitStylesheets(this.inlineSurfaceId);
			this.activeInline.stylesSent = true;
		}
		if (this.screenOpen) {
			this.emitStylesheets(this.screenSurfaceId);
		}
		if (this.inlineOpen || this.screenOpen) {
			this.requestRender();
		}
	}

	/**
	 * Switch the active inline surface to `surfaceId` using Tern's `adopt:true`
	 * retention when supported, so switching back to a previously visited tab keeps
	 * its `main` transcript intact on Tern and only resends `dock` + `layer` + deltas.
	 *
	 * Returns `true` if the active inline surface changed (or was freshly bound).
	 */
	switchInlineSurface(surfaceId: string): boolean {
		if (!this.supportsInlineAdopt()) return false;
		if (surfaceId === this.activeInline.surfaceId) {
			this.touchInlineSurface(this.activeInline);
			return false;
		}

		let next = this.inlineSurfaces.get(surfaceId);
		if (!next) {
			next = this.createInlineSurfaceState(surfaceId);
			this.inlineSurfaces.set(surfaceId, next);
		}
		const outgoing = this.activeInline;
		this.touchInlineSurface(next);
		this.activeInline = next;
		if (
			this.scrollMemory &&
			!this.scrollMemory.measuring &&
			this.liveInlineSurfaceId === outgoing.surfaceId &&
			!this.screenLiveOnTern &&
			!this.suspended &&
			outgoing.dynamicStyles.has(INLINE_SCROLL_SHEET)
		) {
			this.scrollMemory.capture(outgoing.surfaceId, () => this.requestRender());
			this.flushScrollMeasurement(outgoing);
		}

		// Evict oldest background surfaces beyond the retention cap so Tern's 64 MiB pane
		// surface budget is not consumed by abandoned tabs.
		this.evictExcessInlineSurfaces();

		if (!this.inlineOpen) {
			return true;
		}

		// Opening or adopting an inline surface discards any covering screen surface in Tern.
		if (this.screenOpen) {
			this.screenOpen = false;
			this.pendingScreenFlush = false;
			this.pendingScreenExtraOps = [];
			this.screenLastAckedSeq = this.screenSeq;
			this.screenDiffer.reset();
		}

		// Defer writing `tsp;o` until `flushInlineFrame()` so `o` (+ `s`) and the first `f`
		// arrive in one PTY write and Tern never paints an intermediate frame missing `dock`/`layer`.
		this.prepareInlineActivation(next);
		return true;
	}

	/**
	 * Drop cached state for a closed tab's inline surface. If the surface is sitting closed
	 * in Tern's scrollback and not currently live, it will be cleaned up naturally on exit
	 * or evicted when newer tabs take its slot; we never disturb the live surface here.
	 */
	disposeInlineSurface(surfaceId: string): void {
		this.scrollMemory?.forget(surfaceId);
		if (surfaceId === this.activeInline.surfaceId) {
			this.activeInline.adoptable = false;
			return;
		}
		this.inlineSurfaces.delete(surfaceId);
	}

	private flushScrollMeasurement(state: InlineSurfaceState): void {
		if (this.suspended || this.screenLiveOnTern || this.getInlineInFlight(state) >= this.capabilities.credits) return;
		const measure = this.scrollMemory?.takeMeasurement(state.surfaceId);
		if (measure) this.writeFrameNow(state.surfaceId, ++state.seq, [measure]);
	}

	private touchInlineSurface(state: InlineSurfaceState): void {
		this.inlineSurfaces.delete(state.surfaceId);
		this.inlineSurfaces.set(state.surfaceId, state);
	}

	private evictExcessInlineSurfaces(): void {
		while (this.inlineSurfaces.size > MAX_RETAINED_INLINE_SURFACES) {
			let evicted = false;
			for (const [id] of this.inlineSurfaces) {
				if (id === this.activeInline.surfaceId || id === this.liveInlineSurfaceId) continue;
				this.inlineSurfaces.delete(id);
				evicted = true;
				break;
			}
			if (!evicted) break;
		}
	}

	private discardInlineSurface(state: InlineSurfaceState): void {
		// Tern can drop a tab's anchor while the renderer is still running, even under Home.
		// Invalidate the terminal copy, not the renderer's lifetime. The next inline frame
		// reopens it atomically with the document, after any covering screen has closed.
		if (this.liveInlineSurfaceId === state.surfaceId) this.liveInlineSurfaceId = undefined;
		state.openedOnce = false;
		state.adoptable = false;
		state.pendingAdopt = false;
		state.stylesSent = false;
		state.dynamicStyles.clear();
		this.prepareInlineActivation(state);
		if (state === this.activeInline && this.inlineOpen) this.requestRender(true);
	}

	private prepareInlineActivation(state: InlineSurfaceState): void {
		if (this.liveInlineSurfaceId === state.surfaceId) return;
		state.lastAckedSeq = state.seq;
		state.pendingFlush = false;
		state.pendingExtraOps = [];
		const canAdopt = state.adoptable && this.supportsInlineAdopt();
		if (canAdopt) {
			// Adopted surfaces keep `main` and stylesheets, but Tern dropped `dock`/`layer` on close.
			state.differ.markGone(["dock", "layer"]);
		} else {
			state.differ.reset();
		}
	}

	private collectInlineActivation(state: InlineSurfaceState, out: WireChunk[]): void {
		if (this.liveInlineSurfaceId && this.liveInlineSurfaceId !== state.surfaceId) {
			// Tern's next `o` automatically closes the outgoing inline surface with `keep:true`,
			// keeping its `main` in scrollback while dropping `dock` and `layer`.
			const outgoing = this.inlineSurfaces.get(this.liveInlineSurfaceId);
			if (outgoing?.openedOnce) {
				outgoing.adoptable = true;
				outgoing.pendingAdopt = false;
				outgoing.pendingFlush = false;
				outgoing.pendingExtraOps = [];
				outgoing.lastAckedSeq = outgoing.seq;
				outgoing.differ.markGone(["dock", "layer"]);
			}
		}

		state.lastAckedSeq = state.seq;
		state.pendingFlush = false;
		const canAdopt = state.adoptable && this.supportsInlineAdopt();
		if (canAdopt) {
			state.adoptable = false;
			state.pendingAdopt = true;
			const opts: TspOpenSurfaceOptions = {
				id: state.surfaceId,
				adopt: true,
				title: this.surfaceTitle,
				chat: this.surfaceChat,
				font: this.surfaceFont,
			};
			const wire = encodeTspOpenSurface(opts, this.capabilities.apc);
			out.push({ wire, verb: "o", params: {}, body: opts });
			if (!state.stylesSent) {
				this.collectStylesheets(state.surfaceId, out);
				state.stylesSent = true;
			}
		} else {
			state.openedOnce = true;
			state.adoptable = false;
			state.pendingAdopt = false;
			const opts: TspOpenSurfaceOptions = {
				id: state.surfaceId,
				mode: "inline",
				title: this.surfaceTitle,
				chat: this.surfaceChat,
				font: this.surfaceFont,
			};
			const wire = encodeTspOpenSurface(opts, this.capabilities.apc);
			out.push({ wire, verb: "o", params: {}, body: opts });
			this.collectStylesheets(state.surfaceId, out);
			state.stylesSent = true;
			state.dynamicStyles.clear();
		}
		this.liveInlineSurfaceId = state.surfaceId;
		this.screenLiveOnTern = false;
	}

	/** Queue a one-shot `reveal` op on the inline surface (e.g. tab scroll anchor restore). */
	revealNode(nodeId: string, position: "start" | "end" | "nearest" = "start", scheduleRender = true): void {
		this.activeInline.pendingExtraOps.push(["reveal", nodeId, position]);
		if (scheduleRender) this.requestRender();
	}

	/** Queue a one-shot `reveal` op on the screen surface (e.g. Agents selected row). */
	revealScreenNode(nodeId: string, position: "start" | "end" | "nearest" = "nearest", scheduleRender = true): void {
		this.pendingScreenExtraOps.push(["reveal", nodeId, position]);
		if (scheduleRender) this.requestRender();
	}

	/**
	 * Suspend active surfaces so the pane returns to the grid (external editor / Ctrl+Z).
	 * Synchronous variant for signals (`Ctrl+Z`); interactive child-process callers
	 * (like `$EDITOR`) should prefer {@link suspendSurfaceAndDrain} so Tern's `ack`
	 * for the `["suspend"]` frame is consumed before releasing stdin to the child.
	 */
	suspendSurface(): void {
		if (!this.inlineOpen || this.suspended) return;
		this.sendSuspendFrames();
		this.adapter.pauseForSuspend();
		// Release SIGTSTP ownership so the default signal disposition stops the process.
		this.setTerminalOwnership(false);
	}

	/**
	 * Suspend active surfaces, wait until Tern acknowledges the `["suspend"]` frame(s)
	 * (plus a brief idle quiet period) while our TSP demux is still consuming stdin,
	 * and only then pause stdin for the child process (`vim`/`nvim`/`nano`).
	 *
	 * Without waiting for the suspend `ack`, Tern's reply
	 * `\x1b_tsp;e;{"ev":"ack","sf":"mpi-main","s":N}\x1b\\` lands in the child editor's
	 * stdin immediately after spawn — where vim executes the `a` in `"ack"` to enter
	 * insert mode and types `k","sf":"mpi-main","s":N}"` straight into the buffer.
	 */
	async suspendSurfaceAndDrain(maxWaitMs = 250, quietMs = 25): Promise<void> {
		if (!this.inlineOpen || this.suspended) return;
		const expected = this.sendSuspendFrames();

		// Wait while our TSP demux is still attached to stdin so every in-flight `ack`
		// (including the ack for `["suspend"]`) is consumed cleanly instead of leaking.
		await new Promise<void>((resolve) => {
			let settled = false;
			let quietTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(hardTimer);
				if (quietTimer) clearTimeout(quietTimer);
				const idx = this.suspendAckWaiters.indexOf(waiter);
				if (idx !== -1) this.suspendAckWaiters.splice(idx, 1);
				resolve();
			};
			const waiter = {
				surfaces: expected,
				resolve: () => {
					// Give any trailing events emitted right beside the ack a brief moment to drain.
					if (quietTimer) clearTimeout(quietTimer);
					quietTimer = setTimeout(finish, quietMs);
				},
			};
			const hardTimer = setTimeout(finish, maxWaitMs);
			this.suspendAckWaiters.push(waiter);
			if (expected.size === 0) waiter.resolve();
		});

		if (!this.stopped && this.suspended) {
			this.adapter.pauseForSuspend();
			this.setTerminalOwnership(false);
		}
	}

	private sendSuspendFrames(): Map<string, number> {
		this.suspended = true;
		this.screenWasSuspended = this.screenOpen || this.screenLiveOnTern;
		const expected = new Map<string, number>();
		if (this.screenOpen || this.screenLiveOnTern) {
			const seq = ++this.screenSeq;
			expected.set(this.screenSurfaceId, seq);
			this.writeFrameNow(this.screenSurfaceId, seq, [["suspend"]]);
		}
		const liveState = this.liveInlineSurfaceId ? this.inlineSurfaces.get(this.liveInlineSurfaceId) : undefined;
		if (liveState) {
			const inlineSeq = ++liveState.seq;
			expected.set(liveState.surfaceId, inlineSeq);
			this.writeFrameNow(liveState.surfaceId, inlineSeq, [["suspend"]]);
		}
		return expected;
	}

	/** Resume previously suspended surfaces without discarding Tern's live document trees. */
	resumeSurface(): void {
		if (!this.inlineOpen || !this.suspended) return;
		this.adapter.resumeAfterSuspend();
		this.setTerminalOwnership(true);
		this.suspended = false;
		// Advance ack watermarks past any suspend frames whose acks arrived while stdin was paused.
		const liveState = this.liveInlineSurfaceId ? this.inlineSurfaces.get(this.liveInlineSurfaceId) : undefined;
		if (liveState) {
			liveState.lastAckedSeq = liveState.seq;
			this.writeFrameNow(liveState.surfaceId, ++liveState.seq, [["resume"]]);
		}
		if (this.screenWasSuspended && this.screenOpen) {
			this.screenLastAckedSeq = this.screenSeq;
			this.writeFrameNow(this.screenSurfaceId, ++this.screenSeq, [["resume"]]);
		}
		this.screenWasSuspended = false;
		this.requestRender();
	}

	/**
	 * Open (or reconfigure) the screen-over-inline surface (used by MixCode Home & Agents).
	 * Switching `chat` / `inline` sends a replacement `tsp;o` (which replaces only the screen
	 * surface while leaving the inline chat surface intact).
	 */
	openScreenSurface(title?: string, options?: { readonly chat?: boolean; readonly inline?: boolean }): void {
		if (!this.inlineOpen) return;
		const wantChat = options?.chat ?? true;
		const wantInline = (options?.inline ?? wantChat) && this.capabilities.features.has("inline");
		const needsOpen = !this.screenOpen || this.screenChatMode !== wantChat || this.screenInlineMode !== wantInline;
		if (needsOpen) {
			this.screenOpen = true;
			this.screenLiveOnTern = true;
			this.screenChatMode = wantChat;
			this.screenInlineMode = wantInline;
			// Keep `screenSeq` monotonic across close/reopen so stale acks from a prior
			// screen surface instance can never advance this instance's credit window.
			this.screenLastAckedSeq = this.screenSeq;
			this.pendingScreenFlush = false;
			this.pendingScreenExtraOps = [];
			this.screenDiffer.reset();
			const opts: TspOpenSurfaceOptions = {
				id: this.screenSurfaceId,
				mode: "screen",
				title: title ?? `${this.surfaceTitle} Home`,
				chat: wantChat,
				...(wantInline ? { inline: true } : {}),
				font: this.surfaceFont,
			};
			const wire = encodeTspOpenSurface(opts, this.capabilities.apc);
			this.writeWire(wire, "o", {}, opts);
			this.emitStylesheets(this.screenSurfaceId);
		}
		this.requestRender();
	}

	/** Close the screen-over-inline surface, instantly revealing the intact inline chat surface. */
	closeScreenSurface(): void {
		if (!this.screenOpen && !this.screenLiveOnTern) return;
		this.screenOpen = false;
		this.screenLiveOnTern = false;
		this.pendingScreenFlush = false;
		this.pendingScreenExtraOps = [];
		this.screenLastAckedSeq = this.screenSeq;
		this.screenDiffer.reset();
		const wire = encodeTspCloseSurface(this.screenSurfaceId, false, this.capabilities.apc);
		this.writeWire(wire, "x", {}, { id: this.screenSurfaceId, keep: false });
		this.requestRender();
	}

	protected override beforeTerminalStart(): void {
		this.unsubscribeEvents?.();
		this.unsubscribeReplies?.();
		this.unsubscribeEvents = this.adapter.onTspEvent((event) => this.handleIncomingEvent(event));
		this.unsubscribeReplies = this.adapter.onTspReply((reply) => this.handleIncomingReply(reply));
		this.adapter.setBeforeDrainHook(() => this.closeAllSurfaces(true));
	}

	protected override afterTerminalStart(): void {
		this.openInlineSurface();
	}

	protected override beforeTerminalStop(_options: TuiStopOptions): void {
		this.adapter.setBeforeDrainHook(undefined);
		this.closeAllSurfaces(true);
		this.clearPendingBlobs();
		this.unsubscribeEvents?.();
		this.unsubscribeEvents = undefined;
		this.unsubscribeReplies?.();
		this.unsubscribeReplies = undefined;
	}

	protected override resetRenderState(): void {
		// Tern keeps the live TSP document trees across `requestRender(true)` and
		// `suspend`/`resume`; only drop our differ cache when a surface is not open
		// (real resets happen on open/close/gone). Resetting while open would re-emit
		// `["add","main",...]` against an existing surface and trigger duplicate-id errors.
		if (!this.inlineOpen) this.inlineDiffer.reset();
		if (!this.screenOpen) this.screenDiffer.reset();
	}

	/** Close surfaces before draining stdin (TSP spec requirement so replies never leak to shell). */
	async stopAndDrain(keep = true): Promise<void> {
		this.closeAllSurfaces(keep);
		this.adapter.setBeforeDrainHook(undefined);
		await this.adapter.drainInput(200, 30);
		this.stop();
	}

	private openInlineSurface(): void {
		if (this.inlineOpen) return;
		this.inlineOpen = true;
		this.suspended = false;
		this.prepareInlineActivation(this.activeInline);
		const chunks: WireChunk[] = [];
		this.collectInlineActivation(this.activeInline, chunks);
		this.writeWireBatch(chunks);
	}

	private closeAllSurfaces(keepInline: boolean): void {
		this.scrollMemory?.clear();
		if (this.screenOpen || this.screenLiveOnTern) {
			this.screenOpen = false;
			this.screenLiveOnTern = false;
			this.pendingScreenFlush = false;
			this.pendingScreenExtraOps = [];
			this.screenLastAckedSeq = this.screenSeq;
			const wire = encodeTspCloseSurface(this.screenSurfaceId, false, this.capabilities.apc);
			this.writeWire(wire, "x", {}, { id: this.screenSurfaceId, keep: false });
			this.screenDiffer.reset();
		}
		if (this.inlineOpen) {
			this.inlineOpen = false;
			this.suspended = false;
			this.activeInline.pendingFlush = false;
			this.activeInline.pendingExtraOps = [];
			this.activeInline.lastAckedSeq = this.activeInline.seq;
			this.activeInline.adoptable = false;
			this.activeInline.pendingAdopt = false;
			const closeId = this.liveInlineSurfaceId;
			this.liveInlineSurfaceId = undefined;
			if (closeId) {
				const wire = encodeTspCloseSurface(closeId, keepInline, this.capabilities.apc);
				this.writeWire(wire, "x", {}, { id: closeId, keep: keepInline });
			}
			this.activeInline.differ.reset();
		}
		for (const [id, state] of this.inlineSurfaces) {
			if (id !== this.activeInline.surfaceId) {
				state.adoptable = false;
				state.pendingAdopt = false;
				state.differ.reset();
			}
		}
	}

	private clearPendingBlobs(): void {
		for (const entry of this.pendingBlobs.values()) {
			if (entry.timer) clearTimeout(entry.timer);
		}
		this.pendingBlobs.clear();
		this.blobQueryTimedOut = false;
	}

	private handleIncomingReply(reply: TspReply): void {
		this.recordMessage("in", "r", {}, reply);

		if (reply.r !== "blobs" || !Array.isArray(reply.have)) return;
		for (const id of reply.have) {
			if (typeof id !== "string") continue;
			const pending = this.pendingBlobs.get(id);
			if (!pending) continue;
			if (pending.timer) clearTimeout(pending.timer);
			this.pendingBlobs.delete(id);
			this.sentBlobs.add(id);
		}

		// Empty replies have no request ID. Only a single outstanding query
		// before the first timeout can be identified without guessing.
		if (reply.have.length === 0 && !this.blobQueryTimedOut && this.pendingBlobs.size === 1) {
			for (const [id, pending] of this.pendingBlobs) this.sendBlobInBand(id, pending.bytes, pending.mime);
		}
		if (this.pendingBlobs.size === 0) {
			this.blobQueryTimedOut = false;
		}
	}

	private handleIncomingEvent(event: TspEvent): void {
		this.recordMessage("in", "e", {}, event);
		if (this.scrollMemory?.receive(event)) {
			this.requestRender();
			return;
		}

		if (event.ev === "error" && process.env.PI_TSP_DEBUG === "1") {
			try {
				process.stderr.write(`[pi-tsp] error: ${JSON.stringify(event)}\n`);
			} catch {
				// Ignore stderr write errors.
			}
		}

		if (event.ev === "ack") {
			const ackSeq = typeof event.s === "number" ? event.s : undefined;
			const maxCredits = Math.max(1, this.capabilities.credits);
			if (event.sf === this.inlineSurfaceId) {
				const state = this.activeInline;
				const previousAck = state.lastAckedSeq;
				if (ackSeq !== undefined) {
					state.lastAckedSeq = Math.max(state.lastAckedSeq, Math.min(ackSeq, state.seq));
				} else {
					state.lastAckedSeq = Math.min(state.seq, state.lastAckedSeq + 1);
				}
				if (state.lastAckedSeq > previousAck) {
					state.pendingAdopt = false;
					if (this.scrollMemory?.ack(state.surfaceId, state.lastAckedSeq)) this.requestRender();
				}
				if (state.pendingFlush && this.getInlineInFlight(state) < maxCredits) {
					state.pendingFlush = false;
					this.flushInlineFrame();
				}
				this.provider?.onInlineFrameAck?.(state.surfaceId, state.lastAckedSeq);
			} else if (event.sf === this.screenSurfaceId) {
				if (ackSeq !== undefined) {
					this.screenLastAckedSeq = Math.max(this.screenLastAckedSeq, Math.min(ackSeq, this.screenSeq));
				} else {
					this.screenLastAckedSeq = Math.min(this.screenSeq, this.screenLastAckedSeq + 1);
				}
				if (this.pendingScreenFlush && this.getScreenInFlight() < maxCredits) {
					this.pendingScreenFlush = false;
					this.flushScreenFrame();
				}
			} else if (typeof event.sf === "string") {
				const bg = this.inlineSurfaces.get(event.sf);
				if (bg) {
					if (ackSeq !== undefined) {
						bg.lastAckedSeq = Math.max(bg.lastAckedSeq, Math.min(ackSeq, bg.seq));
					} else {
						bg.lastAckedSeq = Math.min(bg.seq, bg.lastAckedSeq + 1);
					}
				}
			}
			if (this.scrollMemory?.measuring && this.liveInlineSurfaceId && event.sf === this.liveInlineSurfaceId) {
				const outgoing = this.inlineSurfaces.get(this.liveInlineSurfaceId);
				if (outgoing) this.flushScrollMeasurement(outgoing);
			}
			if (this.suspendAckWaiters.length > 0 && typeof event.sf === "string") {
				const waiterSeq = ackSeq ?? Number.POSITIVE_INFINITY;
				for (const waiter of [...this.suspendAckWaiters]) {
					const needed = waiter.surfaces.get(event.sf);
					if (needed !== undefined && waiterSeq >= needed) {
						waiter.surfaces.delete(event.sf);
						if (waiter.surfaces.size === 0) {
							waiter.resolve();
						}
					}
				}
			}
			return;
		}

		if (event.ev === "gone" && Array.isArray(event.ids)) {
			const ids = event.ids as string[];
			if (event.sf === undefined) {
				// A failed adopt has no sf. A late failure must not reset a newer live document.
				for (const id of ids) {
					const state = this.inlineSurfaces.get(id);
					if (state && (state.pendingAdopt || this.liveInlineSurfaceId !== id)) {
						this.discardInlineSurface(state);
					}
				}
			} else if (event.sf === this.screenSurfaceId) {
				if (ids.includes(this.screenSurfaceId)) {
					this.screenOpen = false;
					this.screenLiveOnTern = false;
					this.screenDiffer.reset();
				} else {
					this.screenDiffer.markGone(ids);
				}
			} else if (typeof event.sf === "string") {
				const state = this.inlineSurfaces.get(event.sf);
				if (state) {
					if (ids.includes(state.surfaceId)) this.discardInlineSurface(state);
					else state.differ.markGone(ids);
				}
			}
		}

		if (event.ev === "resize" || event.ev === "theme" || event.ev === "motion") {
			if (event.ev === "theme" && typeof event.dark === "boolean") {
				// Forward TSP theme changes through the standard CSI ?997;1/2n report
				// so `ThemeController` (auto dark/light themes) stays in sync with Tern.
				this.injectInput(event.dark ? "\x1b[?997;1n" : "\x1b[?997;2n");
			}
			this.requestRender();
		}

		this.provider?.handleTspEvent?.(event);
	}

	private createRenderContext(): TspRenderContext {
		const caps = this.capabilities;
		const cols = Math.max(1, caps.cols || this.adapter.columns || 80);
		const rows = Math.max(1, this.adapter.rows || 24);
		return {
			cols,
			rows,
			dark: caps.dark,
			reduceMotion: caps.reduceMotion,
			hour12: caps.hour12,
			capabilities: caps,
			registerBlob: (bytes, mime) => this.ensureBlobSent(bytes, mime),
		};
	}

	private sendBlobInBand(id: string, bytes: Uint8Array, mime?: string): void {
		const pending = this.pendingBlobs.get(id);
		if (pending) {
			if (pending.timer) clearTimeout(pending.timer);
			this.pendingBlobs.delete(id);
		}
		if (this.sentBlobs.has(id)) return;
		this.sentBlobs.add(id);
		const base64 = Buffer.from(bytes).toString("base64");
		const validMime = mime && /^[!-:<-~]+$/.test(mime) ? mime : undefined;
		const wire = encodeTspMessage("b", base64, {
			params: validMime ? { mime: validMime } : undefined,
			apcLimit: this.capabilities.apc,
		});
		const params: Record<string, string> = validMime ? { mime: validMime } : {};
		this.writeWire(wire, "b", params, this.recordPath ? base64 : undefined);
	}

	private ensureBlobSent(bytes: Uint8Array, mime?: string): string {
		const id = hashTspBlob(bytes);
		if (this.sentBlobs.has(id) || this.pendingBlobs.has(id)) return id;

		// Fast path: write into Tern's local blob cache when TERN_BLOB_DIR is present,
		// then verify via `q:blobs` and wait for Tern's `r:blobs` `have` confirmation.
		// If Tern does not confirm `have` (or never replies), fall back to in-band `b`.
		const blobDir = process.env.TERN_BLOB_DIR;
		if (blobDir) {
			try {
				const target = path.join(blobDir, id);
				if (!fs.existsSync(target)) {
					const tmp = path.join(blobDir, `${id}.tmp${process.pid}`);
					fs.writeFileSync(tmp, bytes);
					fs.renameSync(tmp, target);
				}
				const entry: PendingBlobEntry = { bytes, mime };
				entry.timer = setTimeout(() => {
					if (this.stopped || this.pendingBlobs.get(id) !== entry) return;
					this.blobQueryTimedOut = true;
					this.sendBlobInBand(id, bytes, mime);
				}, this.blobQueryFallbackMs);
				entry.timer.unref?.();
				this.pendingBlobs.set(id, entry);
				const wire = encodeTspBlobsQuery([id]);
				this.writeWire(wire, "q", {}, { q: "blobs", ids: [id] });
				return id;
			} catch {
				// Fall through to in-band base64 blob frame.
			}
		}

		this.sendBlobInBand(id, bytes, mime);
		return id;
	}

	private buildDefaultInlineDocument(context: TspRenderContext): TspRegionDocument {
		const main: TspNode[] = [];
		for (let i = 0; i < this.children.length; i++) {
			const child = this.children[i]!;
			if (isTspRenderable(child)) {
				const rendered = child.renderTsp(context);
				if (rendered) {
					if (Array.isArray(rendered)) main.push(...rendered);
					else main.push(rendered as TspNode);
				}
				continue;
			}
			const lines = child.render(context.cols);
			if (lines.length > 0) {
				main.push({ id: `child.${i}`, k: "rows", p: { lines, cols: context.cols } });
			}
		}
		const layer: TspNode[] = [];
		const overlays = this.getOverlayEntries();
		for (let i = 0; i < overlays.length; i++) {
			const entry = overlays[i]!;
			if (entry.hidden) continue;
			const ovWidth = Math.max(20, context.cols - 4);
			const lines = entry.component.render(ovWidth);
			layer.push({
				id: `ov.${i}`,
				k: "overlay",
				p: { anchor: "center", modal: !entry.options?.nonCapturing },
				c: [{ id: `ov.${i}.rows`, k: "rows", p: { lines, cols: ovWidth } }],
			});
		}
		return { main, layer };
	}

	protected override doRender(): void {
		if (this.stopped || !this.inlineOpen || this.suspended) return;
		if (this.screenOpen) {
			this.flushScreenFrame();
			return;
		}
		this.flushInlineFrame();
	}

	private getVisibleTrackedOverlays(context: TspRenderContext): TspOverlaySnapshot[] {
		return this.getOverlayEntries().filter(
			(o) => !o.hidden && (!o.options?.visible || o.options.visible(context.cols, context.rows)),
		);
	}

	/**
	 * Render a TUI overlay component with `terminal.rows` slightly reduced by Tern's
	 * overlay card outer/inner vertical chrome (~2 rows), so full-height TUI overlays
	 * like `/diff` size their box cleanly inside the card without clipping their footer.
	 */
	withOverlayRowInset<T>(insetRows: number, fn: () => T): T {
		this.adapter.setOverlayRowDelta(insetRows);
		try {
			return fn();
		} finally {
			this.adapter.setOverlayRowDelta(0);
		}
	}

	private flushInlineFrame(): void {
		// A delayed inline ack can release a queued flush after Home has opened.
		if (this.stopped || !this.inlineOpen || this.screenOpen || this.suspended || this.scrollMemory?.measuring) return;
		const maxCredits = Math.max(1, this.capabilities.credits);
		const initialNeedsActivate = this.liveInlineSurfaceId !== this.activeInline.surfaceId;
		if (!initialNeedsActivate && this.getInlineInFlight(this.activeInline) >= maxCredits) {
			this.activeInline.pendingFlush = true;
			return;
		}
		const context = this.createRenderContext();
		const visibleOverlays = this.getVisibleTrackedOverlays(context);
		let doc = this.provider
			? this.provider.buildInlineDocument(context, visibleOverlays)
			: this.buildDefaultInlineDocument(context);
		const state = this.activeInline;
		const needsActivate = this.liveInlineSurfaceId !== state.surfaceId;
		if (!needsActivate && this.getInlineInFlight(state) >= maxCredits) {
			state.pendingFlush = true;
			return;
		}
		if (this.scrollMemory) {
			doc = this.scrollMemory.project(doc, state.surfaceId, state.seq + 1, needsActivate, state.pendingExtraOps);
		}
		const ops = state.differ.diff(doc);
		if (state.pendingExtraOps.length > 0) {
			ops.push(...state.pendingExtraOps);
			state.pendingExtraOps = [];
		}

		const chunks: WireChunk[] = [];
		if (needsActivate) {
			this.collectInlineActivation(state, chunks);
		} else if (this.screenLiveOnTern) {
			this.screenLiveOnTern = false;
			const closeWire = encodeTspCloseSurface(this.screenSurfaceId, false, this.capabilities.apc);
			chunks.push({ wire: closeWire, verb: "x", params: {}, body: { id: this.screenSurfaceId, keep: false } });
		}
		this.collectDynamicStylesheets(state, doc.stylesheets, chunks);
		if (chunks.length === 0 && ops.length === 0) return;

		if (ops.length > 0) {
			const seq = ++state.seq;
			const wire = encodeTspFrame(state.surfaceId, seq, ops, this.capabilities.apc);
			chunks.push({ wire, verb: "f", params: {}, body: { sf: state.surfaceId, s: seq, ops } });
		}
		this.writeWireBatch(chunks);
	}

	private collectDynamicStylesheets(
		state: InlineSurfaceState,
		desired: TspRegionDocument["stylesheets"],
		out: WireChunk[],
	): void {
		if (!this.supportsStyles()) return;
		const nextNames = new Set<string>();
		if (desired) {
			for (const sheet of desired) {
				if (!sheet.name) continue;
				nextNames.add(sheet.name);
				if (state.dynamicStyles.get(sheet.name) === sheet.css) continue;
				const wire = encodeTspStylesheet(state.surfaceId, sheet.name, sheet.css, this.capabilities.apc);
				out.push({ wire, verb: "s", params: {}, body: { sf: state.surfaceId, name: sheet.name, css: sheet.css } });
				if (sheet.css.length > 0) state.dynamicStyles.set(sheet.name, sheet.css);
				else state.dynamicStyles.delete(sheet.name);
			}
		}
		for (const existing of [...state.dynamicStyles.keys()]) {
			if (nextNames.has(existing)) continue;
			const wire = encodeTspStylesheet(state.surfaceId, existing, "", this.capabilities.apc);
			out.push({ wire, verb: "s", params: {}, body: { sf: state.surfaceId, name: existing, css: "" } });
			state.dynamicStyles.delete(existing);
		}
	}

	private flushScreenFrame(): void {
		if (this.stopped || !this.screenOpen || this.suspended) return;
		const maxCredits = Math.max(1, this.capabilities.credits);
		if (this.getScreenInFlight() >= maxCredits) {
			this.pendingScreenFlush = true;
			return;
		}
		const context = this.createRenderContext();
		const visibleOverlays = this.getVisibleTrackedOverlays(context);
		const doc = this.provider?.buildScreenDocument?.(context, visibleOverlays);
		if (!doc) return;
		const ops = this.screenDiffer.diff(doc);
		if (this.pendingScreenExtraOps.length > 0) {
			ops.push(...this.pendingScreenExtraOps);
			this.pendingScreenExtraOps = [];
		}
		if (ops.length === 0) return;

		this.writeFrameNow(this.screenSurfaceId, ++this.screenSeq, ops);
	}

	private writeFrameNow(surfaceId: string, seq: number, ops: readonly TspFrameOp[]): void {
		const wire = encodeTspFrame(surfaceId, seq, ops, this.capabilities.apc);
		this.writeWire(wire, "f", {}, { sf: surfaceId, s: seq, ops });
	}

	private writeWire(wire: string, verb: string, params: Record<string, string>, body: unknown): void {
		this.adapter.write(wire);
		this.recordMessage("out", verb, params, body);
	}

	private writeWireBatch(chunks: readonly WireChunk[]): void {
		if (chunks.length === 0) return;
		const combined = chunks.length === 1 ? chunks[0]!.wire : chunks.map((chunk) => chunk.wire).join("");
		this.adapter.write(combined);
		for (const chunk of chunks) {
			this.recordMessage("out", chunk.verb, chunk.params, chunk.body);
		}
	}

	private recordMessage(dir: "out" | "in", verb: string, params: Record<string, string>, body: unknown): void {
		if (!this.recordPath) return;
		try {
			fs.appendFileSync(
				this.recordPath,
				`${JSON.stringify({ t: Date.now() - this.recordStartMs, dir, verb, params, body })}\n`,
			);
		} catch {
			// Best-effort recording only.
		}
	}
}

export function isTspRenderer(tui: TUI | undefined): tui is TuiTspRenderer {
	return typeof tui === "object" && tui !== null && (tui as Partial<TuiTspRenderer>)[TSP_RENDERER_BRAND] === true;
}
