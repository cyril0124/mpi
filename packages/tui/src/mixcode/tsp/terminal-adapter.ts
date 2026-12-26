/**
 * TSP handshake probe and non-invasive Terminal decorator.
 *
 * Wraps any {@link Terminal} (typically {@link ProcessTerminal}) and intercepts
 * incoming `tsp;r`/`tsp;e` APC strings via {@link TspInputDemux}, forwarding every
 * other sequence unchanged.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { getKeybindings } from "../../keybindings.ts";
import type { ProgramStatus } from "../../program-status.ts";
import { ProcessTerminal, type Terminal } from "../../terminal.ts";
import { TspInputDemux } from "./input-demux.ts";
import { TspPasteReader, type TspPasteTarget } from "./paste.ts";
import { encodeTspHelloQuery, TSP_DEFAULT_APC_LIMIT } from "./protocol.ts";
import type { TspEvent, TspHelloCapabilities, TspHelloReplyRaw, TspReply } from "./types.ts";

export type { TspPasteTarget } from "./paste.ts";

const DA1_QUERY = "\x1b[c";
const DEFAULT_PROBE_TIMEOUT_MS = 1000;
const TMUX_PROBE_TIMEOUT_MS = 1000;
const PENDING_ESC_FLUSH_MS = 10;

function logTspProbeDiag(env: NodeJS.ProcessEnv, reason: string, extra?: Record<string, unknown>): void {
	const entry = {
		t: Date.now(),
		probe: reason,
		termProgram: env.TERM_PROGRAM,
		term: env.TERM,
		tmux: Boolean(env.TMUX),
		ssh: Boolean(env.SSH_CONNECTION || env.SSH_TTY),
		...extra,
	};
	const recordPath = env.TERN_TSP_RECORD;
	if (recordPath) {
		try {
			fs.appendFileSync(recordPath, `${JSON.stringify(entry)}\n`);
		} catch {
			// Best-effort diagnostic logging only.
		}
	}
	if (env.PI_TSP_DEBUG === "1") {
		try {
			process.stderr.write(`[pi-tsp] ${JSON.stringify(entry)}\n`);
		} catch {
			// Ignore stderr write errors.
		}
	}
}

export const DEFAULT_TSP_PROGRAM_FEATURES = ["edit", "undo", "send"] as const;

export function normalizeTspCapabilities(reply: TspHelloReplyRaw): TspHelloCapabilities {
	return {
		v: reply.v,
		term: reply.term ?? "tern",
		ver: reply.ver,
		kinds: new Set(reply.kinds ?? []),
		features: new Set(reply.features ?? []),
		hasExplicitFeatures: Array.isArray(reply.features),
		apc: typeof reply.apc === "number" && reply.apc > 0 ? reply.apc : TSP_DEFAULT_APC_LIMIT,
		credits: typeof reply.credits === "number" && reply.credits > 0 ? reply.credits : 2,
		cols: typeof reply.cols === "number" && reply.cols > 0 ? reply.cols : 80,
		cell: reply.cell,
		dark: reply.dark ?? true,
		reduceMotion: reply.reduceMotion ?? false,
		hour12: reply.hour12 ?? false,
	};
}

export interface TmuxOps {
	readonly showTernTspOption: () => string;
	readonly setAllowSetTitle: (pane: string, value: "off" | "unset") => void;
}

const defaultTmuxOps: TmuxOps = {
	showTernTspOption(): string {
		try {
			return execFileSync("tmux", ["show-options", "-qv", "@tern-tsp"], {
				encoding: "utf8",
				timeout: 500,
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
		} catch {
			return "";
		}
	},
	setAllowSetTitle(pane: string, value: "off" | "unset"): void {
		try {
			const args =
				value === "off"
					? ["set-option", "-p", "-t", pane, "allow-set-title", "off"]
					: ["set-option", "-pu", "-t", pane, "allow-set-title"];
			execFileSync("tmux", args, { timeout: 500, stdio: "ignore" });
		} catch {
			// Best-effort: ignore tmux errors on exit or detached panes.
		}
	},
};

export interface TspProbeStream {
	readonly stdin: NodeJS.EventEmitter & {
		readonly isTTY?: boolean;
		readonly isRaw?: boolean;
		setRawMode?: (mode: boolean) => void;
		setEncoding?: (encoding: BufferEncoding) => void;
		resume?: () => void;
		pause?: () => void;
	};
	readonly stdout: {
		readonly isTTY?: boolean;
		write: (data: string) => unknown;
	};
}

export interface TspProbeOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly stream?: TspProbeStream;
	readonly app?: string;
	readonly ver?: string;
	readonly features?: readonly string[];
	readonly timeoutMs?: number;
	readonly tmuxOps?: TmuxOps;
}

export interface TspProbeResult {
	readonly supported: boolean;
	readonly capabilities?: TspHelloCapabilities;
	/** Ordinary terminal input received while the probe owned stdin, excluding the DA1 sentinel. */
	readonly pendingInput?: string;
	/** Non-empty when tmux `allow-set-title` was disabled and must be restored on stop. */
	readonly tmuxPaneToRestore?: string;
	/** Diagnostic reason when probe succeeded or fell back. */
	readonly reason?: string;
}

