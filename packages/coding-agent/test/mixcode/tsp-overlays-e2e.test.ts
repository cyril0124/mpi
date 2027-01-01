import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	normalizeTspCapabilities,
	type ProgramStatus,
	type SettingItem,
	Spacer,
	type Terminal,
	type TspNode,
	TspTerminalAdapter,
	TuiTspRenderer,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { ReadonlyFooterDataProvider } from "../../src/core/footer-data-provider.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { HOME_TAB_ID } from "../../src/core/mixcode/home/home-state.ts";
import { handleVimKey } from "../../src/core/mixcode/vim/vim-mode.ts";
import { type SessionInfo, type SessionListProgress, SessionManager } from "../../src/core/session-manager.ts";
import { LlamaView } from "../../src/extensions/llama/ui.ts";
import { McpManagerView } from "../../src/extensions/mcp/ui.ts";
import { BorderedLoader } from "../../src/modes/interactive/components/bordered-loader.ts";
import { ExtensionEditorComponent } from "../../src/modes/interactive/components/extension-editor.ts";
import { ExtensionInputComponent } from "../../src/modes/interactive/components/extension-input.ts";
import { ExtensionSelectorComponent } from "../../src/modes/interactive/components/extension-selector.ts";
import { LoginDialogComponent } from "../../src/modes/interactive/components/login-dialog.ts";
import { ConsoleNotice } from "../../src/modes/interactive/components/mixcode/console/console-notice.ts";
import { ContextLimitSelectorComponent } from "../../src/modes/interactive/components/mixcode/context-limit/context-limit-selector.ts";
import { MixcodePromptEditor } from "../../src/modes/interactive/components/mixcode/input-dock/prompt-editor.ts";
import {
	SaveLayoutBeforeCloseComponent,
	TabLayoutNamePromptComponent,
} from "../../src/modes/interactive/components/mixcode/multi-tab/tab-layout-name-prompt.ts";
import { QuitConfirmComponent } from "../../src/modes/interactive/components/mixcode/quit-confirm/quit-confirm.ts";
import { TypedWordConfirmComponent } from "../../src/modes/interactive/components/mixcode/typed-word-confirm/typed-word-confirm.ts";
import { UserMessagePreviewPanel } from "../../src/modes/interactive/components/mixcode/vim-user-messages/user-message-preview-panel.ts";
import { OAuthSelectorComponent } from "../../src/modes/interactive/components/oauth-selector.ts";
import { ThemeSubmenu, ToggleSettingsSubmenu } from "../../src/modes/interactive/components/settings-selector.ts";
import { SteppedSubmenu } from "../../src/modes/interactive/components/settings-submenu.ts";
import { TrustSelectorComponent } from "../../src/modes/interactive/components/trust-selector.ts";
import {
	createTspCommandPalettePicker,
	createTspForkPicker,
	createTspModelPicker,
	createTspScopedModelsPicker,
	createTspSessionPicker,
	createTspTabJumpPicker,
	createTspTabLayoutPicker,
	createTspThinkingPicker,
	createTspTreePicker,
	createTspWorkdirPicker,
	estimateMarkdownRows,
	resolveAutocompleteItemIcon,
	resolveComposerModelIcon,
	resolvePathIcon,
	resolveSlashCommandIcon,
	TSP_AUTOCOMPLETE_OVERLAY_ID,
	TSP_DRAFT_EDITOR_ID,
	TSP_DRAFT_SHEET_ID,
	TSP_EDITOR_NODE_ID,
	TSP_EXPAND_BTN_ID,
	TSP_FOOTER_MORE_BTN_ID,
	TSP_HOME_EDITOR_ID,
	TSP_SEND_BTN_ID,
	TSP_STATUS_SHEET_ID,
	TSP_WIDGET_DRAWER_ID,
	TSP_WIDGET_DRAWER_SPLIT_ID,
	TSP_WIDGET_ROW_CLICK_ACTION,
	TspInteractiveBridge,
	TspOverlayProjector,
	tryOpenTspSessionPicker,
} from "../../src/modes/interactive/mixcode/tsp/index.ts";
import { getEditorTheme, initTheme } from "../../src/modes/interactive/theme/theme.ts";

initTheme("dark", false);

/**
 * Protocol-validating simulated Tern peer for E2E verification.
 * Checks framing, APC size limit, valid JSON, ack balance, and writes a repeatable JSONL artifact.
 */
class SimulatedTernPeer implements Terminal {
	readonly apcLimit = 65_536;
	readonly rawWrites: string[] = [];
	readonly frames: Array<{ verb: string; rawBytes: number; body: Record<string, unknown> }> = [];
	readonly violations: string[] = [];
	onInput?: (data: string) => void;
	onResize?: () => void;
	columns = 120;
	rows = 40;
	kittyProtocolActive = true;
	autoAck = true;
	private acked = new Set<string>();
	private openSurfaces = new Set<string>();

	sendAck(sf: string, s: number): void {
		this.acked.add(`${sf}:${s}`);
		this.onInput?.(`\x1b_tsp;e;${JSON.stringify({ ev: "ack", sf, s })}\x1b\\`);
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.onInput = onInput;
		this.onResize = onResize;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.rawWrites.push(data);
		const parts = data.split("\x1b\\").filter(Boolean);
		for (const part of parts) {
			if (!part.startsWith("\x1b_tsp;")) continue;
			const bytes = Buffer.byteLength(part, "utf8") + 2;
			if (bytes > this.apcLimit + 256) {
				this.violations.push(`APC chunk exceeded limit: ${bytes} bytes`);
			}
			const rest = part.slice(6);
			const semi = rest.indexOf(";");
			const verb = rest.slice(0, semi);
			const bodyStr = rest.slice(semi + 1);
			if (verb === "b") continue;
			try {
				const body = JSON.parse(bodyStr) as Record<string, unknown>;
				this.frames.push({ verb, rawBytes: bytes, body });
				if (verb === "o" && typeof body.id === "string") {
					this.openSurfaces.add(body.id);
				} else if (verb === "x" && typeof body.id === "string") {
					this.openSurfaces.delete(body.id);
				} else if (verb === "f" && typeof body.sf === "string" && typeof body.s === "number") {
					if (this.autoAck) {
						this.sendAck(body.sf, body.s);
					}
				}
			} catch (err) {
				this.violations.push(`Invalid JSON in verb ${verb}: ${String(err)}`);
			}
		}
	}

