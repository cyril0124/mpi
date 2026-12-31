import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	normalizeTspCapabilities,
	stripTerminalSequences,
	type Terminal,
	Text,
	TspTerminalAdapter,
	TuiAltScreen,
	TuiTspRenderer,
	VStack,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ctlClientTimeoutMs,
	formatCtlJsonResponse,
	formatCtlPrettyText,
	normalizeCtlStdout,
	parseCtlArgs,
	requestCtl,
	resolveSendPromptText,
	runCtlCommand,
	selectCtlInstance,
	shouldTruncateCtlOutput,
	truncateCtlStdout,
} from "../../src/cli/mixcode/ctl.ts";
import { parseStatusArgs } from "../../src/cli/mixcode/status.ts";
import {
	type CtlServerHost,
	type CtlTabHandle,
	handleCtlRequest,
	IMPLIED_FOCUS_REASON,
	startInstanceCtlServer,
	wrapCtlSubmitText,
} from "../../src/core/mixcode/ctl/instance-ctl-server.ts";
import {
	createInstanceSnapshot,
	type InstanceRegistryTabStatus,
	instanceCtlSocketFile,
	instanceRegistryFile,
	loadLiveInstanceStatus,
	writeInstanceSnapshot,
} from "../../src/core/mixcode/ctl/instance-registry.ts";
import {
	applyBashTabEnv,
	MIXCODE_FOCUSED_TAB_TITLE_ENV,
	MIXCODE_TAB_TITLE_ENV,
	registerTabEnvProvider,
} from "../../src/core/mixcode/ctl/tab-env.ts";
import { HOME_TAB_ID } from "../../src/core/mixcode/home/home-state.ts";
import type { AgentTab } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createChatViewport } from "../../src/modes/interactive/chat-viewport.ts";
import { createInlineWidgetTabState } from "../../src/modes/interactive/components/mixcode/inline-widgets/inline-widgets.ts";
import { createWidgetPanelTabState } from "../../src/modes/interactive/components/mixcode/widget-panel/widget-panel.ts";
import { resolveCompactTargetArgs, TabCompactor } from "../../src/modes/interactive/mixcode/ctl/ctl-compact.ts";
import {
	dumpTabSurface,
	dumpTspLiveSurface,
	renderOffscreenTabWidgets,
} from "../../src/modes/interactive/mixcode/ctl/ctl-dump.ts";
import {
	parseLoadExtensionArgs,
	resolveLocalExtensionPaths,
	TabExtensionLoader,
} from "../../src/modes/interactive/mixcode/ctl/ctl-load-extension.ts";
import { submitCtlPrompt } from "../../src/modes/interactive/mixcode/ctl/ctl-submit.ts";
import { InteractiveCtlHost } from "../../src/modes/interactive/mixcode/ctl/interactive-ctl-host.ts";
import { ExtensionUiController } from "../../src/modes/interactive/mixcode/extensions/extension-ui-controller.ts";
import { TabUiHandover } from "../../src/modes/interactive/mixcode/multi-tab/tab-ui-handover.ts";
import { TspInteractiveBridge } from "../../src/modes/interactive/mixcode/tsp/bridge.ts";
import { formatTspNodeText } from "../../src/modes/interactive/mixcode/tsp/text-dump.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

interface FakeTab {
	id: string;
	sessionId: string;
	title: string;
	status: InstanceRegistryTabStatus;
	draftInput: string;
	messages: AgentMessage[];
	waitingCount: number;
	overlays: string[];
}

function createFakeHost(initialTabs: FakeTab[], initialFocus: string) {
	let activeSurfaceId = initialFocus;
	let liveCapturingOverlay = false;
	const injectedKeys: string[] = [];
	const overlayKeys: Array<{ tabId: string; data: string }> = [];
	const submits: Array<{ tabId: string; text: string; focus: boolean }> = [];
	const failures: Array<{ tabId: string; message: string }> = [];
	const focusHistory: string[] = [];
	let submitHook: ((tab: FakeTab, text: string, focus: boolean) => Promise<void> | void) | undefined;

	const toHandle = (tab: FakeTab): CtlTabHandle => ({
		get id() {
			return tab.id;
		},
		get sessionId() {
			return tab.sessionId;
		},
		get title() {
			return tab.title;
		},
		get status() {
			return tab.status;
		},
		get draftInput() {
			return tab.draftInput;
		},
		set draftInput(value: string) {
			tab.draftInput = value;
		},
		getMessages: () => tab.messages,
	});

	const host: CtlServerHost = {
		getActiveSurfaceId: () => activeSurfaceId,
		listTabs: () => initialTabs.map(toHandle),
		focusSurface: (sessionId) => {
			activeSurfaceId = sessionId;
			focusHistory.push(sessionId);
		},
		injectInput: (data) => {
			injectedKeys.push(data);
		},
		submitToTab: async (handle, text, options) => {
			submits.push({ tabId: handle.id, text, focus: options.focus });
			const tab = initialTabs.find((candidate) => candidate.id === handle.id);
			if (tab && submitHook) await submitHook(tab, text, options.focus);
		},
		reportSubmitFailure: (handle, message) => {
			failures.push({ tabId: handle.id, message });
		},
		waitingInteractionCount: (handle) => initialTabs.find((t) => t.id === handle.id)?.waitingCount ?? 0,
		hasLiveCapturingOverlay: () => liveCapturingOverlay,
		dispatchTabOverlayKeys: (handle, data) => {
			const tab = initialTabs.find((t) => t.id === handle.id);
			if (!tab || tab.waitingCount === 0) return false;
			overlayKeys.push({ tabId: handle.id, data });
			return true;
		},
		screenWidth: () => 80,
		renderLiveTui: (width) => [`live-tui:${activeSurfaceId}:w=${width}`],
		renderLiveOverlays: (width) => (liveCapturingOverlay ? [`live-overlay:w=${width}`] : []),
		dumpTabSurface: (sessionId, width) => [`surface:${sessionId}:w=${width}`],
		renderTabOverlays: (handle, width) =>
			(initialTabs.find((t) => t.id === handle.id)?.overlays ?? []).map((line) => `${line}:w=${width}`),
		requestRender: () => {},
	};

	return {
		host,
		injectedKeys,
		overlayKeys,
		submits,
		failures,
		focusHistory,
		getActiveSurfaceId: () => activeSurfaceId,
		setActiveSurfaceId: (id: string) => {
			activeSurfaceId = id;
		},
		setLiveCapturingOverlay: (value: boolean) => {
			liveCapturingOverlay = value;
		},
		setSubmitHook: (fn: typeof submitHook) => {
			submitHook = fn;
		},
	};
}

describe("ctl CLI parsing and helpers", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-ctl-cli-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("parses --tab / --session as non-focusing by default and requires a target for --focus", () => {
		const bg = parseCtlArgs(["--tab", "Agent-01", "dump-screen"], "/repo");
		expect(bg.tabTitle).toBe("Agent-01");
		expect(bg.focus).toBeUndefined();

		const focused = parseCtlArgs(["--tab", "Agent-01", "--focus", "send-keys", "C-c"], "/repo");
		expect(focused.tabTitle).toBe("Agent-01");
		expect(focused.focus).toBe(true);
		expect(focused.keys).toEqual(["\x03"]);

		const bySession = parseCtlArgs(["--session=sess-1", "--focus", "wait", "--timeout", "10"], "/repo");
		expect(bySession.sessionId).toBe("sess-1");
		expect(bySession.focus).toBe(true);
		expect(bySession.timeout).toBe(10);

		expect(() => parseCtlArgs(["--focus", "dump-screen"], "/repo")).toThrow(/--focus requires --tab or --session/);
		expect(() => parseCtlArgs(["--tab", "A", "--session", "s1", "wait"], "/repo")).toThrow(/mutually exclusive/);
		expect(() => parseCtlArgs(["--focus-tab", "A", "wait"], "/repo")).toThrow(/Unknown ctl command/);
		expect(() => parseCtlArgs(["--pid", "1", "--workdir", "/repo", "wait"], "/repo")).toThrow(/mutually exclusive/);
		expect(() => parseCtlArgs(["--from", "2", "last-message", "--role", "a"], "/repo")).toThrow(
			/must be used together/,
		);
		expect(() => parseCtlArgs(["--from", "3", "--to", "1", "last-message", "--role", "a"], "/repo")).toThrow(
			/--from cannot be greater than --to/,
		);

		// --role is required for last-message, supports user|u and assistant|a (case-insensitive)
		expect(() => parseCtlArgs(["last-message"], "/repo")).toThrow(/last-message requires --role/);
		expect(parseCtlArgs(["last-message", "--role", "a"], "/repo").role).toBe("assistant");
		expect(parseCtlArgs(["last-message", "--role=A"], "/repo").role).toBe("assistant");
		expect(parseCtlArgs(["last-message", "--role", "assistant"], "/repo").role).toBe("assistant");
		expect(parseCtlArgs(["last-message", "--role", "u"], "/repo").role).toBe("user");
		expect(parseCtlArgs(["last-message", "--role=user"], "/repo").role).toBe("user");
		expect(() => parseCtlArgs(["last-message", "--role", "all"], "/repo")).toThrow(/Invalid --role/);
		expect(() => parseCtlArgs(["last-message", "--role", "system"], "/repo")).toThrow(/Invalid --role/);
		expect(() => parseCtlArgs(["last-tool", "--role", "a"], "/repo")).toThrow(/--role only applies to last-message/);
		expect(() => parseCtlArgs(["last-assistant-message"], "/repo")).toThrow(/Unknown ctl command/);
		expect(() => parseCtlArgs(["last-user-message"], "/repo")).toThrow(/Unknown ctl command/);
	});

	it("parses status CLI arguments", () => {
		expect(parseStatusArgs(["--json", "--workdir", "/repo/sub"], "/base")).toEqual({
			json: true,
			workdir: "/repo/sub",
		});
		expect(parseStatusArgs(["--help"], "/base")).toEqual({ help: true });
		expect(() => parseStatusArgs(["--bogus"], "/base")).toThrow(/Unknown status option/);
	});

	it("selects ctl instance with --pid/--workdir > MIXCODE_PID > cwd precedence", async () => {
		const now = new Date("2026-12-07T12:00:00.000Z");
		const workdir = path.join(tmpDir, "work");
		await writeInstanceSnapshot(
			tmpDir,
			createInstanceSnapshot(
				{
					workdir,
					activeTabId: "s1",
					tabs: [
						{
							index: 0,
							sessionId: "s1",
							title: "Tab-1",
							workdir,
							status: "idle",
							unreadDone: false,
							waitingForInputCount: 0,
						},
					],
				},
				{ pid: process.pid, now, createdAt: now.toISOString() },
			),
		);

		const viaEnv = await selectCtlInstance(parseCtlArgs(["wait"], workdir), {
			stateDir: tmpDir,
			now,
			env: { MIXCODE_PID: String(process.pid) },
		});
		expect(viaEnv.pid).toBe(process.pid);

		await expect(
			selectCtlInstance(parseCtlArgs(["wait"], workdir), {
				stateDir: tmpDir,
				now,
				env: { MIXCODE_PID: "not-a-pid" },
			}),
		).rejects.toThrow(/Invalid MIXCODE_PID/);

		expect(ctlClientTimeoutMs({ op: "wait", timeout: 60 })).toBe(65_000);
		expect(ctlClientTimeoutMs({ op: "dump-screen" })).toBe(10_000);
	});

	it("resolves send-prompt text from argv or stdin and rejects TTY without text", async () => {
		expect(await resolveSendPromptText({ prompt: "hello", promptFromStdin: false })).toBe("hello");
		expect(
			await resolveSendPromptText(
				{ promptFromStdin: true },
				{ isTTY: false, readStdin: async () => "line1\nline2\n" },
			),
		).toBe("line1\nline2\n");
		await expect(resolveSendPromptText({ promptFromStdin: true }, { isTTY: true })).rejects.toThrow(/stdin is a TTY/);
	});

	it("strips ANSI and truncates >8KB output to 4KB UTF-8 tail with mode 0600 temp file", async () => {
		expect(normalizeCtlStdout("\x1b[31mhello\x1b[0m   \n")).toBe("hello\n");
		expect(normalizeCtlStdout("\x1b[31mhello\x1b[0m   \n", true)).toBe("\x1b[31mhello\x1b[0m\n");

		const large = `${"你好世界\n".repeat(900)}`; // > 8192 bytes UTF-8
		const result = await truncateCtlStdout(large, {
			op: "dump-screen",
			pid: 4242,
			tmpDir,
			now: 1700000000000,
		});
		expect(result.overflowPath).toBe(path.join(tmpDir, "mpi-ctl-4242-dump-screen-1700000000000.txt"));
		expect(result.text).toContain("[Full output:");
		expect(result.text).toContain("4.0KB tail limit");
		const saved = await fs.readFile(result.overflowPath!, "utf-8");
		expect(saved).toBe(large);
		const stat = await fs.stat(result.overflowPath!);
		expect(stat.mode & 0o777).toBe(0o600);
	});

	it("wraps send-prompt sender origin and --expect-response reply instructions", () => {
		expect(wrapCtlSubmitText("check tests")).toBe(
			"This prompt came via `mpi ctl`, not from the human user.\n\ncheck tests",
		);
		expect(wrapCtlSubmitText("  !pwd")).toBe("  !pwd");
		expect(wrapCtlSubmitText("/model x")).toBe("/model x");
		expect(wrapCtlSubmitText("  ")).toBe("  ");
		const plain = wrapCtlSubmitText("check tests", "Agent-01", false, 1234);
		expect(plain).toContain("Agent-01, pid 1234");
		expect(plain).toContain("check tests");

		const reply = wrapCtlSubmitText("check tests", "Agent-01", true, 1234);
		expect(reply).toContain("mpi ctl --pid 1234 --tab 'Agent-01' send-prompt <<'EOF'");
		expect(reply).toContain("Do not pass --expect-response on that reply.");

		expect(wrapCtlSubmitText("/compact", "Agent-01", false, 1234)).toBe("/compact");
		expect(() => wrapCtlSubmitText("/compact", "Agent-01", true, 1234)).toThrow(/does not apply to \/ or !/);
	});
});