/**
 * Determine whether the current terminal speaks TSP using the official `hello` +
 * DA1 handshake (or tmux `@tern-tsp` flow when running inside tmux).
 */
export async function probeTspSupport(options: TspProbeOptions = {}): Promise<TspProbeResult> {
	const env = options.env ?? process.env;
	if (env.TERN_TSP === "0" || env.PI_TSP === "0") {
		logTspProbeDiag(env, "disabled-by-env");
		return { supported: false, reason: "disabled-by-env" };
	}
	// Known non-TSP multiplexers where APC does not reach Tern.
	if (env.STY || env.ZELLIJ) {
		logTspProbeDiag(env, "unsupported-mux");
		return { supported: false, reason: "unsupported-mux" };
	}

	const stream: TspProbeStream = options.stream ?? {
		stdin: process.stdin,
		stdout: process.stdout,
	};
	if (!stream.stdin.isTTY || !stream.stdout.isTTY) {
		logTspProbeDiag(env, "not-tty");
		return { supported: false, reason: "not-tty" };
	}

	const tmuxOps = options.tmuxOps ?? defaultTmuxOps;
	const inTmux = Boolean(env.TMUX);
	let tmuxPaneToRestore: string | undefined;

	if (inTmux) {
		if (!tmuxOps.showTernTspOption()) {
			logTspProbeDiag(env, "tmux-no-tern-tsp-option");
			return { supported: false, reason: "tmux-no-tern-tsp-option" };
		}
		if (env.TMUX_PANE) {
			tmuxOps.setAllowSetTitle(env.TMUX_PANE, "off");
			tmuxPaneToRestore = env.TMUX_PANE;
		}
	}

	const wasRaw = Boolean(stream.stdin.isRaw);
	if (!wasRaw && stream.stdin.setRawMode) {
		stream.stdin.setRawMode(true);
	}
	stream.stdin.setEncoding?.("utf8");

	const timeoutMs = options.timeoutMs ?? (inTmux ? TMUX_PROBE_TIMEOUT_MS : DEFAULT_PROBE_TIMEOUT_MS);

	return new Promise<TspProbeResult>((resolve) => {
		let pendingInput = "";
		let helloCaps: TspHelloCapabilities | undefined;
		let sawDa1 = false;

		const finish = (reason: string) => {
			clearTimeout(timer);
			stream.stdin.pause?.();
			stream.stdin.removeListener("data", onData);
			demux.flushPending();
			const supported = helloCaps !== undefined;
			if (!wasRaw && stream.stdin.setRawMode) {
				try {
					stream.stdin.setRawMode(false);
				} catch {
					// Ignore if stdin closed.
				}
			}
			if (!supported && tmuxPaneToRestore) {
				tmuxOps.setAllowSetTitle(tmuxPaneToRestore, "unset");
				tmuxPaneToRestore = undefined;
			}
			logTspProbeDiag(env, reason, { supported, term: helloCaps?.term, ver: helloCaps?.ver, cols: helloCaps?.cols });
			resolve({
				supported,
				reason,
				...(helloCaps ? { capabilities: helloCaps, tmuxPaneToRestore } : {}),
				...(pendingInput ? { pendingInput } : {}),
			});
		};

		const demux = new TspInputDemux({
			onTsp(message) {
				// DA1 closes negotiation even if a later hello shares this read.
				if (!sawDa1 && message.kind === "reply" && message.reply.r === "hello") {
					helloCaps = normalizeTspCapabilities(message.reply as TspHelloReplyRaw);
				}
			},
			onDeviceAttributes: inTmux
				? undefined
				: () => {
						sawDa1 = true;
					},
			onPassthrough(chunk) {
				pendingInput += chunk;
			},
		});

		const onData = (data: string | Buffer) => {
			// Consume the whole read before handing off: keys can follow the final reply.
			demux.push(data);
			if (sawDa1) finish(helloCaps ? "hello-and-da1" : "da1-without-hello");
			else if (inTmux && helloCaps) finish("hello-tmux");
		};

		const timer = setTimeout(() => finish(helloCaps ? "hello" : "timeout"), timeoutMs);
		stream.stdin.on("data", onData);
		stream.stdin.resume?.();

		const hello = encodeTspHelloQuery({
			app: options.app ?? "mpi",
			ver: options.ver,
			features: options.features ?? DEFAULT_TSP_PROGRAM_FEATURES,
		});
		stream.stdout.write(inTmux ? hello : `${hello}${DA1_QUERY}`);
	});
}

