import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { cwd, env as processEnv } from "node:process";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { Chalk } from "chalk";
import {
	activeTabTitleOf,
	type InstanceStatusInstance,
	instanceCtlSocketFile,
	loadLiveInstanceStatus,
} from "../../core/mixcode/ctl/instance-registry.ts";
import { mixcodeRootStateDir } from "../../core/mixcode/multi-tab/mixcode-state.ts";
import { encodeSendKeys } from "./ctl-keys.ts";
import { expandTilde, takeWorkdirFlag } from "./status.ts";

const CTL_OPS = [
	"last-message",
	"last-tool",
	"wait",
	"dump-screen",
	"send-keys",
	"send-prompt",
	"compact",
	"load-extension",
	"create-tab",
	"close-tab",
	"clone-tab",
	"set-color",
	"rename-tab",
	"abort-tab",
] as const;
const REMOTE_EXTENSION_SOURCE_PATTERN = /^(?:npm:|git:|https?:\/\/|ssh:\/\/)/i;

/** Validate and resolve one local extension path against `baseWorkdir`, rejecting remote specs. */
export function normalizeLocalExtensionPath(rawPath: string, baseWorkdir: string): string {
	const trimmed = rawPath.trim();
	if (!trimmed) {
		throw new Error("load-extension requires non-empty local paths");
	}
	if (REMOTE_EXTENSION_SOURCE_PATTERN.test(trimmed)) {
		throw new Error(`load-extension only accepts local file or directory paths: ${trimmed}`);
	}
	return path.resolve(baseWorkdir, expandTilde(trimmed));
}

export type CtlOp = (typeof CTL_OPS)[number];
export type CtlMessageRole = "user" | "assistant";

export interface CtlRequest {
	op: CtlOp;
	/** Target session id ("home" for Home). Does not change UI focus unless `focus` is true. */
	sessionId?: string;
	/** Target tab title. Does not change UI focus unless `focus` is true. */
	tabTitle?: string;
	/** When true (requires sessionId or tabTitle), switch UI focus to the target before running. */
	focus?: boolean;
	/** Required role filter for `last-message` ("user" | "assistant"). */
	role?: CtlMessageRole;
	/** Encoded stdin chunks; each chunk is one inject() (one send-keys token). */
	keys?: string[];
	/** Raw prompt for send-prompt (newlines kept). */
	prompt?: string;
	/** Sender tab title from MIXCODE_TAB_TITLE; used to wrap non-slash submits. */
	fromTabTitle?: string;
	/** Sender mpi instance pid from MIXCODE_PID; included in wrapped submits. */
	fromPid?: number;
	/** send-prompt: ask the target to send a reply back via mpi ctl. */
	expectResponse?: boolean;
	/** 1-based from the end; only with last-*-message / last-tool. Pair with `to`. */
	from?: number;
	to?: number;
	/** wait: max seconds (default 60; 0 checks once). */
	timeout?: number;
	/** dump-screen: render width; overlay still uses a 100-col floor when omitted. */
	width?: number;
	/** load-extension: local file or directory paths to add to the target tab and reload. */
	extensionPaths?: string[];
	/** compact: optional model reference and instructions (same syntax as `/compact`). */
	compactArgs?: string;
	/** load-extension / compact: optional prompt submitted automatically after completion. */
	continuePrompt?: string;
	/** create-tab / clone-tab / rename-tab: title to assign to the tab. */
	newTitle?: string;
	/** create-tab / clone-tab: working directory for the new tab. */
	newWorkdir?: string;
	/** create-tab / clone-tab: place the new tab immediately after this session id. */
	afterSessionId?: string;
	/** set-color: named tab color or "clear" to remove color. */
	color?: string;
}

export interface CtlMessageItem {
	role: CtlMessageRole;
	text: string;
	timestamp?: number;
	time: string;
}

export interface CtlToolItem {
	title: string;
	status: string;
	command?: string;
	text: string;
	timestamp?: number;
	time: string;
}

export interface CtlLoadExtensionResult {
	status: "loaded" | "queued";
	paths: string[];
	queued: boolean;
	continued: boolean;
}

export interface CtlCompactResult {
	status: "started" | "queued";
	queued: boolean;
	continued: boolean;
	modelRef?: string;
}

export interface CtlTabMutationResult {
	tab: string;
	session: string;
	workdir: string;
	closed?: boolean;
}

export type CtlResponseData =
	| { kind: "messages"; role: CtlMessageRole; from: number; to: number; messages: CtlMessageItem[] }
	| { kind: "tools"; from: number; to: number; tools: CtlToolItem[] }
	| { kind: "wait"; status: string; timeout: number; timedOut: boolean }
	| { kind: "screen"; width: number; text: string }
	| ({ kind: "load-extension" } & CtlLoadExtensionResult)
	| ({ kind: "compact" } & CtlCompactResult)
	| ({ kind: "tab" } & CtlTabMutationResult)
	| { kind: "ack" };

export interface CtlResponse {
	ok: boolean;
	text?: string;
	error?: string;
	tab?: string;
	session?: string;
	reason?: string;
	data?: CtlResponseData;
}