describe("tab-env bash wrapper", () => {
	it("injects per-tab titles synchronously for concurrent bash tools and restores host process.env", async () => {
		const sessionA = { id: "a" };
		const sessionB = { id: "b" };
		registerTabEnvProvider(sessionA, () => ({ tabTitle: "Tab-A", focusedTabTitle: "Tab-A" }));
		registerTabEnvProvider(sessionB, () => ({ tabTitle: "Tab-B", focusedTabTitle: undefined }));

		const makeTool = (): AgentTool => ({
			name: "bash",
			label: "bash",
			description: "custom bash",
			parameters: {} as never,
			async execute() {
				// Snapshot in synchronous prefix, mirroring built-in bash and extension overrides.
				const seen = {
					tab: process.env[MIXCODE_TAB_TITLE_ENV],
					focused: process.env[MIXCODE_FOCUSED_TAB_TITLE_ENV],
				};
				await new Promise((resolve) => setTimeout(resolve, 10));
				return { content: [{ type: "text", text: JSON.stringify(seen) }], details: {} };
			},
		});

		const regA = new Map<string, AgentTool>([["bash", makeTool()]]);
		const regB = new Map<string, AgentTool>([["bash", makeTool()]]);
		applyBashTabEnv(sessionA, regA);
		applyBashTabEnv(sessionB, regB);

		const prevTab = process.env[MIXCODE_TAB_TITLE_ENV];
		const prevFocused = process.env[MIXCODE_FOCUSED_TAB_TITLE_ENV];
		process.env[MIXCODE_TAB_TITLE_ENV] = "HOST-SENTINEL";
		process.env[MIXCODE_FOCUSED_TAB_TITLE_ENV] = "HOST-FOCUSED";
		try {
			const [resA, resB] = await Promise.all([
				regA.get("bash")!.execute("c1", {} as never),
				regB.get("bash")!.execute("c2", {} as never),
			]);
			expect(JSON.parse((resA.content[0] as { text: string }).text)).toEqual({
				tab: "Tab-A",
				focused: "Tab-A",
			});
			expect(JSON.parse((resB.content[0] as { text: string }).text)).toEqual({
				tab: "Tab-B",
				focused: undefined,
			});
			expect(process.env[MIXCODE_TAB_TITLE_ENV]).toBe("HOST-SENTINEL");
			expect(process.env[MIXCODE_FOCUSED_TAB_TITLE_ENV]).toBe("HOST-FOCUSED");
		} finally {
			if (prevTab === undefined) delete process.env[MIXCODE_TAB_TITLE_ENV];
			else process.env[MIXCODE_TAB_TITLE_ENV] = prevTab;
			if (prevFocused === undefined) delete process.env[MIXCODE_FOCUSED_TAB_TITLE_ENV];
			else process.env[MIXCODE_FOCUSED_TAB_TITLE_ENV] = prevFocused;
		}
	});
});

describe("instance-ctl-server end-to-end over Unix socket", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-ctl-srv-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("handles all 8 ops with --tab default non-focusing and --focus explicit switching", async () => {
		const tabs: FakeTab[] = [
			{
				id: "t1",
				sessionId: "sess-1",
				title: "Agent-01",
				status: "idle",
				draftInput: "",
				waitingCount: 0,
				overlays: [],
				messages: [
					{ role: "user", content: "hello one", timestamp: 1700000001000 },
					{
						role: "assistant",
						content: [
							{ type: "text", text: "running command" },
							{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "echo hi" } },
						],
						api: "openai-responses",
						provider: "openai",
						model: "gpt-4.1",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: 1700000002000,
					},
					{
						role: "toolResult",
						toolCallId: "tc-1",
						toolName: "bash",
						content: [{ type: "text", text: "hi\n" }],
						isError: false,
						timestamp: 1700000003000,
					},
					{
						role: "bashExecution",
						command: "pwd",
						output: "/repo",
						exitCode: 0,
						cancelled: false,
						truncated: false,
						timestamp: 1700000004000,
					},
					{
						role: "assistant",
						content: [{ type: "text", text: "all done" }],
						api: "openai-responses",
						provider: "openai",
						model: "gpt-4.1",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: 1700000005000,
					},
				],
			},
			{
				id: "t2",
				sessionId: "sess-2",
				title: "Agent-02",
				status: "idle",
				draftInput: "",
				waitingCount: 0,
				overlays: [],
				messages: [],
			},
		];

		const fake = createFakeHost(tabs, "sess-1");
		const server = startInstanceCtlServer({ rootStateDir: tmpDir, pid: 9991, host: fake.host });
		try {
			// Wait briefly for listen callback chmod(0600)
			await new Promise((resolve) => setTimeout(resolve, 30));
			const stat = await fs.stat(server.socketPath);
			expect(stat.mode & 0o777).toBe(0o600);

			// 1. Implied focus last-message --role assistant includes IMPLIED_FOCUS_REASON
			const lastAssistant = await requestCtl(server.socketPath, { op: "last-message", role: "assistant" });
			expect(lastAssistant.ok).toBe(true);
			expect(lastAssistant.text).toContain(IMPLIED_FOCUS_REASON);
			expect(lastAssistant.text).toContain("all done");

			// 2. last-message --role user, assistant range, and missing-role rejection
			const lastUser = await requestCtl(server.socketPath, {
				op: "last-message",
				role: "user",
				tabTitle: "Agent-01",
			});
			expect(lastUser.ok).toBe(true);
			expect(lastUser.text).not.toContain(IMPLIED_FOCUS_REASON);
			expect(lastUser.text).toContain("hello one");

			const msgRange = await requestCtl(server.socketPath, {
				op: "last-message",
				role: "assistant",
				tabTitle: "Agent-01",
				from: 1,
				to: 2,
			});
			expect(msgRange.ok).toBe(true);
			expect(msgRange.text).toContain("running command");
			expect(msgRange.text).toContain("all done");

			const missingRole = await requestCtl(server.socketPath, { op: "last-message", tabTitle: "Agent-01" });
			expect(missingRole.ok).toBe(false);
			expect(missingRole.error).toContain("last-message requires --role");

			// 3. last-tool covers both toolResult (with command) and bashExecution
			const lastTools = await requestCtl(server.socketPath, {
				op: "last-tool",
				tabTitle: "Agent-01",
				from: 1,
				to: 2,
			});
			expect(lastTools.ok).toBe(true);
			expect(lastTools.text).toContain("command: echo hi");
			expect(lastTools.text).toContain("command: pwd");
			expect(lastTools.text).toContain("/repo");

			// 4. send-prompt to Agent-02 WITHOUT --focus does NOT steal UI focus
			let releaseSubmit!: () => void;
			fake.setSubmitHook(
				() =>
					new Promise<void>((resolve) => {
						releaseSubmit = resolve;
					}),
			);
			const sendRes = await requestCtl(server.socketPath, {
				op: "send-prompt",
				tabTitle: "Agent-02",
				prompt: "do work",
				fromTabTitle: "Agent-01",
				fromPid: 9991,
			});
			expect(sendRes.ok).toBe(true);
			expect(fake.getActiveSurfaceId()).toBe("sess-1");
			expect(fake.focusHistory).toEqual([]);
			expect(fake.submits[0]?.focus).toBe(false);
			expect(fake.submits[0]?.text).toContain("Agent-01, pid 9991");

			// wait with timeout=0 sees pending submit as running
			const waitBusy = await requestCtl(server.socketPath, { op: "wait", tabTitle: "Agent-02", timeout: 0 });
			expect(waitBusy.ok).toBe(false);
			expect(waitBusy.text).toContain("status: running");

			releaseSubmit();
			const waitDone = await requestCtl(server.socketPath, { op: "wait", tabTitle: "Agent-02", timeout: 2 });
			expect(waitDone.ok).toBe(true);
			expect(waitDone.text).toContain("status: finished");

			// 5. background send-keys without --focus: draft + Enter, overlay driving, and non-text rejection
			fake.setSubmitHook(undefined);
			const badKey = await requestCtl(server.socketPath, {
				op: "send-keys",
				tabTitle: "Agent-02",
				keys: ["\x1b[A"],
			});
			expect(badKey.ok).toBe(false);
			expect(badKey.error).toContain("--focus");

			const draftRes = await requestCtl(server.socketPath, {
				op: "send-keys",
				tabTitle: "Agent-02",
				keys: ["draft text"],
			});
			expect(draftRes.ok).toBe(true);
			expect(tabs[1]?.draftInput).toBe("draft text");
			expect(fake.getActiveSurfaceId()).toBe("sess-1");

			// Waiting interaction enables background overlay keys and wait-for-input status
			tabs[1]!.waitingCount = 1;
			tabs[1]!.overlays = ["dialog:confirm"];
			const waitInput = await requestCtl(server.socketPath, { op: "wait", tabTitle: "Agent-02", timeout: 0 });
			expect(waitInput.ok).toBe(true);
			expect(waitInput.text).toContain("status: wait-for-input");

			const overlayKeyRes = await requestCtl(server.socketPath, {
				op: "send-keys",
				tabTitle: "Agent-02",
				keys: ["\x1b[B", "\r"],
			});
			expect(overlayKeyRes.ok).toBe(true);
			expect(fake.overlayKeys).toEqual([
				{ tabId: "t2", data: "\x1b[B" },
				{ tabId: "t2", data: "\r" },
			]);
			expect(fake.getActiveSurfaceId()).toBe("sess-1");

			// 6. dump-screen: background --tab dumps tab surface + tab overlay (100-col overlay floor), never live TUI
			const bgDump = await requestCtl(server.socketPath, { op: "dump-screen", tabTitle: "Agent-02" });
			expect(bgDump.ok).toBe(true);
			expect(bgDump.text).toContain("surface:sess-2:w=80");
			expect(bgDump.text).toContain("dialog:confirm:w=100");
			expect(bgDump.text).not.toContain("live-tui:");
			expect(fake.getActiveSurfaceId()).toBe("sess-1");

			// 7. --tab + --focus switches UI focus and uses live TUI + injectInput
			tabs[1]!.waitingCount = 0;
			tabs[1]!.overlays = [];
			const focusKey = await requestCtl(server.socketPath, {
				op: "send-keys",
				tabTitle: "Agent-02",
				focus: true,
				keys: ["\x10"],
			});
			expect(focusKey.ok).toBe(true);
			expect(fake.getActiveSurfaceId()).toBe("sess-2");
			expect(fake.injectedKeys).toEqual(["\x10"]);

			const focusDump = await requestCtl(server.socketPath, {
				op: "dump-screen",
				tabTitle: "Agent-02",
				focus: true,
			});
			expect(focusDump.ok).toBe(true);
			expect(focusDump.text).toContain("live-tui:sess-2:w=80");

			// 8. --session home dumps Home and refuses last-message
			const homeDump = await requestCtl(server.socketPath, { op: "dump-screen", sessionId: HOME_TAB_ID });
			expect(homeDump.ok).toBe(true);
			expect(homeDump.text).toContain("surface:home:w=80");
			const homeMsg = await requestCtl(server.socketPath, {
				op: "last-message",
				role: "assistant",
				sessionId: HOME_TAB_ID,
			});
			expect(homeMsg.ok).toBe(false);
			expect(homeMsg.error).toContain("Home has no assistant message");

			// 9. Not Ready tab is rejected
			tabs[1]!.status = "Not Ready";
			const loadingRes = await requestCtl(server.socketPath, { op: "wait", tabTitle: "Agent-02", timeout: 0 });
			expect(loadingRes.ok).toBe(false);
			expect(loadingRes.error).toContain("loading extensions");
		} finally {
			server.dispose();
		}
	});
});

