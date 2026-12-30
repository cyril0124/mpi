import * as fs from "node:fs";
import * as net from "node:net";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	CtlCompactResult,
	CtlLoadExtensionResult,
	CtlMessageItem,
	CtlRequest,
	CtlResponse,
	CtlResponseData,
	CtlTabMutationResult,
	CtlToolItem,
} from "../../../cli/mixcode/ctl.ts";
import { HOME_TAB_ID } from "../home/home-state.ts";
import { type InstanceRegistryTabStatus, instanceCtlSocketFile, instanceRegistryDir } from "./instance-registry.ts";

export interface InstanceCtlServer {
	socketPath: string;
	dispose(): void;
}

export interface CtlTabHandle {
	readonly id: string;
	readonly sessionId: string;
	readonly title: string;
	readonly status: InstanceRegistryTabStatus;
	draftInput: string;
	getMessages(): readonly AgentMessage[];
}

export interface CtlServerHost {
	/** Active surface sessionId, or HOME_TAB_ID when Home is focused. */
	getActiveSurfaceId(): string;
	/** Open tabs in tab-bar order. */
	listTabs(): readonly CtlTabHandle[];
	/** Switch UI focus to a tab's sessionId or HOME_TAB_ID. */
	focusSurface(sessionId: string): void | Promise<void>;
	/** Inject raw terminal bytes into the live focused TUI. */
	injectInput(data: string): void;
	/** Submit text to a tab (focus=false keeps UI focus untouched; focus=true runs as focused). */
	submitToTab(tab: CtlTabHandle, text: string, options: { focus: boolean }): void | Promise<void>;
	/** Surface a post-ACK submit failure on the tab (toast/status/error). */
	reportSubmitFailure(tab: CtlTabHandle, message: string): void;
	/** Number of pending waiting-for-input interactions owned by this tab. */
	waitingInteractionCount(tab: CtlTabHandle): number;
	/** Whether a live capturing overlay is open on the currently focused surface. */
	hasLiveCapturingOverlay(): boolean;
	/** Dispatch synthetic key data to a waiting interaction owned by `tab` without stealing focus. */
	dispatchTabOverlayKeys(tab: CtlTabHandle, data: string): boolean;
	/** Current live terminal width. */
	screenWidth(): number;
	/** Live TUI render lines (for implied focus or --focus). */
	renderLiveTui(width: number): string[];
	/** Live visible overlay lines on the focused TUI. */
	renderLiveOverlays(width: number): string[];
	/** Offscreen/tab-scoped surface lines for a specific tab or Home. */
	dumpTabSurface(sessionId: string, width: number): string[];
	/** Pending interaction overlay lines owned by a specific tab. */
	renderTabOverlays(tab: CtlTabHandle, width: number): string[];
	/** Load local extension paths into a tab (or queue until idle when busy). */
	loadExtensions?(
		tab: CtlTabHandle,
		paths: readonly string[],
		options?: { continuePrompt?: string },
	): Promise<CtlLoadExtensionResult>;
	/** Compact a tab's context (or queue until turn end when busy). */
	compactTab?(tab: CtlTabHandle, options?: { args?: string; continuePrompt?: string }): Promise<CtlCompactResult>;
	/** Create a new tab (background by default). */
	createTab?(options: {
		title?: string;
		workdir?: string;
		focus?: boolean;
		afterSessionId?: string;
	}): Promise<CtlTabMutationResult>;
	/** Close a specific tab without stealing focus. */
	closeTab?(tab: CtlTabHandle): Promise<CtlTabMutationResult>;
	/** Clone an existing tab's conversation into a new tab (background by default). */
	cloneTab?(
		source: CtlTabHandle,
		options: {
			title?: string;
			workdir?: string;
			focus?: boolean;
			afterSessionId?: string;
		},
	): Promise<CtlTabMutationResult>;
	/** Set or clear (`"clear"`) a tab's color chip without stealing UI focus. */
	setTabColor?(tab: CtlTabHandle, color: string): Promise<CtlTabMutationResult> | CtlTabMutationResult;
	/** Rename a tab without stealing UI focus. */
	renameTab?(tab: CtlTabHandle, title: string): Promise<CtlTabMutationResult> | CtlTabMutationResult;
	/** Soft-abort a running tab's active turn without stealing UI focus. */
	abortTab?(tab: CtlTabHandle): Promise<void> | void;
	/** Trigger UI repaint after mutating tab state (e.g. draftInput). */
	requestRender(): void;
}