	get remainingOpenSurfaces(): string[] {
		return [...this.openSurfaces];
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

describe("TSP E2E: WidgetPanel drawer, native pickers/prefs, extension rows fallback, and protocol conformance", () => {
	it("drives full interactive workflow and produces repeatable JSONL conformance artifact", async () => {
		const recordFile = path.join(os.tmpdir(), `mpi-tsp-e2e-${process.pid}-${Date.now()}.jsonl`);
		const peer = new SimulatedTernPeer();
		const adapter = new TspTerminalAdapter(peer, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				features: ["styles", "flow", "font", "aside", "scroll"],
				apc: peer.apcLimit,
				credits: 2,
				cols: 120,
				dark: true,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
			recordPath: recordFile,
		});

		const sm = SessionManager.inMemory("/tmp/e2e");
		sm.appendMessage({ role: "user", content: "Inspect TSP", timestamp: Date.now() });
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
			thinkingLevel: "high",
			isStreaming: false,
			isCompacting: false,
			getContextUsage: () => ({ tokens: 8000, contextWindow: 200_000 }),
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		} as unknown as AgentSession;
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "master",
			getExtensionStatuses: () => new Map([["ext", "ready"]]),
			getAvailableProviderCount: () => 2,
			onBranchChange: () => () => {},
		};
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());

		let drawerOpen = false;
		const widgetComp: Component = {
			render: () => ["Widget Line 1", "Widget Line 2"],
			invalidate: () => {},
		};

		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "t1",
			getTabBarModel: () => ({
				activeId: "t1",
				home: { id: "__home__", label: "Home" },
				tabs: [{ id: "t1", title: "Main", status: "idle", unread: false, recentRank: -1 }],
			}),
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getTabWidgets: () => [{ id: "status-panel", component: widgetComp }],
			isWidgetDrawerOpen: () => drawerOpen,
			closeWidgetDrawer: () => {
				drawerOpen = false;
			},
			getToast: () => ({ type: "info", message: "Saved" }),
			getHomeState: () => ({ active: false, mode: "launcher", version: "1.10.0", workdir: "/tmp/e2e" }),
			onSelectTab: () => {},
			onSendPrompt: () => {},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
		});

		bridge.attachIfActive();
		renderer.start();
		renderer.renderNow();

		// 1. Toggle WidgetPanel drawer open (moves widget from dock inline to layer right drawer) then close via TSP event.
		drawerOpen = true;
		renderer.renderNow();
		const drawerFrame = peer.frames.find(
			(f) => f.verb === "f" && JSON.stringify(f.body.ops).includes(TSP_WIDGET_DRAWER_ID),
		);
		expect(drawerFrame).toBeDefined();
		const drawerJson = JSON.stringify(drawerFrame?.body.ops);
		expect(drawerJson).toContain('"side":"right"');
		expect(drawerJson).toContain('"variant":"edge"');
		expect(drawerJson).toContain(`${TSP_WIDGET_DRAWER_ID}.close`);
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "action", sf: "mpi-main", id: `${TSP_WIDGET_DRAWER_ID}.close`, act: "close-drawer" })}\x1b\\`,
		);
		expect(drawerOpen).toBe(false);

		// 2. Native Command Palette picker: filter + activate.
		const onRunCmd = vi.fn();
		expect(
			bridge.openCommandPalette(
				[
					{ name: "model", description: "Switch model" },
					{ name: "settings", description: "Open settings" },
				],
				onRunCmd,
			),
		).toBe(true);
		renderer.renderNow();
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "change", sf: "mpi-main", id: "mpi.picker.commands", value: "set" })}\x1b\\`,
		);
		renderer.renderNow();
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "activate", sf: "mpi-main", id: "mpi.picker.commands", item: "cmd.settings" })}\x1b\\`,
		);
		expect(onRunCmd).toHaveBeenCalledWith("settings");

		// 3. Native Model picker: type filter, Esc exits cleanly, reopen and select via keyboard Enter.
		const onSelectModel = vi.fn();
		bridge.openModelPicker(
			[
				{ provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000, input: ["text"] },
				{ provider: "openai", id: "gpt-5", contextWindow: 128_000, input: ["text"] },
			] as unknown as Parameters<typeof bridge.openModelPicker>[0],
			undefined,
			undefined,
			onSelectModel,
		);
		renderer.renderNow();
		// Esc closes the picker without leaking to editor (wait past TspTerminalAdapter's 10ms ESC flush).
		peer.onInput?.("\x1b");
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(bridge.hasActiveNativeOverlay).toBe(false);
		expect(editor.getText()).toBe("");

		// Reopen, type "gpt", press Enter -> selects gpt-5 without leaking "gpt" to editor.
		bridge.openModelPicker(
			[
				{ provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000, input: ["text"] },
				{ provider: "openai", id: "gpt-5", contextWindow: 128_000, input: ["text"] },
			] as unknown as Parameters<typeof bridge.openModelPicker>[0],
			undefined,
			undefined,
			onSelectModel,
		);
		renderer.renderNow();
		peer.onInput?.("g");
		peer.onInput?.("p");
		peer.onInput?.("t");
		peer.onInput?.("\r");
		expect(onSelectModel).toHaveBeenCalledWith(expect.objectContaining({ id: "gpt-5" }), false);
		expect(bridge.hasActiveNativeOverlay).toBe(false);
		expect(editor.getText()).toBe("");

		// 3b. Native Thinking picker: arrow down + Enter selects level.
		const onSelectThinking = vi.fn();
		bridge.openThinkingPicker(["off", "low", "high"], "off", "off", onSelectThinking);
		renderer.renderNow();
		peer.onInput?.("\x1b[B");
		peer.onInput?.("\r");
		expect(onSelectThinking).toHaveBeenCalledWith("low", false);

		// 4. Native Settings `prefs`: Space toggles switch, Esc closes cleanly.
		const onSettingChange = vi.fn();
		bridge.openSettingsPrefs(
			[{ id: "hideThinking", label: "Hide thinking", currentValue: "false", values: ["true", "false"] }],
			onSettingChange,
		);
		renderer.renderNow();
		peer.onInput?.(" ");
		expect(onSettingChange).toHaveBeenCalledWith("hideThinking", "true");
		peer.onInput?.("\x1b");
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(bridge.hasActiveNativeOverlay).toBe(false);

		// 5. Generic extension `ctx.ui.custom()` overlay renders via Tern exact-column `rows` cell grid,
		// honoring `OverlayOptions` (width / fullSheet) and adjusting reported terminal rows for card padding.
		let seenRenderWidth = 0;
		let seenTerminalRows = 0;
		const customExtOverlay: Component = {
			render: (width) => {
				seenRenderWidth = width;
				seenTerminalRows = renderer.terminal.rows;
				return ["┌─ mpi-diff-viewer ─┐", "│ - old             │", "│ + new             │", "└───────────────────┘"];
			},
			invalidate: () => {},
		};
		const ovHandle = renderer.showOverlay(customExtOverlay, { anchor: "center", width: "100%", maxHeight: "100%" });
		renderer.renderNow();
		const customFrame = peer.frames.find(
			(f) => f.verb === "f" && JSON.stringify(f.body.ops).includes("mpi-diff-viewer"),
		);
		expect(customFrame).toBeDefined();
		const customOps = JSON.stringify(customFrame?.body.ops);
		expect(customOps).toContain('"k":"rows"');
		expect(customOps).toContain('"size":"full"');
		expect(seenRenderWidth).toBeGreaterThanOrEqual(110);
		expect(seenTerminalRows).toBeLessThan(peer.rows);
		// Outside render, terminal.rows stays at its true value.
		expect(renderer.terminal.rows).toBe(peer.rows);
		ovHandle.hide();
		renderer.renderNow();

		// 5b. Sized modal extension overlay (`width: "78%"`) uses `size: "lg"` and pins `min.w` to exact cols
		// so auto-sized modal cards never clip the right-hand box border.
		let modalRenderWidth = 0;
		const modalExtOverlay: Component = {
			render: (width) => {
				modalRenderWidth = width;
				return [`┌${"─".repeat(Math.max(0, width - 2))}┐`, `└${"─".repeat(Math.max(0, width - 2))}┘`];
			},
			invalidate: () => {},
		};
		const modalHandle = renderer.showOverlay(modalExtOverlay, {
			anchor: "center",
			width: "78%",
			maxHeight: "80%",
			margin: 1,
		});
		renderer.renderNow();
		const modalFrame = [...peer.frames]
			.reverse()
			.find((f) => f.verb === "f" && JSON.stringify(f.body.ops).includes(`${modalRenderWidth}ch`));
		expect(modalFrame).toBeDefined();
		const modalOps = JSON.stringify(modalFrame?.body.ops);
		expect(modalOps).toContain('"role":"mpi.tui.overlay"');
		expect(modalOps).toContain(`"w":"${modalRenderWidth}ch"`);
		modalHandle.hide();
		renderer.renderNow();

		// 6. Clean exit closes every open surface and records valid JSONL artifact.
		await renderer.stopAndDrain(true);
		expect(peer.violations).toEqual([]);
		expect(peer.remainingOpenSurfaces).toEqual([]);

		const recordedLines = fs.readFileSync(recordFile, "utf8").trim().split("\n");
		expect(recordedLines.length).toBeGreaterThan(5);
		for (const line of recordedLines) {
			const entry = JSON.parse(line) as {
				t: number;
				dir: string;
				verb: string;
				params: Record<string, string>;
				body: Record<string, unknown>;
			};
			expect(typeof entry.t).toBe("number");
			expect(entry.dir === "out" || entry.dir === "in").toBe(true);
			expect(typeof entry.verb).toBe("string");
			expect(typeof entry.params).toBe("object");
			if (entry.dir === "in") {
				expect(entry.verb === "e" || entry.verb === "r").toBe(true);
			}
		}
		fs.unlinkSync(recordFile);
	});

	it("drives Vim transcript navigation: k scrolls from top-visible target, focus releases in vim, user-message jumps reveal + highlight", () => {
		const sm = SessionManager.inMemory("/tmp/vim-e2e");
		for (let i = 1; i <= 5; i++) {
			const content = i === 5 ? `Prompt #5${"\nLong message".repeat(35)}` : `Prompt #${i}`;
			sm.appendMessage({ role: "user", content, timestamp: 1000 + i * 10 });
			const paragraphs = Array.from({ length: 4 }, (_, p) =>
				Array.from({ length: 5 }, (_, k) => `Reply #${i} para ${p + 1} line ${k + 1} with enough content.`).join(
					"\n",
				),
			).join("\n\n");
			sm.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: paragraphs }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1000 + i * 10 + 5,
			});
		}

		const peer = new SimulatedTernPeer();
		peer.rows = 32;
		const adapter = new TspTerminalAdapter(peer, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				features: ["styles", "flow", "font", "aside", "scroll"],
				apc: peer.apcLimit,
				credits: 2,
				cols: 120,
				dark: true,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});
		let vimActive = false;
		let exitVimCalls = 0;
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
		editor.setText("Draft before entering vim");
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
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
			thinkingLevel: "off",
			isStreaming: false,
			isBashRunning: false,
			isCompacting: false,
			getContextUsage: () => undefined,
		} as unknown as AgentSession;

		let tabCount = 1;
		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "tab-vim",
			getTabBarModel: () => ({
				activeId: "tab-vim",
				maxRows: 2,
				tabs: Array.from({ length: tabCount }, (_, i) => ({
					id: i === 0 ? "tab-vim" : `tab-${i}`,
					title: `Review workspace ${i}`,
					status: "idle" as const,
					unread: false,
					recentRank: -1,
				})),
			}),
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getTabWidgets: () => [],
			getHomeState: () => ({ active: false, mode: "launcher", version: "1.0.0", workdir: "/tmp/vim-e2e" }),
			onSelectTab: () => {},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
			onSendPrompt: () => {},
			onExitVimMode: () => {
				exitVimCalls += 1;
				vimActive = false;
			},
		});

		renderer.start();
		bridge.attachIfActive();
		renderer.renderNow();

		// Enter Vim mode: composer collapses into the compact Vim nav bar and releases focus (`["focus", null]`).
		vimActive = true;
		renderer.renderNow();
		const lastFrameOps = () => {
			const f = [...peer.frames].reverse().find((fr) => fr.verb === "f");
			return (f?.body.ops as unknown[][]) ?? [];
		};
		const vimEnterOps = lastFrameOps();
		expect(vimEnterOps.some((op) => op[0] === "focus" && op[1] === null)).toBe(true);
		const vimEnterJson = JSON.stringify(vimEnterOps);
		expect(vimEnterJson).toContain('"role":"mpi.vim.bar"');
		expect(vimEnterJson).toContain("Draft saved (25)");
		expect(vimEnterJson).not.toContain('"mode":"NORMAL"');

		const vimState = { active: true, topArmed: false, enterArmedAt: undefined as number | undefined };
		const previews: Array<{ labels: readonly string[]; selectedIndex: number }> = [];
		const ctrl = bridge.createVimController(
			() => vimState,
			(labels, selectedIndex) => previews.push({ labels, selectedIndex }),
		);
		expect(ctrl).toBeDefined();

		// First `k` (`scrollLines(3)`) must jump above the tail chunk rather than spinning on the bottom-most target.
		ctrl!.scrollLines(3);
		renderer.renderNow();
		const firstReveal = lastFrameOps().find((op) => op[0] === "reveal");
		expect(firstReveal).toBeDefined();
		expect(firstReveal?.[2]).toBe("start");
		const firstFrame = peer.frames.find((fr) => fr.verb === "f");
		const targetsAfter = firstFrame ? JSON.stringify(firstFrame.body.ops) : "";
		expect(targetsAfter).toContain(".c1");

		// Jumping to previous user message reveals the prompt at start, records preview, and marks `vim-target`.
		expect(ctrl!.jumpUserMessage(-1)).toBe(true);
		renderer.renderNow();
		const jumpOps = lastFrameOps();
		expect(jumpOps.some((op) => op[0] === "reveal" && op[2] === "start")).toBe(true);
		expect(JSON.stringify(jumpOps)).toContain('"mark":"vim-target"');
		const promptInset = () =>
			peer.frames.findLast((frame) => frame.verb === "s" && frame.body.name === "mpi-vim-pin")?.body.css;
		expect(jumpOps).toContainEqual(["reveal", "t.tab-vim.vim.pin", "start"]);
		expect(promptInset()).toContain("top:-46px");
		expect(previews.length).toBe(1);
		expect(previews[0]?.selectedIndex).toBe(4);

		const keybindings = new KeybindingsManager();
		editor.onVimKey = (data) => handleVimKey(vimState, data, { keybindings, controller: ctrl!, notify: () => {} });
		const submitted: string[] = [];
		editor.onSubmit = (text) => submitted.push(text);
		const enter = () => {
			const start = peer.frames.length;
			editor.handleInput("\r");
			renderer.renderNow();
			return JSON.stringify(peer.frames.slice(start));
		};
		expect(enter()).toContain("Show less");
		tabCount = 12;
		renderer.renderNow();
		expect(enter()).toContain("Show more");
		expect(promptInset()).toContain("top:-76px");
		ctrl!.scrollLines(-3);
		renderer.renderNow();
		expect(promptInset()).toBe("");
		expect(enter()).not.toContain("Show less");
		expect(ctrl!.jumpUserMessage(-1)).toBe(true);
		renderer.renderNow();
		expect(enter()).not.toContain("Show less");
		expect(submitted).toEqual([]);
		expect(editor.getText()).toBe("Draft before entering vim");

		// Clicking the `q Exit` chip invokes `onExitVimMode`, clears `vim-target`, and restores composer focus.
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "action", sf: "mpi-main", id: "mpi.vim.exit", act: "exit-vim" })}\x1b\\`,
		);
		expect(exitVimCalls).toBe(1);
		renderer.renderNow();
		const afterExitOps = lastFrameOps();
		expect(afterExitOps.some((op) => op[0] === "focus" && op[1] === "mpi.composer.editor")).toBe(true);
		expect(JSON.stringify(afterExitOps)).toContain('"id":"mpi.composer"');
	});

	it("handles settings submenu, switch click, bracketed paste, overlay Z-order, and surface event isolation", () => {
		const sm = SessionManager.inMemory("/tmp/reg-e2e");
		const peer = new SimulatedTernPeer();
		const adapter = new TspTerminalAdapter(peer, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				features: ["styles", "flow", "font", "aside", "scroll"],
				apc: peer.apcLimit,
				credits: 2,
				cols: 120,
				dark: true,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
			thinkingLevel: "off",
			isStreaming: false,
			isBashRunning: false,
			isCompacting: false,
			getContextUsage: () => undefined,
		} as unknown as AgentSession;

		const dismissedTargets: unknown[] = [];
		let homeActive = false;
		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "tab-1",
			getTabBarModel: () => undefined,
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getTabWidgets: () => [],
			getHomeState: () => ({ active: homeActive, mode: "agents", version: "1.0.0", workdir: "/tmp/reg-e2e" }),
			onSelectTab: () => {},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
			onSendPrompt: () => {},
			onDismissTopOverlay: (target) => dismissedTargets.push(target),
		});

		renderer.start();
		bridge.attachIfActive();
		renderer.renderNow();

		// 1. Settings submenu item invokes onOpenSubmenu rather than fake text editing, and clicking switch cycles instead of trapping keyboard.
		const onSettingChange = vi.fn();
		const onOpenSubmenu = vi.fn((_item, _current, onDone) => onDone("configured"));
		const dummySubmenu = (() => ({
			render: () => ["sub"],
			invalidate: () => {},
		})) as unknown as SettingItem["submenu"];
		bridge.openSettingsPrefs(
			[
				{ id: "hideThinking", label: "Hide thinking", currentValue: "false", values: ["true", "false"] },
				{ id: "warnings", label: "Warnings", currentValue: "configure", submenu: dummySubmenu },
			],
			onSettingChange,
			undefined,
			onOpenSubmenu,
		);
		renderer.renderNow();
		// Clicking switch row toggles it instead of entering editing mode.
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "activate", sf: "mpi-main", id: "mpi.prefs.settings", item: "hideThinking" })}\x1b\\`,
		);
		expect(onSettingChange).toHaveBeenCalledWith("hideThinking", "true");
		// Clicking submenu row calls onOpenSubmenu, NOT onSettingChange with fake text.
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "activate", sf: "mpi-main", id: "mpi.prefs.settings", item: "warnings" })}\x1b\\`,
		);
		expect(onOpenSubmenu).toHaveBeenCalledTimes(1);
		bridge.closeNativeOverlay();

		// 2. Bracketed paste works in native command palette search.
		const onRunCmd = vi.fn();
		bridge.openCommandPalette(
			[
				{ name: "alpha", description: "First" },
				{ name: "settings", description: "Open settings" },
			],
			onRunCmd,
		);
		renderer.renderNow();
		peer.onInput?.("\x1b[200~settings\x1b[201~");
		peer.onInput?.("\r");
		expect(onRunCmd).toHaveBeenCalledWith("settings");
		renderer.renderNow();

		// 3. Native picker renders AFTER tracked extension overlay in layer (Z-order fix) and targeted dismiss passes exact component.
		const extComp: Component = { render: () => ["ext modal"], invalidate: () => {} };
		const ovHandle = renderer.showOverlay(extComp, { anchor: "center" });
		bridge.openCommandPalette([{ name: "model", description: "Switch" }], () => {});
		renderer.renderNow();
		const zFrame = [...peer.frames].reverse().find((f) => f.verb === "f");
		const zOpList = (zFrame?.body.ops as unknown[][]) ?? [];
		const addExt = zOpList.find((op) => op[0] === "add" && typeof op[1] === "string" && op[1].startsWith("mpi.ov."));
		const addPicker = zOpList.find((op) => op[0] === "add" && op[1] === "mpi.picker.commands");
		expect(addPicker).toBeDefined();
		expect(addExt).toBeDefined();
		// Differ inserts children back-to-front: picker is added at tail (before=null) and ext overlay before picker.
		expect(addPicker?.[3]).toBeNull();
		expect(addExt?.[3]).toBe("mpi.picker.commands");
		bridge.closeNativeOverlay();
		renderer.renderNow();
		// Clicking outside the extension overlay passes the exact target component to onDismissTopOverlay.
		const extNodeId = String(addExt?.[1]);
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "action", sf: "mpi-main", id: extNodeId, act: "close" })}\x1b\\`,
		);
		expect(dismissedTargets).toEqual([extComp]);
		ovHandle.hide();

		// 4. Events targeting mpi-main are ignored while Home screen surface (mpi-home) is active.
		homeActive = true;
		bridge.onHomeSurfaceChanged(true);
		renderer.renderNow();
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "edit", sf: "mpi-main", id: TSP_EDITOR_NODE_ID, from: 0, to: 0, text: "leak" })}\x1b\\`,
		);
		expect(editor.getText()).toBe("");
	});

	it("renders semantic status icons, colored badges, and tones in Ctrl+T Switch Tab picker (done/unread/running/waiting/error)", () => {
		const picker = createTspTabJumpPicker({
			activeId: "t-run",
			entries: [
				{ id: HOME_TAB_ID, title: "MixCode Home", status: "idle", unread: false },
				{ id: "t-done", title: "Finished task", status: "done", unread: false },
				{ id: "t-unread", title: "Unread done", status: "idle", unread: true },
				{ id: "t-run", title: "Active run", status: "running", unread: false },
				{ id: "t-wait", title: "Waiting prompt", status: "running", unread: false, waiting: true },
				{ id: "t-err", title: "Failed build", status: "error", unread: false },
				{ id: "t-load", title: "Restoring", status: "loading", unread: false },
				{ id: "t-idle", title: "Quiet tab", status: "idle", unread: false },
			],
			onActivate: () => {},
			onClose: () => {},
		});
		const node = picker.buildNode();
		const items = (node.p?.items as Array<Record<string, unknown>>) ?? [];
		const byId = new Map(items.map((it) => [String(it.id), it]));

		expect(byId.get(HOME_TAB_ID)).toMatchObject({ icon: "pi-mark", tone: "accent" });
		expect(byId.get(HOME_TAB_ID)?.badges).toBeUndefined();
		expect(byId.get("t-done")).toMatchObject({
			icon: "check",
			tone: "success",
			badges: [{ text: "done", tone: "success" }],
		});
		expect(byId.get("t-unread")).toMatchObject({
			icon: "check",
			tone: "success",
			badges: [{ text: "done", tone: "success" }],
		});
		expect(byId.get("t-run")).toMatchObject({
			icon: "activity",
			tone: "pending",
			badges: [{ text: "running", tone: "pending" }],
		});
		expect(byId.get("t-wait")).toMatchObject({
			icon: "bell",
			tone: "warning",
			badges: [{ text: "waiting", tone: "warning" }],
		});
		expect(byId.get("t-err")).toMatchObject({
			icon: "x-circle",
			tone: "error",
			badges: [{ text: "error", tone: "error" }],
		});
		expect(byId.get("t-load")).toMatchObject({
			icon: "clock",
			tone: "muted",
			badges: [{ text: "loading", tone: "muted" }],
		});
		expect(byId.get("t-idle")).toMatchObject({
			icon: "message",
			tone: "neutral",
			badges: [{ text: "idle", tone: "neutral" }],
		});

		// Filtering by "done" matches both status="done" and unread=true tabs.
		picker.handleEvent({ ev: "change", sf: "mpi-main", id: "mpi.picker.tabs", value: "done" });
		const filteredIds = ((picker.buildNode().p?.items as Array<Record<string, unknown>>) ?? []).map((it) => it.id);
		expect(filteredIds.slice().sort()).toEqual(["t-done", "t-unread"]);
	});

	it("renders tab color badges and supports filtering by color name in Ctrl+T Switch Tab picker", () => {
		const picker = createTspTabJumpPicker({
			activeId: "t-cyan",
			entries: [
				{ id: HOME_TAB_ID, title: "MixCode Home", status: "idle", unread: false },
				{ id: "t-cyan", title: "Bench latency", status: "running", unread: false, color: "cyan" },
				{ id: "t-red-hidden", title: "Hotfix auth", status: "error", unread: false, color: "red", hidden: true },
				{ id: "t-plain", title: "Regular tab", status: "idle", unread: false },
			],
			onActivate: () => {},
			onClose: () => {},
		});
		const items = (picker.buildNode().p?.items as Array<Record<string, unknown>>) ?? [];
		const byId = new Map(items.map((it) => [String(it.id), it]));

		expect(byId.get("t-cyan")?.badges).toEqual([
			{ text: "running", tone: "pending" },
			{ text: "cyan", title: "Tab color: cyan" },
		]);
		expect(byId.get("t-red-hidden")?.badges).toEqual([
			{ text: "error", tone: "error" },
			{ text: "red", title: "Tab color: red" },
			{ text: "hidden", tone: "muted" },
		]);
		expect(byId.get("t-plain")?.badges).toEqual([{ text: "idle", tone: "neutral" }]);

		// Filtering by color name finds matching colored tabs.
		picker.handleEvent({ ev: "change", sf: "mpi-main", id: "mpi.picker.tabs", value: "cyan" });
		const cyanIds = ((picker.buildNode().p?.items as Array<Record<string, unknown>>) ?? []).map((it) => it.id);
		expect(cyanIds).toEqual(["t-cyan"]);
	});

	it("orders inline tabs before hidden tabs with native picker groups, hidden badges, and responsive Active/ID columns", () => {
		const now = Date.now();
		const picker = createTspTabJumpPicker({
			activeId: "tab-inline-run",
			entries: [
				{ id: HOME_TAB_ID, title: "MixCode Home", status: "idle", unread: false },
				{
					id: "tab-hidden-err-123456",
					title: "API legacy error",
					status: "error",
					unread: false,
					hidden: true,
					lastActivityAt: now - 9 * 86_400_000,
				},
				{
					id: "tab-inline-run",
					title: "API live refactor",
					status: "running",
					unread: false,
					hidden: false,
					lastActivityAt: now - 15_000,
				},
				{
					id: "old-idle",
					title: "Archived bench",
					status: "idle",
					unread: false,
					hidden: true,
					lastActivityAt: now - 14 * 86_400_000,
				},
				{
					id: "inline-idle",
					title: "Docs sync",
					status: "idle",
					unread: false,
					hidden: false,
					lastActivityAt: now - 3 * 3_600_000,
				},
			],
			onActivate: () => {},
			onClose: () => {},
		});

		const initial = picker.buildNode();
		expect(initial.p?.subtitle).toBe("5 tabs · 2 hidden");
		expect(initial.p?.columns).toEqual([
			{ id: "age", head: "Active", format: "time", priority: 2 },
			{ id: "tabId", head: "ID", format: "dim", priority: 1 },
		]);
		expect(initial.p?.order).toEqual([
			{ group: "inline", label: "Tab bar", count: 3 },
			HOME_TAB_ID,
			"tab-inline-run",
			"inline-idle",
			{ group: "hidden", label: "Hidden", count: 2 },
			"tab-hidden-err-123456",
			"old-idle",
		]);
		const items = (initial.p?.items as Array<Record<string, unknown>>) ?? [];
		expect(items.map((it) => it.id)).toEqual([
			HOME_TAB_ID,
			"tab-inline-run",
			"inline-idle",
			"tab-hidden-err-123456",
			"old-idle",
		]);
		const byId = new Map(items.map((it) => [String(it.id), it]));
		expect(byId.get(HOME_TAB_ID)?.facts).toEqual({ age: "-" });
		expect(byId.get("tab-inline-run")?.facts).toEqual({ age: "now", tabId: "tab-inli" });
		expect(byId.get("inline-idle")?.facts).toEqual({ age: "3h", tabId: "inline-i" });
		expect(byId.get("tab-hidden-err-123456")).toMatchObject({
			tone: "error",
			badges: [
				{ text: "error", tone: "error" },
				{ text: "hidden", tone: "muted" },
			],
			facts: { age: "9d", tabId: "tab-hidd" },
		});
		expect(byId.get("old-idle")).toMatchObject({
			tone: "muted",
			badges: [
				{ text: "idle", tone: "neutral" },
				{ text: "hidden", tone: "muted" },
			],
			facts: { age: "14d", tabId: "old-idle" },
		});

		// Fuzzy search ranks across both inline and hidden by match quality (flat id order, no group split).
		picker.handleEvent({ ev: "change", sf: "mpi-main", id: "mpi.picker.tabs", value: "API" });
		const apiNode = picker.buildNode();
		expect(apiNode.p?.subtitle).toBe("2/5 tabs · 1 hidden");
		const apiIds = ((apiNode.p?.items as Array<Record<string, unknown>>) ?? []).map((it) => it.id);
		expect(apiIds.slice().sort()).toEqual(["tab-hidden-err-123456", "tab-inline-run"]);
		expect(apiNode.p?.order).toEqual(apiIds);

		// Query matching only inline rows drops redundant group headers.
		picker.handleEvent({ ev: "change", sf: "mpi-main", id: "mpi.picker.tabs", value: "Docs" });
		const docsNode = picker.buildNode();
		expect(docsNode.p?.subtitle).toBe("1/5 tabs");
		expect(docsNode.p?.order).toEqual(["inline-idle"]);

		// Query "hidden" finds hidden tabs directly without group headers.
		picker.handleEvent({ ev: "change", sf: "mpi-main", id: "mpi.picker.tabs", value: "hidden" });
		const hiddenNode = picker.buildNode();
		expect(hiddenNode.p?.subtitle).toBe("2/5 tabs · 2 hidden");
		const hiddenIds = ((hiddenNode.p?.items as Array<Record<string, unknown>>) ?? []).map((it) => it.id);
		expect(hiddenIds.slice().sort()).toEqual(["old-idle", "tab-hidden-err-123456"]);
		expect(hiddenNode.p?.order).toEqual(hiddenIds);
	});

	it("separates current vs initialSelectedId for focusHidden, sorts unfiltered hidden rows most-recent-first, and selects top fuzzy match on search", () => {
		const now = Date.now();
		const activated: string[] = [];
		const picker = createTspTabJumpPicker({
			activeId: "tab-inline-build",
			initialSelectedId: "tab-hidden-bill",
			entries: [
				{ id: HOME_TAB_ID, title: "MixCode Home", status: "idle", unread: false },
				{
					id: "tab-inline-build",
					title: "build-logging",
					status: "idle",
					unread: false,
					hidden: false,
					lastActivityAt: now - 3_600_000,
				},
				{
					id: "tab-hidden-oldest",
					title: "oldest-stale",
					status: "idle",
					unread: false,
					hidden: true,
					lastActivityAt: now - 50 * 86_400_000,
				},
				{
					id: "tab-hidden-bill",
					title: "billing",
					status: "idle",
					unread: false,
					hidden: true,
					lastActivityAt: now - 8 * 86_400_000,
				},
			],
			onActivate: (id) => activated.push(id),
			onClose: () => {},
		});

		const initial = picker.buildNode();
		expect(initial.p?.current).toEqual(["tab-inline-build"]);
		expect(initial.p?.selected).toBe("tab-hidden-bill");
		// Unfiltered Hidden group puts newer 8d tab ahead of 50d tab.
		expect(initial.p?.order).toEqual([
			{ group: "inline", label: "Tab bar", count: 2 },
			HOME_TAB_ID,
			"tab-inline-build",
			{ group: "hidden", label: "Hidden", count: 2 },
			"tab-hidden-bill",
			"tab-hidden-oldest",
		]);

		// Searching "bill" ranks exact hidden match "billing" ahead of weak inline match "build-logging" and highlights it.
		picker.handleEvent({ ev: "change", sf: "mpi-main", id: "mpi.picker.tabs", value: "bill" });
		const searched = picker.buildNode();
		const searchedIds = ((searched.p?.items as Array<Record<string, unknown>>) ?? []).map((it) => it.id);
		expect(searchedIds[0]).toBe("tab-hidden-bill");
		expect(searched.p?.selected).toBe("tab-hidden-bill");
		expect(searched.p?.order).toEqual(searchedIds);

		// Pressing Enter activates the top fuzzy match immediately.
		picker.handleKey("\r");
		expect(activated).toEqual(["tab-hidden-bill"]);
	});

	it("bounds large model and tree pickers while keeping current item, full-list search, and stable items refs", () => {
		const models = Array.from({ length: 300 }, (_, i) => ({
			id: `model-${String(i).padStart(3, "0")}`,
			name: `Model ${i}`,
			provider: i % 2 === 0 ? "openai" : "anthropic",
			api: "openai-responses",
			baseUrl: "https://example.invalid",
			reasoning: i % 3 === 0,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_000,
		})) as unknown as Parameters<typeof createTspModelPicker>[0]["models"];
		const currentModel = models[250]!;
		const modelPicker = createTspModelPicker({
			models,
			currentModel,
			onSelect: () => {},
			onClose: () => {},
		});
		const m1 = modelPicker.buildNode();
		const mItems1 = m1.p?.items as Array<{ id: string }>;
		expect(mItems1.length).toBe(120);
		expect(m1.p?.total).toBe(300);
		expect(mItems1.some((it) => it.id === `${currentModel.provider}/${currentModel.id}`)).toBe(true);

		// Arrow navigation reuses the exact memoized items array so differ skips deepEqual.
		modelPicker.handleKey("\x1b[B");
		const m2 = modelPicker.buildNode();
		expect(m2.p?.items).toBe(m1.p?.items);

		// Filtering still searches all 300 models beyond the 120-item slice.
		modelPicker.handleEvent({ ev: "change", sf: "mpi-main", id: "mpi.picker.models", value: "model-299" });
		const mFiltered = modelPicker.buildNode().p?.items as Array<{ id: string }>;
		expect(mFiltered[0]?.id).toBe("anthropic/model-299");

		const sm = SessionManager.inMemory("/tmp/tree-cap");
		for (let i = 0; i < 250; i++) {
			sm.appendMessage({ role: "user", content: `Prompt ${i}`, timestamp: i * 10 });
		}
		const leafId = sm.getLeafId();
		const treePicker = createTspTreePicker({
			roots: sm.getTree(),
			currentLeafId: leafId,
			onSelect: () => {},
			onClose: () => {},
		});
		const t1 = treePicker.buildNode();
		const tItems1 = t1.p?.items as Array<{ id: string }>;
		expect(tItems1.length).toBe(200);
		expect(t1.p?.total).toBe(250);
		expect(tItems1.some((it) => it.id === leafId)).toBe(true);

		treePicker.handleKey("\x1b[A");
		expect(treePicker.buildNode().p?.items).toBe(t1.p?.items);

		// Searching still finds the oldest entry outside the newest 200-entry window.
		treePicker.handleEvent({ ev: "change", sf: "mpi-main", id: "mpi.picker.tree", value: "Prompt 0" });
		const tFiltered = treePicker.buildNode().p?.items as Array<{ label: string }>;
		expect(tFiltered.some((it) => it.label.includes("Prompt 0"))).toBe(true);
	});

	it("keeps Vim transcript scrolling off work-fold steps so folded runs never expand", () => {
		const sm = SessionManager.inMemory("/tmp/vim-work-fold");
		const addTool = (id: string, ts: number, done: boolean) => {
			sm.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id, name: "bash", arguments: { command: `echo ${id}` } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 5,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 10,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: ts,
			});
			if (done) {
				sm.appendMessage({
					role: "toolResult",
					toolCallId: id,
					toolName: "bash",
					content: [{ type: "text", text: `result ${id}` }],
					isError: false,
					timestamp: ts + 1,
				});
			}
		};

		sm.appendMessage({ role: "user", content: "Turn 1 prompt", timestamp: 100 });
		for (let i = 1; i <= 4; i++) addTool(`turn1-t${i}`, 110 + i * 5, true);
		sm.appendMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Turn 1 reasoning" },
				{ type: "text", text: Array.from({ length: 12 }, (_, k) => `Answer line ${k + 1}`).join("\n\n") },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 5,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 10,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 200,
		});
		sm.appendMessage({ role: "user", content: "Turn 2 prompt", timestamp: 300 });
		for (let i = 1; i <= 6; i++) addTool(`turn2-t${i}`, 310 + i * 5, i < 6);

		const peer = new SimulatedTernPeer();
		peer.rows = 30;
		const adapter = new TspTerminalAdapter(peer, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				features: ["styles", "flow", "font", "aside", "scroll"],
				apc: peer.apcLimit,
				credits: 4,
				cols: 120,
				dark: true,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});
		let vimActive = true;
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
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
			thinkingLevel: "off",
			isStreaming: false,
			isBashRunning: false,
			isCompacting: false,
			getContextUsage: () => undefined,
		} as unknown as AgentSession;

		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "tab-wf-vim",
			getTabBarModel: () => undefined,
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getWorkingMessage: () => "Working",
			getPendingMessages: () => [],
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => true,
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getTabWidgets: () => [],
			getHomeState: () => ({ active: false, mode: "launcher", version: "1.0.0", workdir: "/tmp/vim-work-fold" }),
			onSelectTab: () => {},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
			onSendPrompt: () => {},
			onExitVimMode: () => {
				vimActive = false;
			},
		});

		renderer.start();
		bridge.attachIfActive();
		renderer.renderNow();

		const vimState = { active: true, topArmed: false, enterArmedAt: undefined as number | undefined };
		const ctrl = bridge.createVimController(
			() => vimState,
			() => {},
		)!;

		const collectedReveals: unknown[][] = [];
		const step = (fn: () => void) => {
			const before = peer.frames.length;
			fn();
			renderer.renderNow();
			for (const fr of peer.frames.slice(before)) {
				if (fr.verb !== "f") continue;
				for (const op of (fr.body.ops as unknown[][]) ?? []) {
					if (op[0] === "reveal") collectedReveals.push(op);
				}
			}
		};

		step(() => ctrl.scrollLines(3));
		step(() => ctrl.scrollLines(3));
		step(() => ctrl.scrollLines(-3));
		step(() => ctrl.scrollLines(-40));
		step(() => ctrl.scrollToOldest());
		step(() => ctrl.jumpUserMessage(-1));
		peer.autoAck = false;
		step(() => ctrl.scrollToNewest());

		expect(peer.violations).toEqual([]);
		expect(collectedReveals.length).toBeGreaterThanOrEqual(6);
		for (const op of collectedReveals) {
			const targetId = String(op[1]);
			expect(targetId).not.toContain(".think.");
			// Never reveal any tool step; bottom jumps reveal the transient tail sentinel at `"start"`
			// so Tern re-engages native bottom-follow without unfolding work steps.
			expect(targetId).not.toContain(".tool.");
		}
		expect(collectedReveals.at(-1)).toEqual(["reveal", "t.tab-wf-vim.tail.sentinel", "start"]);

		// Exiting Vim before Tern acks the snap frame must keep the sentinel mounted.
		const snapSeq = peer.frames.filter((fr) => fr.verb === "f").at(-1)?.body.s;
		expect(typeof snapSeq).toBe("number");
		const beforeExit = peer.frames.length;
		vimActive = false;
		renderer.renderNow();
		const exitOps = peer.frames
			.slice(beforeExit)
			.filter((fr) => fr.verb === "f")
			.flatMap((fr) => (fr.body.ops as unknown[][]) ?? []);
		expect(exitOps).not.toContainEqual(["del", "t.tab-wf-vim.tail.sentinel"]);

		// Once Tern acknowledges the bottom-snap frame, the transient sentinel is removed on the next render.
		const beforeCleanup = peer.frames.length;
		peer.sendAck("mpi-main", snapSeq as number);
		renderer.renderNow();
		const cleanupOps = peer.frames
			.slice(beforeCleanup)
			.filter((fr) => fr.verb === "f")
			.flatMap((fr) => (fr.body.ops as unknown[][]) ?? []);
		expect(cleanupOps).toContainEqual(["del", "t.tab-wf-vim.tail.sentinel"]);
	});

	it("attaches inferred Tern provider brand icons to model picker scopes, rows, and preview", () => {
		const mk = (provider: string, id: string, name: string) => ({
			id,
			name,
			provider,
			api: "anthropic-messages",
			baseUrl: "https://example.invalid",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_000,
		});

		const models = [
			mk("antigravity", "gemini-4-neon", "Gemini Neon"),
			mk("antigravity", "claude-opus-5-5", "Claude Opus 5.5"),
			mk("claude-bridge", "claude-sonnet-5-5", "Claude Sonnet 5.5"),
			mk("codex-relay", "gpt-6.3-astra", "GPT-6.3 Astra"),
			mk("multi-proxy", "MiniMax-M3.1-Flash-Preview", "MiniMax-M3.1-Flash-Preview"),
			mk("multi-proxy", "mimo-v2.6-pro", "MiMo V2.6 Pro"),
			mk("multi-proxy", "k3.1-pro", "Kimi K3.1 Pro"),
			mk("multi-proxy", "deepseek-flash", "DeepSeek V4.1 Flash"),
			mk("multi-proxy", "glm-5.4", "GLM 5.4"),
			mk("relay-gemini", "gemini-3.8-flash", "Gemini 3.8 Flash"),
			mk("relay-gpt", "gpt-6-astra", "GPT-6 Astra"),
			mk("relay-claude", "claude-opus-5-5", "Claude Opus 5.5"),
			mk("relay-grok", "grok-4.6", "Grok 4.6"),
			mk("qwen-token-plan-cn", "qwen3.5-plus", "Qwen3.5 Plus"),
			mk("custom-proxy", "claude-sonnet-4-5", "Claude Sonnet 4.5"),
			mk("internal-lab", "custom-alpha-1", "Custom Alpha 1"),
		] as unknown as Parameters<typeof createTspModelPicker>[0]["models"];

		const picker = createTspModelPicker({
			models,
			currentModel: models[0],
			onSelect: () => {},
			onClose: () => {},
		});

		const node = picker.buildNode();
		const scopes = node.p?.scopes as Array<{
			id: string;
			group?: string;
			icon?: string;
			mark?: { text: string; seed: string; icon?: string };
		}>;
		const scopeById = new Map(scopes.map((s) => [s.id, s]));

		expect(scopeById.get("all")?.icon).toBe("list");
		expect(scopeById.get("antigravity")?.mark?.icon).toBe("provider:google-antigravity");
		expect(scopeById.get("claude-bridge")?.mark?.icon).toBe("provider:anthropic");
		expect(scopeById.get("codex-relay")?.mark?.icon).toBe("provider:openai-codex");
		expect(scopeById.get("relay-gemini")?.mark?.icon).toBe("provider:gemini");
		expect(scopeById.get("relay-gpt")?.mark?.icon).toBe("provider:openai");
		expect(scopeById.get("relay-claude")?.mark?.icon).toBe("provider:anthropic");
		expect(scopeById.get("relay-grok")?.mark?.icon).toBe("provider:xai");
		expect(scopeById.get("qwen-token-plan-cn")?.mark?.icon).toBe("provider:qwen-portal");
		// Single-vendor generic proxy inherits its unanimous model vendor logo.
		expect(scopeById.get("custom-proxy")?.mark?.icon).toBe("provider:anthropic");
		// Multi-vendor generic proxy and unknown provider fall back cleanly to initials without bogus icon.
		expect(scopeById.get("multi-proxy")?.mark?.icon).toBeUndefined();
		expect(scopeById.get("multi-proxy")?.mark?.text).toBe("MP");
		expect(scopeById.get("internal-lab")?.mark?.icon).toBeUndefined();
		expect(scopeById.get("internal-lab")?.mark?.text).toBe("IL");

		const items = node.p?.items as Array<{ id: string; mark?: { text: string; seed: string; icon?: string } }>;
		const itemById = new Map(items.map((it) => [it.id, it]));

		expect(itemById.get("antigravity/gemini-4-neon")?.mark?.icon).toBe("provider:google-antigravity");
		expect(itemById.get("antigravity/claude-opus-5-5")?.mark?.icon).toBe("provider:anthropic");
		expect(itemById.get("claude-bridge/claude-sonnet-5-5")?.mark?.icon).toBe("provider:anthropic");
		expect(itemById.get("codex-relay/gpt-6.3-astra")?.mark?.icon).toBe("provider:openai-codex");
		expect(itemById.get("multi-proxy/MiniMax-M3.1-Flash-Preview")?.mark?.icon).toBe("provider:minimax");
		expect(itemById.get("multi-proxy/mimo-v2.6-pro")?.mark?.icon).toBe("provider:xiaomi");
		expect(itemById.get("multi-proxy/k3.1-pro")?.mark?.icon).toBe("provider:kimi-code");
		expect(itemById.get("multi-proxy/deepseek-flash")?.mark?.icon).toBe("provider:deepseek");
		expect(itemById.get("multi-proxy/glm-5.4")?.mark?.icon).toBe("provider:zai");
		expect(itemById.get("relay-grok/grok-4.6")?.mark?.icon).toBe("provider:xai");
		expect(itemById.get("qwen-token-plan-cn/qwen3.5-plus")?.mark?.icon).toBe("provider:qwen-portal");
		expect(itemById.get("internal-lab/custom-alpha-1")?.mark?.icon).toBeUndefined();

		// Preview header carries the selected model's provider avatar.
		const previewAvatar = node.c?.[0]?.c?.[0];
		expect(previewAvatar?.k).toBe("avatar");
		expect(previewAvatar?.p?.icon).toBe("provider:google-antigravity");

		// Composer chip icon resolves inferred vendor logos and falls back to sparkles.
		expect(resolveComposerModelIcon(models[4])).toBe("provider:minimax");
		expect(resolveComposerModelIcon(models[15])).toBe("sparkles");
		expect(resolveComposerModelIcon(undefined)).toBe("sparkles");
	});

	it("attaches semantic Tern icons across command, thinking, tree, session, tab-jump pickers and autocomplete", () => {
		const cmdPicker = createTspCommandPalettePicker({
			entries: [
				{ name: "settings", description: "Open settings" },
				{ name: "model", description: "Select model" },
				{ name: "vim", description: "Enter Vim mode" },
				{ name: "workdir", description: "Change folder" },
				{ name: "skill:review", description: "Run review skill" },
			],
			onRun: () => {},
			onClose: () => {},
		});
		const cmdItems = new Map(
			(cmdPicker.buildNode().p?.items as Array<{ id: string; icon?: string }>).map((it) => [it.id, it.icon]),
		);
		expect(cmdItems.get("cmd.settings")).toBe("sliders");
		expect(cmdItems.get("cmd.model")).toBe("sparkle");
		expect(cmdItems.get("cmd.vim")).toBe("app-vim");
		expect(cmdItems.get("cmd.workdir")).toBe("folder");
		expect(cmdItems.get("cmd.skill:review")).toBe("lightbulb");

		const thinkingPicker = createTspThinkingPicker({
			levels: ["off", "low", "high", "max"],
			currentLevel: "high",
			onSelect: () => {},
			onClose: () => {},
		});
		const thinkingItems = new Map(
			(thinkingPicker.buildNode().p?.items as Array<{ id: string; icon?: string }>).map((it) => [it.id, it.icon]),
		);
		expect(thinkingItems.get("off")).toBe("slash-circle");
		expect(thinkingItems.get("low")).toBe("lightbulb");
		expect(thinkingItems.get("high")).toBe("brain");
		expect(thinkingItems.get("max")).toBe("flame");

		const sm = SessionManager.inMemory("/tmp/icon-tree");
		sm.appendMessage({ role: "user", content: "Hello", timestamp: 1 });
		sm.appendCompaction("Summary", sm.getLeafId()!, 1000);
		const treePicker = createTspTreePicker({
			roots: sm.getTree(),
			currentLeafId: sm.getLeafId(),
			onSelect: () => {},
			onClose: () => {},
		});
		const treeNode = treePicker.buildNode();
		const treeScopes = new Map(
			(treeNode.p?.scopes as Array<{ id: string; icon?: string }>).map((s) => [s.id, s.icon]),
		);
		expect(treeScopes.get("default")).toBe("git-branch");
		expect(treeScopes.get("user")).toBe("user");
		expect(treeScopes.get("labeled")).toBe("tag");
		const treeItems = treeNode.p?.items as Array<{ icon?: string }>;
		expect(treeItems.map((it) => it.icon)).toEqual(["user", "wand"]);

		const now = new Date();
		const sessionPicker = createTspSessionPicker({
			sessions: [
				{
					id: "s1",
					path: "/tmp/s1.jsonl",
					cwd: "/tmp",
					name: "Active",
					firstMessage: "hi",
					allMessagesText: "",
					created: now,
					modified: now,
					messageCount: 2,
				},
				{
					id: "s2",
					path: "/tmp/s2.jsonl",
					cwd: "/tmp",
					name: "Older",
					firstMessage: "bye",
					allMessagesText: "",
					created: now,
					modified: now,
					messageCount: 5,
				},
			],
			currentSessionPath: "/tmp/s1.jsonl",
			loadAllSessions: async () => [],
			onSelect: () => {},
			onClose: () => {},
		});
		const sessionNode = sessionPicker.buildNode();
		const sessionScopes = new Map(
			(sessionNode.p?.scopes as Array<{ id: string; icon?: string }>).map((s) => [s.id, s.icon]),
		);
		expect(sessionScopes.get("current")).toBe("folder");
		expect(sessionScopes.get("all")).toBe("globe");
		const sessionItems = new Map(
			(sessionNode.p?.items as Array<{ id: string; icon?: string }>).map((it) => [it.id, it.icon]),
		);
		expect(sessionItems.get("/tmp/s1.jsonl")).toBe("clock");
		expect(sessionItems.get("/tmp/s2.jsonl")).toBe("message");

		const tabPicker = createTspTabJumpPicker({
			entries: [
				{ id: HOME_TAB_ID, title: "Home", status: "idle", unread: false },
				{ id: "t-err", title: "Broken", status: "error", unread: false },
				{ id: "t-wait", title: "Needs input", status: "idle", unread: false, waiting: true },
				{ id: "t-done", title: "Finished", status: "done", unread: true },
			],
			activeId: "t-done",
			onActivate: () => {},
			onClose: () => {},
		});
		const tabItems = new Map(
			(tabPicker.buildNode().p?.items as Array<{ id: string; icon?: string; dot?: string }>).map((it) => [
				it.id,
				it,
			]),
		);
		expect(tabItems.get(HOME_TAB_ID)?.icon).toBe("pi-mark");
		expect(tabItems.get("t-err")?.icon).toBe("x-circle");
		expect(tabItems.get("t-err")?.dot).toBeUndefined();
		expect(tabItems.get("t-wait")?.icon).toBe("bell");
		expect(tabItems.get("t-done")?.icon).toBe("check");

		// File/folder and slash-command autocomplete icon inference.
		expect(resolveSlashCommandIcon("/resume")).toBe("history");
		expect(resolvePathIcon("src/")).toBe("mi-folder-src");
		expect(resolvePathIcon("packages/coding-agent/src/index.ts")).toBe("mi-typescript");
		expect(resolvePathIcon("Dockerfile")).toBe("mi-docker");
		expect(resolveAutocompleteItemIcon({ value: "model", label: "/model" }, "/mo", 3)).toBe("sparkle");
		expect(resolveAutocompleteItemIcon({ value: "$show-svg", label: "$show-svg" }, "$show", 5)).toBe("lightbulb");
		expect(resolveAutocompleteItemIcon({ value: "@README.md", label: "README.md" }, "@REA", 4)).toBe("mi-markdown");
	});

	it("opens /resume session picker immediately, streams partial batches, preserves selection, and aborts on close", async () => {
		const peer = new SimulatedTernPeer();
		const adapter = new TspTerminalAdapter(peer, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				features: ["styles", "flow", "font", "aside", "scroll"],
				apc: peer.apcLimit,
				credits: 2,
				cols: 120,
				dark: true,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});
		const sm = SessionManager.inMemory("/tmp/e2e-resume");
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
			thinkingLevel: "high",
			isStreaming: false,
			isCompacting: false,
			getContextUsage: () => ({ tokens: 0, contextWindow: 200_000 }),
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		} as unknown as AgentSession;
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "master",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "t1",
			getTabBarModel: () => undefined,
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getTabWidgets: () => [],
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getHomeState: () => ({ active: false, mode: "launcher", version: "1.10.0", workdir: "/tmp/e2e-resume" }),
			onSelectTab: () => {},
			onSendPrompt: () => {},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
		});
		bridge.attachIfActive();
		renderer.start();
		renderer.renderNow();

		const mkSession = (id: string, name: string, cwd = "/tmp/e2e-resume"): SessionInfo => ({
			id,
			path: `/tmp/sessions/${id}.jsonl`,
			cwd,
			name,
			firstMessage: `Prompt for ${name}`,
			allMessagesText: "",
			created: new Date("2026-01-01T00:00:00Z"),
			modified: new Date("2026-01-02T00:00:00Z"),
			messageCount: 3,
		});

		const s0 = mkSession("s0", "Newest");
		const s1 = mkSession("s1", "Alpha Fix");
		const s2 = mkSession("s2", "Beta Refactor");
		const sAll = mkSession("s-all", "Other Project", "/tmp/other-repo");

		let currentProgress: SessionListProgress | undefined;
		let currentSignal: AbortSignal | undefined;
		let resolveCurrent!: (rows: readonly SessionInfo[]) => void;
		let allProgress: SessionListProgress | undefined;
		let allSignal: AbortSignal | undefined;
		let resolveAll!: (rows: readonly SessionInfo[]) => void;

		const readSessionPickerNode = () => {
			const doc = bridge.buildInlineDocument(
				{
					cols: 120,
					rows: 40,
					dark: true,
					reduceMotion: false,
					hour12: false,
					capabilities: adapter.capabilities,
					registerBlob: () => "b0",
				},
				[],
			);
			return doc.layer?.find((n) => n.id === "mpi.picker.sessions");
		};

		const onSelect = vi.fn();
		expect(
			bridge.openSessionPicker([], s2.path, onSelect, {
				loadCurrentSessions: (onProgress, signal) => {
					currentProgress = onProgress;
					currentSignal = signal;
					return new Promise((resolve) => {
						resolveCurrent = resolve;
					});
				},
				loadAllSessions: (onProgress, signal) => {
					allProgress = onProgress;
					allSignal = signal;
					return new Promise((resolve) => {
						resolveAll = resolve;
					});
				},
			}),
		).toBe(true);

		// 1. Opens synchronously in skeleton loading state before any I/O resolves.
		expect(bridge.hasActiveNativeOverlay).toBe(true);
		const initialNode = readSessionPickerNode();
		expect(initialNode?.p?.state).toBe("loading");
		expect(initialNode?.p?.subtitle).toBe("Loading sessions…");
		expect(initialNode?.p?.items).toEqual([]);
		expect((initialNode?.p?.scopes as Array<{ id: string; count?: number }>)[0]?.count).toBeUndefined();

		// 2. First partial batch flips out of skeleton mode immediately and shows progress.
		currentProgress?.(1, 5, [s1, s2]);
		const batch1Node = readSessionPickerNode();
		expect(batch1Node?.p?.state).toBe("ready");
		expect(batch1Node?.p?.subtitle).toBe("Loading 1/5…");
		expect((batch1Node?.p?.items as Array<{ id: string }>).map((i) => i.id)).toEqual([s1.path, s2.path]);
		expect(batch1Node?.p?.selected).toBe(s1.path);

		// 3. Explicit user navigation stays pinned when a newer batch prepends rows.
		peer.onInput?.("\x1b[B"); // Down arrow -> s2
		expect(readSessionPickerNode()?.p?.selected).toBe(s2.path);
		currentProgress?.(3, 5, [s0, s1, s2]);
		expect(readSessionPickerNode()?.p?.selected).toBe(s2.path);
		expect(readSessionPickerNode()?.p?.subtitle).toBe("Loading 3/5…");

		// 4. Switching to All while Current is still loading shows empty skeleton (not Current's rows) and streams All.
		peer.onInput?.("\t");
		const allLoadingNode = readSessionPickerNode();
		expect(allLoadingNode?.p?.scope).toBe("all");
		expect(allLoadingNode?.p?.state).toBe("loading");
		expect(allLoadingNode?.p?.items).toEqual([]);
		expect(allSignal?.aborted).toBe(false);

		allProgress?.(10, 200, [sAll]);
		const allBatchNode = readSessionPickerNode();
		expect(allBatchNode?.p?.state).toBe("ready");
		expect(allBatchNode?.p?.subtitle).toBe("Loading 10/200…");
		expect((allBatchNode?.p?.items as Array<{ id: string }>).map((i) => i.id)).toEqual([sAll.path]);

		// 5. Pressing Esc aborts both in-flight scans and ignores late completions.
		peer.onInput?.("\x1b");
		await new Promise((r) => setTimeout(r, 25));
		expect(bridge.hasActiveNativeOverlay).toBe(false);
		expect(currentSignal?.aborted).toBe(true);
		expect(allSignal?.aborted).toBe(true);
		resolveCurrent([s0, s1, s2]);
		resolveAll([sAll]);
		await Promise.resolve();
		expect(bridge.hasActiveNativeOverlay).toBe(false);

		// 6. External closeNativeOverlay() also aborts an in-flight scan.
		let secondSignal: AbortSignal | undefined;
		bridge.openSessionPicker([], undefined, onSelect, {
			loadCurrentSessions: (_onProgress, signal) => {
				secondSignal = signal;
				return new Promise(() => {});
			},
		});
		expect(secondSignal?.aborted).toBe(false);
		bridge.closeNativeOverlay();
		expect(secondSignal?.aborted).toBe(true);

		// 7. Load error transitions to Tern's native picker error state.
		bridge.openSessionPicker([], undefined, onSelect, {
			loadCurrentSessions: async () => {
				throw new Error("disk offline");
			},
		});
		await new Promise((r) => setTimeout(r, 10));
		const errorNode = readSessionPickerNode();
		expect(errorNode?.p?.state).toBe("error");
		expect(errorNode?.p?.message).toBe("Failed to load sessions: disk offline");
		bridge.closeNativeOverlay();

		// 8. End-to-end tryOpenTspSessionPicker with real SessionManager files on disk opens synchronously.
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsp-resume-e2e-"));
		try {
			const projectDir = path.join(tmpDir, "proj");
			const sessionsDir = path.join(tmpDir, "sessions");
			fs.mkdirSync(projectDir, { recursive: true });
			fs.mkdirSync(sessionsDir, { recursive: true });
			for (const label of ["First task", "Second task"]) {
				const fileSm = SessionManager.create(projectDir, sessionsDir);
				fileSm.appendMessage({ role: "user", content: label, timestamp: Date.now() });
				fileSm.appendSessionInfo(label);
			}
			const activeSm = SessionManager.create(projectDir, sessionsDir);
			const resumedPaths: string[] = [];
			const mockMode = {
				session: { sessionManager: activeSm },
				ui: renderer,
				handleResumeIntoTab: async (sessionPath: string) => {
					resumedPaths.push(sessionPath);
				},
			};
			expect(tryOpenTspSessionPicker({ bridge } as never, mockMode)).toBe(true);
			// Synchronously open on the very next line (before any disk I/O finishes).
			expect(bridge.hasActiveNativeOverlay).toBe(true);
			expect(readSessionPickerNode()?.p?.state).toBe("loading");

			// Wait for real SessionManager.list() to populate the picker.
			const deadline = Date.now() + 3000;
			while (Date.now() < deadline) {
				const node = readSessionPickerNode();
				if (node?.p?.state === "ready" && Array.isArray(node.p.items) && node.p.items.length >= 2) break;
				await new Promise((r) => setTimeout(r, 15));
			}
			const loadedNode = readSessionPickerNode();
			expect(loadedNode?.p?.state).toBe("ready");
			const loadedItems = loadedNode?.p?.items as Array<{ id: string; label: string }>;
			expect(loadedItems.map((i) => i.label).sort()).toEqual(["First task", "Second task"]);

			// Enter activates the selected real session and closes the picker.
			peer.onInput?.("\r");
			expect(bridge.hasActiveNativeOverlay).toBe(false);
			expect(resumedPaths).toHaveLength(1);
			expect(loadedItems.some((i) => i.id === resumedPaths[0])).toBe(true);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
		expect(peer.violations).toEqual([]);
		renderer.stop();
	});

	it("estimates Tern-rendered code fences accurately and scrolls monotonically inside tall blocks via mpi.vim.pin", () => {
		const metrics = { wrapCols: 100, colPx: 846, linePx: 21 };

		// 120-line SVG with explicit viewBox renders compactly (~230px ≈ 11 rows), never 120 rows.
		const svg120 = [
			"```svg",
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 180">',
			...Array.from({ length: 116 }, (_, i) => `  <circle cx="${i}" cy="90" r="2"/>`),
			"</svg>",
			"```",
		].join("\n");
		const svgRows = estimateMarkdownRows(svg120, metrics);
		expect(svgRows).toBeGreaterThanOrEqual(8);
		expect(svgRows).toBeLessThanOrEqual(16);

		// Vertical Mermaid flowchart (7 source lines) renders much taller (~520px ≈ 25 rows) than horizontal LR (~5 rows).
		const mermaidTd = "```mermaid\nflowchart TD\n  A-->B\n  B-->C\n  C-->D\n  D-->E\n  E-->F\n```";
		const mermaidLr = "```mermaid\nflowchart LR\n  A-->B-->C-->D\n```";
		const tdRows = estimateMarkdownRows(mermaidTd, metrics);
		const lrRows = estimateMarkdownRows(mermaidLr, metrics);
		expect(tdRows).toBeGreaterThanOrEqual(20);
		expect(lrRows).toBeLessThanOrEqual(10);
		expect(tdRows).toBeGreaterThan(lrRows * 2);

		// Collapsed :::details (40 hidden lines) renders as ~2 rows, not 40.
		const details40 = `:::details Diagnostics\n${Array.from({ length: 40 }, (_, i) => `Row ${i + 1}`).join("\n")}\n:::`;
		expect(estimateMarkdownRows(details40, metrics)).toBeLessThanOrEqual(3);

		// :::tabs only counts the active first tab; :::columns takes max of side-by-side columns.
		const tabsMd = `:::tabs\n:::tab A\nOne\nTwo\n:::\n:::tab B\n${Array.from({ length: 30 }, (_, i) => `Hidden ${i}`).join("\n")}\n:::\n:::`;
		expect(estimateMarkdownRows(tabsMd, metrics)).toBeLessThanOrEqual(8);
		const colsMd = `:::columns\n:::column L\n${Array.from({ length: 10 }, (_, i) => `L${i}`).join("\n")}\n:::\n:::column R\n${Array.from({ length: 10 }, (_, i) => `R${i}`).join("\n")}\n:::\n:::`;
		expect(estimateMarkdownRows(colsMd, metrics)).toBeLessThanOrEqual(14);

		// End-to-end TSP Vim pin stepping inside a 60-line code block + Mermaid + SVG reply.
		const sm = SessionManager.inMemory("/tmp/vim-pin-e2e");
		sm.appendMessage({ role: "user", content: "Show diagrams and code", timestamp: 100 });
		const code60 = `\`\`\`ts\n${Array.from({ length: 60 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join("\n")}\n\`\`\``;
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `Intro\n\n${code60}\n\n${mermaidTd}\n\n${svg120}` }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 10,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 30,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 200,
		});

		const peer = new SimulatedTernPeer();
		const adapter = new TspTerminalAdapter(peer, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				features: ["styles", "flow", "font", "aside", "scroll"],
				apc: peer.apcLimit,
				credits: 2,
				cols: 120,
				cell: { w: 8, h: 17 },
				dark: true,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});
		let vimActive = true;
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
		editor.setCardChrome(() => ({ title: "Prompt", contextText: "", vimMode: vimActive }));
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
			thinkingLevel: "off",
			isStreaming: false,
			isBashRunning: false,
			isCompacting: false,
			getContextUsage: () => undefined,
		} as unknown as AgentSession;

		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "tab-pin",
			getTabBarModel: () => undefined,
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getTabWidgets: () => [],
			getHomeState: () => ({ active: false, mode: "launcher", version: "1.0.0", workdir: "/tmp/vim-pin-e2e" }),
			onSelectTab: () => {},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
			onSendPrompt: () => {},
			onExitVimMode: () => {
				vimActive = false;
			},
		});

		renderer.start();
		bridge.attachIfActive();
		renderer.renderNow();

		const vimState = { active: true, topArmed: false, enterArmedAt: undefined as number | undefined };
		const ctrl = bridge.createVimController(
			() => vimState,
			() => {},
		)!;

		const pinPctsUp: number[] = [];
		const readLatestPin = () => {
			const f = [...peer.frames].reverse().find((fr) => fr.verb === "f");
			const ops = (f?.body.ops as unknown[][]) ?? [];
			const pinAdd = ops.find((op) => op[0] === "add" && op[1] === "t.tab-pin.vim.pin");
			const pinSet = ops.find((op) => op[0] === "set" && op[1] === "t.tab-pin.vim.pin");
			const reveal = ops.find((op) => op[0] === "reveal");
			const mark =
				(pinAdd?.[4] as { p?: { mark?: string } } | undefined)?.p?.mark ??
				(pinSet?.[2] as { mark?: string } | undefined)?.mark;
			return { ops, mark, reveal };
		};

		// Step up with `k` (`scrollLines(3)`): pin marks must decrease strictly monotonically inside the reply.
		for (let step = 0; step < 6; step++) {
			ctrl.scrollLines(3);
			renderer.renderNow();
			const { mark, reveal } = readLatestPin();
			expect(reveal?.[0]).toBe("reveal");
			expect(reveal?.[1]).toBe("t.tab-pin.vim.pin");
			expect(reveal?.[2]).toBe("start");
			expect(mark).toMatch(/^p\d+$/);
			pinPctsUp.push(Number.parseInt(mark!.slice(1), 10));
		}
		for (let i = 1; i < pinPctsUp.length; i++) {
			expect(pinPctsUp[i]!).toBeLessThan(pinPctsUp[i - 1]!);
		}

		// Step back down with `j` (`scrollLines(-3)`): pin marks must increase strictly monotonically.
		const pinPctsDown: number[] = [];
		for (let step = 0; step < 4; step++) {
			ctrl.scrollLines(-3);
			renderer.renderNow();
			const { mark, reveal } = readLatestPin();
			expect(reveal?.[1]).toBe("t.tab-pin.vim.pin");
			expect(mark).toMatch(/^p\d+$/);
			pinPctsDown.push(Number.parseInt(mark!.slice(1), 10));
		}
		for (let i = 1; i < pinPctsDown.length; i++) {
			expect(pinPctsDown[i]!).toBeGreaterThan(pinPctsDown[i - 1]!);
		}

		// Exiting Vim must remove `t.tab-pin.vim.pin` cleanly.
		vimActive = false;
		renderer.renderNow();
		const exitOps = ([...peer.frames].reverse().find((fr) => fr.verb === "f")?.body.ops as unknown[][]) ?? [];
		expect(exitOps).toContainEqual(["del", "t.tab-pin.vim.pin"]);
		expect(peer.violations).toEqual([]);
		renderer.stop();
	});

	it("estimates rendered image file dimensions in Markdown, blobs, and work-fold galleries for Vim j/k scrolling", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsp-vim-img-test-"));
		try {
			const makePngHeader = (w: number, h: number): Buffer => {
				const buf = Buffer.alloc(24);
				buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
				buf.writeUInt32BE(13, 8);
				buf.write("IHDR", 12, "ascii");
				buf.writeUInt32BE(w, 16);
				buf.writeUInt32BE(h, 20);
				return buf;
			};

			const widePath = path.join(tmpDir, "wide.png");
			const tallPath = path.join(tmpDir, "tall.png");
			const smallPath = path.join(tmpDir, "small.png");
			const svgPath = path.join(tmpDir, "chart.svg");
			fs.writeFileSync(widePath, makePngHeader(1320, 960));
			fs.writeFileSync(tallPath, makePngHeader(520, 1100));
			fs.writeFileSync(smallPath, makePngHeader(120, 80));
			fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400"></svg>');

			const wideMetrics = { wrapCols: 100, colPx: 880, linePx: 21, cwd: tmpDir, dark: true };
			const narrowMetrics = { wrapCols: 76, colPx: 646, linePx: 21, cwd: tmpDir, dark: true };

			// Local wide PNG (1320x960 -> 880x640 ≈ 30 rows wide, 646x470 ≈ 22 rows narrow) vs small PNG (80px ≈ 4 rows).
			const wideRows = estimateMarkdownRows(`![wide](${widePath})`, wideMetrics);
			const wideNarrowRows = estimateMarkdownRows(`![wide](${widePath})`, narrowMetrics);
			const tallRows = estimateMarkdownRows(`![tall](${tallPath})`, wideMetrics);
			const smallRows = estimateMarkdownRows(`![small](${smallPath})`, wideMetrics);
			const svgRows = estimateMarkdownRows(`![svg](${svgPath})`, wideMetrics);
			const missingRows = estimateMarkdownRows(`![missing](${path.join(tmpDir, "nope.png")})`, wideMetrics);
			const relRows = estimateMarkdownRows("![rel](wide.png)", wideMetrics);

			expect(wideRows).toBeGreaterThanOrEqual(28);
			expect(wideRows).toBeLessThanOrEqual(34);
			expect(wideNarrowRows).toBeGreaterThanOrEqual(20);
			expect(wideNarrowRows).toBeLessThan(wideRows);
			expect(tallRows).toBeGreaterThanOrEqual(48);
			expect(smallRows).toBeLessThanOrEqual(5);
			expect(svgRows).toBeGreaterThanOrEqual(17);
			expect(svgRows).toBeLessThanOrEqual(22);
			expect(missingRows).toBe(1);
			expect(relRows).toBe(wideRows);

			// Inline, list, linked, reference, HTML width/height, and dark/light fragment images.
			expect(estimateMarkdownRows(`- List shot ![tall](${tallPath})`, wideMetrics)).toBeGreaterThanOrEqual(48);
			expect(estimateMarkdownRows(`[![wide](${widePath})](https://example.com)`, wideMetrics)).toBe(wideRows);
			expect(estimateMarkdownRows(`![ref][img1]\n\n[img1]: ${widePath}`, wideMetrics)).toBeGreaterThanOrEqual(
				wideRows,
			);
			expect(estimateMarkdownRows(`![ref][img1]\n\n[img1]: ${widePath}`, wideMetrics)).toBeLessThanOrEqual(
				wideRows + 1,
			);
			expect(estimateMarkdownRows(`<img src="${widePath}" width="300">`, wideMetrics)).toBeLessThanOrEqual(12);
			expect(estimateMarkdownRows(`![light](${widePath}#gh-light-mode-only)`, { ...wideMetrics, dark: true })).toBe(
				1,
			);

			// Full TSP bridge E2E: a reply with tall local images + read-image work-fold gallery scrolls via mpi.vim.pin.
			const sm = SessionManager.inMemory(tmpDir);
			sm.appendMessage({ role: "user", content: "Inspect rendered screenshots", timestamp: 100 });
			const wideB64 = makePngHeader(1320, 960).toString("base64");
			sm.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path: widePath } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 150,
			});
			sm.appendMessage({
				role: "toolResult",
				toolCallId: "r1",
				toolName: "read",
				content: [
					{ type: "text", text: "Read image file [image/png]" },
					{ type: "image", data: wideB64, mimeType: "image/png" },
				],
				isError: false,
				timestamp: 160,
			});
			sm.appendMessage({
				role: "assistant",
				content: [
					{
						type: "text",
						text: [
							"Screenshots:",
							"",
							"![Relative wide](wide.png)",
							"",
							`- Tall capture: ![Tall](${tallPath})`,
							"",
							"Done.",
						].join("\n"),
					},
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 10,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 30,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 200,
			});

			const peer = new SimulatedTernPeer();
			peer.columns = 166;
			peer.rows = 54;
			const adapter = new TspTerminalAdapter(peer, {
				capabilities: normalizeTspCapabilities({
					r: "hello",
					v: 1,
					term: "tern",
					features: ["styles", "flow", "font", "aside", "scroll"],
					apc: peer.apcLimit,
					credits: 2,
					cols: 166,
					// HiDPI 2x physical cell pixels (as Tern reports on Retina displays) must normalize to CSS px.
					cell: { w: 16, h: 33 },
					dark: true,
				}),
			});
			const renderer = new TuiTspRenderer(adapter, false, undefined, {
				surfaceId: "mpi-main",
				screenSurfaceId: "mpi-home",
			});
			let vimActive = true;
			const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
			editor.setCardChrome(() => ({ title: "Prompt", contextText: "", vimMode: vimActive }));
			const footerData: ReadonlyFooterDataProvider = {
				getGitBranch: () => "main",
				getExtensionStatuses: () => new Map(),
				getAvailableProviderCount: () => 1,
				onBranchChange: () => () => {},
			};
			const session = {
				sessionManager: sm,
				model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
				thinkingLevel: "off",
				isStreaming: false,
				isBashRunning: false,
				isCompacting: false,
				getContextUsage: () => undefined,
			} as unknown as AgentSession;

			const bridge = new TspInteractiveBridge({
				getUi: () => renderer,
				getSession: () => session,
				getFooterData: () => footerData,
				getActiveTabId: () => "tab-img",
				getTabBarModel: () => undefined,
				getEditor: () => editor,
				getStreamingMessage: () => undefined,
				getWorkingMessage: () => undefined,
				getPendingMessages: () => [],
				getToolOutputExpanded: () => false,
				getHideThinkingBlock: () => false,
				isWidgetDrawerOpen: () => false,
				closeWidgetDrawer: () => {},
				getTabWidgets: () => [],
				getHomeState: () => ({ active: false, mode: "launcher", version: "1.0.0", workdir: tmpDir }),
				onSelectTab: () => {},
				onHomeSelectAgent: () => {},
				onHomeAttachAgent: () => {},
				onHomeAction: () => {},
				onSendPrompt: () => {},
				onExitVimMode: () => {
					vimActive = false;
				},
			});

			renderer.start();
			bridge.attachIfActive();
			renderer.renderNow();

			// Assistant md node must carry session cwd so Tern resolves relative Markdown image paths too.
			const initialOps = peer.frames
				.filter((fr) => fr.verb === "f")
				.flatMap((fr) => (fr.body.ops as unknown[][]) ?? []);
			expect(JSON.stringify(initialOps)).toContain(`"cwd":${JSON.stringify(tmpDir)}`);

			const vimState = { active: true, topArmed: false, enterArmedAt: undefined as number | undefined };
			const ctrl = bridge.createVimController(
				() => vimState,
				() => {},
			)!;

			// Stepping up with `k` inside an image-only reply must step smoothly through mpi.vim.pin (not jump straight to top).
			const pinPcts: number[] = [];
			for (let step = 0; step < 8; step++) {
				ctrl.scrollLines(3);
				renderer.renderNow();
				const ops = ([...peer.frames].reverse().find((fr) => fr.verb === "f")?.body.ops as unknown[][]) ?? [];
				const pinAdd = ops.find((op) => op[0] === "add" && op[1] === "t.tab-img.vim.pin");
				const pinSet = ops.find((op) => op[0] === "set" && op[1] === "t.tab-img.vim.pin");
				const mark =
					(pinAdd?.[4] as { p?: { mark?: string } } | undefined)?.p?.mark ??
					(pinSet?.[2] as { mark?: string } | undefined)?.mark;
				expect(mark).toMatch(/^p\d+$/);
				pinPcts.push(Number.parseInt(mark!.slice(1), 10));
			}
			for (let i = 1; i < pinPcts.length; i++) {
				expect(pinPcts[i]!).toBeLessThan(pinPcts[i - 1]!);
				// Fine-grained stepping across the ~86-row image reply: never leap >10% per 3-line `k` press.
				expect(pinPcts[i - 1]! - pinPcts[i]!).toBeLessThanOrEqual(10);
			}
			expect(peer.violations).toEqual([]);
			renderer.stop();
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("steps smoothly with j/k across large .sf-work-shots galleries and trailing work-folds via negative-top mpi.vim.pin", () => {
		const pngBuf = Buffer.alloc(24);
		pngBuf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
		pngBuf.writeUInt32BE(13, 8);
		pngBuf.write("IHDR", 12, "ascii");
		pngBuf.writeUInt32BE(1320, 16);
		pngBuf.writeUInt32BE(960, 20);
		const pngB64 = pngBuf.toString("base64");
		const makeHost = (sm: SessionManager, tabId: string, rows = 36) => {
			const peer = new SimulatedTernPeer();
			peer.columns = 166;
			peer.rows = rows;
			const adapter = new TspTerminalAdapter(peer, {
				capabilities: normalizeTspCapabilities({
					r: "hello",
					v: 1,
					term: "tern",
					features: ["styles", "flow", "font", "aside", "scroll"],
					apc: peer.apcLimit,
					credits: 2,
					cols: 166,
					cell: { w: 16, h: 33 },
					dark: true,
				}),
			});
			const renderer = new TuiTspRenderer(adapter, false, undefined, {
				surfaceId: "mpi-main",
				screenSurfaceId: "mpi-home",
			});
			let vimActive = true;
			const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
			editor.setCardChrome(() => ({ title: "Prompt", contextText: "", vimMode: vimActive }));
			const footerData: ReadonlyFooterDataProvider = {
				getGitBranch: () => "main",
				getExtensionStatuses: () => new Map(),
				getAvailableProviderCount: () => 1,
				onBranchChange: () => () => {},
			};
			const session = {
				sessionManager: sm,
				model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
				thinkingLevel: "off",
				isStreaming: false,
				isBashRunning: false,
				isCompacting: false,
				getContextUsage: () => undefined,
			} as unknown as AgentSession;
			const bridge = new TspInteractiveBridge({
				getUi: () => renderer,
				getSession: () => session,
				getFooterData: () => footerData,
				getActiveTabId: () => tabId,
				getTabBarModel: () => undefined,
				getEditor: () => editor,
				getStreamingMessage: () => undefined,
				getWorkingMessage: () => undefined,
				getPendingMessages: () => [],
				getToolOutputExpanded: () => false,
				getHideThinkingBlock: () => false,
				isWidgetDrawerOpen: () => false,
				closeWidgetDrawer: () => {},
				getTabWidgets: () => [],
				getHomeState: () => ({ active: false, mode: "launcher", version: "1.0.0", workdir: "/tmp" }),
				onSelectTab: () => {},
				onHomeSelectAgent: () => {},
				onHomeAttachAgent: () => {},
				onHomeAction: () => {},
				onSendPrompt: () => {},
				onExitVimMode: () => {
					vimActive = false;
				},
			});
			renderer.start();
			bridge.attachIfActive();
			renderer.renderNow();
			const vimState = { active: true, topArmed: false, enterArmedAt: undefined as number | undefined };
			const ctrl = bridge.createVimController(
				() => vimState,
				() => {},
			)!;
			return {
				peer,
				renderer,
				ctrl,
				setVimActive: (next: boolean) => {
					vimActive = next;
				},
			};
		};

		const appendReadImages = (sm: SessionManager, count: number, startTs: number) => {
			for (let i = 0; i < count; i++) {
				const id = `shot_${startTs}_${i}`;
				sm.appendMessage({
					role: "assistant",
					content: [{ type: "toolCall", id, name: "read", arguments: { path: `shot-${i}.png` } }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: {
						input: 5,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 10,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: startTs + i * 20,
				});
				sm.appendMessage({
					role: "toolResult",
					toolCallId: id,
					toolName: "read",
					content: [
						{ type: "text", text: "Read image file [image/png]" },
						{ type: "image", data: pngB64, mimeType: "image/png" },
					],
					isError: false,
					timestamp: startTs + i * 20 + 10,
				});
			}
		};

		// 1. 21-image folded gallery between a short user prompt and a short assistant reply.
		const smMid = SessionManager.inMemory("/tmp");
		smMid.appendMessage({ role: "user", content: "最后实机截图给我展示前后效果", timestamp: 100 });
		appendReadImages(smMid, 21, 200);
		smMid.appendMessage({
			role: "assistant",
			content: [
				{
					type: "text",
					text: Array.from({ length: 30 }, (_, i) => `Summary line ${i + 1}: verified screenshot ${i + 1}.`).join(
						"\n\n",
					),
				},
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2000,
		});

		const mid = makeHost(smMid, "tab-shots");
		// Start at the oldest block (`u1`) and press `j` repeatedly: must step smoothly through the gap gallery.
		mid.ctrl.scrollToOldest();
		mid.renderer.renderNow();

		const downGapPx: number[] = [];
		for (let step = 0; step < 8; step++) {
			const beforeFrameCount = mid.peer.frames.length;
			mid.ctrl.scrollLines(-3);
			mid.renderer.renderNow();
			const deltaFrames = mid.peer.frames.slice(beforeFrameCount);
			const sheet = deltaFrames.find((fr) => fr.verb === "s" && fr.body.name === "mpi-vim-pin");
			expect(sheet).toBeDefined();
			const ops = deltaFrames.filter((fr) => fr.verb === "f").flatMap((fr) => (fr.body.ops as unknown[][]) ?? []);
			const reveal = ops.find((op) => op[0] === "reveal");
			expect(reveal?.[1]).toBe("t.tab-shots.vim.pin");
			// Never reveal a folded tool node (which would force Tern to expand the work-fold).
			expect(String(reveal?.[1])).not.toContain(".tool.");
			const css = String(sheet!.body.css);
			const m = /\[data-mark='g(\d+)'\]\{top:-(\d+)px\}/.exec(css);
			expect(m).not.toBeNull();
			expect(m![1]).toBe(m![2]);
			downGapPx.push(Number.parseInt(m![2]!, 10));
		}
		for (let i = 1; i < downGapPx.length; i++) {
			expect(downGapPx[i]!).toBeLessThan(downGapPx[i - 1]!);
			expect(downGapPx[i - 1]! - downGapPx[i]!).toBeLessThanOrEqual(80);
		}

		// Now step back UP with `k`: pixel offset above `a1` must increase monotonically.
		const upGapPx: number[] = [];
		for (let step = 0; step < 5; step++) {
			const beforeFrameCount = mid.peer.frames.length;
			mid.ctrl.scrollLines(3);
			mid.renderer.renderNow();
			const deltaFrames = mid.peer.frames.slice(beforeFrameCount);
			const sheet = deltaFrames.find((fr) => fr.verb === "s" && fr.body.name === "mpi-vim-pin");
			expect(sheet).toBeDefined();
			const m = /top:-(\d+)px/.exec(String(sheet!.body.css));
			expect(m).not.toBeNull();
			upGapPx.push(Number.parseInt(m![1]!, 10));
		}
		for (let i = 1; i < upGapPx.length; i++) {
			expect(upGapPx[i]!).toBeGreaterThan(upGapPx[i - 1]!);
			expect(upGapPx[i]! - upGapPx[i - 1]!).toBeLessThanOrEqual(80);
		}

		// Leaving Vim must remove mpi.vim.pin and clear the dynamic mpi-vim-pin stylesheet.
		const beforeExit = mid.peer.frames.length;
		mid.setVimActive(false);
		mid.renderer.renderNow();
		const exitFrames = mid.peer.frames.slice(beforeExit);
		const clearedSheet = exitFrames.find((fr) => fr.verb === "s" && fr.body.name === "mpi-vim-pin");
		expect(clearedSheet?.body.css).toBe("");
		const exitOps = exitFrames.filter((fr) => fr.verb === "f").flatMap((fr) => (fr.body.ops as unknown[][]) ?? []);
		expect(exitOps).toContainEqual(["del", "t.tab-shots.vim.pin"]);
		expect(mid.peer.violations).toEqual([]);
		mid.renderer.stop();

		// 2. Trailing 21-image folded gallery at the end of the session (no following assistant block).
		const smTail = SessionManager.inMemory("/tmp");
		smTail.appendMessage({ role: "user", content: "Inspect trailing gallery", timestamp: 100 });
		appendReadImages(smTail, 21, 200);
		const tail = makeHost(smTail, "tab-tail-shots", 28);
		const beforeTailK = tail.peer.frames.length;
		tail.ctrl.scrollLines(3);
		tail.renderer.renderNow();
		const tailFrames = tail.peer.frames.slice(beforeTailK);
		const tailOps = tailFrames.filter((fr) => fr.verb === "f").flatMap((fr) => (fr.body.ops as unknown[][]) ?? []);
		expect(tailOps.some((op) => op[0] === "add" && op[1] === "t.tab-tail-shots.vim.gap-anchor")).toBe(true);
		const tailReveal = tailOps.find((op) => op[0] === "reveal");
		expect(tailReveal?.[1]).toBe("t.tab-tail-shots.vim.pin");
		const tailSheet = tailFrames.find((fr) => fr.verb === "s" && fr.body.name === "mpi-vim-pin");
		expect(String(tailSheet?.body.css)).toMatch(/top:-\d+px/);
		expect(tail.peer.violations).toEqual([]);
		tail.renderer.stop();
	});

	it("renders B+ resizable split drawer with left reflow on wide viewports, drag persistence, reset, fold, narrow floating fallback, and phone full sheet", async () => {
		const peer = new SimulatedTernPeer();
		peer.columns = 145; // 145 * 8 = 1160px (>= 960px wide reflow)
		const caps = normalizeTspCapabilities({
			r: "hello",
			v: 1,
			cols: 145,
			cell: { w: 8, h: 16 },
			dark: true,
			hour12: false,
			kinds: [
				"col",
				"row",
				"card",
				"text",
				"md",
				"ansi",
				"rows",
				"scroll",
				"split",
				"button",
				"spacer",
				"badge",
				"overlay",
				"empty",
				"icon",
				"editor",
				"status",
				"meter",
			],
		});
		const adapter = new TspTerminalAdapter(peer, { capabilities: caps });
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});
		const sm = SessionManager.inMemory("/tmp/e2e-split-drawer");
		sm.appendMessage({ role: "user", content: "Inspect split drawer", timestamp: Date.now() });
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
			thinkingLevel: "high",
			isStreaming: false,
			isCompacting: false,
			getContextUsage: () => ({ tokens: 8000, contextWindow: 200_000 }),
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		} as unknown as AgentSession;
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());

		let drawerOpen = true;
		let drawerWidth: number | undefined;
		let lastBarWidth = 0;
		let bgClicks = 0;
		const barWidget: Component = {
			render: (w) => {
				lastBarWidth = w;
				return [`Bundle ${"█".repeat(Math.max(4, w - 12))} 62%`];
			},
			invalidate: () => {},
		};
		const tableWidget: Component = {
			render: () => ["┌──────────────┬────────┐", "│ Suite        │ Status │", "└──────────────┴────────┘"],
			invalidate: () => {},
		};

		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "t-split",
			getTabBarModel: () => ({
				activeId: "t-split",
				home: { id: "__home__", label: "Home" },
				tabs: [{ id: "t-split", title: "Main", status: "idle", unread: false, recentRank: -1 }],
			}),
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getTabWidgets: () => [
				{ id: "above.deploy", component: barWidget },
				{ id: "above.ci", component: tableWidget },
			],
			isWidgetDrawerOpen: () => drawerOpen,
			getWidgetDrawerWidth: () => drawerWidth,
			onResizeWidgetDrawer: (cols) => {
				drawerWidth = cols;
			},
			closeWidgetDrawer: () => {
				drawerOpen = false;
			},
			getHomeState: () => ({ active: false, mode: "launcher", version: "1.10.0", workdir: "/tmp/e2e-split-drawer" }),
			onSelectTab: () => {
				bgClicks += 1;
			},
			onSendPrompt: () => {
				bgClicks += 1;
			},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
		});

		bridge.attachIfActive();
		renderer.start();
		renderer.renderNow();

		// 1. Wide viewport emits `k: "split"` in layer + dynamic `mpi-drawer` stylesheet
		//    (works even when Tern virtualizes top-of-transcript `main` nodes into `.sf-cold-chunk`).
		const initialDoc = bridge.buildInlineDocument(
			{
				cols: 145,
				rows: 48,
				dark: true,
				reduceMotion: false,
				hour12: false,
				registerBlob: () => "blob:1",
				capabilities: caps,
			},
			[],
		);
		expect(initialDoc.stylesheets?.[0]?.name).toBe("mpi-drawer");
		expect(initialDoc.stylesheets?.[0]?.css).toContain("margin-right: 37%");
		expect(
			peer.frames.some(
				(fr) => fr.verb === "s" && fr.body.name === "mpi-drawer" && String(fr.body.css).includes("37%"),
			),
		).toBe(true);
		const splitNode = initialDoc.layer?.find((n) => n.id === TSP_WIDGET_DRAWER_SPLIT_ID);
		expect(splitNode?.k).toBe("split");
		expect(splitNode?.p?.mark).toBe("rows-1");
		const initialBarCols = lastBarWidth;
		expect(initialBarCols).toBeGreaterThanOrEqual(45);

		// 2. Dragging handle to 50% persists column width, updates `mpi-drawer` sheet to 50%,
		//    re-renders elastic bar wider, and surfaces the Reset button.
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "change", sf: "mpi-main", id: TSP_WIDGET_DRAWER_SPLIT_ID, value: [0.5, 0.5] })}\x1b\\`,
		);
		renderer.renderNow();
		expect(drawerWidth).toBe(73);
		const widenedDoc = bridge.buildInlineDocument(
			{
				cols: 145,
				rows: 48,
				dark: true,
				reduceMotion: false,
				hour12: false,
				registerBlob: () => "blob:1",
				capabilities: caps,
			},
			[],
		);
		expect(widenedDoc.stylesheets?.[0]?.css).toContain("margin-right: 50%");
		expect(
			peer.frames.some(
				(fr) => fr.verb === "s" && fr.body.name === "mpi-drawer" && String(fr.body.css).includes("50%"),
			),
		).toBe(true);
		expect(lastBarWidth).toBeGreaterThan(initialBarCols);
		expect(JSON.stringify(widenedDoc.layer)).toContain(`${TSP_WIDGET_DRAWER_ID}.reset`);

		// 3. Clicking Reset restores default width and hides Reset button.
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "action", sf: "mpi-main", id: `${TSP_WIDGET_DRAWER_ID}.reset`, act: "drawer-reset-width" })}\x1b\\`,
		);
		expect(drawerWidth).toBeUndefined();

		// 4. Fold All collapses every drawer section, and Expand restores them.
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "action", sf: "mpi-main", id: `${TSP_WIDGET_DRAWER_ID}.foldall`, act: "drawer-fold-all" })}\x1b\\`,
		);
		const foldedDoc = bridge.buildInlineDocument(
			{
				cols: 145,
				rows: 48,
				dark: true,
				reduceMotion: false,
				hour12: false,
				registerBlob: () => "blob:1",
				capabilities: caps,
			},
			[],
		);
		expect(JSON.stringify(foldedDoc.layer)).toContain('"collapsed":true');
		expect(JSON.stringify(foldedDoc.layer)).toContain('"drawer-expand-all"');

		// 5. Narrow viewport (< 960px, e.g. 100 cols * 8px = 800px) omits `mpi-drawer` stylesheet
		//    and marks the panel `floating` (A+ fallback).
		const narrowDoc = bridge.buildInlineDocument(
			{
				cols: 100,
				rows: 40,
				dark: true,
				reduceMotion: false,
				hour12: false,
				registerBlob: () => "blob:1",
				capabilities: { ...caps, cols: 100 },
			},
			[],
		);
		expect(narrowDoc.stylesheets).toBeUndefined();
		const narrowPanel = narrowDoc.layer
			?.find((n) => n.id === TSP_WIDGET_DRAWER_SPLIT_ID)
			?.c?.find((n) => n.id === TSP_WIDGET_DRAWER_ID);
		expect(String(narrowPanel?.p?.mark ?? "")).toContain("floating");

		// 6. Phone viewport (<= 600 CSS px, including 2x Retina 48 cols * 16x32 physical cell)
		//    promotes the widget drawer to a full-width modal overlay sheet, hides the tabbar,
		//    unfocuses the composer, blocks background clicks, folds/expands all, and closes cleanly.
		const phoneCaps = normalizeTspCapabilities({
			r: "hello",
			v: 1,
			cols: 48,
			cell: { w: 16, h: 32 },
			dark: true,
			hour12: false,
			kinds: [...caps.kinds],
		});
		const phoneDoc = bridge.buildInlineDocument(
			{
				cols: 48,
				rows: 42,
				dark: true,
				reduceMotion: false,
				hour12: false,
				registerBlob: () => "blob:1",
				capabilities: phoneCaps,
			},
			[],
		);
		expect(phoneDoc.stylesheets).toBeUndefined();
		expect(phoneDoc.focusId).toBeNull();
		expect(phoneDoc.layer?.find((n) => n.id === TSP_WIDGET_DRAWER_SPLIT_ID)).toBeUndefined();
		expect(phoneDoc.layer?.find((n) => n.id === "mpi.tabs.wrap")).toBeUndefined();
		const phoneSheet = phoneDoc.layer?.find((n) => n.id === TSP_WIDGET_DRAWER_ID);
		expect(phoneSheet?.k).toBe("overlay");
		expect(phoneSheet?.p?.size).toBe("full");
		expect(phoneSheet?.p?.modal).toBe(true);
		expect(phoneSheet?.p?.role).toBe("mpi.widget-drawer.sheet");
		expect(lastBarWidth).toBeGreaterThanOrEqual(40);

		// Footer Collapse/Expand works inside the full sheet.
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "action", sf: "mpi-main", id: `${TSP_WIDGET_DRAWER_ID}.foldall`, act: "drawer-fold-all" })}\x1b\\`,
		);
		const phoneFoldedDoc = bridge.buildInlineDocument(
			{
				cols: 48,
				rows: 42,
				dark: true,
				reduceMotion: false,
				hour12: false,
				registerBlob: () => "blob:1",
				capabilities: phoneCaps,
			},
			[],
		);
		expect(JSON.stringify(phoneFoldedDoc.layer)).toContain('"drawer-expand-all"');

		// Background tab/composer clicks are blocked while the modal phone sheet is open.
		editor.setText("queued prompt");
		bridge.handleTspEvent({ ev: "action", sf: "mpi-main", id: "mpi.tabs.tab.t-split", act: "select-tab:t-split" });
		bridge.handleTspEvent({ ev: "action", sf: "mpi-main", id: "mpi.composer.send", act: "send-prompt" });
		expect(bgClicks).toBe(0);

		// Footer Close button closes the drawer.
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({ ev: "action", sf: "mpi-main", id: `${TSP_WIDGET_DRAWER_ID}.foot.close`, act: "close-drawer" })}\x1b\\`,
		);
		expect(drawerOpen).toBe(false);

		// Re-open on phone (trigger real resize to 48 cols) and verify Escape closes the modal widget sheet
		// without leaking to the composer, and removes `mpi-drawer` on phone.
		peer.columns = 48;
		peer.onResize?.();
		drawerOpen = true;
		renderer.renderNow();
		peer.onInput?.("\x1b");
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(drawerOpen).toBe(false);

		// 7. Closing the drawer removes `mpi-drawer` via empty `css: ""` `s` verb.
		peer.columns = 145;
		peer.onResize?.();
		renderer.renderNow();
		expect(peer.frames.some((fr) => fr.verb === "s" && fr.body.name === "mpi-drawer" && fr.body.css === "")).toBe(
			true,
		);

		expect(peer.violations).toEqual([]);
		renderer.stop();
	});

	it("dispatches widget row clicks end-to-end from both Dock and right-side Drawer while blocking clicks behind modals", () => {
		const peer = new SimulatedTernPeer();
		const caps = normalizeTspCapabilities({
			r: "hello",
			v: 1,
			cols: 140,
			cell: { w: 8, h: 16 },
			dark: true,
			hour12: false,
			kinds: [
				"col",
				"row",
				"card",
				"text",
				"md",
				"ansi",
				"rows",
				"scroll",
				"split",
				"button",
				"spacer",
				"badge",
				"overlay",
				"empty",
				"icon",
				"editor",
				"status",
				"meter",
			],
		});
		const adapter = new TspTerminalAdapter(peer, { capabilities: caps });
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});
		const sm = SessionManager.inMemory("/tmp/e2e-widget-clicks");
		sm.appendMessage({ role: "user", content: "Click widgets", timestamp: Date.now() });
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
			thinkingLevel: "high",
			isStreaming: false,
			isCompacting: false,
			getContextUsage: () => ({ tokens: 4000, contextWindow: 200_000 }),
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		} as unknown as AgentSession;
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());

		let drawerOpen = false;
		const clickedIds: string[] = [];
		let pressedId: string | undefined;
		const clickableWidget: Component = {
			render: () => ["○ Jobs · 2 running · click to inspect", "├ ⠋ 4s npm test · #201", "└ ⠋ 1s cargo check · #202"],
			handleMouse: (ev) => {
				const id = ev.y === 1 ? "job-201" : ev.y === 2 ? "job-202" : undefined;
				if (ev.button === "left" && ev.type === "press") {
					if (!id) return undefined;
					pressedId = id;
					return { handled: true, render: false };
				}
				if (ev.button === "left" && ev.type === "click") {
					const target = pressedId ?? id;
					pressedId = undefined;
					if (!target) return undefined;
					clickedIds.push(target);
					return { handled: true };
				}
				return undefined;
			},
			invalidate: () => {},
		};

		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "t-wclick",
			getTabBarModel: () => ({
				activeId: "t-wclick",
				home: { id: "__home__", label: "Home" },
				tabs: [{ id: "t-wclick", title: "Main", status: "idle", unread: false, recentRank: -1 }],
			}),
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getTabWidgets: () => [{ id: "above.mpi-bash-background", component: clickableWidget }],
			isWidgetDrawerOpen: () => drawerOpen,
			closeWidgetDrawer: () => {
				drawerOpen = false;
			},
			getHomeState: () => ({
				active: false,
				mode: "launcher",
				version: "1.10.0",
				workdir: "/tmp/e2e-widget-clicks",
			}),
			onSelectTab: () => {},
			onSendPrompt: () => {},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
		});

		bridge.attachIfActive();
		renderer.start();
		renderer.renderNow();

		let vimActive = false;
		editor.setCardChrome(() => ({ title: "Prompt", contextText: "", vimMode: vimActive }));
		const context = {
			cols: 140,
			rows: 48,
			dark: true,
			reduceMotion: false,
			hour12: false,
			registerBlob: () => "blob:1",
			capabilities: caps,
		};
		const hasDockWidgets = () =>
			bridge.buildInlineDocument(context, []).dock?.some((node) => node.id === "mpi.dock.widgets");
		expect(hasDockWidgets()).toBe(true);
		vimActive = true;
		expect(hasDockWidgets()).toBe(false);
		vimActive = false;
		expect(hasDockWidgets()).toBe(true);

		// 1. Click second job row in Dock.
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({
				ev: "action",
				sf: "mpi-main",
				id: "mpi.w.above.mpi-bash-background.l.1",
				act: TSP_WIDGET_ROW_CLICK_ACTION,
			})}\x1b\\`,
		);
		expect(clickedIds).toEqual(["job-202"]);

		// 2. Open Drawer, re-render, and click first job row inside Drawer.
		drawerOpen = true;
		renderer.renderNow();
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({
				ev: "action",
				sf: "mpi-main",
				id: "mpi.drawer.w.above.mpi-bash-background.l.0",
				act: TSP_WIDGET_ROW_CLICK_ACTION,
			})}\x1b\\`,
		);
		expect(clickedIds).toEqual(["job-202", "job-201"]);

		// 3. While a capturing modal overlay is open over the Drawer, stray drawer row clicks are ignored.
		const modalHandle = renderer.showOverlay(
			{ render: () => ["Modal dialog"], invalidate: () => {} },
			{ nonCapturing: false },
		);
		renderer.renderNow();
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({
				ev: "action",
				sf: "mpi-main",
				id: "mpi.drawer.w.above.mpi-bash-background.l.1",
				act: TSP_WIDGET_ROW_CLICK_ACTION,
			})}\x1b\\`,
		);
		expect(clickedIds).toEqual(["job-202", "job-201"]);
		modalHandle.hide();
		renderer.renderNow();

		// 4. After closing the modal, Drawer row clicks work again.
		peer.onInput?.(
			`\x1b_tsp;e;${JSON.stringify({
				ev: "action",
				sf: "mpi-main",
				id: "mpi.drawer.w.above.mpi-bash-background.l.1",
				act: TSP_WIDGET_ROW_CLICK_ACTION,
			})}\x1b\\`,
		);
		expect(clickedIds).toEqual(["job-202", "job-201", "job-202"]);

		expect(peer.violations).toEqual([]);
		renderer.stop();
	});

	it("projects ExtensionSelector (confirm & select), ExtensionInput, ExtensionEditor, and QuitConfirm as native TSP dialogs", () => {
		const projector = new TspOverlayProjector();
		const caps = normalizeTspCapabilities({ r: "hello", v: 1, ver: "1.0.2", cols: 120, dark: true });
		const context = {
			cols: 120,
			rows: 40,
			dark: true,
			reduceMotion: false,
			hour12: false,
			capabilities: caps,
			registerBlob: () => "blob-0",
		};
		const dummyHandlers = { onCloseWidgetDrawer: () => {} };

		// 1. Confirm dialog (danger variant + Yes/No buttons + outside cancel)
		let confirmChoice: string | undefined;
		let confirmCancelled = false;
		const confirmComp = new ExtensionSelectorComponent(
			"Delete session\nMove session to trash?",
			["Yes", "No"],
			(opt) => {
				confirmChoice = opt;
			},
			() => {
				confirmCancelled = true;
			},
			{ keyShortcuts: { y: "Yes", n: "No" } },
		);
		const confirmLayer = projector.project({ activeSelectors: [confirmComp], trackedOverlays: [], context });
		expect(confirmLayer).toHaveLength(1);
		expect(confirmLayer[0]).toMatchObject({
			k: "overlay",
			p: { head: "Delete session", icon: "warn", modal: true, role: "mpi.dlg.confirm" },
		});
		expect(projector.getActiveFocusId()).toBeNull();
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: `${confirmLayer[0]!.id}.yes`, act: "dlg-activate:0" },
				undefined,
				dummyHandlers,
			),
		).toBe(true);
		expect(confirmChoice).toBe("Yes");
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: confirmLayer[0]!.id, act: "dlg-cancel" },
				undefined,
				dummyHandlers,
			),
		).toBe(true);
		expect(confirmCancelled).toBe(true);

		// 2. Select list dialog (move selection on first click, activate on second click / activate event)
		let selectedOption: string | undefined;
		const selectComp = new ExtensionSelectorComponent(
			"Summarize branch?",
			["No summary", "Summarize", "Custom prompt"],
			(opt) => {
				selectedOption = opt;
			},
			() => {},
			{ description: "Choose summary mode" },
		);
		const selectLayer = projector.project({ activeSelectors: [selectComp], trackedOverlays: [], context });
		const selectOverlay = selectLayer[0]!;
		expect(selectOverlay.p?.role).toBe("mpi.dlg.select");
		const listId = `${selectOverlay.id}.list`;
		expect(
			projector.handleEvent(
				{ ev: "select", sf: "mpi-main", id: listId, item: `${selectOverlay.id}.opt.1` },
				undefined,
				dummyHandlers,
			),
		).toBe(true);
		expect(selectedOption).toBeUndefined();
		expect(selectComp.getTspSnapshot().selectedIndex).toBe(1);
		// Clicking the already-selected row activates it.
		expect(
			projector.handleEvent(
				{ ev: "select", sf: "mpi-main", id: listId, item: `${selectOverlay.id}.opt.1` },
				undefined,
				dummyHandlers,
			),
		).toBe(true);
		expect(selectedOption).toBe("Summarize");

		// 3. Input dialog (focusId, native range edit + undo, submit button, and focus suppression behind native picker)
		let submittedInput: string | undefined;
		const inputComp = new ExtensionInputComponent(
			"Rename tab",
			"New title",
			(val) => {
				submittedInput = val;
			},
			() => {},
			{ initialValue: "Alpha" },
		);
		const inputLayer = projector.project({ activeSelectors: [inputComp], trackedOverlays: [], context });
		const inputFocus = projector.getActiveFocusId();
		expect(inputFocus).toBe(`${inputLayer[0]!.id}.field`);
		expect(
			projector.handleEvent(
				{ ev: "edit", sf: "mpi-main", id: inputFocus!, from: 5, to: 5, text: " Beta", cursor: 10, len: 5 },
				undefined,
				dummyHandlers,
			),
		).toBe(true);
		expect(inputComp.getTspSnapshot().value).toBe("Alpha Beta");
		expect(projector.handleEvent({ ev: "undo", sf: "mpi-main", id: inputFocus! }, undefined, dummyHandlers)).toBe(
			true,
		);
		expect(inputComp.getTspSnapshot().value).toBe("Alpha");
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: `${inputLayer[0]!.id}.submit`, act: "dlg-submit" },
				undefined,
				dummyHandlers,
			),
		).toBe(true);
		expect(submittedInput).toBe("Alpha");

		// When a native picker stacks above an input dialog, the hidden input must not steal focusId.
		const topPicker = createTspTabJumpPicker({
			activeId: HOME_TAB_ID,
			entries: [{ id: HOME_TAB_ID, title: "MixCode Home", status: "idle", unread: false }],
			onActivate: () => {},
			onClose: () => {},
		});
		projector.project({ activeSelectors: [inputComp], activeNativeOverlay: topPicker, trackedOverlays: [], context });
		expect(projector.getActiveFocusId()).toBeNull();

		// 4. Multi-line Editor dialog (focusId, native multi-line edit + undo + submit)
		let submittedEditor: string | undefined;
		const fakeUi = {
			terminal: { columns: 120, rows: 40 },
			requestRender: () => {},
		} as unknown as ConstructorParameters<typeof ExtensionEditorComponent>[0];
		const editorComp = new ExtensionEditorComponent(
			fakeUi,
			KeybindingsManager.create(),
			"Custom instructions",
			"Line 1",
			(val) => {
				submittedEditor = val;
			},
			() => {},
		);
		const editorLayer = projector.project({ activeSelectors: [editorComp], trackedOverlays: [], context });
		const editorFocus = projector.getActiveFocusId();
		expect(editorFocus).toBe(`${editorLayer[0]!.id}.field`);
		expect(
			projector.handleEvent(
				{ ev: "edit", sf: "mpi-main", id: editorFocus!, from: 6, to: 6, text: "\nLine 2", cursor: 13, len: 6 },
				undefined,
				dummyHandlers,
			),
		).toBe(true);
		expect(editorComp.getTspSnapshot().text).toBe("Line 1\nLine 2");
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: `${editorLayer[0]!.id}.submit`, act: "dlg-submit" },
				undefined,
				dummyHandlers,
			),
		).toBe(true);
		expect(submittedEditor).toBe("Line 1\nLine 2");

		// 5. QuitConfirmComponent projected natively from trackedOverlays (confirm + cancel)
		let quitConfirmed = false;
		let quitCancelled = false;
		const quitComp = new QuitConfirmComponent(
			() => {
				quitConfirmed = true;
			},
			() => {
				quitCancelled = true;
			},
		);
		const quitLayer = projector.project({
			trackedOverlays: [{ component: quitComp, hidden: false, options: { anchor: "center" } }],
			context,
		});
		expect(quitLayer).toHaveLength(1);
		expect(quitLayer[0]).toMatchObject({
			k: "overlay",
			p: { icon: "power", size: "sm", modal: true, role: "mpi.dlg.quit" },
		});
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: `${quitLayer[0]!.id}.confirm`, act: "quit-confirm" },
				undefined,
				dummyHandlers,
			),
		).toBe(true);
		expect(quitConfirmed).toBe(true);
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: quitLayer[0]!.id, act: "quit-cancel" },
				undefined,
				dummyHandlers,
			),
		).toBe(true);
		expect(quitCancelled).toBe(true);
	});

	it("drives native Workdir, Scoped Models, Fork, and Resume Trash TSP pickers end-to-end", async () => {
		// 1. Workdir Picker: sticky cwd header, enter subdir, parent restores highlight, hidden toggle, choose
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-tsp-workdir-"));
		const alphaDir = path.join(tmpRoot, "alpha");
		const hiddenDir = path.join(tmpRoot, ".secret");
		fs.mkdirSync(alphaDir);
		fs.mkdirSync(hiddenDir);
		try {
			let chosenDir: string | undefined;
			let closedWorkdir = false;
			const wd = createTspWorkdirPicker({
				startDir: tmpRoot,
				onChoose: (dir) => {
					chosenDir = dir;
				},
				onClose: () => {
					closedWorkdir = true;
				},
			});
			const initial = wd.buildNode();
			expect(initial.id).toBe("mpi.picker.workdir");
			expect((initial.p?.order as Array<unknown>)?.[0]).toMatchObject({ group: "cwd", count: 1 });
			const initItems = initial.p?.items as Array<Record<string, unknown>>;
			expect(initItems.map((i) => i.label)).toEqual([".  (Use current directory)", "alpha/"]);

			// Toggle hidden reveals `.secret/`.
			wd.handleEvent({ ev: "action", sf: "mpi-main", id: "mpi.picker.workdir", act: "toggle-hidden" });
			const hiddenItems = wd.buildNode().p?.items as Array<Record<string, unknown>>;
			expect(hiddenItems.some((i) => i.label === ".secret/")).toBe(true);

			// Select `alpha/` and open into it, then navigate back to parent.
			wd.handleEvent({ ev: "select", sf: "mpi-main", id: "mpi.picker.workdir", item: `dir:${alphaDir}` });
			wd.handleEvent({ ev: "action", sf: "mpi-main", id: "mpi.picker.workdir", act: "enter-dir" });
			expect(wd.buildNode().p?.selected).toBe(`current:${alphaDir}`);
			wd.handleEvent({ ev: "action", sf: "mpi-main", id: "mpi.picker.workdir", act: "parent" });
			expect(wd.buildNode().p?.selected).toBe(`dir:${alphaDir}`);

			// Confirm chooses `alphaDir`.
			wd.handleEvent({ ev: "action", sf: "mpi-main", id: "mpi.picker.workdir", act: "select" });
			expect(chosenDir).toBe(alphaDir);
			expect(closedWorkdir).toBe(true);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}

		// 2. Scoped Models Picker: toggle, reorder, save, provider scopes, Ctrl+C clears query first
		const models = [
			{
				id: "claude-sonnet",
				name: "Claude Sonnet",
				provider: "anthropic",
				api: "anthropic-messages",
				baseUrl: "https://example.invalid",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 16_000,
			},
			{
				id: "gpt-5",
				name: "GPT 5",
				provider: "openai",
				api: "openai-responses",
				baseUrl: "https://example.invalid",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 400_000,
				maxTokens: 64_000,
			},
			{
				id: "gemini-pro",
				name: "Gemini Pro",
				provider: "google",
				api: "google-generative-ai",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 32_000,
			},
		] as unknown as Parameters<typeof createTspScopedModelsPicker>[0]["allModels"];
		const changes: Array<string[] | null> = [];
		let persisted: string[] | null | undefined;
		let closedScoped = false;
		const scoped = createTspScopedModelsPicker({
			allModels: models,
			enabledModelIds: ["anthropic/claude-sonnet", "openai/gpt-5"],
			onChange: (ids) => changes.push(ids),
			onPersist: (ids) => {
				persisted = ids;
			},
			onClose: () => {
				closedScoped = true;
			},
		});
		const scopedInit = scoped.buildNode();
		expect(scopedInit.id).toBe("mpi.picker.scoped-models");
		expect(scopedInit.p?.current).toEqual(["anthropic/claude-sonnet", "openai/gpt-5"]);
		// Reorder #1 down -> swaps anthropic and openai
		scoped.handleEvent({ ev: "action", sf: "mpi-main", id: "mpi.picker.scoped-models", act: "move-down" });
		expect(changes.at(-1)).toEqual(["openai/gpt-5", "anthropic/claude-sonnet"]);
		// Toggle disabled model `google/gemini-pro` -> enables all -> normalizes to null
		scoped.handleEvent({ ev: "activate", sf: "mpi-main", id: "mpi.picker.scoped-models", item: "google/gemini-pro" });
		expect(changes.at(-1)).toBeNull();
		// Save persists
		scoped.handleEvent({ ev: "action", sf: "mpi-main", id: "mpi.picker.scoped-models", act: "save" });
		expect(persisted).toBeNull();
		// Ctrl+C clears query first without closing; second Ctrl+C closes
		scoped.handleEvent({ ev: "change", sf: "mpi-main", id: "mpi.picker.scoped-models", value: "gpt" });
		scoped.handleKey("\x03");
		expect(closedScoped).toBe(false);
		expect(scoped.buildNode().p?.query).toBe("");
		scoped.handleKey("\x03");
		expect(closedScoped).toBe(true);

		// 3. Fork Picker: defaults to newest message, previews full multi-line text, activates entryId
		let forkedId: string | undefined;
		const fork = createTspForkPicker({
			messages: [
				{ id: "m-1", text: "First prompt" },
				{ id: "m-2", text: "Second prompt\nwith details" },
			],
			initialSelectedId: "m-2",
			onSelect: (id) => {
				forkedId = id;
			},
			onClose: () => {},
		});
		const forkNode = fork.buildNode();
		expect(forkNode.id).toBe("mpi.picker.fork");
		expect(forkNode.p?.selected).toBe("m-2");
		expect(JSON.stringify(forkNode.c)).toContain("Second prompt\\nwith details");
		fork.handleEvent({ ev: "activate", sf: "mpi-main", id: "mpi.picker.fork", item: "m-1" });
		expect(forkedId).toBe("m-1");

		// 4. Resume Trash reuse of createTspSessionPicker
		let restoredTrash: string | undefined;
		const trash = createTspSessionPicker({
			nodeId: "mpi.picker.trash",
			title: "Restore Deleted Session",
			icon: "trash",
			emptyText: "Trash is empty",
			primaryActionLabel: "Restore",
			subtitleNoun: "in trash",
			sessions: [
				{
					id: "trash-001",
					path: "/tmp/trash/a.jsonl",
					cwd: "/tmp/ws",
					name: "Old session",
					created: new Date(),
					modified: new Date(),
					messageCount: 4,
					firstMessage: "Hello trash",
					allMessagesText: "",
				},
			],
			onSelect: (p) => {
				restoredTrash = p;
			},
			onClose: () => {},
		});
		const trashNode = trash.buildNode();
		expect(trashNode.id).toBe("mpi.picker.trash");
		expect(trashNode.p).toMatchObject({
			title: "Restore Deleted Session",
			icon: "trash",
			subtitle: "1 in trash",
			empty: "Trash is empty",
		});
		trash.handleEvent({ ev: "action", sf: "mpi-main", id: "mpi.picker.trash", act: "select" });
		expect(restoredTrash).toBe("/tmp/trash/a.jsonl");
	});

	it("projects all remaining Group A/B/C/D dialogs, pickers, and built-in extensions natively without rows fallback", async () => {
		const projector = new TspOverlayProjector();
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
		const ctx = {
			cols: 120,
			rows: 36,
			dark: true,
			reduceMotion: false,
			hour12: false,
			capabilities,
			registerBlob: () => "blob-0",
		};
		const stubTui = {
			requestRender: () => {},
			terminal: { columns: 120, rows: 36 },
		} as unknown as ConstructorParameters<typeof BorderedLoader>[0];
		const fakeTheme = {
			fg: (_c: string, s: string) => s,
			bg: (_c: string, s: string) => s,
			bold: (s: string) => s,
		} as unknown as ConstructorParameters<typeof BorderedLoader>[1];

		const projectSelector = (comp: Component) =>
			projector.project({
				activeSelectors: [comp],
				trackedOverlays: [],
				context: ctx,
			});
		const projectTracked = (comp: Component, nonCapturing = false) =>
			projector.project({
				activeSelectors: [],
				trackedOverlays: [{ component: comp, hidden: false, options: nonCapturing ? { nonCapturing: true } : {} }],
				context: ctx,
			});
		const collectKinds = (nodes: readonly TspNode[]): string[] => {
			const out: string[] = [];
			for (const n of nodes) {
				out.push(n.k);
				if (n.c) out.push(...collectKinds(n.c));
			}
			return out;
		};

		// --- Group A: Settings submenus + BorderedLoader ---
		let warningVal = true;
		let warningCancelled = false;
		const toggleSub = new ToggleSettingsSubmenu(
			[{ key: "anthropicExtraUsage", label: "Anthropic extra usage", description: "Warn on extra usage" }],
			{ anthropicExtraUsage: true },
			{ anthropicExtraUsage: true },
			(_k, v) => {
				warningVal = v;
			},
			() => {
				warningCancelled = true;
			},
			{ title: "Warnings", description: "Enable or disable warnings" },
		);
		const toggleLayer = projectSelector(toggleSub);
		expect(toggleLayer[0]?.k).toBe("overlay");
		expect(toggleLayer[0]?.p?.head).toBe("Warnings");
		expect(collectKinds(toggleLayer)).toContain("switch");
		expect(collectKinds(toggleLayer)).not.toContain("rows");
		expect(
			projector.handleEvent(
				{ ev: "change", sf: "mpi-main", id: "mpi.selector.overlay.dlg.0.sw.anthropicExtraUsage", value: false },
				undefined,
				{ onCloseWidgetDrawer: () => {} },
			),
		).toBe(true);
		expect(warningVal).toBe(false);
		expect(
			projector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: "mpi.selector.overlay.dlg.0.back", act: "sub-cancel" },
				undefined,
				{ onCloseWidgetDrawer: () => {} },
			),
		).toBe(true);
		expect(warningCancelled).toBe(true);

		let steppedResult: Record<string, string> | undefined;
		const stepped = new SteppedSubmenu(
			[
				{
					key: "model",
					title: "Per-Model Thinking Level",
					description: "Select a model",
					searchable: true,
					options: () => [
						{ value: "anthropic/claude-sonnet-4", label: "claude-sonnet-4 [anthropic]", description: "high" },
						{ value: "openai/gpt-5", label: "gpt-5 [openai]" },
					],
				},
				{
					key: "level",
					title: (c) => `Thinking Level for ${c.model}`,
					description: "Pick level",
					options: () => [
						{ value: "high", label: "✓ high", description: "Deep reasoning" },
						{ value: "off", label: "  off", description: "No reasoning" },
					],
				},
			],
			(res) => {
				steppedResult = res;
			},
			() => {},
		);
		const step1 = projectSelector(stepped);
		expect(step1[0]?.p?.head).toBe("Per-Model Thinking Level");
		expect(projector.getActiveFocusId()).toBe("mpi.selector.overlay.dlg.0.search");
		expect(collectKinds(step1)).not.toContain("rows");
		// Filter to gpt-5 and activate -> advances to step 2
		projector.handleEvent(
			{ ev: "edit", sf: "mpi-main", id: "mpi.selector.overlay.dlg.0.search", from: 0, to: 0, text: "gpt" },
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		projector.handleEvent(
			{
				ev: "activate",
				sf: "mpi-main",
				id: "mpi.selector.overlay.dlg.0.list",
				item: "mpi.selector.overlay.dlg.0.opt.0",
			},
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		const step2 = projectSelector(stepped);
		expect(String(step2[0]?.p?.head)).toContain("openai/gpt-5");
		projector.handleEvent(
			{
				ev: "activate",
				sf: "mpi-main",
				id: "mpi.selector.overlay.dlg.0.list",
				item: "mpi.selector.overlay.dlg.0.opt.0",
			},
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		expect(steppedResult).toEqual({ model: "openai/gpt-5", level: "high" });

		let chosenTheme: string | undefined;
		const themeSub = new ThemeSubmenu(
			"light/dark",
			"dark",
			["system", "dark", "light"],
			{ onThemePreview: () => {} } as unknown as ConstructorParameters<typeof ThemeSubmenu>[3],
			(val) => {
				chosenTheme = val;
			},
		);
		const themeAuto = projectSelector(themeSub);
		expect(themeAuto[0]?.p?.head).toBe("Automatic Theme");
		expect(collectKinds(themeAuto)).toContain("list");
		// Open Light Theme nested SelectSubmenu
		projector.handleEvent(
			{
				ev: "activate",
				sf: "mpi-main",
				id: "mpi.selector.overlay.dlg.0.list",
				item: "mpi.selector.overlay.dlg.0.opt.0",
			},
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		const themeNested = projectSelector(themeSub);
		expect(themeNested[0]?.p?.head).toBe("Light Theme");
		// Pick `system` then apply automatic theme
		projector.handleEvent(
			{
				ev: "activate",
				sf: "mpi-main",
				id: "mpi.selector.overlay.dlg.0.list",
				item: "mpi.selector.overlay.dlg.0.opt.0",
			},
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		projectSelector(themeSub);
		projector.handleEvent(
			{
				ev: "activate",
				sf: "mpi-main",
				id: "mpi.selector.overlay.dlg.0.list",
				item: "mpi.selector.overlay.dlg.0.opt.2",
			},
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		expect(chosenTheme).toBe("system/dark");

		const loader = new BorderedLoader(stubTui, fakeTheme, "Uploading to Radius…");
		let loaderAborted = false;
		loader.onAbort = () => {
			loaderAborted = true;
		};
		const loaderLayer = projectSelector(loader);
		expect(loaderLayer[0]?.p?.size).toBe("sm");
		expect(collectKinds(loaderLayer)).toEqual(expect.arrayContaining(["spinner", "progress"]));
		expect(collectKinds(loaderLayer)).not.toContain("rows");
		projector.handleEvent(
			{ ev: "action", sf: "mpi-main", id: "mpi.selector.overlay.dlg.0.cancel", act: "loader-cancel" },
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		expect(loaderAborted).toBe(true);
		expect(loader.signal.aborted).toBe(true);
		loader.dispose();
		const reloadLoader = new BorderedLoader(
			stubTui,
			fakeTheme,
			"Reloading keybindings, extensions, skills, prompts, themes, and context files...",
			{ cancellable: false },
		);
		const reloadLayer = projectSelector(reloadLoader);
		expect(reloadLayer[0]?.p?.role).toBe("mpi.dlg.loader");
		expect(reloadLayer[0]?.p?.actions).toBeUndefined();
		expect(collectKinds(reloadLayer)).toEqual(expect.arrayContaining(["spinner", "progress"]));
		expect(collectKinds(reloadLayer)).not.toContain("rows");
		expect(collectKinds(reloadLayer)).not.toContain("button");
		reloadLoader.dispose();

		// --- Group B: Vim preview, ConsoleNotice, TypedWordConfirm, TabLayout dialogs & picker ---
		const vimPreview = new UserMessagePreviewPanel(["1. Inspect config", "2. Fix TSP overlay"], 1);
		const vimLayer = projectTracked(vimPreview, true);
		expect(vimLayer[0]?.p?.role).toBe("mpi.dlg.vim-preview");
		expect(vimLayer[0]?.p?.modal).toBe(false);
		expect(collectKinds(vimLayer)).toContain("list");
		expect(collectKinds(vimLayer)).not.toContain("rows");

		let noticeCopied = false;
		let noticeDismissed = false;
		const notice = new ConsoleNotice("[warn] sqlite busy", {
			onCopy: () => {
				noticeCopied = true;
			},
			onDismiss: () => {
				noticeDismissed = true;
			},
		});
		notice.append("[warn] retry succeeded");
		const noticeLayer = projectTracked(notice, true);
		expect(noticeLayer[0]?.p?.role).toBe("mpi.dlg.console-notice");
		expect(noticeLayer[0]?.p?.modal).toBe(false);
		expect(collectKinds(noticeLayer)).not.toContain("rows");
		projector.handleEvent(
			{ ev: "action", sf: "mpi-main", id: `${noticeLayer[0]!.id}.copy`, act: "notice-copy" },
			undefined,
			{
				onCloseWidgetDrawer: () => {},
			},
		);
		projector.handleEvent(
			{ ev: "action", sf: "mpi-main", id: `${noticeLayer[0]!.id}.dismiss`, act: "notice-dismiss" },
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		expect(noticeCopied).toBe(true);
		expect(noticeDismissed).toBe(true);

		let typedConfirmed = false;
		const typedConfirm = new TypedWordConfirmComponent({
			title: "Delete All Sessions",
			word: "delete",
			body: ["This permanently removes all 5 sessions."],
			onConfirm: () => {
				typedConfirmed = true;
			},
			onCancel: () => {},
		});
		const typedLayer = projectTracked(typedConfirm);
		expect(typedLayer[0]?.p?.head).toBe("Delete All Sessions");
		const typedFieldId = projector.getActiveFocusId()!;
		expect(typedFieldId).toContain(".word");
		// Multi-char paste burst must be rejected
		projector.handleEvent(
			{ ev: "edit", sf: "mpi-main", id: typedFieldId, from: 0, to: 0, text: "delete" },
			undefined,
			{
				onCloseWidgetDrawer: () => {},
			},
		);
		expect(typedConfirmed).toBe(false);
		// Single-letter typing along exact prefix confirms on final character
		for (let i = 0; i < "delete".length; i++) {
			projector.handleEvent(
				{ ev: "edit", sf: "mpi-main", id: typedFieldId, from: i, to: i, text: "delete"[i]! },
				undefined,
				{ onCloseWidgetDrawer: () => {} },
			);
		}
		expect(typedConfirmed).toBe(true);

		let savedLayoutName: string | undefined;
		const namePrompt = new TabLayoutNamePromptComponent({
			onSubmit: (name) => {
				savedLayoutName = name;
			},
			onCancel: () => {},
		});
		const nameLayer = projectTracked(namePrompt);
		const nameFieldId = projector.getActiveFocusId()!;
		expect(nameLayer[0]?.p?.head).toBe("Save Tabs Layout");
		projector.handleEvent(
			{ ev: "edit", sf: "mpi-main", id: nameFieldId, from: 0, to: 0, text: "sprint" },
			undefined,
			{
				onCloseWidgetDrawer: () => {},
			},
		);
		projector.handleEvent(
			{ ev: "action", sf: "mpi-main", id: `${nameLayer[0]!.id}.save`, act: "layout-name-submit" },
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		expect(savedLayoutName).toBe("sprint.tabs.json");

		let closeChoice: string | undefined;
		const saveClose = new SaveLayoutBeforeCloseComponent({
			tabCount: 4,
			onChoose: (c) => {
				closeChoice = c;
			},
		});
		const saveCloseLayer = projectTracked(saveClose);
		expect(saveCloseLayer[0]?.p?.head).toBe("Save Tabs Layout?");
		projector.handleEvent(
			{ ev: "action", sf: "mpi-main", id: `${saveCloseLayer[0]!.id}.skip`, act: "save-close:skip" },
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		expect(closeChoice).toBe("skip");

		let loadedLayoutPath: string | undefined;
		let pickerCancelled = false;
		const layoutPicker = createTspTabLayoutPicker({
			startDir: "/tmp/ws/.pi",
			readListing: (dir) => {
				if (dir === "/tmp/ws/.pi") {
					return {
						layouts: [
							{
								name: "dev.tabs.json",
								path: "/tmp/ws/.pi/dev.tabs.json",
								tabCount: 3,
								savedAt: "2026-12-24T10:00:00Z",
							},
						],
						dirs: ["archive"],
					};
				}
				return { layouts: [], dirs: [] };
			},
			onChoose: (p) => {
				loadedLayoutPath = p;
			},
			onClose: () => {},
			onCancel: () => {
				pickerCancelled = true;
			},
		});
		const layoutNode = layoutPicker.buildNode();
		expect(layoutNode.id).toBe("mpi.picker.tab-layout");
		expect(layoutNode.p?.order).toBeDefined();
		layoutPicker.handleEvent({
			ev: "activate",
			sf: "mpi-main",
			id: "mpi.picker.tab-layout",
			item: "layout:/tmp/ws/.pi/dev.tabs.json",
		});
		expect(loadedLayoutPath).toBe("/tmp/ws/.pi/dev.tabs.json");
		expect(pickerCancelled).toBe(false);

		// --- Group C: ContextLimit, OAuthSelector, LoginDialog, TrustSelector ---
		let chosenLimit: number | "reset" | undefined;
		const ctxLimit = new ContextLimitSelectorComponent(
			200_000,
			(v) => {
				chosenLimit = v;
			},
			() => {},
		);
		const ctxLayer1 = projectSelector(ctxLimit);
		expect(ctxLayer1[0]?.p?.head).toBe("Set Context Limit");
		// Switch to Custom mode (index of "custom")
		const customIdx = ctxLimit.getTspSnapshot().items.findIndex((it) => it.value === "custom");
		projector.handleEvent(
			{
				ev: "activate",
				sf: "mpi-main",
				id: "mpi.selector.overlay.dlg.0.list",
				item: `mpi.selector.overlay.dlg.0.opt.${customIdx}`,
			},
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		projectSelector(ctxLimit);
		const customFieldId = projector.getActiveFocusId()!;
		expect(customFieldId).toBe("mpi.selector.overlay.dlg.0.custom");
		projector.handleEvent({ ev: "edit", sf: "mpi-main", id: customFieldId, from: 0, to: 0, text: "64k" }, undefined, {
			onCloseWidgetDrawer: () => {},
		});
		projector.handleEvent(
			{ ev: "action", sf: "mpi-main", id: "mpi.selector.overlay.dlg.0.apply", act: "ctx-submit" },
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		expect(chosenLimit).toBe(64_000);

		let chosenAuthProvider: string | undefined;
		const oauth = new OAuthSelectorComponent(
			"login",
			[
				{ id: "anthropic", name: "Anthropic", authType: "oauth", status: { kind: "configured", type: "oauth" } },
				{ id: "openai", name: "OpenAI", authType: "api_key" },
			],
			(id) => {
				chosenAuthProvider = id;
			},
			() => {},
		);
		const oauthLayer = projectSelector(oauth);
		expect(oauthLayer[0]?.p?.head).toBe("Configure Provider");
		expect(projector.getActiveFocusId()).toBe("mpi.selector.overlay.dlg.0.search");
		projector.handleEvent(
			{ ev: "edit", sf: "mpi-main", id: "mpi.selector.overlay.dlg.0.search", from: 0, to: 0, text: "open" },
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		projector.handleEvent(
			{ ev: "action", sf: "mpi-main", id: "mpi.selector.overlay.dlg.0.confirm", act: "oauth-confirm" },
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		expect(chosenAuthProvider).toBe("openai");

		const loginDlg = new LoginDialogComponent(stubTui, "github-copilot", () => {}, "GitHub Copilot");
		loginDlg.showDeviceCode({
			verificationUri: "https://github.com/login/device",
			userCode: "ABCD-1234",
			openBrowserOnConfirm: false,
			copyCodeOnConfirm: false,
		});
		const codePromise = loginDlg.showManualInput("Paste callback code:");
		const loginLayer = projectSelector(loginDlg);
		expect(loginLayer[0]?.p?.head).toBe("Login to GitHub Copilot");
		expect(projector.getActiveFocusId()).toBe("mpi.selector.overlay.dlg.0.field");
		projector.handleEvent(
			{ ev: "edit", sf: "mpi-main", id: "mpi.selector.overlay.dlg.0.field", from: 0, to: 0, text: "tok-99" },
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		projector.handleEvent(
			{ ev: "action", sf: "mpi-main", id: "mpi.selector.overlay.dlg.0.submit", act: "login-submit" },
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		await expect(codePromise).resolves.toBe("tok-99");

		let trustSelection: boolean | undefined;
		const trust = new TrustSelectorComponent({
			cwd: "/tmp/demo-project",
			savedDecision: null,
			projectTrusted: false,
			onSelect: (sel) => {
				trustSelection = sel.trusted;
			},
			onCancel: () => {},
		});
		const trustLayer = projectSelector(trust);
		expect(trustLayer[0]?.p?.head).toBe("Project Trust");
		expect(collectKinds(trustLayer)).toEqual(expect.arrayContaining(["kv", "list"]));
		projector.handleEvent(
			{
				ev: "activate",
				sf: "mpi-main",
				id: "mpi.selector.overlay.dlg.0.list",
				item: "mpi.selector.overlay.dlg.0.opt.0",
			},
			undefined,
			{ onCloseWidgetDrawer: () => {} },
		);
		expect(typeof trustSelection).toBe("boolean");

		// --- Group D: Built-in extensions /mcp and /llama via TspRenderable ---
		const mcp = new McpManagerView(stubTui, fakeTheme, KeybindingsManager.create());
		const mcpPick = mcp.menu(() => ({
			title: "MCP servers",
			details: "2 configured",
			items: [
				{ value: "devtools", label: "devtools", description: "connected · 12 tools" },
				{ value: "github", label: "github", description: "sign in required" },
			],
			confirmLabel: "manage",
			cancelLabel: "close",
		}));
		const mcpLayer = projectSelector(mcp);
		// Root overlay returned directly by TspRenderable (no double overlay wrapper!)
		expect(mcpLayer.length).toBe(1);
		expect(mcpLayer[0]?.id).toBe("mpi.mcp.ov");
		expect(collectKinds(mcpLayer)).toContain("list");
		expect(collectKinds(mcpLayer)).not.toContain("rows");
		projector.handleEvent({ ev: "activate", sf: "mpi-main", id: "mpi.mcp.list", item: "mpi.mcp.item.1" }, undefined, {
			onCloseWidgetDrawer: () => {},
		});
		await expect(mcpPick).resolves.toBe("github");

		const llama = new LlamaView(stubTui, fakeTheme, KeybindingsManager.create());
		const llamaProg = llama.progress({
			title: "Downloading model",
			model: "Qwen/Qwen3-8B-GGUF",
			message: "Downloading weights…",
			ratio: 0.62,
			detail: "3.1 GB / 5.0 GB",
		});
		const llamaLayer = projectSelector(llama);
		expect(llamaLayer[0]?.id).toBe("mpi.llama.ov");
		expect(collectKinds(llamaLayer)).toContain("progress");
		expect(collectKinds(llamaLayer)).not.toContain("rows");
		projector.handleEvent({ ev: "action", sf: "mpi-main", id: "mpi.llama.ov.stop", act: "llama-stop" }, undefined, {
			onCloseWidgetDrawer: () => {},
		});
		await expect(llamaProg).resolves.toBeUndefined();
	});

	it("expands composer into fullscreen TSP draft editor where Enter inserts newlines and Send submits", async () => {
		const peer = new SimulatedTernPeer();
		peer.columns = 48;
		peer.rows = 30;
		const adapter = new TspTerminalAdapter(peer, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				features: ["styles", "flow", "font", "aside", "scroll"],
				apc: peer.apcLimit,
				credits: 2,
				cols: 48,
				dark: true,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});
		const sm = SessionManager.inMemory("/tmp/e2e-draft-sheet");
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
			thinkingLevel: "medium",
			isStreaming: false,
			isCompacting: false,
			getContextUsage: () => ({ tokens: 12_000, contextWindow: 200_000 }),
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		} as unknown as AgentSession;
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "master",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
		const submitted: string[] = [];
		let externalOpened = 0;
		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "t1",
			getTabBarModel: () => undefined,
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getTabWidgets: () => [],
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getHomeState: () => ({ active: false, mode: "launcher", version: "1.10.0", workdir: "/tmp/e2e-draft-sheet" }),
			onSelectTab: () => {},
			onSendPrompt: (text) => {
				submitted.push(text);
				editor.setText("");
			},
			onOpenExternalEditor: () => {
				externalOpened += 1;
			},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
		});
		bridge.attachIfActive();
		renderer.setFocus(editor);
		renderer.start();
		renderer.renderNow();

		const findById = (nodes: readonly TspNode[] | undefined, id: string): TspNode | undefined => {
			if (!nodes) return undefined;
			for (const node of nodes) {
				if (node.id === id) return node;
				const child = findById(node.c, id);
				if (child) return child;
			}
			return undefined;
		};

		const renderDoc = () =>
			bridge.buildInlineDocument(
				{
					cols: 48,
					rows: 30,
					dark: true,
					reduceMotion: false,
					hour12: false,
					capabilities: adapter.capabilities,
					registerBlob: () => "b0",
				},
				[],
			);

		// Composer exposes both the expand button and the mobile arrow-up send icon.
		const initialDoc = renderDoc();
		const expandBtn = findById(initialDoc.dock, TSP_EXPAND_BTN_ID);
		expect(expandBtn?.k).toBe("button");
		expect(expandBtn?.p?.actions).toEqual({ click: "open-draft-editor" });
		const sendBtn = findById(initialDoc.dock, TSP_SEND_BTN_ID);
		expect(sendBtn?.c?.some((child) => child.id === `${TSP_SEND_BTN_ID}.ic` && child.p?.name === "arrow-up")).toBe(
			true,
		);
		expect(initialDoc.focusId).toBe(TSP_EDITOR_NODE_ID);
		expect(findById(initialDoc.dock, TSP_EDITOR_NODE_ID)?.p?.disabled).toBeUndefined();

		// Click expand button -> fullscreen Draft Sheet opens and claims focus.
		bridge.handleTspEvent({
			ev: "action",
			sf: "mpi-main",
			id: TSP_EXPAND_BTN_ID,
			act: "open-draft-editor",
		});
		const openDoc = renderDoc();
		expect(bridge.hasActiveNativeOverlay).toBe(true);
		expect(openDoc.focusId).toBe(TSP_DRAFT_EDITOR_ID);
		expect(findById(openDoc.dock, TSP_EDITOR_NODE_ID)?.p?.disabled).toBe(true);
		const sheet = findById(openDoc.layer, TSP_DRAFT_SHEET_ID);
		expect(sheet?.k).toBe("overlay");
		expect(sheet?.p?.size).toBe("full");
		expect(sheet?.p?.modal).toBe(true);

		// Typing + Enter inside the fullscreen draft editor inserts a literal newline (never submits).
		peer.onInput?.("First line");
		peer.onInput?.("\r");
		peer.onInput?.("Second line");
		expect(submitted).toEqual([]);
		expect(editor.getText()).toBe("First line\nSecond line");

		const multilineDoc = renderDoc();
		const draftField = findById(multilineDoc.layer, TSP_DRAFT_EDITOR_ID);
		expect(draftField?.p?.text).toBe("First line\nSecond line");
		expect(findById(multilineDoc.layer, TSP_DRAFT_SHEET_ID)?.p?.meta).toBe("2 lines");

		// Native TSP `edit` and `undo` events work against the expanded editor.
		bridge.handleTspEvent({
			ev: "edit",
			sf: "mpi-main",
			id: TSP_DRAFT_EDITOR_ID,
			from: 22,
			to: 22,
			text: "\nThird line",
			cursor: 33,
			len: 22,
		});
		expect(editor.getText()).toBe("First line\nSecond line\nThird line");
		bridge.handleTspEvent({ ev: "undo", sf: "mpi-main", id: TSP_DRAFT_EDITOR_ID });
		expect(editor.getText()).toBe("First line\nSecond line");

		// Escape closes the draft sheet while keeping the multi-line draft in the main composer.
		peer.onInput?.("\x1b");
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(bridge.hasActiveNativeOverlay).toBe(false);
		expect(editor.getText()).toBe("First line\nSecond line");
		const closedDoc = renderDoc();
		expect(closedDoc.focusId).toBe(TSP_EDITOR_NODE_ID);
		expect(findById(closedDoc.dock, TSP_EDITOR_NODE_ID)?.p?.disabled).toBeUndefined();

		// Re-open and click Send -> closes sheet and submits the full multi-line prompt.
		bridge.handleTspEvent({
			ev: "action",
			sf: "mpi-main",
			id: TSP_EXPAND_BTN_ID,
			act: "open-draft-editor",
		});
		bridge.handleTspEvent({
			ev: "action",
			sf: "mpi-main",
			id: `${TSP_DRAFT_SHEET_ID}.send`,
			act: "draft-send",
		});
		expect(bridge.hasActiveNativeOverlay).toBe(false);
		expect(submitted).toEqual(["First line\nSecond line"]);

		// External editor action closes sheet and delegates to host callback.
		bridge.openDraftEditor();
		bridge.handleTspEvent({
			ev: "action",
			sf: "mpi-main",
			id: `${TSP_DRAFT_SHEET_ID}.ext`,
			act: "draft-external",
		});
		expect(bridge.hasActiveNativeOverlay).toBe(false);
		expect(externalOpened).toBe(1);

		// Tab switch automatically dismisses an open draft sheet.
		bridge.openDraftEditor();
		expect(bridge.hasActiveNativeOverlay).toBe(true);
		bridge.onTabSwitched("t1", "t2");
		expect(bridge.hasActiveNativeOverlay).toBe(false);

		// Any capturing tracked overlay (e.g. extension `/prompt-history`) also disables the dock editor
		// so Tern passes Ctrl+G through instead of hijacking it for `edit_draft`; non-capturing overlays do not.
		const dummyOverlay: Component = { render: () => ["overlay"], invalidate: () => {} };
		const overlayCtx = {
			cols: 120,
			rows: 30,
			dark: true,
			reduceMotion: false,
			hour12: false,
			capabilities: adapter.capabilities,
			registerBlob: () => "b0",
		};
		const capturingDoc = bridge.buildInlineDocument(overlayCtx, [
			{ component: dummyOverlay, hidden: false, options: {} },
		]);
		expect(findById(capturingDoc.dock, TSP_EDITOR_NODE_ID)?.p?.disabled).toBe(true);
		const nonCapturingDoc = bridge.buildInlineDocument(overlayCtx, [
			{ component: dummyOverlay, hidden: false, options: { nonCapturing: true } },
		]);
		expect(findById(nonCapturingDoc.dock, TSP_EDITOR_NODE_ID)?.p?.disabled).toBeUndefined();

		renderer.renderNow();
		expect(peer.violations).toEqual([]);
	});

	it("improves mobile picker single-tap navigation, TabJump scopes, and raw rows fallback touch bar", () => {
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

		// CommandPalette desktop requires re-tap on already-selected item; mobile activates on first tap.
		const ranCommands: string[] = [];
		const cmdPicker = createTspCommandPalettePicker({
			entries: [
				{ name: "model", description: "Switch model" },
				{ name: "compact", description: "Compact" },
			],
			onRun: (name) => ranCommands.push(name),
			onClose: () => {},
		});
		cmdPicker.buildNode(desktopCtx);
		cmdPicker.handleEvent({ ev: "select", sf: "mpi-main", id: "mpi.picker.commands", item: "cmd.compact" });
		expect(ranCommands).toEqual([]);
		cmdPicker.handleEvent({ ev: "select", sf: "mpi-main", id: "mpi.picker.commands", item: "cmd.compact" });
		expect(ranCommands).toEqual(["compact"]);

		cmdPicker.buildNode(phoneCtx);
		cmdPicker.handleEvent({ ev: "select", sf: "mpi-main", id: "mpi.picker.commands", item: "cmd.model" });
		expect(ranCommands).toEqual(["compact", "model"]);

		// TabJump exposes All/Active scopes and single-tap activates on mobile.
		const activatedTabs: string[] = [];
		const tabJump = createTspTabJumpPicker({
			entries: [
				{ id: "t1", title: "Active run", status: "running", unread: false, hidden: false, color: "red" },
				{ id: "t2", title: "Idle tab", status: "idle", unread: false, hidden: false },
			],
			activeId: "t1",
			onActivate: (id) => activatedTabs.push(id),
			onClose: () => {},
		});
		const tjNode = tabJump.buildNode(phoneCtx);
		expect(tjNode.p?.scopes).toEqual([
			{ id: "all", label: "All", count: 2 },
			{ id: "active", label: "Active", count: 1 },
		]);
		expect(tjNode.p?.scope).toBe("all");
		tabJump.handleEvent({ ev: "action", sf: "mpi-main", id: "mpi.picker.tabs", act: "scope", value: "active" });
		const tjActive = tabJump.buildNode(phoneCtx);
		expect(tjActive.p?.scope).toBe("active");
		expect((tjActive.p?.items as Array<{ id: string }>).map((i) => i.id)).toEqual(["t1"]);
		tabJump.handleEvent({ ev: "action", sf: "mpi-main", id: "mpi.picker.tabs", act: "scope", value: "all" });
		tabJump.handleEvent({ ev: "select", sf: "mpi-main", id: "mpi.picker.tabs", item: "t2" });
		expect(activatedTabs).toEqual(["t2"]);

		// WorkdirPicker on mobile shows `..` parent row, enters subdirs on single tap, and confirms current dir on single tap.
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-wd-mobile-"));
		const subDir = path.join(tmpRoot, "alpha");
		const nestedDir = path.join(subDir, "beta");
		fs.mkdirSync(nestedDir, { recursive: true });
		try {
			const chosenWorkdirs: string[] = [];
			const wdPicker = createTspWorkdirPicker({
				startDir: subDir,
				onChoose: (dir) => chosenWorkdirs.push(dir),
				onClose: () => {},
			});
			const wdDesktop = wdPicker.buildNode(desktopCtx);
			expect((wdDesktop.p?.items as Array<{ id: string }>).some((i) => i.id === "parent")).toBe(false);

			const wdPhone = wdPicker.buildNode(phoneCtx);
			const phoneIds = (wdPhone.p?.items as Array<{ id: string }>).map((i) => i.id);
			expect(phoneIds).toContain("parent");
			expect(phoneIds).toContain(`dir:${nestedDir}`);

			// Single tap subdir on mobile enters it immediately.
			wdPicker.handleEvent({ ev: "select", sf: "mpi-main", id: "mpi.picker.workdir", item: `dir:${nestedDir}` });
			const wdEntered = wdPicker.buildNode(phoneCtx);
			expect((wdEntered.p?.items as Array<{ id: string }>)[0]?.id).toBe(`current:${nestedDir}`);

			// Single tap `parent` navigates back up to subDir.
			wdPicker.handleEvent({ ev: "select", sf: "mpi-main", id: "mpi.picker.workdir", item: "parent" });
			const wdBack = wdPicker.buildNode(phoneCtx);
			expect((wdBack.p?.items as Array<{ id: string }>)[0]?.id).toBe(`current:${subDir}`);

			// Single tap `current:` chooses immediately on mobile.
			wdPicker.handleEvent({ ev: "select", sf: "mpi-main", id: "mpi.picker.workdir", item: `current:${subDir}` });
			expect(chosenWorkdirs).toEqual([subDir]);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}

		// TabLayoutPicker on mobile shows `..` parent row and single-tap enters dir / selects layout.
		const chosenLayouts: string[] = [];
		const layoutPicker = createTspTabLayoutPicker({
			startDir: "/tmp/ws/.pi",
			readListing: (dir) => {
				if (dir === "/tmp/ws/.pi") {
					return {
						layouts: [
							{
								name: "dev.tabs.json",
								path: "/tmp/ws/.pi/dev.tabs.json",
								tabCount: 2,
								savedAt: "2026-12-24T10:00:00Z",
							},
						],
						dirs: ["archive"],
					};
				}
				return { layouts: [], dirs: [] };
			},
			onChoose: (p) => chosenLayouts.push(p),
			onClose: () => {},
		});
		const lpPhone = layoutPicker.buildNode(phoneCtx);
		expect((lpPhone.p?.items as Array<{ id: string }>).map((i) => i.id)).toContain("parent");
		layoutPicker.handleEvent({
			ev: "select",
			sf: "mpi-main",
			id: "mpi.picker.tab-layout",
			item: "layout:/tmp/ws/.pi/dev.tabs.json",
		});
		expect(chosenLayouts).toEqual(["/tmp/ws/.pi/dev.tabs.json"]);

		// Mobile raw `k: "rows"` fallback overlay gets Close header + touchbar injecting keys; desktop omits them.
		const rawPluginOverlay: Component = {
			render: () => ["┌── Plugin Menu ──┐", "│ > Option A      │", "│   Option B      │", "└─────────────────┘"],
			invalidate() {},
		};
		const ovProjector = new TspOverlayProjector();
		const desktopLayer = ovProjector.project({
			trackedOverlays: [{ component: rawPluginOverlay, hidden: false }],
			context: desktopCtx,
		});
		expect(desktopLayer[0]?.p?.foot).toBeUndefined();
		expect(desktopLayer[0]?.p?.end).toBeUndefined();

		const phoneLayer = ovProjector.project({
			trackedOverlays: [{ component: rawPluginOverlay, hidden: false }],
			context: phoneCtx,
		});
		const ovNode = phoneLayer[0]!;
		expect(ovNode.p?.end).toBe(`${ovNode.id}.close`);
		expect(ovNode.p?.foot).toBe(`${ovNode.id}.touchbar`);

		const injected: string[] = [];
		let dismissed = 0;
		const ovHandlers = {
			onCloseWidgetDrawer: () => {},
			onDismissOverlay: () => {
				dismissed++;
			},
			onInjectKey: (data: string) => injected.push(data),
		};
		expect(
			ovProjector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: `${ovNode.id}.touchbar.down`, act: "tui-key:down" },
				undefined,
				ovHandlers,
			),
		).toBe(true);
		expect(
			ovProjector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: `${ovNode.id}.touchbar.up`, act: "tui-key:up" },
				undefined,
				ovHandlers,
			),
		).toBe(true);
		expect(
			ovProjector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: `${ovNode.id}.touchbar.enter`, act: "tui-key:enter" },
				undefined,
				ovHandlers,
			),
		).toBe(true);
		expect(
			ovProjector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: `${ovNode.id}.touchbar.esc`, act: "tui-key:esc" },
				undefined,
				ovHandlers,
			),
		).toBe(true);
		expect(
			ovProjector.handleEvent(
				{ ev: "action", sf: "mpi-main", id: `${ovNode.id}.close`, act: "tui-close" },
				undefined,
				ovHandlers,
			),
		).toBe(true);
		expect(injected).toEqual(["\x1b[B", "\x1b[A", "\r", "\x1b"]);
		expect(dismissed).toBe(1);
	});

	it("renders compact mobile status line with +N overflow pill and live bottom Status Sheet without affecting desktop", async () => {
		const peer = new SimulatedTernPeer();
		peer.columns = 48;
		peer.rows = 36;
		const adapter = new TspTerminalAdapter(peer, {
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				features: ["styles", "flow", "font", "aside", "scroll"],
				apc: peer.apcLimit,
				credits: 2,
				cols: 48,
				dark: true,
			}),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, {
			surfaceId: "mpi-main",
			screenSurfaceId: "mpi-home",
		});

		let currentCwd = path.join(os.homedir(), "workspace", "project", "pi");
		let currentBranch: string | undefined = "feat/hidden-tab-sync";
		let currentStatuses = new Map<string, string>([
			["mpi-tps", "\x1b[32m42.3 tok/s\x1b[0m · TTFT 1.4s · 12.8s · in 18.2k · out 1.9k"],
			["mpi-working-timer", "✓ 1m 24s · avg 38s/msg at 18:02"],
			["mpi-session-sync", "↻ auto-sync 10s"],
		]);

		const sm = SessionManager.inMemory(currentCwd);
		vi.spyOn(sm, "getCwd").mockImplementation(() => currentCwd);
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-opus-4", contextWindow: 200_000 },
			thinkingLevel: "high",
			isStreaming: false,
			isCompacting: false,
			getContextUsage: () => ({ tokens: 64_000, contextWindow: 200_000 }),
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		} as unknown as AgentSession;
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => currentBranch ?? null,
			getExtensionStatuses: () => currentStatuses,
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
		let workdirOpened = 0;

		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "t1",
			getTabBarModel: () => undefined,
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getTabWidgets: () => [],
			isWidgetDrawerOpen: () => false,
			closeWidgetDrawer: () => {},
			getHomeState: () => ({ active: false, mode: "launcher", version: "1.10.0", workdir: currentCwd }),
			onSelectTab: () => {},
			onSendPrompt: () => {},
			onOpenWorkdirPicker: () => {
				workdirOpened += 1;
			},
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
		});
		bridge.attachIfActive();
		renderer.setFocus(editor);
		renderer.start();
		renderer.renderNow();

		const findById = (nodes: readonly TspNode[] | undefined, id: string): TspNode | undefined => {
			if (!nodes) return undefined;
			for (const node of nodes) {
				if (node.id === id) return node;
				const child = findById(node.c, id);
				if (child) return child;
			}
			return undefined;
		};

		const renderAtCols = (cols: number) =>
			bridge.buildInlineDocument(
				{
					cols,
					rows: 36,
					dark: true,
					reduceMotion: false,
					hour12: false,
					capabilities: adapter.capabilities,
					registerBlob: () => "b0",
				},
				[],
			);

		// 1. Desktop (> 600px) keeps native single-row `status` strip with full path and all segs.
		const desktopDoc = renderAtCols(120);
		const desktopFooter = findById(desktopDoc.dock, "mpi.footer");
		expect(desktopFooter?.k).toBe("status");
		expect(findById(desktopDoc.dock, "mpi.ft.cwd")?.p?.spans).toEqual([{ t: "~/workspace/project/pi", s: "path" }]);
		const tpsSpans = [{ t: "42.3 tok/s", s: "success" }, { t: " · TTFT 1.4s · 12.8s · in 18.2k · out 1.9k" }];
		const tps = findById(desktopDoc.dock, "mpi.ft.ext.mpi-tps");
		expect(tps?.k).toBe("seg");
		expect(tps?.p?.spans).toEqual(tpsSpans);
		expect(findById(desktopDoc.dock, "mpi.ft.ext.mpi-working-timer")?.k).toBe("seg");
		expect(findById(desktopDoc.dock, "mpi.ft.ext.mpi-session-sync")?.k).toBe("seg");
		expect(findById(desktopDoc.dock, TSP_FOOTER_MORE_BTN_ID)).toBeUndefined();

		// 2. Phone (~384px, 48 cols) switches to compact mobile row: short cwd, git, 1st ext preview, and +2 pill.
		const phoneDoc = renderAtCols(48);
		const phoneFooter = findById(phoneDoc.dock, "mpi.footer");
		expect(phoneFooter?.k).toBe("row");
		expect(phoneFooter?.p?.mark).toBe("mobile");
		expect(findById(phoneDoc.dock, "mpi.ft.cwd.t")?.p?.spans).toEqual([{ t: "…/pi", s: "path" }]);
		expect(findById(phoneDoc.dock, "mpi.ft.cwd")?.p?.actions).toEqual({ click: "open-workdir" });
		expect(findById(phoneDoc.dock, "mpi.ft.git.t")?.p?.text).toBe("feat/hidden-tab-sync");
		expect(findById(phoneDoc.dock, "mpi.ft.git.t")?.p?.truncate).toBe("end");
		expect(findById(phoneDoc.dock, "mpi.ft.ext.mpi-tps.t")?.p?.spans).toEqual(tpsSpans);
		expect(findById(phoneDoc.dock, "mpi.ft.ext.mpi-working-timer")).toBeUndefined();
		const moreBtn = findById(phoneDoc.dock, TSP_FOOTER_MORE_BTN_ID);
		expect(moreBtn?.p?.actions).toEqual({ click: "open-status-sheet" });
		expect(findById(phoneDoc.dock, `${TSP_FOOTER_MORE_BTN_ID}.t`)?.p?.text).toBe("+2");

		// 3. Clicking +2 opens the native bottom Status Sheet with full directory, branch, and every extension status.
		bridge.handleTspEvent({
			ev: "action",
			sf: "mpi-main",
			id: TSP_FOOTER_MORE_BTN_ID,
			act: "open-status-sheet",
		});
		const sheetDoc = renderAtCols(48);
		expect(bridge.hasActiveNativeOverlay).toBe(true);
		const sheet = findById(sheetDoc.layer, TSP_STATUS_SHEET_ID);
		expect(sheet?.k).toBe("overlay");
		expect(sheet?.p?.side).toBe("bottom");
		expect(sheet?.p?.modal).toBe(true);
		expect(sheet?.p?.head).toBe("Status");
		expect(sheet?.p?.meta).toBe("5 items");
		expect(findById(sheetDoc.layer, `${TSP_STATUS_SHEET_ID}.cwd.val`)?.p?.spans).toEqual([
			{ t: "~/workspace/project/pi", s: "path" },
		]);
		expect(findById(sheetDoc.layer, `${TSP_STATUS_SHEET_ID}.git.val`)?.p?.text).toBe("feat/hidden-tab-sync");
		expect(findById(sheetDoc.layer, `${TSP_STATUS_SHEET_ID}.ext.mpi-tps.val`)?.p?.spans).toEqual(tpsSpans);
		expect(findById(sheetDoc.layer, `${TSP_STATUS_SHEET_ID}.ext.mpi-working-timer.val`)?.p?.text).toBe(
			"✓ 1m 24s · avg 38s/msg at 18:02",
		);
		expect(findById(sheetDoc.layer, `${TSP_STATUS_SHEET_ID}.ext.mpi-session-sync.val`)?.p?.text).toBe(
			"↻ auto-sync 10s",
		);

		// 4. Live status changes update the open sheet immediately on re-render.
		currentStatuses = new Map(currentStatuses);
		currentStatuses.set("mpi-working-timer", "⏱ 12s · avg 38s/msg");
		const updatedSheetDoc = renderAtCols(48);
		expect(findById(updatedSheetDoc.layer, `${TSP_STATUS_SHEET_ID}.ext.mpi-working-timer.val`)?.p?.text).toBe(
			"⏱ 12s · avg 38s/msg",
		);

		// 5. Clicking Switch inside the sheet closes it and opens the workdir picker.
		bridge.handleTspEvent({
			ev: "action",
			sf: "mpi-main",
			id: `${TSP_STATUS_SHEET_ID}.workdir`,
			act: "status-open-workdir",
		});
		expect(bridge.hasActiveNativeOverlay).toBe(false);
		expect(workdirOpened).toBe(1);

		// 6. Re-open by tapping the inline extension preview, then Escape closes it and restores composer focus.
		bridge.handleTspEvent({
			ev: "action",
			sf: "mpi-main",
			id: "mpi.ft.ext.mpi-tps",
			act: "open-status-sheet",
		});
		expect(bridge.hasActiveNativeOverlay).toBe(true);
		peer.onInput?.("\x1b");
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(bridge.hasActiveNativeOverlay).toBe(false);
		expect(renderAtCols(48).focusId).toBe(TSP_EDITOR_NODE_ID);

		// 7. Single long extension shows `More`; very narrow phone hides inline preview and shows `+3`.
		currentStatuses = new Map([["mpi-tps", "42.3 tok/s · TTFT 1.4s · 12.8s · in 18.2k · out 1.9k"]]);
		const singleLongDoc = renderAtCols(48);
		expect(findById(singleLongDoc.dock, `${TSP_FOOTER_MORE_BTN_ID}.t`)?.p?.text).toBe("More");

		currentCwd = path.join(os.homedir(), "workspace", "project", "very-long-mobile-repo");
		currentStatuses = new Map([
			["mpi-tps", "42.3 tok/s · TTFT 1.4s"],
			["mpi-working-timer", "✓ 1m 24s"],
			["mpi-session-sync", "↻ auto-sync 10s"],
		]);
		const narrowPhoneDoc = renderAtCols(40);
		expect(findById(narrowPhoneDoc.dock, "mpi.ft.ext.mpi-tps")).toBeUndefined();
		expect(findById(narrowPhoneDoc.dock, `${TSP_FOOTER_MORE_BTN_ID}.t`)?.p?.text).toBe("+3");

		// 8. Single short extension that fits alongside cwd + git renders inline without +N clutter.
		currentCwd = path.join(os.homedir(), "pi");
		currentBranch = "master";
		currentStatuses = new Map([["mpi-session-sync", "↻ 10s"]]);
		const compactFitDoc = renderAtCols(48);
		expect(findById(compactFitDoc.dock, "mpi.ft.ext.mpi-session-sync")).toBeDefined();
		expect(findById(compactFitDoc.dock, TSP_FOOTER_MORE_BTN_ID)).toBeUndefined();

		renderer.renderNow();
		expect(peer.violations).toEqual([]);
	});

	it("stacks caret autocomplete above the non-modal widget drawer and routes Home Launcher slash-command clicks through onSendPrompt", async () => {
		const peer = new SimulatedTernPeer();
		const adapter = new TspTerminalAdapter(peer, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, cols: 120, dark: true, hour12: false }),
		});
		const renderer = new TuiTspRenderer(adapter);
		const sm = SessionManager.inMemory("/tmp/e2e-ac-stack");
		const session = {
			sessionManager: sm,
			model: { provider: "anthropic", id: "claude-opus-4", contextWindow: 200_000 },
			thinkingLevel: "high",
			isStreaming: false,
			isCompacting: false,
			getContextUsage: () => ({ tokens: 12_000, contextWindow: 200_000 }),
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		} as unknown as AgentSession;
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "master",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const editor = new MixcodePromptEditor(renderer, getEditorTheme(), KeybindingsManager.create());
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider(
				[
					{ name: "model", description: "Switch model" },
					{ name: "compact", description: "Compact conversation" },
				],
				"/tmp/e2e-ac-stack",
			),
		);
		let homeActive = false;
		const sentPrompts: string[] = [];
		const directSubmits: string[] = [];
		editor.onSubmit = (text) => directSubmits.push(text);
		const sampleWidget: Component = {
			render: () => ["Background task running"],
			invalidate: () => {},
		};

		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
			getSession: () => session,
			getFooterData: () => footerData,
			getActiveTabId: () => "t1",
			getTabBarModel: () => undefined,
			getEditor: () => editor,
			getStreamingMessage: () => undefined,
			getToolOutputExpanded: () => false,
			getHideThinkingBlock: () => false,
			getWorkingMessage: () => undefined,
			getPendingMessages: () => [],
			getTabWidgets: () => [{ id: "above.sample", component: sampleWidget }],
			isWidgetDrawerOpen: () => true,
			closeWidgetDrawer: () => {},
			getHomeState: () => ({
				active: homeActive,
				mode: "launcher",
				version: "1.12.0",
				workdir: "/tmp/e2e-ac-stack",
			}),
			onSelectTab: () => {},
			onSendPrompt: (text) => sentPrompts.push(text),
			onHomeSelectAgent: () => {},
			onHomeAttachAgent: () => {},
			onHomeAction: () => {},
		});
		bridge.attachIfActive();
		renderer.setFocus(editor);
		renderer.start();

		const makeCtx = (cols: number, cell?: { w: number; h: number }, kinds?: readonly string[]) => ({
			cols,
			rows: 36,
			dark: true,
			reduceMotion: false,
			hour12: false,
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				cols,
				...(cell ? { cell } : {}),
				...(kinds ? { kinds } : {}),
				dark: true,
			}),
			registerBlob: () => "b0",
		});

		// 1. Wide desktop (split drawer) and mid-width desktop (floating edge drawer): caret autocomplete
		// must sit above the non-modal drawer in `layer` so overlapping rows remain clickable.
		bridge.handleTspEvent({ ev: "edit", sf: "mpi-main", id: TSP_EDITOR_NODE_ID, from: 0, to: 0, text: "/" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const wideDoc = bridge.buildInlineDocument(makeCtx(145, undefined, ["split", "overlay", "list", "editor"]), []);
		const wideLayerIds = (wideDoc.layer ?? []).map((n) => n.id);
		const splitIdx = wideLayerIds.indexOf(TSP_WIDGET_DRAWER_SPLIT_ID);
		const wideAcIdx = wideLayerIds.indexOf(TSP_AUTOCOMPLETE_OVERLAY_ID);
		expect(splitIdx).toBeGreaterThanOrEqual(0);
		expect(wideAcIdx).toBeGreaterThan(splitIdx);

		const edgeDoc = bridge.buildInlineDocument(makeCtx(100, undefined, ["overlay", "list", "editor"]), []);
		const edgeLayerIds = (edgeDoc.layer ?? []).map((n) => n.id);
		const edgeIdx = edgeLayerIds.indexOf(TSP_WIDGET_DRAWER_ID);
		const edgeAcIdx = edgeLayerIds.indexOf(TSP_AUTOCOMPLETE_OVERLAY_ID);
		expect(edgeIdx).toBeGreaterThanOrEqual(0);
		expect(edgeAcIdx).toBeGreaterThan(edgeIdx);

		// 2. Home Launcher desktop click (`select`) on a slash command routes through `onSendPrompt` (not `editor.onSubmit`).
		homeActive = true;
		const screenSf = renderer.getScreenSurfaceId();
		editor.setText("");
		bridge.buildScreenDocument(makeCtx(120), []);
		bridge.handleTspEvent({ ev: "edit", sf: screenSf, id: TSP_HOME_EDITOR_ID, from: 0, to: 0, text: "/" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		bridge.buildScreenDocument(makeCtx(120), []);
		bridge.handleTspEvent({
			ev: "select",
			sf: screenSf,
			id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list`,
			item: "ac.1",
		});
		expect(sentPrompts).toEqual(["/compact"]);
		expect(directSubmits).toEqual([]);

		// 3. Home Launcher phone viewport: `activate` (row tap) routes through `onSendPrompt`; `select` (fill arrow) only fills.
		const phoneCtx = makeCtx(48, { w: 16, h: 32 });
		editor.setText("");
		bridge.buildScreenDocument(phoneCtx, []);
		bridge.handleTspEvent({ ev: "edit", sf: screenSf, id: TSP_HOME_EDITOR_ID, from: 0, to: 0, text: "/" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		bridge.buildScreenDocument(phoneCtx, []);
		bridge.handleTspEvent({
			ev: "select",
			sf: screenSf,
			id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list`,
			item: "ac.0",
		});
		expect(sentPrompts).toEqual(["/compact"]);
		expect(editor.getText()).toBe("/model ");

		editor.setText("");
		bridge.handleTspEvent({ ev: "edit", sf: screenSf, id: TSP_HOME_EDITOR_ID, from: 0, to: 0, text: "/" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		bridge.buildScreenDocument(phoneCtx, []);
		bridge.handleTspEvent({
			ev: "activate",
			sf: screenSf,
			id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list`,
			item: "ac.0",
		});
		expect(sentPrompts).toEqual(["/compact", "/model"]);
		expect(directSubmits).toEqual([]);

		renderer.renderNow();
		expect(peer.violations).toEqual([]);
		renderer.stop();
	});

	it("pins min.w on projected rows descendants inside auto-sized mpi.tui.overlay cards", () => {
		const projector = new TspOverlayProjector();
		const ctx = {
			cols: 120,
			rows: 36,
			dark: true,
			reduceMotion: false,
			hour12: false,
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				term: "tern",
				kinds: ["col", "spacer", "rows", "overlay"],
				cols: 120,
				dark: true,
			}),
			registerBlob: () => "blob-0",
		};
		const mixed = new Container();
		mixed.addChild({ render: (w: number) => ["─".repeat(w)], invalidate() {} });
		mixed.addChild(new Spacer(1));
		mixed.addChild({ render: () => ["Reloading..."], invalidate() {} });
		mixed.addChild(new Spacer(1));
		mixed.addChild({ render: (w: number) => ["─".repeat(w)], invalidate() {} });

		const collectRows = (nodes: readonly TspNode[]): TspNode[] =>
			nodes.flatMap((n) => [...(n.k === "rows" ? [n] : []), ...(n.c ? collectRows(n.c) : [])]);

		const selectorLayer = projector.project({ activeSelectors: [mixed], trackedOverlays: [], context: ctx });
		expect(selectorLayer[0]?.c?.[0]?.k).toBe("col");
		const selectorRows = collectRows(selectorLayer);
		expect(selectorRows).toHaveLength(3);
		for (const row of selectorRows) {
			expect((row.p?.min as { w?: string } | undefined)?.w).toBe(`${row.p?.cols}ch`);
		}

		const trackedLayer = projector.project({
			activeSelectors: [],
			trackedOverlays: [{ component: mixed, hidden: false, options: { width: 64 } }],
			context: ctx,
		});
		const trackedRows = collectRows(trackedLayer);
		expect(trackedRows).toHaveLength(3);
		for (const row of trackedRows) {
			expect((row.p?.min as { w?: string } | undefined)?.w).toBe("64ch");
		}

		const fullLayer = projector.project({
			activeSelectors: [],
			trackedOverlays: [{ component: mixed, hidden: false, options: { width: "95%" } }],
			context: ctx,
		});
		const fullRows = collectRows(fullLayer);
		expect(fullRows).toHaveLength(3);
		for (const row of fullRows) {
			expect(row.p?.min).toBeUndefined();
		}
	});
});