describe("InteractiveCtlHost, submitCtlPrompt, and dumpTabSurface", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-ctl-host-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("writes live registry snapshot + socket on start, routes background slash/prompts, and cleans up on dispose", async () => {
		const prompted: Array<{ text: string; options?: unknown }> = [];
		const thinkingSet: string[] = [];
		const toasts: string[] = [];
		const focusedSubmits: string[] = [];

		const fakeTab = {
			id: "tab-1",
			title: "Worker-01",
			status: "idle",
			unread: false,
			loading: false,
			draftInput: "pending draft",
			runtime: {
				cwd: "/repo/work",
				session: {
					sessionId: "sess-worker-1",
					isCompacting: false,
					isStreaming: false,
					extensionRunner: undefined,
					setThinkingLevel: (level: string) => thinkingSet.push(level),
					prompt: async (text: string, options?: unknown) => {
						prompted.push({ text, options });
					},
					sessionManager: {
						getBranch: () => [
							{
								type: "message",
								id: "m1",
								parentId: null,
								timestamp: "2026-12-07T12:00:00.000Z",
								message: { role: "user", content: "hi worker", timestamp: 1700000001000 },
							},
						],
						buildContextEntries: () => [
							{
								type: "message",
								id: "m1",
								parentId: null,
								timestamp: "2026-12-07T12:00:00.000Z",
								message: { role: "user", content: "hi worker", timestamp: 1700000001000 },
							},
						],
					},
				},
			},
		} as unknown as AgentTab;

		const submitAdapter = {
			ensureSessionBound: async () => {},
			submitFocused: (text: string) => {
				focusedSubmits.push(text);
			},
			newBackgroundTab: async () => {},
			queueCompactionSteer: () => {},
			recordPromptHistory: () => {},
			showTabToast: (_tab: AgentTab, _type: "info" | "error", msg: string) => {
				toasts.push(msg);
			},
			requestRender: () => {},
		};

		// Background plain prompt, background /thinking, interactive-only slash rejection, and focused submit
		await submitCtlPrompt(submitAdapter, fakeTab, "run check", { focus: false });
		expect(prompted).toEqual([{ text: "run check", options: undefined }]);

		await submitCtlPrompt(submitAdapter, fakeTab, "/thinking high", { focus: false });
		expect(thinkingSet).toEqual(["high"]);
		expect(toasts).toContain("Thinking: high");

		await expect(submitCtlPrompt(submitAdapter, fakeTab, "/settings", { focus: false })).rejects.toThrow(
			/requires UI focus/,
		);

		await submitCtlPrompt(submitAdapter, fakeTab, "/settings", { focus: true });
		expect(focusedSubmits).toEqual(["/settings"]);

		// Offscreen dump without cached components falls back to formatted branch entries + draft
		const dumped = dumpTabSurface(
			{
				renderHome: () => ["HOME"],
				findTabBySessionId: (id) => (id === "sess-worker-1" ? fakeTab : undefined),
				cachedTranscriptComponents: () => undefined,
			},
			"sess-worker-1",
			80,
		);
		expect(dumped.join("\n")).toContain("Worker-01");
		expect(dumped.join("\n")).toContain("> hi worker");
		expect(dumped.join("\n")).toContain("draft: pending draft");

		// InteractiveCtlHost lifecycle writes snapshot + socket and cleans both up on dispose
		const host = new InteractiveCtlHost(
			{
				...submitAdapter,
				workdir: "/repo/work",
				getActiveSurfaceId: () => "sess-worker-1",
				listTabs: () => [fakeTab],
				findTabBySessionId: (id) => (id === "sess-worker-1" ? fakeTab : undefined),
				focusSurface: async () => {},
				injectInput: () => {},
				waitingInteractionCount: () => 0,
				hasLiveCapturingOverlay: () => false,
				dispatchTabOverlayKeys: () => false,
				screenWidth: () => 100,
				renderLiveTui: () => ["LIVE"],
				renderLiveOverlays: () => [],
				renderHome: () => ["HOME"],
				cachedTranscriptComponents: () => undefined,
				renderTabOverlays: () => [],
				showWarning: () => {},
			},
			tmpDir,
		);

		host.start();
		await new Promise((resolve) => setTimeout(resolve, 40));

		const report = await loadLiveInstanceStatus(tmpDir);
		expect(report.instances).toHaveLength(1);
		expect(report.instances[0]?.pid).toBe(process.pid);
		expect(report.instances[0]?.tabs[0]?.title).toBe("Worker-01");

		const ctlRes = await requestCtl(instanceCtlSocketFile(tmpDir, process.pid), {
			op: "last-message",
			role: "user",
			tabTitle: "Worker-01",
		});
		expect(ctlRes.ok).toBe(true);
		expect(ctlRes.text).toContain("hi worker");

		host.dispose();
		await expect(fs.access(instanceRegistryFile(tmpDir, process.pid))).rejects.toThrow();
		await expect(fs.access(instanceCtlSocketFile(tmpDir, process.pid))).rejects.toThrow();
	});

	it("flushes <pid>.json before returning from --focus ctl requests", async () => {
		const tabA = {
			id: "tab-a",
			title: "Agent-01",
			status: "idle",
			loading: false,
			unread: false,
			draftInput: "",
			runtime: {
				cwd: "/repo/work",
				session: {
					sessionId: "sess-a",
					isCompacting: false,
					isStreaming: false,
					sessionManager: { getBranch: () => [] },
				},
			},
		} as unknown as AgentTab;
		const tabB = {
			id: "tab-b",
			title: "Worker-01",
			status: "idle",
			loading: false,
			unread: false,
			draftInput: "",
			runtime: {
				cwd: "/repo/work",
				session: {
					sessionId: "sess-b",
					isCompacting: false,
					isStreaming: false,
					sessionManager: { getBranch: () => [] },
				},
			},
		} as unknown as AgentTab;

		let activeSurfaceId = "home";
		const host = new InteractiveCtlHost(
			{
				workdir: "/repo/work",
				getActiveSurfaceId: () => activeSurfaceId,
				listTabs: () => [tabA, tabB],
				findTabBySessionId: (id) => [tabA, tabB].find((tab) => tab.runtime?.session.sessionId === id),
				focusSurface: async (sessionId) => {
					activeSurfaceId = sessionId;
				},
				injectInput: () => {},
				ensureSessionBound: async () => {},
				submitFocused: () => {},
				newBackgroundTab: async () => {},
				queueCompactionSteer: () => {},
				recordPromptHistory: () => {},
				showTabToast: () => {},
				waitingInteractionCount: () => 0,
				hasLiveCapturingOverlay: () => false,
				dispatchTabOverlayKeys: () => false,
				screenWidth: () => 80,
				renderLiveTui: () => ["LIVE"],
				renderLiveOverlays: () => [],
				renderHome: () => ["HOME"],
				cachedTranscriptComponents: () => undefined,
				renderTabOverlays: () => [],
				requestRender: () => {},
				showWarning: () => {},
			},
			tmpDir,
		);

		host.start();
		try {
			await host.flushSnapshot();
			expect((await loadLiveInstanceStatus(tmpDir)).instances[0]?.activeTabId).toBe("home");

			// Switching focus via ctl must commit the new activeTabId before the socket reply returns.
			const toWorker = await requestCtl(instanceCtlSocketFile(tmpDir, process.pid), {
				op: "dump-screen",
				tabTitle: "Worker-01",
				focus: true,
			});
			expect(toWorker.ok).toBe(true);
			expect((await loadLiveInstanceStatus(tmpDir)).instances[0]?.activeTabId).toBe("sess-b");

			// Returning to Home via ctl must also commit immediately without waiting for the 5s heartbeat.
			const toHome = await requestCtl(instanceCtlSocketFile(tmpDir, process.pid), {
				op: "dump-screen",
				sessionId: "home",
				focus: true,
			});
			expect(toHome.ok).toBe(true);
			expect((await loadLiveInstanceStatus(tmpDir)).instances[0]?.activeTabId).toBe("home");
		} finally {
			host.dispose();
		}
	});

	it("rejects stale or streaming cached transcripts in TabUiHandover.cachedTranscriptComponents", () => {
		const branch: Array<{ id: string }> = [{ id: "m1" }];
		const session = {
			isStreaming: false,
			sessionManager: { getBranch: () => branch },
		};
		const chat = new Container();
		chat.addChild({ render: () => ["cached-m1"], invalidate: () => {} });
		const loaded = new Container();
		const handover = new TabUiHandover({
			tabs: { manager: undefined },
			runtime: {
				current: { session } as never,
				unsubscribe: undefined,
				applySettings: () => {},
				subscribe: () => {},
			},
			transcript: {
				chat,
				loaded,
				pending: new Container(),
				pendingTools: new Map(),
				streamingComponent: undefined,
				streamingMessage: undefined,
				beforeCapture: () => {},
				rebuild: () => {},
				showCompactionHistory: () => {},
				renderEntries: () => {},
				resyncQueues: () => {},
				updatePending: () => {},
				scrollAnchor: () => undefined,
				restoreScrollAnchor: () => {},
			},
			turn: { endInterruptArm: () => {}, resetRunMarkers: () => {} },
			extensions: {
				controller: {
					activeTabIdForUi: undefined,
					tabUi: new Map(),
					detachTabUi: () => {},
					attachTabUi: () => {},
					focusTabInteractions: () => {},
				},
				bind: async () => {},
				setupShortcuts: () => {},
				showResources: () => {},
			},
			view: {
				ui: { requestRender: () => {} } as never,
				homeActive: false,
				hiddenThinkingLabel: undefined,
				toolOutputExpanded: false,
				leaveHome: () => {},
				showWorking: () => {},
				showCompaction: () => {},
				clearWorking: () => {},
				setDraft: () => {},
				updateProviderCount: () => {},
				updateBorder: () => {},
				updateTitle: () => {},
				syncToast: () => {},
				hidePreview: () => {},
				showError: () => {},
			},
		});

		handover.captureTranscript("t1");
		expect(handover.cachedTranscriptComponents("t1", session as never)).toHaveLength(1);

		// Streaming invalidates cache
		session.isStreaming = true;
		expect(handover.cachedTranscriptComponents("t1", session as never)).toBeUndefined();
		session.isStreaming = false;
		expect(handover.cachedTranscriptComponents("t1", session as never)).toHaveLength(1);

		// Appending a new branch entry invalidates cache
		branch.push({ id: "m2" });
		expect(handover.cachedTranscriptComponents("t1", session as never)).toBeUndefined();
	});

	it("survives abrupt client socket disconnects during wait and keeps single-warning on persistent bind failure", async () => {
		const tabs: FakeTab[] = [
			{
				id: "t1",
				sessionId: "sess-1",
				title: "Agent-01",
				status: "running",
				draftInput: "",
				waitingCount: 0,
				overlays: [],
				messages: [],
			},
		];
		const fake = createFakeHost(tabs, "sess-1");
		const server = startInstanceCtlServer({ rootStateDir: tmpDir, pid: 9992, host: fake.host });
		try {
			await new Promise((resolve) => setTimeout(resolve, 30));
			// Connect, start a wait, then abruptly destroy client socket mid-wait.
			await new Promise<void>((resolve, reject) => {
				const client = net.createConnection(server.socketPath);
				client.on("connect", () => {
					client.write(`${JSON.stringify({ op: "wait", tabTitle: "Agent-01", timeout: 5 })}\n`);
					setTimeout(() => {
						client.destroy();
						resolve();
					}, 20);
				});
				client.on("error", reject);
			});
			// Settle the tab so the in-flight wait finishes against the destroyed socket without throwing.
			tabs[0]!.status = "idle";
			await new Promise((resolve) => setTimeout(resolve, 100));

			// Server stays healthy for subsequent requests.
			const followUp = await requestCtl(server.socketPath, { op: "wait", tabTitle: "Agent-01", timeout: 0 });
			expect(followUp.ok).toBe(true);
			expect(followUp.text).toContain("status: finished");
		} finally {
			server.dispose();
		}

		// Persistent async bind error (path > 108-byte sun_path) emits at most one warning across retries.
		const warnings: string[] = [];
		const longStateDir = path.join(tmpDir, "a".repeat(120));
		const failingHost = new InteractiveCtlHost(
			{
				workdir: "/repo/work",
				getActiveSurfaceId: () => "sess-1",
				listTabs: () => [],
				findTabBySessionId: () => undefined,
				focusSurface: async () => {},
				injectInput: () => {},
				ensureSessionBound: async () => {},
				submitFocused: () => {},
				newBackgroundTab: async () => {},
				queueCompactionSteer: () => {},
				recordPromptHistory: () => {},
				showTabToast: () => {},
				waitingInteractionCount: () => 0,
				hasLiveCapturingOverlay: () => false,
				dispatchTabOverlayKeys: () => false,
				screenWidth: () => 80,
				renderLiveTui: () => [],
				renderLiveOverlays: () => [],
				renderHome: () => [],
				cachedTranscriptComponents: () => undefined,
				renderTabOverlays: () => [],
				requestRender: () => {},
				showWarning: (msg) => warnings.push(msg),
			},
			longStateDir,
		);
		failingHost.start();
		await new Promise((resolve) => setTimeout(resolve, 40));
		// Trigger a second recovery attempt directly as a heartbeat would.
		(failingHost as unknown as { ensureServerHealthy(): void }).ensureServerHealthy();
		await new Promise((resolve) => setTimeout(resolve, 40));
		failingHost.dispose();
		expect(warnings).toHaveLength(1);
	});
});

