import {
	normalizeTspCapabilities,
	type ProgramStatus,
	type Terminal,
	type TspNode,
	TspTerminalAdapter,
	TuiTspRenderer,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { ReadonlyFooterDataProvider } from "../../src/core/footer-data-provider.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { MixcodePromptEditor } from "../../src/modes/interactive/components/mixcode/input-dock/prompt-editor.ts";
import type { TabBarModel } from "../../src/modes/interactive/components/mixcode/multi-tab/tab-bar.ts";
import {
	TSP_TABS_NODE_ID,
	TspHomeSurfaceProjector,
	TspInteractiveBridge,
} from "../../src/modes/interactive/mixcode/tsp/index.ts";
import { getEditorTheme, initTheme } from "../../src/modes/interactive/theme/theme.ts";

initTheme("dark", false);

class LoopbackTerminal implements Terminal {
	written: string[] = [];
	onInput?: (data: string) => void;
	onResize?: () => void;
	columns = 120;
	rows = 40;
	kittyProtocolActive = true;

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.onInput = onInput;
		this.onResize = onResize;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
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

function decodeAll(written: readonly string[]): Array<{ verb: string; body: Record<string, unknown> }> {
	const msgs: Array<{ verb: string; body: Record<string, unknown> }> = [];
	for (const chunk of written) {
		for (const part of chunk.split("\x1b\\")) {
			if (!part.startsWith("\x1b_tsp;")) continue;
			const rest = part.slice(6);
			const semi = rest.indexOf(";");
			const verb = rest.slice(0, semi);
			msgs.push({ verb, body: JSON.parse(rest.slice(semi + 1)) as Record<string, unknown> });
		}
	}
	return msgs;
}

describe("TSP Multi-Tab switching, scroll reveal, and Home screen-over-inline", () => {
	it("switches among 3 concurrent tabs via tabs select without non-Vim reveal and opens/closes Home without resending inline chat", () => {
		const inner = new LoopbackTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, credits: 4, cols: 120 }),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});

		const makeSession = (label: string) => {
			const sm = SessionManager.inMemory("/tmp/ws");
			sm.appendMessage({ role: "user", content: `Prompt for ${label}`, timestamp: Date.now() });
			return {
				sessionManager: sm,
				model: { provider: "openai", id: "gpt-5", contextWindow: 128_000 },
				thinkingLevel: "off",
				isStreaming: label === "TabB",
				isCompacting: false,
				getContextUsage: () => ({ tokens: 1000, contextWindow: 128_000 }),
				getSteeringMessages: () => [],
				getFollowUpMessages: () => [],
			} as unknown as AgentSession;
		};

		const sessions: Record<string, AgentSession> = {
			t1: makeSession("TabA"),
			t2: makeSession("TabB"),
			t3: makeSession("TabC"),
		};
		let activeTabId = "t1";
		let homeActive = false;
		let surface: "launcher" | "agents" = "agents";
		const openWorkdir = vi.fn();
		let selectedHomeIndex = 0;
		const homeSelected = vi.fn((idx: number) => {
			selectedHomeIndex = idx;
		});
		const homeAttached = vi.fn();
		const homeToggleNonIdle = vi.fn();
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};

		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => sessions[activeTabId]!,
			getFooterData: () => footerData,
			getActiveTabId: () => activeTabId,
			getTabBarModel: (): TabBarModel => ({
				activeId: homeActive ? "__home__" : activeTabId,
				home: { id: "__home__", label: "Home" },
				tabs: [
					{ id: "t1", title: "TabA", status: "idle", unread: false, recentRank: 0 },
					{ id: "t2", title: "TabB", status: "running", unread: false, recentRank: 1 },
					{ id: "t3", title: "TabC", status: "idle", unread: true, recentRank: 2 },
				],
			}),
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			getWorkingMessage: () => (activeTabId === "t2" ? "Streaming TabB..." : undefined),
			getPendingMessages: () => [],
			getTabWidgets: () => [],
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getHomeLauncherModel: () => ({
				version: "1.10.0",
				workdir: "/tmp/launch",
				model: "studio/test-model",
				thinking: "High",
				agentCount: 3,
				workingCount: 1,
				waitingCount: 0,
				loadingCount: 0,
				overlayOpen: false,
				packageUpdates: ["@studio/tools"],
			}),
			getHomeState: () => ({
				active: homeActive,
				mode: surface,
				version: "1.10.0",
				workdir: "/tmp/ws",
				viewModel: {
					version: "1.10.0",
					workdir: "/tmp/ws",
					workingCount: 1,
					waitingCount: 0,
					nonIdleOnly: false,
					overlayOpen: false,
					agents: [
						{
							card: {
								id: "t1",
								title: "TabA",
								status: "idle",
								unread: false,
								workdir: "/tmp/ws",
								model: "gpt-5",
								tokens: 1000,
								contextWindow: 128_000,
							},
							messages: [
								{ role: "user", text: "Prompt for TabA" },
								{ role: "tool", text: "read" },
								{ role: "tool", text: "bash" },
								{ role: "assistant", text: "Done updating TabA" },
							],
						},
						{
							card: {
								id: "t2",
								title: "TabB",
								status: "running",
								unread: false,
								workdir: "/tmp/ws",
								model: "gpt-5",
								tokens: 2000,
								contextWindow: 128_000,
							},
							messages: [{ role: "user", text: "Prompt for TabB" }],
						},
					],
					selectedIndex: selectedHomeIndex,
				},
			}),
			onSelectTab: (tabId) => {
				const prev = activeTabId;
				activeTabId = tabId;
				bridge.onTabSwitched(prev, tabId);
			},
			onSendPrompt: () => {},
			onOpenWorkdirPicker: openWorkdir,
			onHomeSelectAgent: homeSelected,
			onHomeAttachAgent: homeAttached,
			onHomeToggleNonIdle: homeToggleNonIdle,
			onHomeAction: () => {},
		});

		expect(bridge.attachIfActive()).toBe(true);
		renderer.start();
		renderer.renderNow();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-main","s":1}\x1b\\');

		// Click Tab 2 in the dock top-row tabs node.
		inner.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "select", sf: "mpi-main", id: TSP_TABS_NODE_ID, item: "t2" })}\x1b\\`,
		);
		renderer.renderNow();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-main","s":2}\x1b\\');
		expect(activeTabId).toBe("t2");

		// Switch back to Tab 1 -> non-Vim return restores Tab 1's transcript without emitting `reveal`.
		const beforeSwitchBack = inner.written.length;
		inner.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "select", sf: "mpi-main", id: TSP_TABS_NODE_ID, item: "t1" })}\x1b\\`,
		);
		renderer.renderNow();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-main","s":3}\x1b\\');
		expect(activeTabId).toBe("t1");
		const afterSwitchBack = decodeAll(inner.written.slice(beforeSwitchBack));
		expect(
			afterSwitchBack.some((m) => m.verb === "f" && JSON.stringify(m.body.ops).includes("Prompt for TabA")),
		).toBe(true);
		expect(afterSwitchBack.some((m) => m.verb === "f" && JSON.stringify(m.body.ops).includes('"reveal"'))).toBe(
			false,
		);

		// Open Home as screen-over-inline, click agent 1, then close Home -> inline frames count does not grow.
		const inlineFramesBeforeHome = decodeAll(inner.written).filter(
			(m) => m.verb === "f" && m.body.sf === "mpi-main",
		).length;

		homeActive = true;
		bridge.onHomeSurfaceChanged(true);
		renderer.renderNow();
		inner.onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-home","s":1}\x1b\\');

		// Verify Agents board projects TUI-aligned grouped roster, stacked Board meter, Usage meter, tool collapse, and screen reveal.
		const homeFrames1 = decodeAll(inner.written).filter((m) => m.verb === "f" && m.body.sf === "mpi-home");
		const homeWire1 = JSON.stringify(homeFrames1[homeFrames1.length - 1]!.body.ops);
		expect(homeWire1).toContain("mpi.home.grp.working");
		expect(homeWire1).toContain("mpi.home.grp.idle");
		expect(homeWire1).toContain('"k":"spinner"');
		expect(homeWire1).toContain("mpi.home.board.meter.bar");
		expect(homeWire1).toContain("mpi.home.detail.usage.bar");
		expect(homeWire1).toContain("2 tools");
		expect(homeWire1).toContain('["reveal","agent.0","nearest"]');

		// Clicking an unselected row selects it and reveals it; clicking an already-selected row attaches it.
		inner.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "action", sf: "mpi-home", id: "agent.1", act: "select-agent:1" })}\x1b\\`,
		);
		renderer.renderNow();
		expect(homeSelected).toHaveBeenCalledWith(1);
		const homeFrames2 = decodeAll(inner.written).filter((m) => m.verb === "f" && m.body.sf === "mpi-home");
		expect(JSON.stringify(homeFrames2[homeFrames2.length - 1]!.body.ops)).toContain('["reveal","agent.1","nearest"]');

		inner.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "action", sf: "mpi-home", id: "mpi.home.btn.filter", act: "toggle-non-idle" })}\x1b\\`,
		);
		expect(homeToggleNonIdle).toHaveBeenCalledTimes(1);

		inner.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "action", sf: "mpi-home", id: "agent.1", act: "attach-agent:1" })}\x1b\\`,
		);
		expect(homeAttached).toHaveBeenCalledWith(1);

		homeActive = false;
		bridge.onHomeSurfaceChanged(false);
		renderer.renderNow();

		const msgs = decodeAll(inner.written);
		// Agents screen opens non-chat (`chat: false`) so Tern never bottom-pins long previews.
		expect(
			msgs.some(
				(m) => m.verb === "o" && m.body.id === "mpi-home" && m.body.mode === "screen" && m.body.chat === false,
			),
		).toBe(true);
		expect(msgs.some((m) => m.verb === "x" && m.body.id === "mpi-home" && m.body.keep === false)).toBe(true);
		// Inline surface did not resend its unchanged main transcript on Home close.
		const inlineFramesAfterHome = msgs.filter((m) => m.verb === "f" && m.body.sf === "mpi-main").length;
		expect(inlineFramesAfterHome).toBe(inlineFramesBeforeHome);

		const narrow = {
			cols: 38,
			rows: 32,
			capabilities: adapter.capabilities,
			dark: true,
			hour12: false,
			reduceMotion: false,
			registerBlob: () => "unused",
		};
		function flatten(nodes: readonly TspNode[]): TspNode[] {
			return nodes.flatMap((node) => [node, ...flatten(node.c ?? [])]);
		}
		function click(sf: string, node: TspNode) {
			const act = (node.p?.actions as { click: string }).click;
			bridge.handleTspEvent({ ev: "action", sf, id: node.id, act });
		}
		const inlineDoc = bridge.buildInlineDocument(narrow, []);
		expect(inlineDoc.layer?.find((n) => n.id === "mpi.tabbar.wrap")?.p?.mark).toBeUndefined();
		const chat = flatten(inlineDoc.dock!);
		expect(chat.find((n) => n.id === "mpi.composer.bar")?.p?.responsive).toBe(false);
		const cwd = chat.find((n) => n.id === "mpi.ft.cwd")!;
		click("mpi-main", cwd);
		expect(openWorkdir).toHaveBeenCalledTimes(1);
		homeActive = true;
		surface = "launcher";
		bridge.onHomeSurfaceChanged(true);
		renderer.renderNow();
		const launcher = bridge.buildScreenDocument(narrow)!;
		expect(launcher.layer?.find((n) => n.id === "mpi.tabbar.wrap")?.p?.mark).toBe("screen");
		expect(launcher.focusId).toBe("mpi.home.editor");
		const controls = flatten([...(launcher.main ?? []), ...(launcher.dock ?? [])]);
		expect(controls.map((n) => n.id)).toEqual(
			expect.arrayContaining(["mpi.home.btn.resume", "mpi.home.btn.new", "mpi.home.btn.agents", "mpi.home.editor"]),
		);
		expect(controls.map((n) => n.p?.text).join(" ")).toContain("test-model");
		expect(controls.map((n) => n.p?.text).join(" ")).toContain("pi update --extensions");
		const launchCwd = controls.find((n) => n.id === "mpi.home.workdir")!;
		expect(launchCwd.p?.text).toContain("/tmp/launch");
		click("mpi-main", cwd);
		click("mpi-home", launchCwd);
		expect(openWorkdir).toHaveBeenCalledTimes(2);
		surface = "agents";
		bridge.onHomeSurfaceChanged(true);
		const narrowBoard = flatten(bridge.buildScreenDocument(narrow)!.main ?? []);
		expect(narrowBoard.find((n) => n.id === "mpi.home.detail.open")?.p?.actions).toEqual({ click: "attach-agent:1" });
		const wideBoard = flatten(bridge.buildScreenDocument({ ...narrow, cols: 136 })!.main ?? []);
		for (const board of [narrowBoard, wideBoard]) {
			const split = board.find((n) => n.id === "mpi.home.split");
			expect(split).toMatchObject({ k: "row", p: { wrap: true } });
			expect(split?.c?.map((pane) => pane.p)).toMatchObject([
				{ role: "mpi.home.roster-col", basis: expect.stringMatching(/^\d+ch$/), grow: 1 },
				{ role: "mpi.home.detail-pane", basis: expect.stringMatching(/^\d+ch$/), grow: 1 },
			]);
			expect(board.find((n) => n.id === "mpi.home.working.badge")).toBeDefined();
			const hints = board.filter((n) => n.k === "kbd" && n.id.startsWith("mpi.home.ft."));
			expect(hints.map((n) => n.p?.keys)).toEqual([
				["left"],
				["up"],
				["down"],
				["j"],
				["k"],
				["right"],
				["enter"],
				["ctrl", "f"],
			]);
		}
		homeActive = false;
		bridge.onHomeSurfaceChanged(false);

		// Modal native overlay blocks click bleed-through onto background tabs.
		const onRunCmd = vi.fn();
		bridge.openCommandPalette([{ name: "model", description: "Switch model" }], onRunCmd);
		renderer.renderNow();
		const activeBeforeModalClick = activeTabId;
		inner.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "select", sf: "mpi-main", id: TSP_TABS_NODE_ID, item: "t3" })}\x1b\\`,
		);
		expect(activeTabId).toBe(activeBeforeModalClick);
		bridge.closeNativeOverlay();

		// Suspend & resume for external editor.
		expect(bridge.suspend()).toBe(true);
		expect(bridge.resume()).toBe(true);
		const allOpsText = decodeAll(inner.written)
			.filter((m) => m.verb === "f")
			.map((m) => JSON.stringify(m.body.ops))
			.join("\n");
		expect(allOpsText).toContain('["suspend"]');
		expect(allOpsText).toContain('["resume"]');
	});

	it("keeps running work tabs folded across tab switches and restores only safe reveal targets", () => {
		const inner = new LoopbackTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				features: ["styles", "flow", "font", "aside", "scroll"],
				apc: 65_536,
				credits: 4,
				cols: 120,
				dark: true,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});

		const appendToolStep = (sm: SessionManager, idx: number, running = false) => {
			const callId = `call-${idx}`;
			sm.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: `echo step ${idx}` } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 1000 + idx * 10,
			});
			if (!running) {
				sm.appendMessage({
					role: "toolResult",
					toolCallId: callId,
					toolName: "bash",
					content: [{ type: "text", text: `out ${idx}` }],
					isError: false,
					timestamp: 1000 + idx * 10 + 5,
				});
			}
		};

		const sm1 = SessionManager.inMemory("/tmp/work-t1");
		sm1.appendMessage({ role: "user", content: "Run full audit", timestamp: 900 });
		for (let i = 1; i <= 6; i++) appendToolStep(sm1, i, false);

		const sm2 = SessionManager.inMemory("/tmp/work-t2");
		sm2.appendMessage({ role: "user", content: "Quick question", timestamp: 950 });

		const makeSession = (sm: SessionManager) =>
			({
				sessionManager: sm,
				model: { provider: "openai", id: "gpt-5", contextWindow: 128_000 },
				thinkingLevel: "medium",
				isStreaming: false,
				isBashRunning: false,
				isCompacting: false,
				getContextUsage: () => undefined,
			}) as unknown as AgentSession;

		const sessions = new Map<string, AgentSession>([
			["t1", makeSession(sm1)],
			["t2", makeSession(sm2)],
		]);
		let activeTabId = "t1";
		let vimActive = false;
		let streamingT1:
			| {
					role: "assistant";
					content: Array<{ type: "thinking"; thinking: string }>;
					api: "anthropic-messages";
					provider: "anthropic";
					model: string;
					usage: {
						input: number;
						output: number;
						cacheRead: number;
						cacheWrite: number;
						totalTokens: number;
						cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
					};
					stopReason: "stop";
					timestamp: number;
			  }
			| undefined = {
			role: "assistant",
			content: [{ type: "thinking", thinking: "Checking step 6 output..." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1200,
		};

		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
		editor.setCardChrome(() => ({
			title: "Prompt",
			contextText: "",
			vimMode: vimActive,
		}));
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const tabBarModel = (): TabBarModel => ({
			activeId: activeTabId,
			home: { id: "__home__", label: "Home" },
			tabs: [
				{ id: "t1", title: "Audit", status: "running", unread: false, recentRank: -1 },
				{ id: "t2", title: "Notes", status: "idle", unread: false, recentRank: 0 },
			],
		});

		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => sessions.get(activeTabId)!,
			getFooterData: () => footerData,
			getActiveTabId: () => activeTabId,
			getTabBarModel: tabBarModel,
			getEditor: () => editor,
			getStreamingMessage: () => (activeTabId === "t1" ? streamingT1 : undefined),
			getWorkingMessage: () => (activeTabId === "t1" ? "Working" : undefined),
			getPendingMessages: () => [],
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => true,
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getTabWidgets: () => [],
			getHomeState: () => ({ active: false, mode: "agents", version: "1.0.0", workdir: "/tmp" }),
			onSelectTab: (tabId) => {
				const prev = activeTabId;
				activeTabId = tabId;
				bridge.onTabSwitched(prev, tabId);
			},
			onSendPrompt: () => {},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
		});

		let seqAck = 0;
		const renderAndAck = () => {
			renderer.renderNow();
			const frames = decodeAll(inner.written).filter((m) => m.verb === "f" && m.body.sf === "mpi-main");
			const latestSeq = Number(frames.at(-1)?.body.s ?? seqAck);
			if (latestSeq > seqAck) {
				seqAck = latestSeq;
				inner.onInput?.(`\x1b_tsp;e;${JSON.stringify({ ev: "ack", sf: "mpi-main", s: seqAck })}\x1b\\`);
			}
			return frames.at(-1)?.body.ops as unknown[][] | undefined;
		};

		expect(bridge.attachIfActive()).toBe(true);
		renderer.start();
		renderAndAck();

		// Switch away from running Tab 1 (with 6 tools + live `.stream` thought) to Tab 2.
		activeTabId = "t2";
		bridge.onTabSwitched("t1", "t2");
		renderAndAck();

		// Tab 1 advances in the background with 2 more tools (1 running) while hidden.
		streamingT1 = undefined;
		appendToolStep(sm1, 7, false);
		appendToolStep(sm1, 8, true);

		// Switch back to Tab 1 -> non-Vim return emits no `reveal` ops so Tern stays in native
		// bottom-follow mode without unfolding the work group or showing a scroll jump.
		activeTabId = "t1";
		bridge.onTabSwitched("t2", "t1");
		const backWhileRunningOps = renderAndAck() ?? [];
		expect(backWhileRunningOps.filter((op) => op[0] === "reveal")).toEqual([]);

		// Complete tool 8 and append a mixed final reply `[thought, answer text]`.
		sm1.appendMessage({
			role: "toolResult",
			toolCallId: "call-8",
			toolName: "bash",
			content: [{ type: "text", text: "out 8" }],
			isError: false,
			timestamp: 1500,
		});
		sm1.appendMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Done auditing" },
				{ type: "text", text: "Audit complete with 0 issues." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1600,
		});
		renderAndAck();

		// Switch away and back after final answer -> still emits no `reveal` outside Vim mode.
		activeTabId = "t2";
		bridge.onTabSwitched("t1", "t2");
		renderAndAck();
		activeTabId = "t1";
		bridge.onTabSwitched("t2", "t1");
		const backAfterAnswerOps = renderAndAck() ?? [];
		expect(backAfterAnswerOps.filter((op) => op[0] === "reveal")).toEqual([]);

		// Explicit Vim prompt anchor persists safely across tab switches without targeting work steps.
		vimActive = true;
		renderAndAck();
		const vimState = { active: true, topArmed: false, enterArmedAt: undefined as number | undefined };
		const vimCtrl = bridge.createVimController(
			() => vimState,
			() => {},
		)!;
		expect(vimCtrl.jumpUserMessage(-1)).toBe(true);
		const jumpOps = renderAndAck() ?? [];
		const promptReveal = jumpOps.find((op) => op[0] === "reveal");
		expect(promptReveal?.[2]).toBe("start");
		const promptId = String(promptReveal?.[1]);

		activeTabId = "t2";
		vimActive = false;
		bridge.onTabSwitched("t1", "t2");
		renderAndAck();

		activeTabId = "t1";
		vimActive = true;
		bridge.onTabSwitched("t2", "t1");
		const backVimOps = renderAndAck() ?? [];
		expect(backVimOps.filter((op) => op[0] === "reveal")).toEqual([["reveal", promptId, "start"]]);
	});

	it("uses per-tab adoptable surfaces when Tern advertises adopt so revisiting a tab sends zero main ops", () => {
		const inner = new LoopbackTerminal();
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				features: ["styles", "adopt", "settle", "scroll"],
				apc: 65_536,
				credits: 4,
				cols: 120,
				dark: true,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});

		const makeLargeSession = (label: string) => {
			const sm = SessionManager.inMemory(`/tmp/${label}`);
			for (let i = 0; i < 30; i++) {
				sm.appendMessage({ role: "user", content: `${label} prompt ${i}`, timestamp: 1000 + i * 2 });
				sm.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: `${label} answer ${i}` }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "test",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1001 + i * 2,
				});
			}
			return {
				sessionManager: sm,
				model: { provider: "openai", id: "gpt-5", contextWindow: 128_000 },
				thinkingLevel: "off",
				isStreaming: false,
				isBashRunning: false,
				isCompacting: false,
				getContextUsage: () => ({ tokens: 2000, contextWindow: 128_000 }),
				getSteeringMessages: () => [],
				getFollowUpMessages: () => [],
			} as unknown as AgentSession;
		};

		const sessions: Record<string, AgentSession> = {
			t1: makeLargeSession("TabA"),
			t2: makeLargeSession("TabB"),
		};
		let activeTabId = "t1";
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => sessions[activeTabId]!,
			getFooterData: () => footerData,
			getActiveTabId: () => activeTabId,
			getTabBarModel: () => ({
				activeId: activeTabId,
				home: { id: "__home__", label: "Home" },
				tabs: [
					{ id: "t1", title: "TabA", status: "idle", unread: false, recentRank: 0 },
					{ id: "t2", title: "TabB", status: "idle", unread: false, recentRank: 1 },
				],
			}),
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getTabWidgets: () => [],
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getHomeState: () => ({ active: false, mode: "agents", version: "1.0.0", workdir: "/tmp" }),
			onSelectTab: (tabId) => {
				const prev = activeTabId;
				activeTabId = tabId;
				bridge.onTabSwitched(prev, tabId);
			},
			onSendPrompt: () => {},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
		});

		const ackLatest = () => {
			const last = decodeAll(inner.written)
				.filter((m) => m.verb === "f")
				.at(-1);
			if (last) {
				inner.onInput?.(`\x1b_tsp;e;${JSON.stringify({ ev: "ack", sf: last.body.sf, s: last.body.s })}\x1b\\`);
			}
		};

		expect(bridge.attachIfActive()).toBe(true);
		renderer.start();
		renderer.renderNow();
		ackLatest();
		expect(renderer.getInlineSurfaceId()).toBe("mpi-main");

		// Cold switch to Tab B opens a separate inline surface.
		activeTabId = "t2";
		bridge.onTabSwitched("t1", "t2");
		renderer.renderNow();
		ackLatest();
		const tabBSurface = renderer.getInlineSurfaceId();
		expect(tabBSurface).not.toBe("mpi-main");

		// Warm revisit back to Tab A adopts `mpi-main` + adds `dock`/`layer` in one atomic write,
		// with zero `main` add/del ops and zero `reveal` ops (preserving Tern's native bottom-follow).
		const beforeReturn = inner.written.length;
		activeTabId = "t1";
		bridge.onTabSwitched("t2", "t1");
		renderer.renderNow();
		ackLatest();

		expect(inner.written.length).toBe(beforeReturn + 1);
		const returnMsgs = decodeAll(inner.written.slice(beforeReturn));
		expect(returnMsgs.some((m) => m.verb === "o" && m.body.id === "mpi-main" && m.body.adopt === true)).toBe(true);
		const returnFrame = returnMsgs.find((m) => m.verb === "f" && m.body.sf === "mpi-main");
		const ops = (returnFrame?.body.ops as unknown[][]) ?? [];
		expect(ops.some((op) => op[0] === "del")).toBe(false);
		expect(ops.some((op) => op[0] === "add" && (op[1] === "main" || op[2] === "main"))).toBe(false);
		expect(ops.some((op) => op[0] === "reveal")).toBe(false);

		// Events routed to the newly active surface work (click Tab B chip on `mpi-main`).
		inner.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "select", sf: "mpi-main", id: TSP_TABS_NODE_ID, item: "t2" })}\x1b\\`,
		);
		expect(activeTabId).toBe("t2");
		expect(renderer.getInlineSurfaceId()).toBe(tabBSurface);
	});

	it("propagates tab.color marks to Home Agents roster rows and detail color badge", () => {
		const projector = new TspHomeSurfaceProjector();
		const capabilities = normalizeTspCapabilities({
			r: "hello",
			v: 1,
			term: "tern",
			features: ["styles"],
			apc: 65_536,
			credits: 4,
			cols: 120,
			dark: true,
		});
		const res = projector.build({
			mode: "agents",
			version: "1.0.0",
			workdir: "/tmp/ws",
			composerFocused: false,
			context: {
				cols: 120,
				rows: 36,
				dark: true,
				reduceMotion: false,
				hour12: false,
				capabilities,
				registerBlob: () => "blob-0",
			},
			viewModel: {
				version: "1.0.0",
				workdir: "/tmp/ws",
				workingCount: 1,
				waitingCount: 0,
				overlayOpen: false,
				agents: [
					{
						card: {
							id: "t-red",
							title: "Hotfix auth",
							status: "running",
							unread: false,
							waiting: false,
							color: "red",
							model: "anthropic/claude-sonnet-4",
							workdir: "/tmp/ws",
							tokens: 12_000,
							contextWindow: 200_000,
						},
						messages: [],
					},
					{
						card: {
							id: "t-cyan",
							title: "Refactor TSP",
							status: "idle",
							unread: false,
							waiting: false,
							color: "cyan",
							model: "openai/gpt-5",
							workdir: "/tmp/ws",
							tokens: 4_000,
							contextWindow: 200_000,
						},
						messages: [],
					},
				],
				selectedIndex: 0,
				nonIdleOnly: false,
			},
		});

		const findById = (nodes: readonly TspNode[], id: string): TspNode | undefined => {
			for (const node of nodes) {
				if (node.id === id) return node;
				if (node.c) {
					const found = findById(node.c, id);
					if (found) return found;
				}
			}
			return undefined;
		};
		const selectedRow = findById(res.main, "agent.0");
		const idleRow = findById(res.main, "agent.1");
		const colorBadge = findById(res.main, "mpi.home.detail.color");
		expect(selectedRow?.p).toMatchObject({ role: "mpi.agents.row.selected", mark: "tab-color-red" });
		expect(idleRow?.p).toMatchObject({ role: "mpi.agents.row", mark: "tab-color-cyan" });
		expect(colorBadge?.p).toMatchObject({ role: "mpi.agents.color-badge", mark: "tab-color-red", text: "red" });
	});

	it("wires clickable Launcher summary/updates and Agents badge, mobile Open button, detail status/color/workdir", () => {
		const projector = new TspHomeSurfaceProjector();
		const phoneCtx = {
			cols: 48,
			rows: 42,
			dark: true,
			reduceMotion: false,
			hour12: false,
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				cols: 48,
				cell: { w: 16, h: 32 },
				dark: true,
				hour12: false,
			}),
			registerBlob: () => "b0",
		};
		const desktopCtx = {
			cols: 120,
			rows: 42,
			dark: true,
			reduceMotion: false,
			hour12: false,
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				cols: 120,
				cell: { w: 9, h: 18 },
				dark: true,
				hour12: false,
			}),
			registerBlob: () => "b0",
		};
		const findById = (nodes: readonly TspNode[], id: string): TspNode | undefined => {
			for (const node of nodes) {
				if (node.id === id) return node;
				if (node.c) {
					const found = findById(node.c, id);
					if (found) return found;
				}
			}
			return undefined;
		};

		// Home Launcher with live activity + package updates renders clickable buttons; idle mobile omits key hint.
		const launcherIdlePhone = projector.build({
			mode: "launcher",
			version: "1.0.0",
			workdir: "/tmp/ws",
			composerFocused: false,
			context: phoneCtx,
			launcher: {
				version: "1.0.0",
				workdir: "/tmp/ws",
				model: "openai/gpt-5",
				thinking: "off",
				agentCount: 2,
				workingCount: 0,
				waitingCount: 0,
				loadingCount: 0,
				overlayOpen: false,
			},
		});
		expect(findById(launcherIdlePhone.main, "mpi.home.summary")).toBeUndefined();
		expect(findById(launcherIdlePhone.main, "mpi.home.updates.card")).toBeUndefined();

		const launcherLive = projector.build({
			mode: "launcher",
			version: "1.0.0",
			workdir: "/tmp/ws",
			composerFocused: false,
			context: phoneCtx,
			launcher: {
				version: "1.0.0",
				workdir: "/tmp/ws",
				model: "openai/gpt-5",
				thinking: "off",
				agentCount: 2,
				workingCount: 1,
				waitingCount: 1,
				loadingCount: 0,
				packageUpdates: ["@scope/pkg-a", "pkg-b"],
				overlayOpen: false,
			},
		});
		const summaryBtn = findById(launcherLive.main, "mpi.home.summary");
		const updatesBtn = findById(launcherLive.main, "mpi.home.updates");
		expect(summaryBtn?.k).toBe("button");
		expect(summaryBtn?.p?.actions).toEqual({ click: "launcher-agents" });
		const card = findById(launcherLive.main, "mpi.home.updates.card");
		expect(card?.k).toBe("card");
		expect(card?.p).toMatchObject({
			head: "Package updates",
			meta: "2",
			variant: "bare",
			end: updatesBtn?.id,
			collapsible: true,
			collapsed: false,
		});
		const rows = findById(launcherLive.main, "mpi.home.updates.list")?.c;
		expect(rows?.map((row) => row.p)).toEqual([
			{ spans: [{ t: "@scope/", s: "muted" }, { t: "pkg-a" }] },
			{ text: "pkg-b" },
		]);
		expect(updatesBtn?.p).toMatchObject({ text: "pi update --extensions", icon: "copy" });
		expect(updatesBtn?.k).toBe("button");
		expect(updatesBtn?.p?.actions).toEqual({ click: "launcher-updates" });

		const launcherActions: string[] = [];
		const copiedUpdates: Array<readonly string[]> = [];
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-home", id: "mpi.home.summary", act: "launcher-agents" },
				undefined,
				{
					onSelectTab: () => {},
					onSelectAgent: () => {},
					onAttachAgent: () => {},
					onAction: () => {},
					onSubmitPrompt: () => {},
					onLauncherAction: (a) => launcherActions.push(a),
				},
			),
		).toBe(true);
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-home", id: "mpi.home.updates", act: "launcher-updates" },
				undefined,
				{
					onSelectTab: () => {},
					onSelectAgent: () => {},
					onAttachAgent: () => {},
					onAction: () => {},
					onSubmitPrompt: () => {},
					onPackageUpdates: (pkgs) => copiedUpdates.push(pkgs),
				},
			),
		).toBe(true);
		expect(launcherActions).toEqual(["agents"]);
		expect(copiedUpdates).toEqual([["@scope/pkg-a", "pkg-b"]]);

		// Agents Board stacked mobile vs desktop.
		const agentsViewModel = {
			version: "1.0.0",
			workdir: "/tmp/ws",
			workingCount: 1,
			waitingCount: 0,
			agents: [
				{
					card: {
						id: "t-red",
						title: "Hotfix auth",
						status: "running" as const,
						unread: false,
						waiting: false,
						color: "red" as const,
						model: "anthropic/claude-sonnet-4",
						workdir: "/tmp/ws/auth",
						tokens: 12_000,
						contextWindow: 200_000,
					},
					messages: [],
				},
			],
			selectedIndex: 0,
			nonIdleOnly: false,
			overlayOpen: false,
		};

		const agentsDesktop = projector.build({
			mode: "agents",
			version: "1.0.0",
			workdir: "/tmp/ws",
			composerFocused: false,
			context: desktopCtx,
			viewModel: agentsViewModel,
		});
		expect(findById(agentsDesktop.main, "agent.0.open")?.p?.actions).toEqual({ click: "attach-agent:0" });

		const agentsMobile = projector.build({
			mode: "agents",
			version: "1.0.0",
			workdir: "/tmp/ws",
			composerFocused: false,
			context: phoneCtx,
			viewModel: agentsViewModel,
		});
		const agentsBadge = findById(agentsMobile.main, "mpi.home.agents.badge");
		const rowOpenBtn = findById(agentsMobile.main, "agent.0.open");
		const detailColor = findById(agentsMobile.main, "mpi.home.detail.color");
		const detailStatus = findById(agentsMobile.main, "mpi.home.detail.status");
		const detailDir = findById(agentsMobile.main, "mpi.home.detail.meta.dir");

		expect(agentsBadge?.p?.actions).toEqual({ click: "toggle-non-idle" });
		expect(rowOpenBtn?.k).toBe("button");
		expect(rowOpenBtn?.p?.actions).toEqual({ click: "attach-agent:0" });
		expect(detailColor?.p?.actions).toEqual({ click: "cycle-agent-color:t-red" });
		expect(detailStatus?.p?.actions).toEqual({ click: "attach-agent:0" });
		expect(detailDir?.p?.actions).toEqual({ click: "copy-agent-workdir" });

		let toggled = 0;
		const attached: number[] = [];
		const cycledColors: string[] = [];
		const copied: Array<{ text: string; label: string }> = [];
		const agentsHandlers = {
			onSelectTab: () => {},
			onSelectAgent: () => {},
			onAttachAgent: (i: number) => attached.push(i),
			onAction: () => {},
			onSubmitPrompt: () => {},
			onToggleNonIdle: () => {
				toggled++;
			},
			onCycleAgentColor: (tabId: string) => cycledColors.push(tabId),
			onCopyText: (text: string, label: string) => copied.push({ text, label }),
		};

		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-home", id: "mpi.home.agents.badge", act: "toggle-non-idle" },
				undefined,
				agentsHandlers,
			),
		).toBe(true);
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-home", id: "agent.0.open", act: "attach-agent:0" },
				undefined,
				agentsHandlers,
			),
		).toBe(true);
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-home", id: "mpi.home.detail.status", act: "attach-agent:0" },
				undefined,
				agentsHandlers,
			),
		).toBe(true);
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-home", id: "mpi.home.detail.color", act: "cycle-agent-color:t-red" },
				undefined,
				agentsHandlers,
			),
		).toBe(true);
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-home", id: "mpi.home.detail.meta.dir", act: "copy-agent-workdir" },
				undefined,
				agentsHandlers,
			),
		).toBe(true);
		expect(toggled).toBe(1);
		expect(attached).toEqual([0, 0]);
		expect(cycledColors).toEqual(["t-red"]);
		expect(copied).toEqual([{ text: "/tmp/ws/auth", label: "Working directory" }]);
	});
});