export type TspIncomingListener = (event: TspEvent) => void;
export type TspReplyListener = (reply: TspReply) => void;

export interface TspTerminalAdapterOptions {
	readonly capabilities: TspHelloCapabilities;
	readonly tmuxPaneToRestore?: string;
	readonly tmuxOps?: TmuxOps;
	readonly pendingEscFlushMs?: number;
	readonly pendingInput?: string;
}

/**
 * Decorator around a {@link Terminal} that demultiplexes TSP replies/events out of
 * incoming input before forwarding normal terminal sequences to the TUI.
 */
export class TspTerminalAdapter implements Terminal {
	private readonly inner: Terminal;
	private _capabilities: TspHelloCapabilities;
	private readonly tmuxPaneToRestore?: string;
	private readonly tmuxOps: TmuxOps;
	private readonly pendingEscFlushMs: number;
	private pendingInput: string | undefined;
	private readonly eventListeners = new Set<TspIncomingListener>();
	private readonly replyListeners = new Set<TspReplyListener>();
	private demux?: TspInputDemux;
	private rawDemux?: TspInputDemux;
	private escFlushTimer?: ReturnType<typeof setTimeout>;
	private rawStdinListener?: (data: string | Buffer) => void;
	private beforeDrainHook?: () => void;
	private isProcessInner = false;
	private activeOnInput?: (data: string) => void;
	private activeOnResize?: () => void;
	private pausedForSuspend = false;
	private tmuxRestored = false;
	private overlayRowDelta = 0;
	private paste?: TspPasteReader;
	private pasteEnabled = false;

	constructor(inner: Terminal, options: TspTerminalAdapterOptions) {
		this.inner = inner;
		this._capabilities = options.capabilities;
		this.tmuxPaneToRestore = options.tmuxPaneToRestore;
		this.tmuxOps = options.tmuxOps ?? defaultTmuxOps;
		this.pendingEscFlushMs = options.pendingEscFlushMs ?? PENDING_ESC_FLUSH_MS;
		this.pendingInput = options.pendingInput;
		this.isProcessInner = inner instanceof ProcessTerminal;
	}

	get capabilities(): TspHelloCapabilities {
		return this._capabilities;
	}

	/** Opt in only for a surface that can accept enhanced pastes. */
	setPasteTarget(capture: () => TspPasteTarget): void {
		this.paste?.reset();
		this.paste = new TspPasteReader((data) => this.inner.write(data), capture);
		if (this.activeOnInput && !this.pausedForSuspend) this.enablePaste();
	}

	private enablePaste(): void {
		if (!this.paste || this.pasteEnabled) return;
		this.inner.write("\x1b[?5522h");
		this.pasteEnabled = true;
	}

	private disablePaste(): void {
		this.paste?.reset();
		if (this.pasteEnabled) this.inner.write("\x1b[?5522l");
		this.pasteEnabled = false;
	}

	private forwardInput(data: string): void {
		if (!this.paste?.busy) {
			this.activeOnInput?.(data);
			return;
		}
		const submit = getKeybindings().matches(data, "tui.input.submit");
		this.paste.defer(submit ? "submit" : "input", () => this.activeOnInput?.(data), data);
	}

	onTspEvent(listener: TspIncomingListener): () => void {
		this.eventListeners.add(listener);
		return () => {
			this.eventListeners.delete(listener);
		};
	}

	onTspReply(listener: TspReplyListener): () => void {
		this.replyListeners.add(listener);
		return () => {
			this.replyListeners.delete(listener);
		};
	}