describe("ctl --json output", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-ctl-json-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("parses --json before or after the ctl command", () => {
		const before = parseCtlArgs(
			["--json", "--tab", "Agent-01", "last-message", "--role", "a", "--from", "1", "--to", "2"],
			"/repo",
		);
		expect(before.json).toBe(true);
		expect(before.tabTitle).toBe("Agent-01");
		expect(before.role).toBe("assistant");
		expect(before.from).toBe(1);
		expect(before.to).toBe(2);

		const after = parseCtlArgs(["last-tool", "--json"], "/repo");
		expect(after.json).toBe(true);
		expect(after.op).toBe("last-tool");
	});

	it("emits valid structured JSON across all ctl ops, preserves >8KB payloads, and returns exit code 1 on errors", async () => {
		const now = new Date();
		const workdir = path.join(tmpDir, "work");
		const bigText = `BIG:${"你好世界\n".repeat(900)}`; // > 8192 bytes UTF-8
		const tabs: FakeTab[] = [
			{
				id: "t1",
				sessionId: "sess-1",
				title: "Agent-01",
				status: "idle",
				draftInput: "",
				waitingCount: 0,
				overlays: [],
				messages: [
					{ role: "user", content: [{ type: "text", text: "first question" }], timestamp: 1_700_000_000_000 },
					{
						role: "assistant",
						content: [
							{ type: "text", text: bigText },
							{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } },
						],
						api: "openai-responses",
						provider: "openai",
						model: "gpt-4.1",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: 1_700_000_001_000,
					},
					{
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "bash",
						content: [{ type: "text", text: "hi\n" }],
						isError: false,
						timestamp: 1_700_000_002_000,
					},
				],
			},
			{
				id: "t2",
				sessionId: "sess-2",
				title: "Agent-02",
				status: "running",
				draftInput: "",
				waitingCount: 0,
				overlays: [],
				messages: [],
			},
		];
		const fake = createFakeHost(tabs, "sess-1");
		fake.host.renderLiveTui = (width) => [`\x1b[32mlive:w=${width}\x1b[0m   `];

		await writeInstanceSnapshot(
			tmpDir,
			createInstanceSnapshot(
				{
					workdir,
					activeTabId: "sess-1",
					tabs: tabs.map((tab, index) => ({
						index,
						sessionId: tab.sessionId,
						title: tab.title,
						workdir,
						status: tab.status,
						unreadDone: false,
						waitingForInputCount: tab.waitingCount,
					})),
				},
				{ pid: process.pid, now, createdAt: now.toISOString() },
			),
		);

		const server = startInstanceCtlServer({ rootStateDir: tmpDir, pid: process.pid, host: fake.host });
		const runJson = async (args: string[]) => {
			let out = "";
			const exitCode = await runCtlCommand(args, {
				cwd: workdir,
				stateDir: tmpDir,
				env: { MIXCODE_PID: String(process.pid) },
				now,
				stdout: (chunk) => {
					out += chunk;
				},
			});
			return { exitCode, json: JSON.parse(out) as Record<string, unknown>, raw: out };
		};

		try {
			await new Promise((resolve) => setTimeout(resolve, 30));

			// last-message --role a --json with implied focus + >8KB text (must not truncate JSON)
			const msg = await runJson(["last-message", "--role", "a", "--from", "1", "--to", "1", "--json"]);
			expect(msg.exitCode).toBe(0);
			expect(msg.json.ok).toBe(true);
			expect(msg.json.op).toBe("last-message");
			expect(msg.json.pid).toBe(process.pid);
			expect(msg.json.tab).toBe("Agent-01");
			expect(msg.json.session).toBe("sess-1");
			expect(msg.json.reason).toBe(IMPLIED_FOCUS_REASON);
			expect(msg.json.role).toBe("assistant");
			expect(msg.json.from).toBe(1);
			expect(msg.json.to).toBe(1);
			const messages = msg.json.messages as Array<Record<string, unknown>>;
			expect(messages).toHaveLength(1);
			expect(messages[0]?.role).toBe("assistant");
			expect(messages[0]?.text).toBe(bigText);
			expect(typeof messages[0]?.time).toBe("string");

			// last-message --role a / u with explicit --tab (omits implied reason)
			const asst = await runJson(["--tab", "Agent-01", "last-message", "--role", "a", "--json"]);
			expect(asst.exitCode).toBe(0);
			expect(asst.json.reason).toBeUndefined();
			expect(asst.json.role).toBe("assistant");
			expect(asst.json.messages as Array<Record<string, unknown>>).toHaveLength(1);

			const user = await runJson(["--tab", "Agent-01", "last-message", "--role", "u", "--json"]);
			expect(user.exitCode).toBe(0);
			expect(user.json.role).toBe("user");
			expect((user.json.messages as Array<Record<string, unknown>>)[0]?.text).toBe("first question");

			// last-tool --json
			const tool = await runJson(["--tab", "Agent-01", "last-tool", "--json"]);
			expect(tool.exitCode).toBe(0);
			expect(tool.json.op).toBe("last-tool");
			const toolList = tool.json.tools as Array<Record<string, unknown>>;
			expect(toolList).toHaveLength(1);
			expect(toolList[0]?.title).toBe("bash");
			expect(toolList[0]?.status).toBe("done");
			expect(toolList[0]?.command).toBe("echo hi");
			expect(toolList[0]?.text).toBe("hi\n");

			// dump-screen --json strips ANSI by default, preserves with --ansi
			const screenClean = await runJson(["dump-screen", "--json"]);
			expect(screenClean.exitCode).toBe(0);
			expect(screenClean.json.width).toBe(80);
			expect(screenClean.json.text).toBe("live:w=80");

			const screenAnsi = await runJson(["dump-screen", "--ansi", "--json"]);
			expect(screenAnsi.exitCode).toBe(0);
			expect(screenAnsi.json.text).toBe("\x1b[32mlive:w=80\x1b[0m");

			// wait --json (settled vs timed out)
			const waitDone = await runJson(["--tab", "Agent-01", "wait", "--timeout", "0", "--json"]);
			expect(waitDone.exitCode).toBe(0);
			expect(waitDone.json.status).toBe("finished");
			expect(waitDone.json.timedOut).toBe(false);

			const waitTimeout = await runJson(["--tab", "Agent-02", "wait", "--timeout", "0", "--json"]);
			expect(waitTimeout.exitCode).toBe(1);
			expect(waitTimeout.json.ok).toBe(false);
			expect(waitTimeout.json.status).toBe("running");
			expect(waitTimeout.json.timedOut).toBe(true);
			expect(String(waitTimeout.json.error)).toContain("Timed out after 0s");

			// send-prompt & send-keys --json
			const sentPrompt = await runJson(["--tab", "Agent-01", "send-prompt", "--json", "hello"]);
			expect(sentPrompt.exitCode).toBe(0);
			expect(sentPrompt.json.ok).toBe(true);
			expect(sentPrompt.json.op).toBe("send-prompt");
			expect(sentPrompt.json.tab).toBe("Agent-01");

			const sentKeys = await runJson(["--tab", "Agent-01", "send-keys", "--json", "abc"]);
			expect(sentKeys.exitCode).toBe(0);
			expect(sentKeys.json.ok).toBe(true);
			expect(sentKeys.json.op).toBe("send-keys");

			// Error cases emit structured JSON and exit code 1
			const homeErr = await runJson(["--session", HOME_TAB_ID, "last-message", "--role", "a", "--json"]);
			expect(homeErr.exitCode).toBe(1);
			expect(homeErr.json.ok).toBe(false);
			expect(homeErr.json.tab).toBe("home");
			expect(homeErr.json.error).toBe("Home has no assistant message");

			const missingRoleErr = await runJson(["last-message", "--json"]);
			expect(missingRoleErr.exitCode).toBe(1);
			expect(missingRoleErr.json.ok).toBe(false);
			expect(String(missingRoleErr.json.error)).toContain("last-message requires --role");

			const parseErr = await runJson(["--focus", "last-message", "--role", "a", "--json"]);
			expect(parseErr.exitCode).toBe(1);
			expect(parseErr.json.ok).toBe(false);
			expect(String(parseErr.json.error)).toContain("--focus requires --tab or --session");

			// Direct formatter check on fallback error message
			expect(JSON.parse(formatCtlJsonResponse({ ok: false }))).toEqual({
				ok: false,
				error: "ctl request failed",
			});

			// Pretty plain-text rendering: compact headers, section rules, status badges, and TTY-only ANSI
			let prettyToolPlain = "";
			const toolExit = await runCtlCommand(["--tab", "Agent-01", "last-tool"], {
				cwd: workdir,
				stateDir: tmpDir,
				env: { MIXCODE_PID: String(process.pid) },
				now,
				color: false,
				stdout: (chunk) => {
					prettyToolPlain += chunk;
				},
			});
			expect(toolExit).toBe(0);
			expect(stripTerminalSequences(prettyToolPlain)).toBe(prettyToolPlain);
			expect(prettyToolPlain).toContain("Agent-01 (sess-1)");
			expect(prettyToolPlain).toContain("── bash [done] ·");
			expect(prettyToolPlain).toContain("$ echo hi\n\nhi\n");

			let prettyToolColored = "";
			await runCtlCommand(["--tab", "Agent-01", "last-tool"], {
				cwd: workdir,
				stateDir: tmpDir,
				env: { MIXCODE_PID: String(process.pid) },
				now,
				color: true,
				stdout: (chunk) => {
					prettyToolColored += chunk;
				},
			});
			expect(prettyToolColored).not.toBe(prettyToolPlain);
			expect(stripTerminalSequences(prettyToolColored)).toBe(prettyToolPlain);

			// send-prompt & wait single-line badges
			let ackOut = "";
			await runCtlCommand(["--tab", "Agent-01", "send-prompt", "ping"], {
				cwd: workdir,
				stateDir: tmpDir,
				env: { MIXCODE_PID: String(process.pid) },
				now,
				color: false,
				stdout: (chunk) => {
					ackOut += chunk;
				},
			});
			expect(ackOut.trim()).toBe("OK send-prompt -> Agent-01 (sess-1)");

			let waitOut = "";
			await runCtlCommand(["--tab", "Agent-01", "wait", "--timeout", "0"], {
				cwd: workdir,
				stateDir: tmpDir,
				env: { MIXCODE_PID: String(process.pid) },
				now,
				color: false,
				stdout: (chunk) => {
					waitOut += chunk;
				},
			});
			expect(waitOut.trim()).toBe("OK finished (timeout 0s) · Agent-01 (sess-1)");

			// Large plain-text output writes ANSI-free overflow file even when color: true
			let overflowOut = "";
			await runCtlCommand(["last-message", "--role", "a"], {
				cwd: workdir,
				stateDir: tmpDir,
				env: { MIXCODE_PID: String(process.pid) },
				now,
				color: true,
				stdout: (chunk) => {
					overflowOut += chunk;
				},
			});
			const strippedOverflow = stripTerminalSequences(overflowOut);
			const match = strippedOverflow.match(/^\[Full output: ([^\]]+)\. Truncated:/);
			expect(match?.[1]).toBeTruthy();
			const overflowContent = await fs.readFile(match![1]!, "utf-8");
			try {
				expect(stripTerminalSequences(overflowContent)).toBe(overflowContent);
				expect(overflowContent).toContain("Agent-01 (sess-1) · live focus");
				expect(overflowContent).toContain("── assistant ·");
			} finally {
				await fs.rm(match![1]!, { force: true });
			}

			// Direct pretty formatter wait-for-input and timeout badges
			expect(
				formatCtlPrettyText(
					{
						ok: true,
						tab: "Agent-01",
						session: "sess-1",
						data: { kind: "wait", status: "wait-for-input", timeout: 30, timedOut: false },
					},
					{ op: "wait", color: false },
				),
			).toBe("WAIT wait-for-input (timeout 30s) · Agent-01 (sess-1)");
			expect(
				formatCtlPrettyText(
					{
						ok: false,
						tab: "Agent-02",
						session: "sess-2",
						data: { kind: "wait", status: "running", timeout: 10, timedOut: true },
					},
					{ op: "wait", color: false },
				),
			).toBe("TIMEOUT running after 10s · Agent-02 (sess-2)");
		} finally {
			server.dispose();
		}
	});
});