export interface CtlArgs {
	pid?: number;
	workdir?: string;
	sessionId?: string;
	tabTitle?: string;
	focus?: boolean;
	json?: boolean;
	role?: CtlMessageRole;
	op: CtlOp;
	keys?: string[];
	prompt?: string;
	promptFromStdin?: boolean;
	from?: number;
	to?: number;
	timeout?: number;
	ansi?: boolean;
	width?: number;
	expectResponse?: boolean;
	extensionPaths?: string[];
	compactArgs?: string;
	continuePrompt?: string;
	newTitle?: string;
	newWorkdir?: string;
	afterSessionId?: string;
	color?: string;
	help?: boolean;
}

const CTL_HELP = `Usage: mpi ctl [--pid <n> | --workdir <path>] [--tab <title> | --session <id>] [--focus] [--json] <command>

Commands:
  last-message --role <a|u> Print the target tab's last assistant/user text (includes time)
  last-tool                 Print the target tab's last tool/bash result
  wait                      Block until the target tab is not running/thinking
  dump-screen               Print the target tab/home surface as text
  send-keys [-l] [key...]   Inject tmux-style keys into the TUI or target tab
  send-prompt [text...]     Submit text to the target tab; no text reads stdin (heredoc/pipe)
  compact [provider/modelId] [instructions] Compact target tab context (use \`mpi --list-models\` for IDs; queues if busy; supports --continue)
  load-extension <path...>  Load local extension path(s) into the target tab (queues if busy)
  create-tab [title]        Create a new background tab (supports --title, --cwd, --after-session, --focus)
  close-tab                 Close the targeted --tab / --session without stealing focus
  clone-tab [title]         Clone the targeted tab's conversation into a new tab (supports --title, --cwd, --after-session, --focus)
  set-color <color|clear>   Set or clear the target tab's color chip without stealing focus
  rename-tab <title>        Rename the target tab without stealing focus
  abort-tab                 Abort the target tab's running turn without stealing focus

Target:
  --pid <n>               Control this live instance (mutually exclusive with --workdir)
  --workdir <path>        Control the unique live instance in this workdir (mutually exclusive with --pid)
  (default)               MIXCODE_PID env (bash tool children), else --workdir <cwd>; errors if 0 or >1
                          instances (>1 lists candidate pids with active tabs)

  --tab <title>           Target this tab title without changing UI focus
  --session <id>          Target this session id without changing UI focus (home for Home)
  --focus                 Switch UI focus to the --tab / --session target before executing
  --json                  Emit structured JSON on stdout (full output, no 8KB truncation)
  --role <role>           last-message (required): user|u or assistant|a
  --from <n> --to <m>     last-message / last-tool: 1-based range from the end (both required; 1=newest)
  --timeout <sec>         wait: max seconds (default 60; 0 checks once)
  --ansi                  dump-screen: keep color/escape sequences (default strips them)
  --width <n>             dump-screen: render width (default: live TUI columns; overlay floor 100)
  --expect-response       send-prompt: ask the target to reply via mpi ctl (requires MIXCODE_TAB_TITLE)
  --continue <prompt>     load-extension / compact: submit prompt automatically after completion
  --title <title>         create-tab / clone-tab / rename-tab: title to assign to the tab
  --cwd <path>            create-tab / clone-tab: working directory for the created tab
  --after-session <id>    create-tab / clone-tab: place the new tab after this session id
  --literal, -l           send-keys: join tokens as literal text (no Enter/C-p mapping)

Output larger than 8192 bytes for last-message, last-tool, and dump-screen is truncated to 4096 bytes (tail)
on stdout in text mode; the full text is written to /tmp/mpi-ctl-<pid>-<command>-<ms>.txt (mode 0600).
Notice: [Full output: <path>. Truncated: showing last N lines (4.0KB tail limit)]
`;

function parseCtlRole(raw: string): CtlMessageRole {
	const normalized = raw.trim().toLowerCase();
	if (normalized === "u" || normalized === "user") return "user";
	if (normalized === "a" || normalized === "assistant") return "assistant";
	throw new Error(`Invalid --role: ${raw} (expected user|u or assistant|a)`);
}

export function isCtlCliArgs(args: string[]): boolean {
	return args[0] === "ctl";
}