export interface StartInstanceCtlServerOptions {
	rootStateDir: string;
	pid?: number;
	host: CtlServerHost;
	/**
	 * Async socket failures (e.g. bind errors after `listen` returns). Without
	 * this hook an unhandled 'error' event would terminate the TUI process.
	 */
	onError?: (error: Error) => void;
	/** Invoked once the Unix socket has bound and is accepting connections. */
	onListening?: () => void;
}

export const IMPLIED_FOCUS_REASON = "no --tab/--session; using live UI focus";
export const CTL_MESSAGE_DIVIDER = "----------";
const CTL_WAIT_DEFAULT_TIMEOUT_SEC = 60;
const CTL_WAIT_POLL_MS = 50;
const CTL_DUMP_OVERLAY_MIN_WIDTH = 100;
const CTL_WAIT_BUSY = new Set<InstanceRegistryTabStatus>(["running", "thinking"]);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function findTabBySessionId(tabs: readonly CtlTabHandle[], sessionId: string): CtlTabHandle | undefined {
	return tabs.find((tab) => tab.sessionId === sessionId);
}

function resolveTargetSessionId(host: CtlServerHost, request: Pick<CtlRequest, "sessionId" | "tabTitle">): string {
	const tabs = host.listTabs();
	if (request.sessionId) {
		if (request.sessionId === HOME_TAB_ID) return HOME_TAB_ID;
		if (!findTabBySessionId(tabs, request.sessionId)) {
			throw new Error(`Unknown session: ${request.sessionId}`);
		}
		return request.sessionId;
	}
	if (request.tabTitle) {
		const matches = tabs.filter((tab) => tab.title === request.tabTitle);
		if (matches.length === 0) throw new Error(`Unknown tab title: ${request.tabTitle}`);
		if (matches.length > 1) {
			throw new Error(`Multiple tabs titled '${request.tabTitle}'; pass --session`);
		}
		return matches[0]!.sessionId;
	}
	return host.getActiveSurfaceId();
}

function formatCtlPreamble(
	tabTitle: string,
	sessionId: string,
	extras: { reason?: string; time?: string; messages?: string } = {},
): string {
	const lines = [`tab: ${tabTitle}`, `session: ${sessionId}`];
	if (extras.reason) lines.push(`reason: ${extras.reason}`);
	if (extras.messages) lines.push(`messages: ${extras.messages}`);
	if (extras.time) lines.push(`time: ${extras.time}`);
	return `${lines.join("\n")}\n\n`;
}