describe("dynamic per-tab extension loading (mpi ctl load-extension & TabExtensionLoader)", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ctl-load-ext-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("parses load-extension CLI args, enforces local paths, and formats JSON/pretty output", () => {
		const parsed = parseCtlArgs(
			["--tab", "Worker-01", "load-extension", "./a.ts", "./b-dir", "--continue", "resume work", "--json"],
			tmpDir,
		);
		expect(parsed.op).toBe("load-extension");
		expect(parsed.extensionPaths).toEqual([path.join(tmpDir, "a.ts"), path.join(tmpDir, "b-dir")]);
		expect(parsed.continuePrompt).toBe("resume work");
		expect(parsed.json).toBe(true);
		expect(ctlClientTimeoutMs({ op: "load-extension" })).toBe(30_000);
		expect(shouldTruncateCtlOutput("load-extension")).toBe(false);

		expect(() => parseCtlArgs(["load-extension"], tmpDir)).toThrow(/at least one local extension path/);
		expect(() => parseCtlArgs(["load-extension", "npm:some-pkg"], tmpDir)).toThrow(/local file or directory/);
		expect(() => parseCtlArgs(["wait", "--continue", "hi"], tmpDir)).toThrow(/--continue only applies/);
		expect(() => parseCtlArgs(["load-extension", "./a.ts", "--continue", "   "], tmpDir)).toThrow(/non-empty/);

		expect(parseLoadExtensionArgs("./one.ts \"dir with spaces/two.ts\" 'three.ts'")).toEqual([
			"./one.ts",
			"dir with spaces/two.ts",
			"three.ts",
		]);
		expect(() => parseLoadExtensionArgs('"unterminated')).toThrow(/Unterminated quote/);

		const loadedJson = JSON.parse(
			formatCtlJsonResponse(
				{
					ok: true,
					tab: "Worker-01",
					session: "sess-1",
					data: {
						kind: "load-extension",
						status: "loaded",
						paths: ["/tmp/demo.ts"],
						queued: false,
						continued: true,
					},
				},
				{ op: "load-extension", pid: 42 },
			),
		);
		expect(loadedJson).toEqual({
			ok: true,
			op: "load-extension",
			pid: 42,
			tab: "Worker-01",
			session: "sess-1",
			status: "loaded",
			paths: ["/tmp/demo.ts"],
			queued: false,
			continued: true,
		});

		expect(
			formatCtlPrettyText(
				{
					ok: true,
					tab: "Worker-01",
					session: "sess-1",
					data: {
						kind: "load-extension",
						status: "queued",
						paths: ["/tmp/demo.ts"],
						queued: true,
						continued: true,
					},
				},
				{ op: "load-extension", color: false },
			),
		).toBe("QUEUED load-extension (after turn: demo.ts) -> Worker-01 (sess-1) · continue");
	});

	it("adds and rolls back temporary local extension paths on DefaultResourceLoader without modifying settings", async () => {
		const agentDir = path.join(tmpDir, "agent");
		const workdir = path.join(tmpDir, "work");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(workdir, { recursive: true });
		const extPath = path.join(tmpDir, "dyn-ext.ts");
		await fs.writeFile(
			extPath,
			`export default function (pi) { pi.registerCommand("dyn-ping", { description: "ping", handler: async () => {} }); }\n`,
			"utf-8",
		);

		const loader = new DefaultResourceLoader({
			cwd: workdir,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		await loader.reload();
		expect(loader.getExtensions().extensions.some((ext) => ext.resolvedPath === extPath)).toBe(false);

		const symlinkPath = path.join(tmpDir, "dynamic-ext-link.ts");
		await fs.symlink(extPath, symlinkPath);
		const added = loader.addExtensionPaths([extPath, extPath, symlinkPath]);
		expect(added).toEqual([extPath]);
		await loader.reload();
		expect(loader.getExtensions().errors).toEqual([]);
		expect(loader.getExtensions().extensions.filter((ext) => ext.resolvedPath === extPath)).toHaveLength(1);

		loader.removeExtensionPaths([symlinkPath]);
		await loader.reload();
		expect(loader.getExtensions().extensions.some((ext) => ext.resolvedPath === extPath)).toBe(false);
		await expect(fs.access(path.join(agentDir, "settings.json"))).rejects.toThrow();
	});

	it("reloads idle tabs, preserves mounted drafts, rolls back broken extensions, and queues busy tabs until settle", async () => {
		const goodExt = path.join(tmpDir, "good-ext.ts");
		const badExt = path.join(tmpDir, "bad-ext.ts");
		await fs.writeFile(goodExt, "export default function () {}\n", "utf-8");
		await fs.writeFile(badExt, "export default ((\n", "utf-8");

		await expect(resolveLocalExtensionPaths(["npm:foo"], tmpDir)).rejects.toThrow(/local file or directory/);
		await expect(resolveLocalExtensionPaths([path.join(tmpDir, "missing.ts")], tmpDir)).rejects.toThrow(/not found/);

		const extraPaths = new Set<string>();
		let reloadCount = 0;
		let streaming = false;
		let mounted = true;
		let editorText = "unsent user draft";
		const events: string[] = [];
		const prompted: string[] = [];
		const toasts: Array<{ type: string; message: string }> = [];

		const fakeResourceLoader = {
			addExtensionPaths: (paths: readonly string[]) => {
				const added: string[] = [];
				for (const item of paths) {
					if (!extraPaths.has(item)) {
						extraPaths.add(item);
						added.push(item);
					}
				}
				return added;
			},
			removeExtensionPaths: (paths: readonly string[]) => {
				for (const item of paths) extraPaths.delete(item);
			},
			getExtensions: () => ({
				extensions: [],
				errors: extraPaths.has(badExt) ? [{ path: badExt, error: "SyntaxError: unexpected token" }] : [],
				runtime: {} as never,
			}),
		};

		const fakeTab = {
			id: "tab-1",
			title: "Worker-01",
			status: "idle",
			loading: false,
			unread: false,
			draftInput: "",
			runtime: {
				cwd: tmpDir,
				session: {
					sessionId: "sess-1",
					get isStreaming() {
						return streaming;
					},
					isCompacting: false,
					resourceLoader: fakeResourceLoader,
					sessionManager: { getCwd: () => tmpDir, getBranch: () => [] },
					reload: async () => {
						reloadCount++;
						events.push(`reload:${[...extraPaths].map((p) => path.basename(p)).join(",")}`);
						if (mounted) editorText = "";
					},
					prompt: async (text: string) => {
						prompted.push(text);
					},
				},
			},
		} as unknown as AgentTab;

		const loader = new TabExtensionLoader({
			findTabById: (id) => (id === fakeTab.id ? fakeTab : undefined),
			isMountedTab: (id) => mounted && id === fakeTab.id,
			ensureSessionBound: async () => {},
			getMountedEditorText: () => editorText,
			setMountedEditorText: (text) => {
				editorText = text;
			},
			resetTabExtensionUi: (id) => events.push(`reset:${id}`),
			onMountedTabReloaded: (tab) => events.push(`mounted:${tab.id}`),
			onBackgroundTabReloaded: (tab) => events.push(`bg:${tab.id}`),
			showTabToast: (_tab, type, message) => toasts.push({ type, message }),
			onSnapshotChanged: () => events.push("snapshot"),
			requestRender: () => {},
		});

		// Idle mounted tab reloads immediately and preserves unsent editor draft.
		const res1 = await loader.load(fakeTab, [goodExt]);
		expect(res1).toEqual({ status: "loaded", paths: [goodExt], queued: false, continued: false });
		expect(editorText).toBe("unsent user draft");
		expect(events).toContain("mounted:tab-1");
		expect(reloadCount).toBe(1);

		// Broken extension rolls back the added path and leaves the tab intact.
		await expect(loader.load(fakeTab, [badExt])).rejects.toThrow(/Failed to load extension/);
		expect(extraPaths.has(badExt)).toBe(false);
		expect(extraPaths.has(goodExt)).toBe(true);
		expect(editorText).toBe("unsent user draft");

		// Busy background tab queues reload and continue prompt until turn end without stealing focus.
		mounted = false;
		streaming = true;
		const secondExt = path.join(tmpDir, "second-ext.ts");
		await fs.writeFile(secondExt, "export default function () {}\n", "utf-8");
		const queuedRes = await loader.load(fakeTab, [secondExt], { continuePrompt: "CONTINUE_AFTER_LOAD" });
		expect(queuedRes).toEqual({ status: "queued", paths: [secondExt], queued: true, continued: true });
		expect(extraPaths.has(secondExt)).toBe(false);

		// Draining while still streaming is a no-op.
		loader.drainIfIdle(fakeTab.id);
		expect(extraPaths.has(secondExt)).toBe(false);

		// Once settled, draining reloads offscreen and submits the continue prompt.
		streaming = false;
		loader.drainIfIdle(fakeTab.id);
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(extraPaths.has(secondExt)).toBe(true);
		expect(events).toContain("bg:tab-1");
		expect(prompted).toEqual(["CONTINUE_AFTER_LOAD"]);
		expect(toasts.some((t) => t.type === "info" && t.message.includes("second-ext.ts"))).toBe(true);

		// Closing a tab cancels its queued reload.
		streaming = true;
		const thirdExt = path.join(tmpDir, "third-ext.ts");
		await fs.writeFile(thirdExt, "export default function () {}\n", "utf-8");
		await loader.load(fakeTab, [thirdExt]);
		loader.cancel(fakeTab.id);
		streaming = false;
		loader.drainIfIdle(fakeTab.id);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(extraPaths.has(thirdExt)).toBe(false);

		// Background /load-extension via submitCtlPrompt does not focus the tab.
		const bgLoaded: string[][] = [];
		await submitCtlPrompt(
			{
				ensureSessionBound: async () => {},
				submitFocused: () => {
					throw new Error("should not call submitFocused");
				},
				newBackgroundTab: async () => {},
				loadExtensions: async (_tab, paths) => {
					bgLoaded.push([...paths]);
					return { status: "loaded", paths: [thirdExt], queued: false, continued: false };
				},
				queueCompactionSteer: () => {},
				recordPromptHistory: () => {},
				showTabToast: (_tab, type, message) => toasts.push({ type, message }),
				requestRender: () => {},
			},
			fakeTab,
			`/load-extension "${thirdExt}"`,
			{ focus: false },
		);
		expect(bgLoaded).toEqual([[thirdExt]]);
	});
});

describe("mpi ctl dump-screen in fullscreen TuiAltScreen", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ctl-fullscreen-dump-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("renders fullscreen chat viewport, widgets, editor, footer, and visible overlays", async () => {
		const terminal: Terminal = {
			columns: 80,
			rows: 18,
			kittyProtocolActive: false,
			start: () => {},
			stop: () => {},
			drainInput: async () => {},
			write: () => {},
			moveBy: () => {},
			hideCursor: () => {},
			showCursor: () => {},
			clearLine: () => {},
			clearFromCursor: () => {},
			clearScreen: () => {},
			setTitle: () => {},
			setProgress: () => {},
			setProgramStatus: () => {},
		};
		const tui = new TuiAltScreen(terminal);

		const document = new Container();
		document.addChild(new Text("User: check viewport", 0, 0));
		document.addChild(new Text("INLINE-WIDGET\nstate: active", 0, 0));

		const viewport = createChatViewport({
			document,
			pendingMessages: new Container(),
			status: new Container(),
			widgetsAbove: new Text("ABOVE-WIDGET", 0, 0),
			editor: new Text("EDITOR-BOX", 0, 0),
			widgetsBelow: new Text("BELOW-WIDGET", 0, 0),
			footer: new Text("FOOTER-STATUS", 0, 0),
		});
		const root = new VStack([
			{ component: new Text("TAB-BAR\n────────", 0, 0), basis: "auto", grow: 0, shrink: 1, minSize: 0 },
			{ component: viewport.root, basis: 0, grow: 1, shrink: 1, minSize: 1 },
		]);
		tui.setLayoutRoot(root);
		tui.start();
		tui.showOverlay({
			render: () => ["OVERLAY-PANEL"],
			invalidate: () => {},
		});

		const tabs: FakeTab[] = [
			{
				id: "t1",
				sessionId: "sess-1",
				title: "Agent-01",
				status: "idle",
				draftInput: "",
				waitingCount: 0,
				overlays: [],
				messages: [],
			},
		];
		const fake = createFakeHost(tabs, "sess-1");
		fake.host.screenWidth = () => terminal.columns;
		fake.host.renderLiveTui = (width) => tui.renderLiveSurface(width);
		fake.host.renderLiveOverlays = (width) => tui.renderVisibleOverlays(width);

		const server = startInstanceCtlServer({ rootStateDir: tmpDir, host: fake.host, pid: process.pid });
		try {
			const res = await requestCtl(server.socketPath, {
				op: "dump-screen",
				tabTitle: "Agent-01",
				focus: true,
			});
			expect(res.ok).toBe(true);

			const plain = stripTerminalSequences(res.text ?? "");
			expect(plain).toContain("TAB-BAR");
			expect(plain).toContain("User: check viewport");
			expect(plain).toContain("INLINE-WIDGET");
			expect(plain).toContain("state: active");
			expect(plain).toContain("ABOVE-WIDGET");
			expect(plain).toContain("EDITOR-BOX");
			expect(plain).toContain("BELOW-WIDGET");
			expect(plain).toContain("FOOTER-STATUS");
			expect(plain.match(/OVERLAY-PANEL/g)).toHaveLength(1);
		} finally {
			server.dispose();
			tui.stop({ preserveScreen: true });
		}
	});
});