export function parseCtlArgs(args: string[], fallbackWorkdir: string): CtlArgs {
	const baseWorkdir = path.resolve(fallbackWorkdir);
	let pid: number | undefined;
	let workdir: string | undefined;
	let sessionId: string | undefined;
	let tabTitle: string | undefined;
	let focus = false;
	let json = false;
	let role: CtlMessageRole | undefined;
	let literal = false;
	let from: number | undefined;
	let to: number | undefined;
	let timeout: number | undefined;
	let ansi = false;
	let width: number | undefined;
	let expectResponse = false;
	let continuePrompt: string | undefined;
	let newTitle: string | undefined;
	let newWorkdir: string | undefined;
	let afterSessionId: string | undefined;
	const rest: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--help" || arg === "-h") return { op: "last-message", help: true };
		if (arg === "--pid") {
			const value = args[++index];
			if (!value) throw new Error("--pid requires a number");
			const parsed = Number(value);
			if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`Invalid --pid: ${value}`);
			pid = parsed;
			continue;
		}
		if (arg?.startsWith("--pid=")) {
			const value = arg.slice("--pid=".length);
			if (!value) throw new Error("--pid requires a number");
			const parsed = Number(value);
			if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`Invalid --pid: ${value}`);
			pid = parsed;
			continue;
		}
		const parsedWorkdir = takeWorkdirFlag(arg, () => args[++index], baseWorkdir);
		if (parsedWorkdir !== undefined) {
			workdir = parsedWorkdir;
			continue;
		}
		if (arg === "--tab") {
			const value = args[++index];
			if (!value) throw new Error("--tab requires a title");
			tabTitle = value;
			continue;
		}
		if (arg?.startsWith("--tab=")) {
			const value = arg.slice("--tab=".length);
			if (!value) throw new Error("--tab requires a title");
			tabTitle = value;
			continue;
		}
		if (arg === "--session") {
			const value = args[++index];
			if (!value) throw new Error("--session requires an id");
			sessionId = value;
			continue;
		}
		if (arg?.startsWith("--session=")) {
			const value = arg.slice("--session=".length);
			if (!value) throw new Error("--session requires an id");
			sessionId = value;
			continue;
		}
		if (arg === "--focus") {
			focus = true;
			continue;
		}
		if (arg === "--json") {
			json = true;
			continue;
		}
		if (arg === "--role" || arg?.startsWith("--role=")) {
			const value = arg === "--role" ? args[++index] : arg.slice("--role=".length);
			if (!value) throw new Error("--role requires a value (user|u or assistant|a)");
			role = parseCtlRole(value);
			continue;
		}
		if (arg === "--literal" || arg === "-l") {
			literal = true;
			continue;
		}
		if (arg === "--ansi") {
			ansi = true;
			continue;
		}
		if (arg === "--expect-response") {
			expectResponse = true;
			continue;
		}
		if (arg === "--continue" || arg?.startsWith("--continue=")) {
			const value = arg === "--continue" ? args[++index] : arg.slice("--continue=".length);
			if (!value || !value.trim()) throw new Error("--continue requires a non-empty prompt");
			continuePrompt = value;
			continue;
		}
		if (arg === "--title" || arg?.startsWith("--title=")) {
			const value = arg === "--title" ? args[++index] : arg.slice("--title=".length);
			if (!value || !value.trim()) throw new Error("--title requires a non-empty title");
			newTitle = value.trim();
			continue;
		}
		if (arg === "--cwd" || arg?.startsWith("--cwd=")) {
			const value = arg === "--cwd" ? args[++index] : arg.slice("--cwd=".length);
			if (!value || !value.trim()) throw new Error("--cwd requires a directory path");
			newWorkdir = path.resolve(baseWorkdir, expandTilde(value.trim()));
			continue;
		}
		if (arg === "--after-session" || arg?.startsWith("--after-session=")) {
			const value = arg === "--after-session" ? args[++index] : arg.slice("--after-session=".length);
			if (!value || !value.trim()) throw new Error("--after-session requires a session id");
			afterSessionId = value.trim();
			continue;
		}
		if (arg === "--width" || arg?.startsWith("--width=")) {
			const value = arg === "--width" ? args[++index] : arg.slice("--width=".length);
			if (!value) throw new Error("--width requires a positive integer");
			const parsed = Number(value);
			if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Invalid --width: ${value}`);
			width = parsed;
			continue;
		}
		if (arg === "--from" || arg?.startsWith("--from=")) {
			const value = arg === "--from" ? args[++index] : arg.slice("--from=".length);
			if (!value) throw new Error("--from requires a positive integer");
			const parsed = Number(value);
			if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Invalid --from: ${value}`);
			from = parsed;
			continue;
		}
		if (arg === "--to" || arg?.startsWith("--to=")) {
			const value = arg === "--to" ? args[++index] : arg.slice("--to=".length);
			if (!value) throw new Error("--to requires a positive integer");
			const parsed = Number(value);
			if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Invalid --to: ${value}`);
			to = parsed;
			continue;
		}
		if (arg === "--timeout" || arg?.startsWith("--timeout=")) {
			const value = arg === "--timeout" ? args[++index] : arg.slice("--timeout=".length);
			if (!value) throw new Error("--timeout requires a non-negative integer");
			const parsed = Number(value);
			if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`Invalid --timeout: ${value}`);
			timeout = parsed;
			continue;
		}
		rest.push(arg!);
	}
	if (pid !== undefined && workdir !== undefined) {
		throw new Error("--pid and --workdir are mutually exclusive");
	}
	if (sessionId !== undefined && tabTitle !== undefined) {
		throw new Error("--tab and --session are mutually exclusive");
	}
	const op = rest[0];
	const createsTab = op === "create-tab" || op === "clone-tab";
	if (focus && sessionId === undefined && tabTitle === undefined && !createsTab) {
		throw new Error("--focus requires --tab or --session");
	}
	if (!op || !CTL_OPS.includes(op as CtlOp)) {
		const commands = CTL_OPS.slice(0, -1).join(", ");
		throw new Error(`Unknown ctl command: ${op ?? "(missing)"}. Use ${commands}, or ${CTL_OPS.at(-1)}.`);
	}
	const acceptsTitle = createsTab || op === "rename-tab";
	const acceptsPositionals =
		acceptsTitle ||
		op === "set-color" ||
		op === "send-keys" ||
		op === "send-prompt" ||
		op === "compact" ||
		op === "load-extension";
	if (!acceptsPositionals && rest.length > 1) {
		throw new Error(`Unexpected argument: ${rest[1]}`);
	}
	if (op === "create-tab" && (sessionId !== undefined || tabTitle !== undefined)) {
		throw new Error("create-tab does not accept --tab or --session; use --after-session to position it");
	}
	if (op === "close-tab" && sessionId === undefined && tabTitle === undefined) {
		throw new Error("close-tab requires --tab or --session");
	}
	if (newTitle !== undefined && !acceptsTitle) {
		throw new Error("--title only applies to create-tab, clone-tab, and rename-tab");
	}
	if (newWorkdir !== undefined && !createsTab) {
		throw new Error("--cwd only applies to create-tab and clone-tab");
	}
	if (afterSessionId !== undefined && !createsTab) {
		throw new Error("--after-session only applies to create-tab and clone-tab");
	}
	if (role !== undefined && op !== "last-message") {
		throw new Error("--role only applies to last-message");
	}
	if (op === "last-message" && role === undefined) {
		throw new Error("last-message requires --role <user|u|assistant|a>");
	}
	if ((from === undefined) !== (to === undefined)) {
		throw new Error("--from and --to must be used together");
	}
	if (from !== undefined && to !== undefined && from > to) {
		throw new Error("--from cannot be greater than --to");
	}
	const messageOp = op === "last-message" || op === "last-tool";
	if ((from !== undefined || to !== undefined) && !messageOp) {
		throw new Error("--from/--to only apply to last-message and last-tool");
	}
	if (timeout !== undefined && op !== "wait") {
		throw new Error("--timeout only applies to wait");
	}
	if (literal && op !== "send-keys") {
		throw new Error("--literal only applies to send-keys");
	}
	if (ansi && op !== "dump-screen") {
		throw new Error("--ansi only applies to dump-screen");
	}
	if (width !== undefined && op !== "dump-screen") {
		throw new Error("--width only applies to dump-screen");
	}
	if (expectResponse && op !== "send-prompt") {
		throw new Error("--expect-response only applies to send-prompt");
	}
	if (continuePrompt !== undefined && op !== "load-extension" && op !== "compact") {
		throw new Error("--continue only applies to load-extension and compact");
	}
	if (op === "wait" && timeout === undefined) timeout = 60;
	const keys = op === "send-keys" ? rest.slice(1).map((token) => encodeSendKeys([token], { literal })) : undefined;
	const promptArgs = op === "send-prompt" ? rest.slice(1) : [];
	const promptFromStdin =
		op === "send-prompt" && (promptArgs.length === 0 || (promptArgs.length === 1 && promptArgs[0] === "-"));
	const prompt = op === "send-prompt" && !promptFromStdin ? promptArgs.join(" ") : undefined;
	const compactArgs = op === "compact" ? rest.slice(1).join(" ").trim() || undefined : undefined;
	let extensionPaths: string[] | undefined;
	if (op === "load-extension") {
		const rawPaths = rest.slice(1);
		if (rawPaths.length === 0) {
			throw new Error("load-extension requires at least one local extension path");
		}
		extensionPaths = rawPaths.map((raw) => normalizeLocalExtensionPath(raw, baseWorkdir));
	}
	if (acceptsTitle && rest.length > 1) {
		const positionalTitle = rest.slice(1).join(" ").trim();
		if (positionalTitle && newTitle !== undefined) {
			throw new Error("Pass either --title or a positional title, not both");
		}
		if (positionalTitle) newTitle = positionalTitle;
	}
	if (op === "rename-tab" && !newTitle) {
		throw new Error("rename-tab requires a non-empty title");
	}
	const color = op === "set-color" ? rest.slice(1).join(" ").trim() : undefined;
	if (op === "set-color" && !color) {
		throw new Error("set-color requires a color name or 'clear'");
	}
	return {
		pid,
		workdir,
		sessionId,
		tabTitle,
		focus: focus || undefined,
		json: json || undefined,
		role,
		op: op as CtlOp,
		keys,
		prompt,
		promptFromStdin,
		from,
		to,
		timeout,
		ansi,
		width,
		expectResponse: expectResponse || undefined,
		extensionPaths,
		compactArgs,
		continuePrompt,
		newTitle,
		newWorkdir,
		afterSessionId,
		color,
	};
}

type MixCodePidEnv = Record<string, string | undefined>;

function mixcodePidFromEnv(env: MixCodePidEnv = processEnv): number | undefined {
	const raw = env.MIXCODE_PID;
	if (raw === undefined) return undefined;
	const normalized = raw.trim();
	const pid = Number(normalized);
	if (!/^\d+$/.test(normalized) || !Number.isSafeInteger(pid) || pid <= 0) {
		throw new Error("Invalid MIXCODE_PID; expected a positive integer.");
	}
	return pid;
}

export async function selectCtlInstance(
	args: CtlArgs,
	options: { stateDir?: string; now?: Date; env?: MixCodePidEnv } = {},
): Promise<InstanceStatusInstance> {
	const stateDir = options.stateDir ?? mixcodeRootStateDir();
	// Target precedence: explicit --pid/--workdir > MIXCODE_PID env > cwd workdir.
	const envPid = args.pid || args.workdir ? undefined : mixcodePidFromEnv(options.env);
	const pid = args.pid ?? envPid;
	const report = await loadLiveInstanceStatus(stateDir, {
		workdir: pid ? undefined : (args.workdir ?? path.resolve(cwd())),
		now: options.now,
	});
	let instances = report.instances;
	if (pid) instances = instances.filter((instance) => instance.pid === pid);
	if (instances.length === 0) {
		throw new Error(
			envPid !== undefined
				? `No live mpi instance matches MIXCODE_PID=${envPid}; unset it or pass --pid/--workdir.`
				: "No live mpi instance matches the target.",
		);
	}
	if (instances.length > 1) {
		const candidates = instances
			.map(
				(instance) =>
					`  ${instance.pid}  tabs: ${instance.tabs.length}  active: ${activeTabTitleOf(instance) ?? "unknown"}`,
			)
			.join("\n");
		throw new Error(
			`Multiple live mpi instances match this workdir; pass --pid <n>:\n${candidates}\n` +
				"Tip: an mpi tab's bash tool already targets its own instance via MIXCODE_PID; " +
				"from outside, re-run with --pid <n> (see `mpi status`).",
		);
	}
	return instances[0]!;
}

const CTL_CLIENT_IDLE_TIMEOUT_MS = 10_000;
const CTL_CLIENT_RELOAD_TIMEOUT_MS = 30_000;
const CTL_CLIENT_WAIT_SLACK_SEC = 5;

/** Client socket deadline. `wait` outlives `--timeout`, `load-extension` allows reload time, other ops stay at 10s. */
export function ctlClientTimeoutMs(request: Pick<CtlRequest, "op" | "timeout">): number {
	if (request.op === "wait") {
		return ((request.timeout ?? 60) + CTL_CLIENT_WAIT_SLACK_SEC) * 1000;
	}
	if (request.op === "load-extension" || request.op === "create-tab" || request.op === "clone-tab") {
		return CTL_CLIENT_RELOAD_TIMEOUT_MS;
	}
	return CTL_CLIENT_IDLE_TIMEOUT_MS;
}

export async function requestCtl(socketPath: string, request: CtlRequest): Promise<CtlResponse> {
	const payload = `${JSON.stringify(request)}\n`;
	return await new Promise((resolve, reject) => {
		const socket = net.createConnection(socketPath);
		socket.setTimeout(ctlClientTimeoutMs(request), () => socket.destroy(new Error("ctl socket timed out")));
		let buf = "";
		socket.setEncoding("utf8");
		socket.on("connect", () => {
			socket.write(payload);
		});
		socket.on("data", (chunk: string) => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			socket.end();
			try {
				resolve(JSON.parse(buf.slice(0, nl)) as CtlResponse);
			} catch (error) {
				reject(error);
			}
		});
		socket.on("error", reject);
		socket.on("end", () => {
			if (!buf.includes("\n")) reject(new Error("ctl socket closed without a response"));
		});
	});
}

const CTL_STDOUT_LIMIT_BYTES = 8192;
const CTL_STDOUT_PREVIEW_BYTES = 4096;

export function shouldTruncateCtlOutput(op: CtlOp): boolean {
	return (
		op !== "send-keys" &&
		op !== "send-prompt" &&
		op !== "wait" &&
		op !== "compact" &&
		op !== "load-extension" &&
		op !== "create-tab" &&
		op !== "close-tab" &&
		op !== "clone-tab"
	);
}

export function normalizeCtlStdout(text: string, ansi = false): string {
	const body = ansi ? text : stripTerminalSequences(text);
	return body.replace(/[ \t]+$/gm, "");
}

function utf8ByteLength(codePoint: number): number {
	if (codePoint <= 0x7f) return 1;
	if (codePoint <= 0x7ff) return 2;
	return codePoint <= 0xffff ? 3 : 4;
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
	let start = text.length;
	let used = 0;
	while (start > 0) {
		const trail = text.charCodeAt(start - 1);
		const lead = start >= 2 ? text.charCodeAt(start - 2) : -1;
		const isSurrogatePair = lead >= 0xd800 && lead <= 0xdbff && trail >= 0xdc00 && trail <= 0xdfff;
		const codePoint = isSurrogatePair ? text.codePointAt(start - 2)! : trail;
		const size = utf8ByteLength(codePoint);
		if (used + size > maxBytes) break;
		used += size;
		start -= isSurrogatePair ? 2 : 1;
	}
	return text.slice(start);
}

export async function truncateCtlStdout(
	text: string,
	options: { op: CtlOp; pid: number; tmpDir?: string; now?: number },
): Promise<{ text: string; overflowPath?: string }> {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes <= CTL_STDOUT_LIMIT_BYTES) return { text };
	const overflowPath = path.join(
		options.tmpDir ?? os.tmpdir(),
		`mpi-ctl-${options.pid}-${options.op}-${options.now ?? Date.now()}.txt`,
	);
	// "wx" refuses pre-planted files; 0600 at creation closes the exposure window.
	const handle = await fs.open(overflowPath, "wx", 0o600);
	try {
		await handle.writeFile(text, "utf-8");
	} finally {
		await handle.close();
	}
	const preview = sliceUtf8Suffix(text, CTL_STDOUT_PREVIEW_BYTES);
	const linesShown = preview.split("\n").length;
	return {
		text: `[Full output: ${overflowPath}. Truncated: showing last ${linesShown} lines (${(CTL_STDOUT_PREVIEW_BYTES / 1024).toFixed(1)}KB tail limit)]\n\n${preview}`,
		overflowPath,
	};
}

async function readProcessStdinText(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk);
	}
	return Buffer.concat(chunks).toString("utf-8");
}

export async function resolveSendPromptText(
	parsed: Pick<CtlArgs, "prompt" | "promptFromStdin">,
	options: { isTTY?: boolean; readStdin?: () => Promise<string> } = {},
): Promise<string> {
	if (!parsed.promptFromStdin) {
		if (!parsed.prompt) throw new Error("send-prompt requires text");
		return parsed.prompt;
	}
	const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY);
	if (isTTY) {
		throw new Error("send-prompt: no text on argv; pass arguments or a heredoc/pipe (stdin is a TTY)");
	}
	const text = options.readStdin ? await options.readStdin() : await readProcessStdinText();
	if (!text) throw new Error("send-prompt requires text");
	return text;
}

export function formatCtlJsonResponse(
	response: CtlResponse,
	context: { op?: CtlOp; pid?: number; ansi?: boolean } = {},
): string {
	const payload: Record<string, unknown> = {
		ok: response.ok,
	};
	if (context.op !== undefined) payload.op = context.op;
	if (context.pid !== undefined) payload.pid = context.pid;
	if (response.tab !== undefined) payload.tab = response.tab;
	if (response.session !== undefined) payload.session = response.session;
	if (response.reason !== undefined) payload.reason = response.reason;
	if (response.data) {
		switch (response.data.kind) {
			case "messages":
				payload.role = response.data.role;
				payload.from = response.data.from;
				payload.to = response.data.to;
				payload.messages = response.data.messages;
				break;
			case "tools":
				payload.from = response.data.from;
				payload.to = response.data.to;
				payload.tools = response.data.tools;
				break;
			case "wait":
				payload.status = response.data.status;
				payload.timeout = response.data.timeout;
				payload.timedOut = response.data.timedOut;
				break;
			case "screen":
				payload.width = response.data.width;
				payload.text = normalizeCtlStdout(response.data.text, context.ansi === true);
				break;
			case "load-extension":
				payload.status = response.data.status;
				payload.paths = response.data.paths;
				payload.queued = response.data.queued;
				payload.continued = response.data.continued;
				break;
			case "compact":
				payload.status = response.data.status;
				payload.queued = response.data.queued;
				payload.continued = response.data.continued;
				if (response.data.modelRef !== undefined) payload.modelRef = response.data.modelRef;
				break;
			case "tab":
				payload.tab = response.data.tab;
				payload.session = response.data.session;
				payload.workdir = response.data.workdir;
				if (response.data.closed !== undefined) payload.closed = response.data.closed;
				break;
			case "ack":
				break;
		}
	}
	if (!response.ok) {
		payload.error = response.error ?? "ctl request failed";
	}
	return JSON.stringify(payload, null, 2);
}

const CTL_RULE_WIDTH = 64;

function compactCtlTime(time: string): string {
	// Drop trailing local timezone offset ("2026-12-08 08:30:00 +08:00" -> "2026-12-08 08:30:00").
	return time.replace(/\s+[+-]\d{2}:\d{2}$/, "");
}

function formatSectionRule(label: string, c?: InstanceType<typeof Chalk>): string {
	const prefix = `── ${label} `;
	const fillLen = Math.max(4, CTL_RULE_WIDTH - visibleWidth(prefix));
	const fill = "─".repeat(fillLen);
	if (!c) return `${prefix}${fill}`;
	return `${c.dim("──")} ${label} ${c.dim(fill)}`;
}

function formatTargetHeader(
	response: CtlResponse,
	extras: { detail?: string; c?: InstanceType<typeof Chalk> } = {},
): string {
	const c = extras.c;
	const tab = response.tab ?? "unknown";
	const session = response.session;
	const parts: string[] = [];
	const target = session
		? `${c ? c.bold(tab) : tab} ${c ? c.dim(`(${session})`) : `(${session})`}`
		: c
			? c.bold(tab)
			: tab;
	parts.push(target);
	if (response.reason) {
		parts.push(c ? c.dim("live focus") : "live focus");
	}
	if (extras.detail) {
		parts.push(c ? c.dim(extras.detail) : extras.detail);
	}
	return parts.join(c ? c.dim(" · ") : " · ");
}

function styleToolStatus(status: string, c: InstanceType<typeof Chalk>): string {
	if (status === "done") return c.green(`[${status}]`);
	if (status === "error") return c.red(`[${status}]`);
	if (status === "cancelled") return c.yellow(`[${status}]`);
	return c.dim(`[${status}]`);
}

function styleMessageRole(role: "user" | "assistant", c: InstanceType<typeof Chalk>): string {
	return role === "assistant" ? c.cyan.bold(role) : c.green.bold(role);
}

/**
 * Render a `CtlResponse` for human/agent plain-text output from its structured `data`.
 * Colors are applied only when `color: true` (TTY without `NO_COLOR`); piped output stays plain.
 */
export function formatCtlPrettyText(
	response: CtlResponse,
	context: { op: CtlOp; ansi?: boolean; color?: boolean },
): string {
	const c = context.color ? new Chalk({ level: 1 }) : undefined;
	const data = response.data;
	if (!data) {
		return response.text ? normalizeCtlStdout(response.text, context.ansi === true) : "";
	}
	switch (data.kind) {
		case "messages": {
			const span = data.to - data.from + 1;
			const rangeNote =
				(data.from !== 1 || data.to !== 1) && data.messages.length !== span
					? `showing ${data.messages.length} (requested ${data.from}-${data.to})`
					: undefined;
			const header = formatTargetHeader(response, { detail: rangeNote, c });
			const blocks = data.messages.map((message) => {
				const time = compactCtlTime(message.time);
				const label = c
					? `${styleMessageRole(message.role, c)} ${c.dim("·")} ${c.dim(time)}`
					: `${message.role} · ${time}`;
				const body = normalizeCtlStdout(message.text, false).trimEnd();
				return `${formatSectionRule(label, c)}\n\n${body}`;
			});
			return blocks.length === 0 ? header : `${header}\n${blocks.join("\n\n")}`;
		}
		case "tools": {
			const span = data.to - data.from + 1;
			const rangeNote =
				(data.from !== 1 || data.to !== 1) && data.tools.length !== span
					? `showing ${data.tools.length} (requested ${data.from}-${data.to})`
					: undefined;
			const header = formatTargetHeader(response, { detail: rangeNote, c });
			const blocks = data.tools.map((tool) => {
				const time = compactCtlTime(tool.time);
				const label = c
					? `${c.bold(tool.title)} ${styleToolStatus(tool.status, c)} ${c.dim("·")} ${c.dim(time)}`
					: `${tool.title} [${tool.status}] · ${time}`;
				const lines = [formatSectionRule(label, c)];
				if (tool.command) {
					lines.push(c ? `${c.dim("$")} ${c.cyan(tool.command)}` : `$ ${tool.command}`);
				}
				const body = normalizeCtlStdout(tool.text, false).trimEnd();
				if (body) {
					lines.push("", body);
				}
				return lines.join("\n");
			});
			return blocks.length === 0 ? header : `${header}\n${blocks.join("\n\n")}`;
		}
		case "wait": {
			const target = formatTargetHeader(response, { c });
			if (data.timedOut) {
				const badge = c ? c.red.bold("TIMEOUT") : "TIMEOUT";
				const detail = `${data.status} after ${data.timeout}s`;
				return `${badge} ${detail} ${c ? c.dim("·") : "·"} ${target}`;
			}
			const isWaiting = data.status === "wait-for-input";
			const isError = data.status === "error";
			const badge = c
				? isWaiting
					? c.yellow.bold("WAIT")
					: isError
						? c.red.bold("ERROR")
						: c.green.bold("OK")
				: isWaiting
					? "WAIT"
					: isError
						? "ERROR"
						: "OK";
			return `${badge} ${data.status} ${c ? c.dim(`(timeout ${data.timeout}s)`) : `(timeout ${data.timeout}s)`} ${c ? c.dim("·") : "·"} ${target}`;
		}
		case "load-extension": {
			const badgeText = data.queued ? "QUEUED" : "OK";
			const badge = c ? (data.queued ? c.yellow.bold(badgeText) : c.green.bold(badgeText)) : badgeText;
			const arrow = c ? c.dim("->") : "->";
			const detail = data.queued ? "after turn" : "loaded";
			const names = data.paths.map((item) => path.basename(item)).join(", ");
			const suffix = data.continued ? (c ? ` ${c.dim("· continue")}` : " · continue") : "";
			return `${badge} load-extension (${detail}: ${names}) ${arrow} ${formatTargetHeader(response, { c })}${suffix}`;
		}
		case "compact": {
			const badgeText = data.queued ? "QUEUED" : "OK";
			const badge = c ? (data.queued ? c.yellow.bold(badgeText) : c.green.bold(badgeText)) : badgeText;
			const arrow = c ? c.dim("->") : "->";
			const details = [data.queued ? "after turn" : "started"];
			if (data.modelRef) details.push(data.modelRef);
			const suffix = data.continued ? (c ? ` ${c.dim("· continue")}` : " · continue") : "";
			return `${badge} compact (${details.join(" · ")}) ${arrow} ${formatTargetHeader(response, { c })}${suffix}`;
		}
		case "tab": {
			const badge = c ? c.green.bold("OK") : "OK";
			const arrow = c ? c.dim("->") : "->";
			return `${badge} ${context.op} ${arrow} ${formatTargetHeader(response, { detail: data.workdir, c })}`;
		}
		case "ack": {
			const badge = c ? c.green.bold("OK") : "OK";
			const arrow = c ? c.dim("->") : "->";
			return `${badge} ${context.op} ${arrow} ${formatTargetHeader(response, { c })}`;
		}
		case "screen": {
			const header = formatTargetHeader(response, { detail: `width ${data.width}`, c });
			const body = normalizeCtlStdout(data.text, context.ansi === true).trimEnd();
			return body ? `${header}\n\n${body}` : header;
		}
	}
}

export interface RunCtlCommandOptions {
	cwd?: string;
	stateDir?: string;
	env?: MixCodePidEnv;
	now?: Date;
	stdout?: (text: string) => void;
	color?: boolean;
	isTTY?: boolean;
	readStdin?: () => Promise<string>;
}

/**
 * Execute `mpi ctl`. Returns process exit code (`0` on success, `1` when `--json`
 * already wrote a structured error payload to stdout). Non-JSON errors throw.
 */
export async function runCtlCommand(rawArgs: string[], options: RunCtlCommandOptions = {}): Promise<number> {
	const writeStdout = options.stdout ?? ((text: string) => process.stdout.write(text));
	const wantsJson = rawArgs.includes("--json") && !rawArgs.includes("--help") && !rawArgs.includes("-h");
	let parsed: CtlArgs | undefined;
	let targetPid: number | undefined;
	try {
		parsed = parseCtlArgs(rawArgs, options.cwd ?? cwd());
		if (parsed.help) {
			writeStdout(`${CTL_HELP}\n`);
			return 0;
		}
		const prompt =
			parsed.op === "send-prompt"
				? await resolveSendPromptText(parsed, { isTTY: options.isTTY, readStdin: options.readStdin })
				: parsed.prompt;
		const env = options.env ?? processEnv;
		const fromTabTitle = env.MIXCODE_TAB_TITLE?.trim() || undefined;
		if (parsed.expectResponse && !fromTabTitle) {
			throw new Error("send-prompt --expect-response requires MIXCODE_TAB_TITLE");
		}
		const stateDir = options.stateDir ?? mixcodeRootStateDir();
		const instance = await selectCtlInstance(parsed, { stateDir, now: options.now, env });
		targetPid = instance.pid;
		let fromPid: number | undefined;
		try {
			fromPid = mixcodePidFromEnv(env);
		} catch {
			// Explicit --pid/--workdir already bypassed MIXCODE_PID selection; ignore malformed env for metadata.
			fromPid = undefined;
		}
		const response = await requestCtl(instanceCtlSocketFile(stateDir, instance.pid), {
			op: parsed.op,
			sessionId: parsed.sessionId,
			tabTitle: parsed.tabTitle,
			focus: parsed.focus,
			role: parsed.role,
			keys: parsed.keys,
			prompt,
			fromTabTitle,
			fromPid,
			expectResponse: parsed.expectResponse,
			from: parsed.from,
			to: parsed.to,
			timeout: parsed.timeout,
			width: parsed.width,
			extensionPaths: parsed.extensionPaths,
			compactArgs: parsed.compactArgs,
			continuePrompt: parsed.continuePrompt,
			newTitle: parsed.newTitle,
			newWorkdir: parsed.newWorkdir,
			afterSessionId: parsed.afterSessionId,
			color: parsed.color,
		});
		if (parsed.json) {
			writeStdout(`${formatCtlJsonResponse(response, { op: parsed.op, pid: instance.pid, ansi: parsed.ansi })}\n`);
			return response.ok ? 0 : 1;
		}
		const useColor = options.color ?? (Boolean(process.stdout.isTTY) && !env.NO_COLOR);
		if (response.data || response.text) {
			const plain = formatCtlPrettyText(response, { op: parsed.op, ansi: parsed.ansi === true, color: false });
			const truncated = shouldTruncateCtlOutput(parsed.op)
				? await truncateCtlStdout(plain, { op: parsed.op, pid: instance.pid })
				: { text: plain };
			let printed: string;
			if (truncated.overflowPath) {
				if (useColor) {
					const c = new Chalk({ level: 1 });
					const splitAt = truncated.text.indexOf("\n\n");
					printed =
						splitAt >= 0
							? `${c.yellow(truncated.text.slice(0, splitAt))}${truncated.text.slice(splitAt)}`
							: truncated.text;
				} else {
					printed = truncated.text;
				}
			} else {
				printed = useColor
					? formatCtlPrettyText(response, { op: parsed.op, ansi: parsed.ansi === true, color: true })
					: truncated.text;
			}
			if (printed) {
				writeStdout(printed.endsWith("\n") ? printed : `${printed}\n`);
			}
		}
		if (!response.ok) throw new Error(response.error ?? "ctl request failed");
		return 0;
	} catch (error) {
		if (wantsJson) {
			const message = error instanceof Error ? error.message : String(error);
			writeStdout(
				`${formatCtlJsonResponse(
					{ ok: false, error: message },
					{ op: parsed?.op, pid: targetPid ?? parsed?.pid, ansi: parsed?.ansi },
				)}\n`,
			);
			return 1;
		}
		throw error;
	}
}