export function formatCtlTime(timestamp?: number): string {
	if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return "unknown";
	const date = new Date(timestamp);
	const pad = (value: number) => String(value).padStart(2, "0");
	const offsetMinutes = -date.getTimezoneOffset();
	const sign = offsetMinutes >= 0 ? "+" : "-";
	const abs = Math.abs(offsetMinutes);
	return [
		`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
		`${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
		`${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`,
	].join(" ");
}

function ctlTabTitle(host: CtlServerHost, sessionId: string): string {
	if (sessionId === HOME_TAB_ID) return "home";
	return findTabBySessionId(host.listTabs(), sessionId)?.title ?? sessionId;
}

function withPreamble(
	request: CtlRequest,
	host: CtlServerHost,
	sessionId: string,
	body: string,
	extras: { time?: string; messages?: string } = {},
): string {
	const implied = !request.sessionId && !request.tabTitle;
	return `${formatCtlPreamble(ctlTabTitle(host, sessionId), sessionId, {
		reason: implied ? IMPLIED_FOCUS_REASON : undefined,
		time: extras.time,
		messages: extras.messages,
	})}${body}`;
}

export function resolveCtlDumpWidths(
	requestWidth: number | undefined,
	liveWidth: number,
): { dumpWidth: number; overlayWidth: number } {
	const dumpWidth = Math.max(20, requestWidth ?? liveWidth);
	const overlayWidth = Math.max(20, requestWidth ?? Math.max(liveWidth, CTL_DUMP_OVERLAY_MIN_WIDTH));
	return { dumpWidth, overlayWidth };
}

function shellSingleQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function wrapCtlSubmitText(
	text: string,
	fromTabTitle?: string,
	expectResponse = false,
	fromPid?: number,
): string {
	const title = fromTabTitle?.trim();
	const trimmed = text.trimStart();
	const isCommand = trimmed.startsWith("/") || trimmed.startsWith("!");
	if (expectResponse) {
		if (!title) throw new Error("send-prompt --expect-response requires MIXCODE_TAB_TITLE");
		if (isCommand) throw new Error("send-prompt --expect-response does not apply to / or ! lines");
	}
	if (!trimmed || isCommand) return text;
	if (!title) return `This prompt came via \`mpi ctl\`, not from the human user.\n\n${text}`;
	const senderLabel = fromPid ? `${title}, pid ${fromPid}` : title;
	const origin = `This prompt came from another MixCode tab (${senderLabel}) via \`mpi ctl\`, not from the human user.`;
	if (!expectResponse) return `${origin}\n\n${text}`;
	const target = fromPid ? `--pid ${fromPid} --tab ${shellSingleQuote(title)}` : `--tab ${shellSingleQuote(title)}`;
	return [
		origin,
		"When finished, send your result back with `mpi ctl`:",
		`mpi ctl ${target} send-prompt <<'EOF'`,
		"<your result>",
		"EOF",
		"Do not pass --expect-response on that reply.",
		"",
		text,
	].join("\n");
}

// Track pending post-ACK submits per tab id so `wait` sees busy state immediately after ACK.
const pendingCtlSubmits = new Map<string, number>();

function trackCtlSubmit(tab: CtlTabHandle, work: Promise<unknown>, host: CtlServerHost): void {
	pendingCtlSubmits.set(tab.id, (pendingCtlSubmits.get(tab.id) ?? 0) + 1);
	void work.then(
		() => finishCtlSubmit(tab.id),
		(error: unknown) => {
			host.reportSubmitFailure(tab, error instanceof Error ? error.message : String(error));
			finishCtlSubmit(tab.id);
		},
	);
}

function finishCtlSubmit(tabId: string): void {
	const next = (pendingCtlSubmits.get(tabId) ?? 1) - 1;
	if (next <= 0) pendingCtlSubmits.delete(tabId);
	else pendingCtlSubmits.set(tabId, next);
}

function hasPendingCtlSubmit(tabId: string): boolean {
	return (pendingCtlSubmits.get(tabId) ?? 0) > 0;
}

function tabIsWaitingForOverlay(tab: CtlTabHandle, host: CtlServerHost): boolean {
	if (host.waitingInteractionCount(tab) > 0) return true;
	return host.hasLiveCapturingOverlay() && host.getActiveSurfaceId() === tab.sessionId;
}

function isCtlWaitSettled(tab: CtlTabHandle, host: CtlServerHost): boolean {
	return tabIsWaitingForOverlay(tab, host) || (!CTL_WAIT_BUSY.has(tab.status) && !hasPendingCtlSubmit(tab.id));
}

function ctlWaitStatus(tab: CtlTabHandle, host: CtlServerHost): string {
	if (tabIsWaitingForOverlay(tab, host)) return "wait-for-input";
	if (CTL_WAIT_BUSY.has(tab.status)) return tab.status;
	if (hasPendingCtlSubmit(tab.id)) return "running";
	if (tab.status === "idle" || tab.status === "done") return "finished";
	return tab.status;
}

async function waitForTabIdle(
	sessionId: string,
	timeoutSec: number,
	host: CtlServerHost,
): Promise<{ status: string; timedOut: boolean }> {
	const deadline = Date.now() + timeoutSec * 1000;
	for (;;) {
		const tab = findTabBySessionId(host.listTabs(), sessionId);
		if (!tab) throw new Error(`Tab closed while waiting: ${sessionId}`);
		if (isCtlWaitSettled(tab, host)) {
			return { status: ctlWaitStatus(tab, host), timedOut: false };
		}
		if (timeoutSec === 0 || Date.now() >= deadline) {
			return { status: ctlWaitStatus(tab, host), timedOut: true };
		}
		await sleep(CTL_WAIT_POLL_MS);
	}
}

function isBackgroundSendKeysText(chunk: string): boolean {
	for (let index = 0; index < chunk.length; index++) {
		if (chunk.charCodeAt(index) < 32) return false;
	}
	return true;
}

function assertBackgroundSendKeys(tab: CtlTabHandle, keys: string[], host: CtlServerHost): void {
	if (host.waitingInteractionCount(tab) > 0) return;
	for (const chunk of keys) {
		if (chunk === "\r" || chunk === "\n") continue;
		if (!isBackgroundSendKeysText(chunk)) {
			throw new Error(
				"send-keys --tab/--session without --focus only supports text, Enter, or a waiting tab overlay; pass --focus for live TUI keys",
			);
		}
	}
}

async function applyBackgroundSendKeys(
	tab: CtlTabHandle,
	keys: string[],
	host: CtlServerHost,
	fromTabTitle?: string,
	fromPid?: number,
): Promise<void> {
	if (host.waitingInteractionCount(tab) > 0) {
		for (const chunk of keys) {
			if (!host.dispatchTabOverlayKeys(tab, chunk)) {
				throw new Error(
					"send-keys --tab/--session without --focus only supports text, Enter, or a waiting tab overlay; pass --focus for live TUI keys",
				);
			}
		}
		return;
	}
	let pending = "";
	for (const chunk of keys) {
		if (chunk === "\r" || chunk === "\n") {
			const combined = `${tab.draftInput}${pending}`;
			tab.draftInput = "";
			pending = "";
			host.requestRender();
			await host.submitToTab(tab, wrapCtlSubmitText(combined, fromTabTitle, false, fromPid), { focus: false });
			continue;
		}
		pending += chunk;
	}
	if (pending) {
		tab.draftInput = `${tab.draftInput}${pending}`;
		host.requestRender();
	}
}

function extractTextFromContent(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function lastSessionMessages(
	tab: CtlTabHandle,
	role: "user" | "assistant",
	from = 1,
	to = 1,
): Array<{ role: "user" | "assistant"; text: string; timestamp?: number }> {
	if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < 1 || from > to) {
		throw new Error(`Invalid message range: from=${from}, to=${to} (expected 1-based, from <= to)`);
	}
	const chronological: Array<{ role: "user" | "assistant"; text: string; timestamp?: number }> = [];
	for (const msg of tab.getMessages()) {
		if (msg.role !== role) continue;
		const text = extractTextFromContent(msg.content);
		if (!text.trim()) continue;
		chronological.push({ role: msg.role, text, timestamp: msg.timestamp });
	}
	if (chronological.length === 0) {
		throw new Error(role === "assistant" ? "No assistant message yet" : "No user message yet");
	}
	const count = chronological.length;
	const start = Math.max(0, count - to);
	const end = Math.min(count - 1, count - from);
	if (start > end) return [];
	return chronological.slice(start, end + 1);
}

function lastSessionTools(
	tab: CtlTabHandle,
	from = 1,
	to = 1,
): Array<{ title: string; status: string; text: string; command?: string; timestamp?: number }> {
	if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < 1 || from > to) {
		throw new Error(`Invalid tool range: from=${from}, to=${to} (expected 1-based, from <= to)`);
	}
	const toolCommandsById = new Map<string, string>();
	const chronological: Array<{ title: string; status: string; text: string; command?: string; timestamp?: number }> =
		[];
	for (const msg of tab.getMessages()) {
		switch (msg.role) {
			case "assistant": {
				for (const block of msg.content) {
					if (block.type !== "toolCall") continue;
					const args = block.arguments as Record<string, unknown> | undefined;
					if (args && typeof args.command === "string") {
						toolCommandsById.set(block.id, args.command);
					}
				}
				break;
			}
			case "toolResult": {
				const text = extractTextFromContent(msg.content);
				chronological.push({
					title: msg.toolName || "unknown",
					status: msg.isError ? "error" : "done",
					text,
					command: toolCommandsById.get(msg.toolCallId),
					timestamp: msg.timestamp,
				});
				break;
			}
			case "bashExecution": {
				const status = msg.cancelled
					? "cancelled"
					: msg.exitCode !== undefined && msg.exitCode !== 0
						? "error"
						: "done";
				chronological.push({
					title: "bash",
					status,
					text: msg.output,
					command: msg.command,
					timestamp: msg.timestamp,
				});
				break;
			}
		}
	}
	if (chronological.length === 0) throw new Error("No tool yet");
	const count = chronological.length;
	const start = Math.max(0, count - to);
	const end = Math.min(count - 1, count - from);
	if (start > end) return [];
	return chronological.slice(start, end + 1);
}