describe("offscreen per-tab widget rendering in dumpTabSurface", () => {
	let tmpDir: string;

	beforeEach(async () => {
		initTheme();
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ctl-tab-widgets-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("renders inline, side-panel, and dock widgets offscreen without mutating live tab state", () => {
		const above = new Map<string, Component>([
			["metrics", new Text("status: ok\ncpu: 42%", 0, 0)],
			["hidden", new Text("should stay collapsed", 0, 0)],
		]);
		const below = new Map<string, Component>([
			["status-card", new Text("BELOW-STATUS", 0, 0)],
			["empty", { render: () => [], invalidate: () => {} }],
		]);

		// Inline mode honors manual collapse state without mutating auto-hold metadata.
		const inlineState = createInlineWidgetTabState(true);
		inlineState.collapsed.set("hidden", true);
		inlineState.autoNaturalRows = 7;
		const inlineOut = stripTerminalSequences(
			renderOffscreenTabWidgets({ above, below, inlineState, defaultInlineWidgets: true }, 80).join("\n"),
		);
		expect(inlineOut).toContain("Inline · metrics");
		expect(inlineOut).toContain("status: ok");
		expect(inlineOut).toContain("Inline · hidden");
		expect(inlineOut).not.toContain("should stay collapsed");
		expect(inlineOut).toContain("Inline · status-card");
		expect(inlineOut).toContain("BELOW-STATUS");
		expect(inlineOut).not.toContain("Inline · empty");
		expect(inlineState.autoNaturalRows).toBe(7);

		// Side-panel mode renders framed widgets at >= 80 cols without mutating scrollOffset,
		// and falls back to inline mode below the panel width floor.
		const panelState = createWidgetPanelTabState();
		panelState.open = true;
		panelState.scrollOffset = 99;
		const panelOut = stripTerminalSequences(
			renderOffscreenTabWidgets(
				{ above, below, inlineState, defaultInlineWidgets: true, panelState, viewportRows: 24 },
				100,
			).join("\n"),
		);
		expect(panelOut).toContain("Widgets");
		expect(panelOut).toContain("metrics");
		expect(panelOut).toContain("status: ok");
		expect(panelOut).toContain("→ to close");
		expect(panelState.scrollOffset).toBe(99);

		const narrowFallback = stripTerminalSequences(
			renderOffscreenTabWidgets(
				{ above, below, inlineState, defaultInlineWidgets: true, panelState, viewportRows: 24 },
				60,
			).join("\n"),
		);
		expect(narrowFallback).toContain("Inline · metrics");
		expect(narrowFallback).not.toContain("→ to close");

		// Dock mode renders above-editor widgets before below-editor widgets when inline is disabled.
		const dockOut = stripTerminalSequences(
			renderOffscreenTabWidgets({ above, below, defaultInlineWidgets: false }, 80).join("\n"),
		);
		expect(dockOut).toContain("status: ok");
		expect(dockOut).toContain("BELOW-STATUS");
		expect(dockOut.indexOf("status: ok")).toBeLessThan(dockOut.indexOf("BELOW-STATUS"));
		expect(dockOut).not.toContain("Inline ·");

		// ExtensionUiController.tabWidgets reads mounted live maps and parked tab maps without
		// allocating records for unknown tabs.
		const extUi = new ExtensionUiController({} as never);
		extUi.activeTabIdForUi = "tab-active";
		extUi.extensionWidgetsAbove.set("live", new Text("LIVE-W", 0, 0));
		extUi.tabExtensionUi("tab-parked").widgetsBelow.set("parked", new Text("PARKED-W", 0, 0));
		expect(extUi.tabWidgets("tab-active").above.has("live")).toBe(true);
		expect(extUi.tabWidgets("tab-parked").below.has("parked")).toBe(true);
		expect(extUi.tabWidgets("tab-unknown").above.size).toBe(0);
		expect(extUi.tabUi.has("tab-unknown")).toBe(false);
	});

	it("appends per-tab widgets before draft in both cached and offscreen dumpTabSurface paths without stealing focus", async () => {
		const cachedTab = {
			id: "tab-cached",
			title: "Cached-Tab",
			status: "idle" as const,
			loading: false,
			unread: false,
			draftInput: "pending draft",
			runtime: {
				cwd: "/repo",
				session: {
					sessionId: "sess-cached",
					sessionManager: {
						buildContextEntries: () => [],
						getBranch: () => [],
					},
				},
			},
		} as unknown as AgentTab;

		const bgEntry = {
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user", content: "check status", timestamp: 1 },
		};
		const offscreenTab = {
			id: "tab-bg",
			title: "Background-Tab",
			status: "idle" as const,
			loading: false,
			unread: false,
			draftInput: "bg draft",
			runtime: {
				cwd: "/repo",
				session: {
					sessionId: "sess-bg",
					sessionManager: {
						buildContextEntries: () => [bgEntry],
						getBranch: () => [bgEntry],
					},
				},
			},
		} as unknown as AgentTab;

		const bgWidgets = new Map<string, Component>([["metrics", new Text("BG-WIDGET: ready", 0, 0)]]);
		const cachedWidgets = new Map<string, Component>([["metrics", new Text("CACHED-WIDGET: active", 0, 0)]]);
		const renderWidgets = (tabId: string, width: number) =>
			renderOffscreenTabWidgets(
				{
					above: tabId === "tab-bg" ? bgWidgets : cachedWidgets,
					below: new Map(),
					defaultInlineWidgets: true,
				},
				width,
			);

		// Cached transcript path appends tab widgets before draft.
		const cachedLines = dumpTabSurface(
			{
				renderHome: () => [],
				findTabBySessionId: (sid) => (sid === "sess-cached" ? cachedTab : undefined),
				cachedTranscriptComponents: () => [new Text("Cached assistant reply", 0, 0)],
				renderTabWidgets: renderWidgets,
			},
			"sess-cached",
			80,
		);
		const cachedText = stripTerminalSequences(cachedLines.join("\n"));
		expect(cachedText).toContain("Cached assistant reply");
		expect(cachedText).toContain("Inline · metrics");
		expect(cachedText).toContain("CACHED-WIDGET: active");
		expect(cachedText).toContain("draft: pending draft");
		expect(cachedText.indexOf("CACHED-WIDGET: active")).toBeLessThan(cachedText.indexOf("draft: pending draft"));

		// Background dump-screen without --focus renders offscreen transcript, widgets, draft, and overlays
		// in order while leaving active focus unchanged.
		let focused = "sess-cached";
		const host = new InteractiveCtlHost(
			{
				workdir: "/repo",
				getActiveSurfaceId: () => focused,
				listTabs: () => [cachedTab, offscreenTab],
				findTabBySessionId: (sid) =>
					sid === "sess-cached" ? cachedTab : sid === "sess-bg" ? offscreenTab : undefined,
				focusSurface: async (sid) => {
					focused = sid;
				},
				injectInput: () => {},
				ensureSessionBound: async () => {},
				submitFocused: () => {},
				newBackgroundTab: async () => {},
				queueCompactionSteer: () => {},
				recordPromptHistory: () => {},
				showTabToast: () => {},
				waitingInteractionCount: () => 0,
				hasLiveCapturingOverlay: () => false,
				dispatchTabOverlayKeys: () => false,
				screenWidth: () => 80,
				renderLiveTui: () => ["LIVE-TUI"],
				renderLiveOverlays: () => [],
				renderHome: () => ["HOME"],
				cachedTranscriptComponents: () => undefined,
				renderTabWidgets: renderWidgets,
				renderTabOverlays: () => ["TAB-OVERLAY"],
				requestRender: () => {},
				showWarning: () => {},
			},
			tmpDir,
		);

		host.start();
		try {
			const res = await requestCtl(instanceCtlSocketFile(tmpDir, process.pid), {
				op: "dump-screen",
				tabTitle: "Background-Tab",
			});
			expect(res.ok).toBe(true);
			expect(focused).toBe("sess-cached");
			const plain = stripTerminalSequences(res.text ?? "");
			expect(plain).toContain("> check status");
			expect(plain).toContain("Inline · metrics");
			expect(plain).toContain("BG-WIDGET: ready");
			expect(plain).toContain("draft: bg draft");
			expect(plain).toContain("TAB-OVERLAY");
			expect(plain).not.toContain("LIVE-TUI");
			expect(plain.indexOf("BG-WIDGET: ready")).toBeLessThan(plain.indexOf("draft: bg draft"));
			expect(plain.indexOf("draft: bg draft")).toBeLessThan(plain.indexOf("TAB-OVERLAY"));
		} finally {
			host.dispose();
		}
	});
});

describe("mpi ctl in TSP mode (cache bypass, live dump, native overlay wait & text dump)", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ctl-tsp-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	function createHeadlessTspRenderer(): TuiTspRenderer {
		const terminal: Terminal = {
			columns: 120,
			rows: 36,
			kittyProtocolActive: false,
			start() {},
			stop() {},
			async drainInput() {},
			write() {},
			moveBy() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			setTitle() {},
			setProgress() {},
			setProgramStatus() {},
		};
		const adapter = new TspTerminalAdapter(terminal, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, cols: 120 }),
		});
		return new TuiTspRenderer(adapter);
	}

	it("skips partial TSP chatContainer cache in cachedTranscriptComponents while keeping tab-switch notice restore", () => {
		const tspUi = createHeadlessTspRenderer();
		const settledEntries = [
			{
				type: "message" as const,
				id: "m1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user" as const, content: "Inspect TSP ctl", timestamp: 1 },
			},
			{
				type: "message" as const,
				id: "m2",
				parentId: "m1",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: "Full assistant reply from SessionManager" }],
					timestamp: 2,
				},
			},
		];
		const session = {
			sessionId: "sess-tsp-1",
			isStreaming: false,
			sessionManager: {
				getBranch: () => settledEntries,
				buildContextEntries: () => settledEntries,
			},
		};
		const chat = new Container();
		// Simulate TSP mode where cold tab switch skipped transcript.rebuild() and only a notice was pushed.
		chat.addChild(new Text("Tab marked done.", 0, 0));
		const handover = new TabUiHandover({
			tabs: { manager: undefined },
			runtime: {
				current: { session } as never,
				unsubscribe: undefined,
				applySettings: () => {},
				subscribe: () => {},
			},
			transcript: {
				chat,
				loaded: new Container(),
				pending: new Container(),
				pendingTools: new Map(),
				streamingComponent: undefined,
				streamingMessage: undefined,
				beforeCapture: () => {},
				rebuild: () => {},
				showCompactionHistory: () => {},
				renderEntries: () => {},
				resyncQueues: () => {},
				updatePending: () => {},
				scrollAnchor: () => undefined,
				restoreScrollAnchor: () => {},
			},
			turn: { endInterruptArm: () => {}, resetRunMarkers: () => {} },
			extensions: {
				controller: {
					activeTabIdForUi: undefined,
					tabUi: new Map(),
					detachTabUi: () => {},
					attachTabUi: () => {},
					focusTabInteractions: () => {},
				},
				bind: async () => {},
				setupShortcuts: () => {},
				showResources: () => {},
			},
			view: {
				ui: tspUi,
				homeActive: false,
				hiddenThinkingLabel: undefined,
				toolOutputExpanded: false,
				leaveHome: () => {},
				showWorking: () => {},
				showCompaction: () => {},
				clearWorking: () => {},
				setDraft: () => {},
				updateProviderCount: () => {},
				updateBorder: () => {},
				updateTitle: () => {},
				syncToast: () => {},
				hidePreview: () => {},
				showError: () => {},
			},
		});

		handover.captureTranscript("t1");
		// ctl dump-screen must NOT receive the 1-line partial notice shell.
		expect(handover.cachedTranscriptComponents("t1", session as never)).toBeUndefined();
		// Switching back to the tab in TSP still restores ephemeral notices.
		expect(handover.restoreTranscript("t1")).toBe(true);
		expect(chat.children).toHaveLength(1);

		const parkedTab = {
			id: "t1",
			title: "tern-tsp-1",
			status: "done" as const,
			loading: false,
			unread: false,
			draftInput: "",
			runtime: { cwd: "/repo", session },
		} as unknown as AgentTab;

		const lines = dumpTabSurface(
			{
				renderHome: () => [],
				findTabBySessionId: (sid) => (sid === "sess-tsp-1" ? parkedTab : undefined),
				cachedTranscriptComponents: (tabId, s) => handover.cachedTranscriptComponents(tabId, s),
			},
			"sess-tsp-1",
			100,
		);
		const dumped = lines.join("\n");
		expect(dumped).toContain("> Inspect TSP ctl");
		expect(dumped).toContain("Full assistant reply from SessionManager");
		expect(dumped).not.toBe("Tab marked done.");
	});

	it("includes in-flight streaming output in dumpTabSurface and assembles full live surface in dumpTspLiveSurface", () => {
		const streamingMsg = {
			role: "assistant",
			content: [
				{ type: "text", text: "Streaming partial answer..." },
				{ type: "toolCall", id: "call-run-1", name: "bash", arguments: { command: "ls -la" } },
			],
			api: "openai-responses",
			provider: "demo",
			model: "demo-1",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 3,
		} as AssistantMessage;

		const entries = [
			{
				type: "message" as const,
				id: "m1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user" as const, content: "Run diagnostics", timestamp: 1 },
			},
			{
				type: "message" as const,
				id: "m2",
				parentId: "m1",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					role: "toolResult" as const,
					toolCallId: "call-done-0",
					toolName: "read",
					content: [{ type: "text" as const, text: "config loaded" }],
					isError: false,
					timestamp: 2,
				},
			},
		];
		const activeTab = {
			id: "t-live",
			title: "tern-tsp-live",
			status: "running" as const,
			loading: false,
			unread: false,
			draftInput: "stale draft",
			runtime: {
				cwd: "/repo",
				session: {
					sessionId: "sess-live",
					agent: { state: { streamingMessage: streamingMsg } },
					sessionManager: {
						getBranch: () => entries,
						buildContextEntries: () => entries,
					},
				},
			},
		} as unknown as AgentTab;

		// Background dump includes settled history + streaming text + running tool placeholder + draft.
		const bgDump = dumpTabSurface(
			{
				renderHome: () => [],
				findTabBySessionId: (sid) => (sid === "sess-live" ? activeTab : undefined),
				cachedTranscriptComponents: () => undefined,
			},
			"sess-live",
			100,
		).join("\n");
		expect(bgDump).toContain("> Run diagnostics");
		expect(bgDump).toContain("[tool:read done]\nconfig loaded");
		expect(bgDump).toContain("Streaming partial answer...");
		expect(bgDump).toContain("[tool:bash running]");
		expect(bgDump).toContain("draft: stale draft");

		// Live TSP dump renders full history + streaming text + live tool component (without duplicate placeholder)
		// + widgets + live editor + footer.
		const liveDump = dumpTspLiveSurface(
			{
				activeSurfaceId: "sess-live",
				findTabBySessionId: (sid) => (sid === "sess-live" ? activeTab : undefined),
				streamingMessage: streamingMsg,
				pendingTools: [new Text("LIVE-TOOL: bash ls -la", 0, 0)],
				tabBar: new Text("TAB-BAR: tern-tsp-live", 0, 0),
				pendingMessages: new Text("QUEUED: follow-up", 0, 0),
				status: new Text("STATUS: Working", 0, 0),
				editor: new Text("LIVE-EDITOR: typed now", 0, 0),
				footer: new Text("FOOTER: model/branch", 0, 0),
				renderHome: () => ["HOME-LAUNCHER"],
				renderWidgets: () => ["WIDGET: tasks (1)"],
			},
			100,
		).join("\n");
		expect(liveDump).toContain("TAB-BAR: tern-tsp-live");
		expect(liveDump).toContain("> Run diagnostics");
		expect(liveDump).toContain("Streaming partial answer...");
		expect(liveDump).toContain("LIVE-TOOL: bash ls -la");
		expect(liveDump).not.toContain("[tool:bash running]");
		expect(liveDump).toContain("QUEUED: follow-up");
		expect(liveDump).toContain("STATUS: Working");
		expect(liveDump).toContain("WIDGET: tasks (1)");
		expect(liveDump).toContain("LIVE-EDITOR: typed now");
		expect(liveDump).toContain("FOOTER: model/branch");
		expect(liveDump).not.toContain("draft: stale draft");

		// Deduplication: if streamingMessage is already in entries by identity, it is emitted once.
		const settledEntries = [
			...entries,
			{
				type: "message" as const,
				id: "m3",
				parentId: "m2",
				timestamp: "2026-01-01T00:00:02.000Z",
				message: streamingMsg,
			},
		];
		(
			activeTab.runtime!.session.sessionManager as { getBranch: () => unknown; buildContextEntries: () => unknown }
		).getBranch = () => settledEntries;
		(
			activeTab.runtime!.session.sessionManager as { getBranch: () => unknown; buildContextEntries: () => unknown }
		).buildContextEntries = () => settledEntries;
		const dedupDump = dumpTspLiveSurface(
			{
				activeSurfaceId: "sess-live",
				findTabBySessionId: (sid) => (sid === "sess-live" ? activeTab : undefined),
				streamingMessage: streamingMsg,
				renderHome: () => [],
			},
			100,
		).join("\n");
		expect(dedupDump.split("Streaming partial answer...").length - 1).toBe(1);

		// Home surface in live TSP dump renders tab bar + Home view.
		const homeDump = dumpTspLiveSurface(
			{
				activeSurfaceId: HOME_TAB_ID,
				findTabBySessionId: () => undefined,
				tabBar: new Text("TAB-BAR: Home", 0, 0),
				renderHome: () => ["HOME-LAUNCHER"],
			},
			100,
		).join("\n");
		expect(homeDump).toContain("TAB-BAR: Home");
		expect(homeDump).toContain("HOME-LAUNCHER");
	});

	it("reports wait-for-input and dumps native TSP overlays (picker, prefs, status sheet) end-to-end over ctl socket", async () => {
		const tspUi = createHeadlessTspRenderer();
		const models: Model<Api>[] = Array.from({ length: 50 }, (_, idx) => ({
			id: `model-${String(idx + 1).padStart(2, "0")}`,
			name: `Model ${idx + 1}`,
			api: "openai-responses",
			provider: idx % 2 === 0 ? "openai" : "anthropic",
			baseUrl: "https://example.invalid",
			reasoning: idx === 25,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_000,
		}));
		const entries = [
			{
				type: "message" as const,
				id: "m1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user" as const, content: "Pick a better model", timestamp: 1 },
			},
		];
		const session = {
			sessionId: "sess-ov",
			model: models[25],
			sessionManager: {
				getCwd: () => "/repo",
				getBranch: () => entries,
				buildContextEntries: () => entries,
			},
		};
		const tab = {
			id: "t-ov",
			title: "TSP-Tab",
			status: "idle" as const,
			loading: false,
			unread: false,
			draftInput: "",
			runtime: { cwd: "/repo", session },
		} as unknown as AgentTab;

		const bridge = new TspInteractiveBridge({
			getUi: () => tspUi,
			getSession: () => session as never,
			getFooterData: () =>
				({
					getGitBranch: () => "main",
					getExtensionStatuses: () => new Map([["mode", "ADHD ON"]]),
					getAvailableProviderCount: () => 2,
				}) as never,
			getActiveTabId: () => "t-ov",
			getTabBarModel: () => undefined,
			getEditor: () => ({ getText: () => "", setText: () => {} }) as never,
			getStreamingMessage: () => undefined,
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getTabWidgets: () => [],
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getHomeState: () => ({ active: false, mode: "agents", version: "1.0.0", workdir: "/repo" }),
			onSelectTab: () => {},
			onSendPrompt: () => {},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
		});
		expect(bridge.attachIfActive()).toBe(true);

		const ctlHost = new InteractiveCtlHost(
			{
				workdir: "/repo",
				getActiveSurfaceId: () => "sess-ov",
				listTabs: () => [tab],
				findTabBySessionId: (sid) => (sid === "sess-ov" ? tab : undefined),
				focusSurface: async () => {},
				injectInput: (data) => tspUi.injectInput(data),
				ensureSessionBound: async () => {},
				submitFocused: () => {},
				newBackgroundTab: async () => {},
				queueCompactionSteer: () => {},
				recordPromptHistory: () => {},
				showTabToast: () => {},
				waitingInteractionCount: () => 0,
				hasLiveCapturingOverlay: () => tspUi.hasCapturingOverlay() || bridge.hasActiveNativeOverlay,
				dispatchTabOverlayKeys: () => false,
				screenWidth: () => 120,
				renderLiveTui: (width) =>
					dumpTspLiveSurface(
						{
							activeSurfaceId: "sess-ov",
							findTabBySessionId: (sid) => (sid === "sess-ov" ? tab : undefined),
							renderHome: () => [],
						},
						width,
					),
				renderLiveOverlays: (width) => [
					...tspUi.renderVisibleOverlays(width),
					...bridge.renderActiveNativeOverlayText(),
				],
				renderHome: () => [],
				cachedTranscriptComponents: () => undefined,
				renderTabOverlays: () => [],
				requestRender: () => tspUi.requestRender(),
				showWarning: () => {},
			},
			tmpDir,
		);

		ctlHost.start();
		const sock = instanceCtlSocketFile(tmpDir, process.pid);
		try {
			// 1. Model picker (50 items -> windowed around current selection model-26)
			expect(bridge.openModelPicker(models, models[25], undefined, () => {})).toBe(true);
			const waitWhileOpen = await requestCtl(sock, { op: "wait", timeout: 0 });
			expect(waitWhileOpen.ok).toBe(true);
			expect(waitWhileOpen.data?.kind === "wait" && waitWhileOpen.data.status).toBe("wait-for-input");

			const pickerDump = await requestCtl(sock, { op: "dump-screen" });
			expect(pickerDump.ok).toBe(true);
			const pickerText = stripTerminalSequences(pickerDump.text ?? "");
			expect(pickerText).toContain("> Pick a better model");
			expect(pickerText).toContain("[Select Model]");
			expect(pickerText).toContain("> model-26 (current)");
			expect(pickerText).toContain("--- Preview ---");
			expect(pickerText).toContain("Model ID: model-26");
			expect(pickerText).toContain("... (10 more)");

			// 1b. Moving selection down past the window center via send-keys shifts the window and updates Preview
			const moveDownRes = await requestCtl(sock, {
				op: "send-keys",
				keys: Array.from({ length: 15 }, () => "\x1b[B"),
			});
			expect(moveDownRes.ok).toBe(true);
			const movedDump = await requestCtl(sock, { op: "dump-screen" });
			const movedText = stripTerminalSequences(movedDump.text ?? "");
			expect(movedText).toContain("earlier");
			expect(movedText).toContain("Model ID: model-32");

			// 2. Escape via mpi ctl send-keys dismisses the native picker and clears wait-for-input
			const escRes = await requestCtl(sock, { op: "send-keys", keys: ["\x1b"] });
			expect(escRes.ok).toBe(true);
			expect(bridge.hasActiveNativeOverlay).toBe(false);
			const waitAfterEsc = await requestCtl(sock, { op: "wait", timeout: 0 });
			expect(waitAfterEsc.data?.kind === "wait" && waitAfterEsc.data.status).toBe("finished");

			// 3. Settings prefs sheet dumps pages, sections, focused row, and controls
			expect(
				bridge.openSettingsPrefs(
					[
						{ id: "theme", label: "Theme", currentValue: "dark", values: ["dark", "light"] },
						{ id: "autocompact", label: "Auto-compact", currentValue: "true", values: ["true", "false"] },
					],
					() => {},
				),
			).toBe(true);
			const prefsDump = await requestCtl(sock, { op: "dump-screen" });
			const prefsText = stripTerminalSequences(prefsDump.text ?? "");
			expect(prefsText).toContain("[Settings]");
			expect(prefsText).toContain("Pages: [Display & Input] | Sessions");
			expect(prefsText).toContain("> Theme: dark");
			// Switch to the Sessions page via send-keys to see the boolean switch row
			const nextPageRes = await requestCtl(sock, { op: "send-keys", keys: ["\t"] });
			expect(nextPageRes.ok).toBe(true);
			const sessionsPageDump = await requestCtl(sock, { op: "dump-screen" });
			const sessionsPageText = stripTerminalSequences(sessionsPageDump.text ?? "");
			expect(sessionsPageText).toContain("Pages: Display & Input | [Sessions]");
			expect(sessionsPageText).toContain("Auto-compact: on");

			// 4. Status sheet overlay dumps workspace directory & git branch cleanly
			expect(bridge.openStatusSheet()).toBe(true);
			const statusDump = await requestCtl(sock, { op: "dump-screen" });
			const statusText = stripTerminalSequences(statusDump.text ?? "");
			expect(statusText).toContain("Directory");
			expect(statusText).toContain("/repo");
			expect(statusText).toContain("Git branch");
			expect(statusText).toContain("main");

			// 5. Generic list & table formatting coverage
			const customOverlay = formatTspNodeText({
				id: "ov",
				k: "overlay",
				p: { head: "Inspect", meta: "2 items", end: "ov.close", foot: "ov.foot" },
				c: [
					{ id: "ov.close", k: "button", p: { text: "x" } },
					{
						id: "ov.list",
						k: "list",
						p: {
							selected: "b",
							items: [
								{ id: "a", label: "Alpha", desc: "first" },
								{ id: "b", label: "Beta", desc: "second" },
							],
						},
					},
					{
						id: "ov.foot",
						k: "row",
						c: [{ id: "ov.ok", k: "button", p: { text: "Confirm", keys: ["enter"] } }],
					},
				],
			}).join("\n");
			expect(customOverlay).toContain("[Inspect] 2 items");
			expect(customOverlay).toContain("> Beta - second");
			expect(customOverlay).toContain("[Confirm (enter)]");
			expect(customOverlay).not.toContain("[x]");
		} finally {
			bridge.closeNativeOverlay();
			ctlHost.dispose();
		}
	});
});