	private handleDemuxTsp(message: { kind: "reply"; reply: TspReply } | { kind: "event"; event: TspEvent }): void {
		if (message.kind === "reply") {
			if (message.reply.r === "hello") {
				this._capabilities = normalizeTspCapabilities(message.reply as TspHelloReplyRaw);
			}
			for (const listener of this.replyListeners) listener(message.reply);
			return;
		}
		const event = message.event;
		this.updateCapabilitiesFromEvent(event);
		// Keep acknowledgements and resize live while user input waits for earlier paste bytes.
		if (
			this.paste?.busy &&
			["send", "edit", "undo", "action", "select", "activate", "change", "toggle", "focus", "hold"].includes(
				event.ev,
			)
		) {
			const submit = event.ev === "send" || event.act === "send-prompt";
			this.paste.defer(submit ? "submit" : "input", () => this.dispatchEvent(event));
			return;
		}
		this.dispatchEvent(event);
	}

	private dispatchEvent(event: TspEvent): void {
		for (const listener of this.eventListeners) listener(event);
	}

	private updateCapabilitiesFromEvent(event: TspEvent): void {
		if (event.ev === "resize" && typeof event.cols === "number") {
			this._capabilities = {
				...this._capabilities,
				cols: event.cols,
				cell: (event.cell as { w: number; h: number } | undefined) ?? this._capabilities.cell,
			};
		} else if (event.ev === "theme" && typeof event.dark === "boolean") {
			this._capabilities = { ...this._capabilities, dark: event.dark };
		} else if (event.ev === "motion" && typeof event.reduceMotion === "boolean") {
			this._capabilities = { ...this._capabilities, reduceMotion: event.reduceMotion };
		} else if (event.ev === "features") {
			this._capabilities = {
				...this._capabilities,
				features: new Set(event.features as string[]),
				hasExplicitFeatures: true,
			};
		}
	}

	/** Register a hook invoked immediately before `drainInput()` (e.g. closing TSP surfaces first). */
	setBeforeDrainHook(hook: (() => void) | undefined): void {
		this.beforeDrainHook = hook;
	}

	private clearEscTimer(): void {
		if (this.escFlushTimer) {
			clearTimeout(this.escFlushTimer);
			this.escFlushTimer = undefined;
		}
	}

	private scheduleEscFlush(target: TspInputDemux | undefined): void {
		this.clearEscTimer();
		if (target?.hasPending) {
			this.escFlushTimer = setTimeout(() => {
				this.escFlushTimer = undefined;
				target.flushPending();
			}, this.pendingEscFlushMs);
		}
	}

	private cleanupDemux(): void {
		this.disablePaste();
		this.clearEscTimer();
		if (this.rawStdinListener) {
			process.stdin.removeListener("data", this.rawStdinListener);
			this.rawStdinListener = undefined;
		}
		this.rawDemux?.reset();
		this.rawDemux = undefined;
		this.demux?.reset();
		this.demux = undefined;
	}

	private restoreTmuxAllowSetTitle(): void {
		if (this.tmuxPaneToRestore && !this.tmuxRestored) {
			this.tmuxRestored = true;
			this.tmuxOps.setAllowSetTitle(this.tmuxPaneToRestore, "unset");
		}
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		// Make repeated start() calls idempotent without leaking prior stdin listeners or timers.
		this.cleanupDemux();
		this.activeOnInput = onInput;
		const handleInnerResize = () => {
			const innerCols = this.inner.columns;
			if (typeof innerCols === "number" && innerCols > 0 && innerCols !== this._capabilities.cols) {
				this._capabilities = { ...this._capabilities, cols: innerCols };
			}
			onResize();
		};
		this.activeOnResize = onResize;
		this.pausedForSuspend = false;
		this.tmuxRestored = false;

		if (this.isProcessInner) {
			// On a live ProcessTerminal, intercept process.stdin ahead of StdinBuffer so
			// TSP APC frames are stripped in O(n) before StdinBuffer sees them, and
			// ProcessTerminal's decoded sequences pass straight through to `onInput`.
			const beforeListeners = new Set(process.stdin.listeners("data"));
			this.inner.start((data) => {
				this.forwardInput(data);
			}, handleInnerResize);
			// Sync with the live PTY column count immediately so sessions whose `hello`
			// omitted `cols` (or resized before `start()`) never stay stuck at 80 cols.
			const initialCols = this.inner.columns;
			if (typeof initialCols === "number" && initialCols > 0 && initialCols !== this._capabilities.cols) {
				this._capabilities = { ...this._capabilities, cols: initialCols };
			}
			const afterListeners = process.stdin.listeners("data");
			let innerListener: ((data: string | Buffer) => void) | undefined;
			for (const listener of afterListeners) {
				if (!beforeListeners.has(listener)) {
					innerListener = listener as (data: string | Buffer) => void;
					break;
				}
			}
			if (innerListener) {
				process.stdin.removeListener("data", innerListener);
				const rawDemux = new TspInputDemux({
					onPastePacket: (body) => this.paste?.receive(body),
					onTsp: (message) => {
						this.handleDemuxTsp(message);
						if (message.kind === "event" && message.event.ev === "resize") {
							onResize();
						}
					},
					onPassthrough: (chunk) => {
						innerListener(chunk);
					},
				});
				this.rawDemux = rawDemux;
				this.rawStdinListener = (data: string | Buffer) => {
					this.clearEscTimer();
					rawDemux.push(data);
					this.scheduleEscFlush(rawDemux);
				};
				process.stdin.on("data", this.rawStdinListener);
				this.enablePaste();
				const pendingInput = this.pendingInput;
				this.pendingInput = undefined;
				if (pendingInput) this.rawStdinListener(pendingInput);
			}
			return;
		}

		const demux = new TspInputDemux({
			onPastePacket: (body) => this.paste?.receive(body),
			onTsp: (message) => {
				this.handleDemuxTsp(message);
				if (message.kind === "event" && message.event.ev === "resize") {
					onResize();
				}
			},
			onPassthrough: (chunk) => {
				this.forwardInput(chunk);
			},
		});
		this.demux = demux;

		this.inner.start((data) => {
			this.clearEscTimer();
			demux.push(data);
			this.scheduleEscFlush(demux);
		}, handleInnerResize);
		this.enablePaste();
		const pendingInput = this.pendingInput;
		this.pendingInput = undefined;
		if (pendingInput) {
			demux.push(pendingInput);
			this.scheduleEscFlush(demux);
		}
	}