function tabMutationResponse(result: CtlTabMutationResult): CtlResponse {
	return {
		ok: true,
		tab: result.tab,
		session: result.session,
		text: formatCtlPreamble(result.tab, result.session),
		data: { kind: "tab", ...result },
	};
}

function isCompactSlashCommand(text: string): boolean {
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("/compact")) return false;
	const next = trimmed[8];
	return next === undefined || /\s/.test(next);
}

function assertSafeSendPromptCompact(
	tab: CtlTabHandle,
	request: Pick<CtlRequest, "fromTabTitle" | "fromPid">,
	serverPid: number,
): void {
	const fromTitle = request.fromTabTitle?.trim();
	const sameProcess = request.fromPid === undefined || request.fromPid === serverPid;
	if (fromTitle && sameProcess && fromTitle === tab.title) {
		throw new Error(
			`Refusing send-prompt '/compact' to your own tab (${tab.title}): it aborts the active turn without resuming. ` +
				`Use \`mpi ctl --tab "${tab.title}" compact [args...] --continue "<prompt>"\` and end your turn instead.`,
		);
	}
	if (CTL_WAIT_BUSY.has(tab.status) || hasPendingCtlSubmit(tab.id)) {
		throw new Error(
			`Refusing send-prompt '/compact' on busy tab '${tab.title}' (status: ${tab.status}): it would abort the active turn without resuming. ` +
				`Use \`mpi ctl --tab "${tab.title}" compact [args...] --continue "<prompt>"\` to queue after the turn, or \`mpi ctl abort-tab\` first to interrupt.`,
		);
	}
}