describe("ctl tab lifecycle commands (create-tab, close-tab, clone-tab)", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-ctl-tabs-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("parses create-tab, close-tab, and clone-tab flags and validates invalid combinations", () => {
		const created = parseCtlArgs(
			["create-tab", "--title", "S:w-1", "--cwd", "./wt-1", "--after-session", "sess-main"],
			"/repo",
		);
		expect(created.op).toBe("create-tab");
		expect(created.newTitle).toBe("S:w-1");
		expect(created.newWorkdir).toBe("/repo/wt-1");
		expect(created.afterSessionId).toBe("sess-main");
		expect(created.focus).toBeUndefined();

		const createdPositional = parseCtlArgs(["--focus", "create-tab", "Worker", "One"], "/repo");
		expect(createdPositional.newTitle).toBe("Worker One");
		expect(createdPositional.focus).toBe(true);

		const cloned = parseCtlArgs(
			["--session", "sess-main", "clone-tab", "--title", "S:w-2", "--cwd", "/tmp/wt"],
			"/repo",
		);
		expect(cloned.op).toBe("clone-tab");
		expect(cloned.sessionId).toBe("sess-main");
		expect(cloned.newTitle).toBe("S:w-2");
		expect(cloned.newWorkdir).toBe("/tmp/wt");

		const closed = parseCtlArgs(["--tab", "S:w-1", "close-tab"], "/repo");
		expect(closed.op).toBe("close-tab");
		expect(closed.tabTitle).toBe("S:w-1");

		expect(() => parseCtlArgs(["--tab", "main", "create-tab"], "/repo")).toThrow(/does not accept --tab/);
		expect(() => parseCtlArgs(["close-tab"], "/repo")).toThrow(/requires --tab or --session/);
		expect(() => parseCtlArgs(["--title", "x", "wait"], "/repo")).toThrow(/only applies to create-tab/);
	});

	it("round-trips create-tab, clone-tab, and close-tab over the ctl socket", async () => {
		const tabs: FakeTab[] = [
			{
				id: "t-main",
				sessionId: "sess-main",
				title: "main",
				status: "idle",
				draftInput: "",
				messages: [],
				waitingCount: 0,
				overlays: [],
			},
		];
		const fake = createFakeHost(tabs, "sess-main");
		let nextSeq = 1;
		fake.host.createTab = async (opts) => {
			const idx = nextSeq++;
			const created: FakeTab = {
				id: `t-w-${idx}`,
				sessionId: `sess-w-${idx}`,
				title: opts.title ?? `Agent-${idx}`,
				status: "idle",
				draftInput: "",
				messages: [],
				waitingCount: 0,
				overlays: [],
			};
			tabs.push(created);
			return { tab: created.title, session: created.sessionId, workdir: opts.workdir ?? "/repo" };
		};
		fake.host.cloneTab = async (source, opts) => {
			const idx = nextSeq++;
			const cloned: FakeTab = {
				id: `t-c-${idx}`,
				sessionId: `sess-c-${idx}`,
				title: opts.title ?? `${source.title}-cloned`,
				status: "idle",
				draftInput: "",
				messages: [...source.getMessages()],
				waitingCount: 0,
				overlays: [],
			};
			tabs.push(cloned);
			return { tab: cloned.title, session: cloned.sessionId, workdir: opts.workdir ?? "/repo" };
		};
		fake.host.closeTab = async (target) => {
			const pos = tabs.findIndex((item) => item.id === target.id);
			if (pos >= 0) tabs.splice(pos, 1);
			return { tab: target.title, session: target.sessionId, workdir: "/repo", closed: true };
		};

		const server = startInstanceCtlServer({ rootStateDir: tmpDir, pid: 4242, host: fake.host });
		try {
			const created = await requestCtl(server.socketPath, {
				op: "create-tab",
				newTitle: "S:worker-1",
				newWorkdir: "/repo/.worktrees/worker-1",
				afterSessionId: "sess-main",
			});
			expect(created.ok).toBe(true);
			expect(created.tab).toBe("S:worker-1");
			expect(created.session).toBe("sess-w-1");
			expect(created.data).toEqual({
				kind: "tab",
				tab: "S:worker-1",
				session: "sess-w-1",
				workdir: "/repo/.worktrees/worker-1",
			});

			const cloned = await requestCtl(server.socketPath, {
				op: "clone-tab",
				sessionId: "sess-main",
				newTitle: "S:worker-2",
				newWorkdir: "/repo",
			});
			expect(cloned.ok).toBe(true);
			expect(cloned.tab).toBe("S:worker-2");
			expect(tabs.map((t) => t.title)).toEqual(["main", "S:worker-1", "S:worker-2"]);

			const closed = await requestCtl(server.socketPath, {
				op: "close-tab",
				sessionId: "sess-w-1",
			});
			expect(closed.ok).toBe(true);
			expect(closed.data).toEqual({
				kind: "tab",
				tab: "S:worker-1",
				session: "sess-w-1",
				workdir: "/repo",
				closed: true,
			});
			expect(tabs.map((t) => t.title)).toEqual(["main", "S:worker-2"]);
		} finally {
			server.dispose();
		}
	});

	it("parses set-color, rename-tab, and abort-tab with a session target", () => {
		expect(parseCtlArgs(["--session", "sess-worker", "set-color", "cyan"], "/repo")).toMatchObject({
			op: "set-color",
			sessionId: "sess-worker",
			color: "cyan",
		});
		expect(parseCtlArgs(["--session", "sess-worker", "rename-tab", "Worker-02"], "/repo")).toMatchObject({
			op: "rename-tab",
			sessionId: "sess-worker",
			newTitle: "Worker-02",
		});
		expect(parseCtlArgs(["--session", "sess-worker", "abort-tab"], "/repo")).toMatchObject({
			op: "abort-tab",
			sessionId: "sess-worker",
		});
	});

	it("runs set-color, rename-tab, and abort-tab on a background tab without changing focus", async () => {
		const main: FakeTab = {
			id: "t1",
			sessionId: "sess-main",
			title: "main",
			status: "idle",
			draftInput: "",
			messages: [],
			waitingCount: 0,
			overlays: [],
		};
		const background: FakeTab = {
			id: "t2",
			sessionId: "sess-worker",
			title: "Worker-01",
			status: "running",
			draftInput: "",
			messages: [],
			waitingCount: 0,
			overlays: [],
		};
		const fake = createFakeHost([main, background], main.sessionId);
		const colorCalls: Array<{ id: string; color: string }> = [];
		const abortedIds: string[] = [];
		fake.host.setTabColor = async (tab, color) => {
			colorCalls.push({ id: tab.id, color });
			return { tab: tab.title, session: tab.sessionId, workdir: "/repo" };
		};
		fake.host.renameTab = async (tab, title) => {
			expect(tab.id).toBe(background.id);
			background.title = title;
			return { tab: title, session: tab.sessionId, workdir: "/repo" };
		};
		fake.host.abortTab = async (tab) => {
			abortedIds.push(tab.id);
			if (tab.id === background.id) background.status = "idle";
		};

		const server = startInstanceCtlServer({ rootStateDir: tmpDir, pid: 4243, host: fake.host });
		try {
			const colored = await requestCtl(server.socketPath, {
				op: "set-color",
				sessionId: background.sessionId,
				color: "cyan",
			});
			expect(colored.ok).toBe(true);
			expect(colorCalls).toEqual([{ id: background.id, color: "cyan" }]);

			const renamed = await requestCtl(server.socketPath, {
				op: "rename-tab",
				sessionId: background.sessionId,
				newTitle: "Worker-02",
			});
			expect(renamed.ok).toBe(true);
			expect(renamed.tab).toBe("Worker-02");
			expect(background.title).toBe("Worker-02");

			const aborted = await requestCtl(server.socketPath, {
				op: "abort-tab",
				sessionId: background.sessionId,
			});
			expect(aborted.ok).toBe(true);
			expect(abortedIds).toEqual([background.id]);

			expect(fake.focusHistory).toEqual([]);
			expect(fake.getActiveSurfaceId()).toBe(main.sessionId);
		} finally {
			server.dispose();
		}
	});
});