	/** Temporarily release raw mode and stdin listeners while TSP is suspended (external editor / Ctrl+Z). */
	pauseForSuspend(): void {
		if (this.pausedForSuspend) return;
		this.pausedForSuspend = true;
		this.cleanupDemux();
		this.inner.stop();
	}

	/** Re-acquire raw mode and stdin demux when returning from suspend. */
	resumeAfterSuspend(): void {
		if (!this.pausedForSuspend) return;
		this.pausedForSuspend = false;
		if (this.activeOnInput && this.activeOnResize) {
			this.start(this.activeOnInput, this.activeOnResize);
		}
	}

	stop(): void {
		this.cleanupDemux();
		this.activeOnInput = undefined;
		this.activeOnResize = undefined;
		this.pausedForSuspend = false;
		this.inner.stop();
		this.restoreTmuxAllowSetTitle();
	}

	restoreOnExit(before: string, after: string): void {
		try {
			this.beforeDrainHook?.();
		} catch {
			// Best-effort surface close during process exit.
		}
		this.restoreTmuxAllowSetTitle();
		this.inner.restoreOnExit?.(this.pasteEnabled ? `\x1b[?5522l${before}` : before, after);
	}

	drainInput(maxMs?: number, idleMs?: number): Promise<void> {
		this.disablePaste();
		this.beforeDrainHook?.();
		return this.inner.drainInput(maxMs, idleMs);
	}

	write(data: string): void {
		this.inner.write(data);
	}

	/**
	 * Temporarily adjust reported `rows` while projecting a TUI overlay into a Tern
	 * glass card whose outer inset + padding consume a couple of terminal rows.
	 */
	setOverlayRowDelta(delta: number): void {
		this.overlayRowDelta = Math.max(0, Math.floor(delta));
	}

	get columns(): number {
		return this._capabilities.cols > 0 ? this._capabilities.cols : this.inner.columns;
	}

	get rows(): number {
		return Math.max(6, this.inner.rows - this.overlayRowDelta);
	}

	get kittyProtocolActive(): boolean {
		return this.inner.kittyProtocolActive;
	}

	moveBy(lines: number): void {
		this.inner.moveBy(lines);
	}

	hideCursor(): void {
		this.inner.hideCursor();
	}

	showCursor(): void {
		this.inner.showCursor();
	}

	clearLine(): void {
		this.inner.clearLine();
	}

	clearFromCursor(): void {
		this.inner.clearFromCursor();
	}

	clearScreen(): void {
		this.inner.clearScreen();
	}

	setTitle(title: string): void {
		this.inner.setTitle(title);
	}

	setProgress(active: boolean): void {
		this.inner.setProgress(active);
	}

	setProgramStatus(status: ProgramStatus): void {
		this.inner.setProgramStatus(status);
	}
}

export function isTspTerminalAdapter(terminal: Terminal): terminal is TspTerminalAdapter {
	return terminal instanceof TspTerminalAdapter;
}