export async function handleCtlRequest(
	request: CtlRequest,
	host: CtlServerHost,
	options?: { serverPid?: number },
): Promise<CtlResponse> {
	const serverPid = options?.serverPid ?? process.pid;
	let resolvedMeta: { tab: string; session: string; reason?: string } | undefined;
	try {
		if (request.op === "create-tab") {
			if (request.sessionId || request.tabTitle) {
				throw new Error("create-tab does not accept --tab or --session; use --after-session to position it");
			}
			if (!host.createTab) throw new Error("create-tab is not supported by this host");
			const created = await host.createTab({
				title: request.newTitle,
				workdir: request.newWorkdir,
				focus: Boolean(request.focus),
				afterSessionId: request.afterSessionId,
			});
			resolvedMeta = { tab: created.tab, session: created.session };
			return tabMutationResponse(created);
		}

		const hasExplicitTarget = Boolean(request.sessionId || request.tabTitle);
		if (request.focus && !hasExplicitTarget && request.op !== "clone-tab") {
			throw new Error("--focus requires --tab or --session");
		}
		if (request.op === "close-tab" && !hasExplicitTarget) {
			throw new Error("close-tab requires --tab or --session");
		}
		const sessionId = resolveTargetSessionId(host, request);
		const stealFocus = Boolean(request.focus);
		const targetWithoutFocus = hasExplicitTarget && !stealFocus;
		resolvedMeta = {
			tab: ctlTabTitle(host, sessionId),
			session: sessionId,
			...(hasExplicitTarget ? {} : { reason: IMPLIED_FOCUS_REASON }),
		};

		const requireTargetTab = (homeError: string): CtlTabHandle => {
			if (sessionId === HOME_TAB_ID) throw new Error(homeError);
			const tab = findTabBySessionId(host.listTabs(), sessionId);
			if (!tab) throw new Error(`Unknown session: ${sessionId}`);
			return tab;
		};

		if (request.op === "close-tab") {
			const tab = requireTargetTab("Home cannot be closed");
			if (!host.closeTab) throw new Error("close-tab is not supported by this host");
			const closed = await host.closeTab(tab);
			return tabMutationResponse({ ...closed, closed: true });
		}

		if (request.op === "clone-tab") {
			const tab = requireTargetTab("Home has no agent session to clone");
			if (tab.status === "Not Ready") {
				throw new Error("Tab is still loading extensions. Please wait a moment.");
			}
			if (!host.cloneTab) throw new Error("clone-tab is not supported by this host");
			const cloned = await host.cloneTab(tab, {
				title: request.newTitle,
				workdir: request.newWorkdir,
				focus: stealFocus,
				afterSessionId: request.afterSessionId,
			});
			return tabMutationResponse(cloned);
		}

		if (request.op === "set-color") {
			const color = request.color?.trim();
			if (!color) {
				throw new Error("set-color requires a color name or 'clear'");
			}
			const tab = requireTargetTab("Home has no tab color");
			if (!host.setTabColor) throw new Error("set-color is not supported by this host");
			const updated = await host.setTabColor(tab, color);
			return tabMutationResponse(updated);
		}

		if (request.op === "rename-tab") {
			const title = request.newTitle?.trim();
			if (!title) {
				throw new Error("rename-tab requires a non-empty title");
			}
			const tab = requireTargetTab("Home cannot be renamed");
			if (!host.renameTab) throw new Error("rename-tab is not supported by this host");
			const updated = await host.renameTab(tab, title);
			return tabMutationResponse(updated);
		}

		if (request.op === "abort-tab") {
			const tab = requireTargetTab("Home has no agent run");
			if (!host.abortTab) throw new Error("abort-tab is not supported by this host");
			await host.abortTab(tab);
			return {
				ok: true,
				...resolvedMeta,
				text: formatCtlPreamble(tab.title, tab.sessionId),
				data: { kind: "ack" },
			};
		}

		if (sessionId !== HOME_TAB_ID) {
			const target = findTabBySessionId(host.listTabs(), sessionId);
			if (target?.status === "Not Ready") {
				throw new Error("Tab is still loading extensions. Please wait a moment.");
			}
		}

		if (request.op === "send-prompt" && request.prompt !== undefined && isCompactSlashCommand(request.prompt)) {
			const tab = requireTargetTab("Home has no agent run");
			assertSafeSendPromptCompact(tab, request, serverPid);
		}

		if (stealFocus && sessionId !== host.getActiveSurfaceId()) {
			await host.focusSurface(sessionId);
			host.requestRender();
		}

		const wrap = (body: string, extras?: { time?: string; messages?: string }) =>
			withPreamble(request, host, sessionId, body, extras);

		if (request.op === "compact") {
			const tab = requireTargetTab("Home has no agent session");
			if (!host.compactTab) throw new Error("compact is not supported by this host");
			const result = await host.compactTab(tab, {
				args: request.compactArgs,
				continuePrompt: request.continuePrompt && wrapCtlSubmitText(request.continuePrompt),
			});
			return {
				ok: true,
				...resolvedMeta,
				text: wrap(""),
				data: {
					kind: "compact",
					...result,
				},
			};
		}

		if (request.op === "load-extension") {
			if (!request.extensionPaths || request.extensionPaths.length === 0) {
				throw new Error("load-extension requires at least one local extension path");
			}
			if (sessionId === HOME_TAB_ID) throw new Error("Home has no agent session");
			const tab = findTabBySessionId(host.listTabs(), sessionId);
			if (!tab) throw new Error(`Unknown session: ${sessionId}`);
			if (!host.loadExtensions) throw new Error("load-extension is not supported by this host");
			const result = await host.loadExtensions(tab, request.extensionPaths, {
				continuePrompt: request.continuePrompt && wrapCtlSubmitText(request.continuePrompt),
			});
			return {
				ok: true,
				...resolvedMeta,
				text: wrap(""),
				data: {
					kind: "load-extension",
					...result,
				},
			};
		}

		if (request.op === "send-prompt") {
			if (request.prompt === undefined) throw new Error("send-prompt requires text");
			if (sessionId === HOME_TAB_ID) throw new Error("Home has no agent run");
			const tab = findTabBySessionId(host.listTabs(), sessionId);
			if (!tab) throw new Error(`Unknown session: ${sessionId}`);
			const wrappedPrompt = wrapCtlSubmitText(
				request.prompt,
				request.fromTabTitle,
				request.expectResponse === true,
				request.fromPid,
			);
			trackCtlSubmit(
				tab,
				Promise.resolve(host.submitToTab(tab, wrappedPrompt, { focus: !targetWithoutFocus })),
				host,
			);
			return { ok: true, ...resolvedMeta, text: wrap(""), data: { kind: "ack" } };
		}

		if (request.op === "send-keys") {
			if (!request.keys) throw new Error("send-keys requires keys");
			if (targetWithoutFocus) {
				if (sessionId === HOME_TAB_ID) throw new Error("Home has no agent run");
				const tab = findTabBySessionId(host.listTabs(), sessionId);
				if (!tab) throw new Error(`Unknown session: ${sessionId}`);
				assertBackgroundSendKeys(tab, request.keys, host);
				const wasWaiting = host.waitingInteractionCount(tab) > 0;
				const work = applyBackgroundSendKeys(tab, request.keys, host, request.fromTabTitle, request.fromPid);
				const submitsPrompt = !wasWaiting && request.keys.some((chunk) => chunk === "\r" || chunk === "\n");
				if (submitsPrompt) {
					trackCtlSubmit(tab, work, host);
				} else {
					void work.catch(() => {
						// Draft or overlay update failed after ACK; no response channel remains.
					});
				}
			} else {
				for (const chunk of request.keys) host.injectInput(chunk);
			}
			return { ok: true, ...resolvedMeta, text: wrap(""), data: { kind: "ack" } };
		}

		if (request.op === "last-message") {
			// Validate required role at the wire trust boundary before using it.
			const role = request.role;
			if (role !== "user" && role !== "assistant") {
				throw new Error(
					role === undefined
						? "last-message requires --role <user|u|assistant|a>"
						: `Invalid role: ${String(role)}`,
				);
			}
			if (sessionId === HOME_TAB_ID) {
				return {
					ok: false,
					...resolvedMeta,
					text: wrap(""),
					error: role === "assistant" ? "Home has no assistant message" : "Home has no user message",
				};
			}
			const tab = findTabBySessionId(host.listTabs(), sessionId);
			if (!tab) throw new Error(`Unknown session: ${sessionId}`);
			const from = request.from ?? 1;
			const to = request.to ?? 1;
			const selected = lastSessionMessages(tab, role, from, to);
			const items: CtlMessageItem[] = selected.map((message) => ({
				role: message.role,
				text: message.text,
				...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}),
				time: formatCtlTime(message.timestamp),
			}));
			const body = items
				.map((message) => `${CTL_MESSAGE_DIVIDER}\ntime: ${message.time}\n${message.text}`)
				.join("\n");
			const requested = request.from !== undefined || request.to !== undefined;
			const span = to - from + 1;
			const messages = requested && items.length !== span ? `${items.length} (requested ${from}-${to})` : undefined;
			return {
				ok: true,
				...resolvedMeta,
				text: wrap(body === "" ? "" : `${body}\n`, { messages }),
				data: { kind: "messages", role, from, to, messages: items },
			};
		}

		if (request.op === "last-tool") {
			if (sessionId === HOME_TAB_ID) {
				return { ok: false, ...resolvedMeta, text: wrap(""), error: "Home has no tool" };
			}
			const tab = findTabBySessionId(host.listTabs(), sessionId);
			if (!tab) throw new Error(`Unknown session: ${sessionId}`);
			const from = request.from ?? 1;
			const to = request.to ?? 1;
			const selected = lastSessionTools(tab, from, to);
			const items: CtlToolItem[] = selected.map((tool) => ({
				title: tool.title,
				status: tool.status,
				...(tool.command !== undefined ? { command: tool.command } : {}),
				text: tool.text,
				...(tool.timestamp !== undefined ? { timestamp: tool.timestamp } : {}),
				time: formatCtlTime(tool.timestamp),
			}));
			const body = items
				.map((tool) => {
					const commandLine = tool.command ? `command: ${tool.command}\n` : "";
					return `${CTL_MESSAGE_DIVIDER}\ntool: ${tool.title}\nstatus: ${tool.status}\n${commandLine}time: ${tool.time}\n${tool.text}`;
				})
				.join("\n");
			const requested = request.from !== undefined || request.to !== undefined;
			const span = to - from + 1;
			const messages = requested && items.length !== span ? `${items.length} (requested ${from}-${to})` : undefined;
			return {
				ok: true,
				...resolvedMeta,
				text: wrap(body === "" ? "" : `${body}\n`, { messages }),
				data: { kind: "tools", from, to, tools: items },
			};
		}

		if (request.op === "wait") {
			if (sessionId === HOME_TAB_ID) {
				return { ok: false, ...resolvedMeta, text: wrap(""), error: "Home has no agent run" };
			}
			const tab = findTabBySessionId(host.listTabs(), sessionId);
			if (!tab) throw new Error(`Unknown session: ${sessionId}`);
			const timeout = request.timeout ?? CTL_WAIT_DEFAULT_TIMEOUT_SEC;
			const result = await waitForTabIdle(sessionId, timeout, host);
			const body = `status: ${result.status}\ntimeout: ${timeout}\n`;
			const data: CtlResponseData = {
				kind: "wait",
				status: result.status,
				timeout,
				timedOut: result.timedOut,
			};
			if (result.timedOut) {
				return {
					ok: false,
					...resolvedMeta,
					text: wrap(body),
					data,
					error: `Timed out after ${timeout}s (status: ${result.status})`,
				};
			}
			return { ok: true, ...resolvedMeta, text: wrap(body), data };
		}

		if (request.op === "dump-screen") {
			const liveWidth = Math.max(20, host.screenWidth() || process.stdout.columns || 80);
			const { dumpWidth, overlayWidth } = resolveCtlDumpWidths(request.width, liveWidth);
			// --tab/--session without --focus dumps that tab's surface directly; live TUI chrome
			// is only for implied focus or --focus.
			const useLiveTui = sessionId === host.getActiveSurfaceId() && !targetWithoutFocus;
			const base = useLiveTui ? host.renderLiveTui(dumpWidth) : host.dumpTabSurface(sessionId, dumpWidth);
			const tab = sessionId === HOME_TAB_ID ? undefined : findTabBySessionId(host.listTabs(), sessionId);
			const tabOverlays = tab ? host.renderTabOverlays(tab, overlayWidth) : [];
			const includeLiveOverlays = useLiveTui && tabOverlays.length === 0;
			const overlays = [...tabOverlays, ...(includeLiveOverlays ? host.renderLiveOverlays(overlayWidth) : [])];
			const body = overlays.length === 0 ? base.join("\n") : `${base.join("\n")}\n${overlays.join("\n")}`;
			return {
				ok: true,
				...resolvedMeta,
				text: wrap(body),
				data: { kind: "screen", width: dumpWidth, text: body },
			};
		}

		throw new Error(`Unknown ctl op: ${(request as { op: string }).op}`);
	} catch (error) {
		return {
			ok: false,
			...(resolvedMeta ?? {}),
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function startInstanceCtlServer(options: StartInstanceCtlServerOptions): InstanceCtlServer {
	const pid = options.pid ?? process.pid;
	const socketPath = instanceCtlSocketFile(options.rootStateDir, pid);
	fs.mkdirSync(instanceRegistryDir(options.rootStateDir), { recursive: true });
	fs.rmSync(socketPath, { force: true });
	const sockets = new Set<net.Socket>();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {
			// Client aborts (ECONNRESET/EPIPE) must never crash the interactive host.
		});
		socket.setEncoding("utf8");
		let buf = "";
		let handled = false;
		const reply = (payload: CtlResponse) => {
			if (socket.destroyed || socket.writableEnded) return;
			socket.end(`${JSON.stringify(payload)}\n`);
		};
		socket.on("data", (chunk: string) => {
			if (handled) return;
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			handled = true;
			let request: CtlRequest;
			try {
				request = JSON.parse(buf.slice(0, nl)) as CtlRequest;
			} catch (error) {
				reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
				return;
			}
			void handleCtlRequest(request, options.host, { serverPid: pid }).then(reply);
		});
	});
	server.on("error", (error) => options.onError?.(error));
	// Set mode 0600 on listen rather than changing process.umask() globally.
	server.listen(socketPath, () => {
		try {
			fs.chmodSync(socketPath, 0o600);
		} catch {
			// Socket was removed before chmod ran.
		}
		options.onListening?.();
	});
	return {
		socketPath,
		dispose() {
			for (const socket of sockets) socket.destroy();
			server.close();
			fs.rmSync(socketPath, { force: true });
		},
	};
}