describe("queued context compaction (mpi ctl compact, TabCompactor, and send-prompt /compact guard)", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ctl-compact-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("parses compact CLI args and formats JSON and pretty output", () => {
		const parsed = parseCtlArgs(
			[
				"--tab",
				"Worker-01",
				"compact",
				"anthropic/claude-sonnet",
				"Keep recent file paths.",
				"--continue",
				"Continue remaining steps.",
				"--json",
			],
			tmpDir,
		);
		expect(parsed.op).toBe("compact");
		expect(parsed.compactArgs).toBe("anthropic/claude-sonnet Keep recent file paths.");
		expect(parsed.continuePrompt).toBe("Continue remaining steps.");
		expect(parsed.json).toBe(true);
		expect(shouldTruncateCtlOutput("compact")).toBe(false);

		const bare = parseCtlArgs(["--tab", "Worker-01", "compact"], tmpDir);
		expect(bare.op).toBe("compact");
		expect(bare.compactArgs).toBeUndefined();
		expect(bare.continuePrompt).toBeUndefined();

		expect(() => parseCtlArgs(["compact", "--continue", "   "], tmpDir)).toThrow(/non-empty/);

		const queuedJson = JSON.parse(
			formatCtlJsonResponse(
				{
					ok: true,
					tab: "Worker-01",
					session: "sess-1",
					data: {
						kind: "compact",
						status: "queued",
						queued: true,
						continued: true,
						modelRef: "anthropic/claude-sonnet",
					},
				},
				{ op: "compact", pid: 42 },
			),
		);
		expect(queuedJson).toEqual({
			ok: true,
			op: "compact",
			pid: 42,
			tab: "Worker-01",
			session: "sess-1",
			status: "queued",
			queued: true,
			continued: true,
			modelRef: "anthropic/claude-sonnet",
		});

		expect(
			formatCtlPrettyText(
				{
					ok: true,
					tab: "Worker-01",
					session: "sess-1",
					data: {
						kind: "compact",
						status: "queued",
						queued: true,
						continued: true,
						modelRef: "anthropic/claude-sonnet",
					},
				},
				{ op: "compact", color: false },
			),
		).toBe("QUEUED compact (after turn · anthropic/claude-sonnet) -> Worker-01 (sess-1) · continue");

		expect(
			formatCtlPrettyText(
				{
					ok: true,
					tab: "Worker-01",
					session: "sess-1",
					data: {
						kind: "compact",
						status: "started",
						queued: false,
						continued: false,
					},
				},
				{ op: "compact", color: false },
			),
		).toBe("OK compact (started) -> Worker-01 (sess-1)");
	});

	it("synchronously rejects send-prompt '/compact' targeting self or a busy tab before ACK, while allowing idle peer tabs", async () => {
		const selfTab: FakeTab = {
			id: "t1",
			sessionId: "sess-1",
			title: "Agent-01",
			status: "idle",
			draftInput: "",
			messages: [],
			waitingCount: 0,
			overlays: [],
		};
		const busyPeer: FakeTab = {
			id: "t2",
			sessionId: "sess-2",
			title: "Worker-Busy",
			status: "running",
			draftInput: "",
			messages: [],
			waitingCount: 0,
			overlays: [],
		};
		const idlePeer: FakeTab = {
			id: "t3",
			sessionId: "sess-3",
			title: "Worker-Idle",
			status: "idle",
			draftInput: "",
			messages: [],
			waitingCount: 0,
			overlays: [],
		};
		const fake = createFakeHost([selfTab, busyPeer, idlePeer], selfTab.sessionId);

		// Self-targeted send-prompt '/compact' is rejected even if status appears idle, and does not steal focus.
		const selfRes = await handleCtlRequest(
			{
				op: "send-prompt",
				tabTitle: "Agent-01",
				focus: true,
				prompt: "  /compact Keep recent context",
				fromTabTitle: "Agent-01",
				fromPid: 9001,
			},
			fake.host,
			{ serverPid: 9001 },
		);
		expect(selfRes.ok).toBe(false);
		expect(selfRes.error).toMatch(/Refusing send-prompt '\/compact' to your own tab/);
		expect(selfRes.error).toMatch(/compact \[args\.\.\.\] --continue/);
		expect(fake.submits).toEqual([]);
		expect(fake.focusHistory).toEqual([]);

		// Busy peer send-prompt '/compact' is rejected without calling submitToTab or stealing focus.
		const busyRes = await handleCtlRequest(
			{
				op: "send-prompt",
				tabTitle: "Worker-Busy",
				focus: true,
				prompt: "/compact",
				fromTabTitle: "Agent-01",
				fromPid: 9001,
			},
			fake.host,
			{ serverPid: 9001 },
		);
		expect(busyRes.ok).toBe(false);
		expect(busyRes.error).toMatch(/Refusing send-prompt '\/compact' on busy tab 'Worker-Busy'/);
		expect(fake.submits).toEqual([]);
		expect(fake.focusHistory).toEqual([]);

		// Unrelated slash command prefix like '/compaction-status' is not blocked.
		const otherSlash = await handleCtlRequest(
			{
				op: "send-prompt",
				tabTitle: "Agent-01",
				prompt: "/compaction-status",
				fromTabTitle: "Agent-01",
				fromPid: 9001,
			},
			fake.host,
			{ serverPid: 9001 },
		);
		expect(otherSlash.ok).toBe(true);
		expect(fake.submits).toHaveLength(1);

		// Idle peer tab still allows send-prompt '/compact'.
		const idlePeerRes = await handleCtlRequest(
			{
				op: "send-prompt",
				tabTitle: "Worker-Idle",
				prompt: "/compact keep summary",
				fromTabTitle: "Agent-01",
				fromPid: 9001,
			},
			fake.host,
			{ serverPid: 9001 },
		);
		expect(idlePeerRes.ok).toBe(true);
		expect(fake.submits).toHaveLength(2);

		// Same tab title from a different mpi pid targeting an idle tab is not self.
		const crossInstanceRes = await handleCtlRequest(
			{
				op: "send-prompt",
				tabTitle: "Agent-01",
				prompt: "/compact",
				fromTabTitle: "Agent-01",
				fromPid: 9999,
			},
			fake.host,
			{ serverPid: 9001 },
		);
		expect(crossInstanceRes.ok).toBe(true);
		expect(fake.submits).toHaveLength(3);
	});

	it("queues busy tabs until settle without aborting, starts idle tabs immediately, and triggers --continue after compaction", async () => {
		let streaming = true;
		let compacting = false;
		let failNextCompact = false;
		const compactCalls: Array<{ instructions?: string; modelId?: string }> = [];
		const promptCalls: Array<{ text: string; streamingBehavior?: string }> = [];
		const claims: string[] = [];
		const toasts: Array<{ type: string; message: string }> = [];

		const sonnetModel = { provider: "anthropic", id: "claude-sonnet" };
		const fakeTab = {
			id: "tab-1",
			title: "Agent-01",
			status: "running",
			loading: false,
			unread: false,
			draftInput: "",
			runtime: {
				cwd: tmpDir,
				session: {
					sessionId: "sess-1",
					get isStreaming() {
						return streaming;
					},
					get isCompacting() {
						return compacting;
					},
					modelRuntime: {
						getAvailableSnapshot: () => [sonnetModel],
						getProvider: (provider: string) => (provider === "anthropic" ? {} : undefined),
					},
					sessionManager: { getCwd: () => tmpDir, getBranch: () => [] },
					compact: async (instructions?: string, model?: { id: string }) => {
						compacting = true;
						compactCalls.push({ instructions, modelId: model?.id });
						await new Promise((resolve) => setTimeout(resolve, 10));
						compacting = false;
						if (failNextCompact) {
							failNextCompact = false;
							throw new Error("boom");
						}
						return { summary: "ok", firstKeptEntryId: "e1", tokensBefore: 1000 };
					},
					prompt: async (text: string, opts?: { streamingBehavior?: string }) => {
						promptCalls.push({ text, streamingBehavior: opts?.streamingBehavior });
					},
				},
			},
		} as unknown as AgentTab;

		const compactor = new TabCompactor({
			findTabById: (id) => (id === fakeTab.id ? fakeTab : undefined),
			ensureSessionBound: async () => {},
			onCompactionClaimed: (_tab, _session, modelRef) => claims.push(`claim:${modelRef ?? ""}`),
			onCompactionReleased: () => claims.push("release"),
			showTabToast: (_tab, type, message) => toasts.push({ type, message }),
			onSnapshotChanged: () => {},
			requestRender: () => {},
		});

		// Unknown model on a known provider fails synchronously before queueing.
		await expect(compactor.compact(fakeTab, { args: "anthropic/nonexistent keep X" })).rejects.toThrow(
			/Unknown model: anthropic\/nonexistent\. Run `mpi --list-models` to see available models\./,
		);

		// Busy tab queues compaction instead of aborting the active turn.
		const queued = await compactor.compact(fakeTab, {
			args: "anthropic/claude-sonnet Keep open tasks",
			continuePrompt: "Continue remaining work",
		});
		expect(queued).toEqual({
			status: "queued",
			queued: true,
			continued: true,
			modelRef: "anthropic/claude-sonnet",
		});
		expect(compactCalls).toEqual([]);
		expect(compactor.hasActiveOrPending(fakeTab.id)).toBe(true);

		// Draining while still streaming does nothing.
		compactor.drainIfIdle(fakeTab.id);
		expect(compactCalls).toEqual([]);

		// Once settled, drain runs compaction with the resolved model/instructions and submits continuePrompt.
		streaming = false;
		compactor.drainIfIdle(fakeTab.id);
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(compactCalls).toEqual([{ instructions: "Keep open tasks", modelId: "claude-sonnet" }]);
		expect(promptCalls).toEqual([{ text: "Continue remaining work", streamingBehavior: undefined }]);
		expect(claims).toEqual(["claim:anthropic/claude-sonnet", "release"]);
		expect(compactor.hasActiveOrPending(fakeTab.id)).toBe(false);

		// Idle tab starts immediately; failure surfaces an error toast and skips continuePrompt.
		failNextCompact = true;
		const started = await compactor.compact(fakeTab, {
			args: "Keep notes",
			continuePrompt: "Should not fire on failure",
		});
		expect(started).toEqual({ status: "started", queued: false, continued: true });
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(promptCalls).toHaveLength(1);
		expect(toasts.some((t) => t.type === "error" && t.message.includes("Compaction failed: boom"))).toBe(true);

		// Closing a tab cancels its pending compaction.
		streaming = true;
		await compactor.compact(fakeTab, { args: "Cancelled on close", continuePrompt: "nope" });
		compactor.cancel(fakeTab.id);
		streaming = false;
		compactor.drainIfIdle(fakeTab.id);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(compactCalls).toHaveLength(2);

		// Background submitCtlPrompt '/compact' routes through resolveCompactTargetArgs/compactTab.
		expect(resolveCompactTargetArgs(fakeTab.runtime!.session, "anthropic/claude-sonnet focus")).toEqual({
			modelRef: "anthropic/claude-sonnet",
			model: sonnetModel,
			instructions: "focus",
		});
		await submitCtlPrompt(
			{
				ensureSessionBound: async () => {},
				submitFocused: async () => {},
				newBackgroundTab: async () => {},
				compactTab: (tab, opts) => compactor.compact(tab, opts),
				queueCompactionSteer: () => {},
				recordPromptHistory: () => {},
				showTabToast: () => {},
				requestRender: () => {},
			},
			fakeTab,
			"/compact anthropic/claude-sonnet via submit",
			{ focus: false },
		);
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(compactCalls.at(-1)).toEqual({ instructions: "via submit", modelId: "claude-sonnet" });
	});

	it("round-trips compact --continue and self send-prompt '/compact' rejection over the ctl Unix socket", async () => {
		const tab: FakeTab = {
			id: "t1",
			sessionId: "sess-1",
			title: "Agent-01",
			status: "running",
			draftInput: "",
			messages: [],
			waitingCount: 0,
			overlays: [],
		};
		const fake = createFakeHost([tab], tab.sessionId);
		const compactRequests: Array<{ args?: string; continuePrompt?: string }> = [];
		fake.host.compactTab = async (_handle, options) => {
			compactRequests.push({ args: options?.args, continuePrompt: options?.continuePrompt });
			return {
				status: "queued",
				queued: true,
				continued: Boolean(options?.continuePrompt),
			};
		};

		const pid = process.pid;
		await writeInstanceSnapshot(
			tmpDir,
			createInstanceSnapshot(
				{
					workdir: tmpDir,
					activeTabId: tab.sessionId,
					tabs: [
						{
							index: 0,
							sessionId: tab.sessionId,
							title: tab.title,
							workdir: tmpDir,
							status: tab.status,
							unreadDone: false,
							waitingForInputCount: 0,
						},
					],
				},
				{ pid },
			),
		);
		const server = startInstanceCtlServer({ rootStateDir: tmpDir, pid, host: fake.host });
		try {
			const env = { MIXCODE_PID: String(pid), MIXCODE_TAB_TITLE: "Agent-01" };

			let rejectedOut = "";
			const rejectedCode = await runCtlCommand(
				["--tab", "Agent-01", "send-prompt", "/compact Keep recent context", "--json"],
				{
					stateDir: tmpDir,
					env,
					stdout: (chunk) => {
						rejectedOut += chunk;
					},
				},
			);
			expect(rejectedCode).toBe(1);
			expect(JSON.parse(rejectedOut)).toMatchObject({
				ok: false,
				op: "send-prompt",
				pid,
			});
			expect(JSON.parse(rejectedOut).error).toMatch(/Refusing send-prompt '\/compact' to your own tab/);
			expect(fake.submits).toEqual([]);

			let compactOut = "";
			const compactCode = await runCtlCommand(
				["--tab", "Agent-01", "compact", "Keep open tasks", "--continue", "Continue the task", "--json"],
				{
					stateDir: tmpDir,
					env,
					stdout: (chunk) => {
						compactOut += chunk;
					},
				},
			);
			expect(compactCode).toBe(0);
			expect(JSON.parse(compactOut)).toEqual({
				ok: true,
				op: "compact",
				pid,
				tab: "Agent-01",
				session: "sess-1",
				status: "queued",
				queued: true,
				continued: true,
			});
			expect(compactRequests).toEqual([
				{ args: "Keep open tasks", continuePrompt: wrapCtlSubmitText("Continue the task") },
			]);
		} finally {
			server.dispose();
		}
	});
});
