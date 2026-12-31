import { resolve } from "node:path";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	type EditorComponent,
	getKeybindings,
	normalizeTspCapabilities,
	type ProgramStatus,
	Spacer,
	setKeybindings,
	type Terminal,
	Text,
	TspDocumentDiffer,
	type TspNode,
	type TspRenderContext,
	TspTerminalAdapter,
	type TUI,
	TuiTspRenderer,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { EntryRenderer, MessageRenderer } from "../../src/core/extensions/types.ts";
import type { ReadonlyFooterDataProvider } from "../../src/core/footer-data-provider.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { wrapCtlSubmitText } from "../../src/core/mixcode/ctl/instance-ctl-server.ts";
import { type CustomEntry, SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { AssistantMessageComponent } from "../../src/modes/interactive/components/assistant-message.ts";
import { BashExecutionComponent } from "../../src/modes/interactive/components/bash-execution.ts";
import { CompactedHistoryNoticeComponent } from "../../src/modes/interactive/components/compacted-history-notice.ts";
import { CompactionSummaryMessageComponent } from "../../src/modes/interactive/components/compaction-summary-message.ts";
import { CustomEntryComponent } from "../../src/modes/interactive/components/custom-entry.ts";
import { MixcodePromptEditor } from "../../src/modes/interactive/components/mixcode/input-dock/prompt-editor.ts";
import { TAB_BAR_MORE_ID, type TabBarModel } from "../../src/modes/interactive/components/mixcode/multi-tab/tab-bar.ts";
import { ThemedText } from "../../src/modes/interactive/components/themed-text.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { UserMessageComponent } from "../../src/modes/interactive/components/user-message.ts";
import {
	type ActiveToolSnapshot,
	bindInteractiveModeTsp,
	MPI_MOBILE_STYLESHEET,
	MPI_TSP_STYLESHEET,
	TSP_AUTOCOMPLETE_CLOSE_BTN_ID,
	TSP_AUTOCOMPLETE_OVERLAY_ID,
	TSP_EDITOR_NODE_ID,
	TSP_STOP_BTN_ID,
	TSP_TABS_NODE_ID,
	TspChatProjector,
	TspDockProjector,
} from "../../src/modes/interactive/mixcode/tsp/index.ts";
import { getEditorTheme, initTheme } from "../../src/modes/interactive/theme/theme.ts";

initTheme("dark", false);

function makeContext(blobs: Map<string, string> = new Map()): TspRenderContext {
	const capabilities = normalizeTspCapabilities({ r: "hello", v: 1, cols: 120, dark: true, hour12: false });
	return {
		cols: 120,
		rows: 40,
		dark: true,
		reduceMotion: false,
		hour12: false,
		capabilities,
		registerBlob: (bytes, mime) => {
			const id = `blob-${blobs.size}`;
			blobs.set(id, `${mime ?? ""}:${bytes.length}`);
			return id;
		},
	};
}

function makeFakeSession(sm: SessionManager): AgentSession {
	return {
		sessionManager: sm,
		model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
		thinkingLevel: "medium",
		isStreaming: false,
		isCompacting: false,
		getContextUsage: () => ({ tokens: 24_000, contextWindow: 200_000 }),
		getSteeringMessages: () => [],
		getFollowUpMessages: () => [],
	} as unknown as AgentSession;
}

function makeDockInput() {
	const footerData: ReadonlyFooterDataProvider = {
		getGitBranch: () => null,
		getExtensionStatuses: () => new Map(),
		getAvailableProviderCount: () => 1,
		onBranchChange: () => () => {},
	};
	const tui = { requestRender: vi.fn() } as unknown as TUI;
	return {
		session: makeFakeSession(SessionManager.inMemory("/tmp/demo")),
		footerData,
		editor: new MixcodePromptEditor(tui, getEditorTheme(), KeybindingsManager.create()),
		composerFocused: true,
		context: {
			...makeContext(),
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, kinds: ["elapsed", "meter"] }),
		},
	};
}

describe("TSP tab previews", () => {
	function cardText(chip: TspNode): string {
		const card = chip.p?.hovercard as { k: string; c: { p: { text: string } }[] };
		expect(card).toMatchObject({ k: "col", p: { role: "mpi.tab.preview" } });
		for (const node of [card, ...card.c]) {
			expect(node).not.toHaveProperty("id");
			expect(node).not.toHaveProperty("key");
		}
		return card.c.map((row) => row.p.text).join("\n");
	}

	it("summarizes each hidden edge in priority order and keeps all counts behind both jump targets", () => {
		const input = makeDockInput();
		const tabs: TabBarModel["tabs"][number][] = Array.from({ length: 21 }, (_, index) => ({
			id: String(index),
			title: "Wide neighboring tab ".repeat(4),
			status: "idle",
			recentRank: -1,
			unread: false,
		}));
		Object.assign(tabs[0]!, { status: "thinking" });
		Object.assign(tabs[1]!, { status: "done", unread: true });
		Object.assign(tabs[2]!, { status: "running", waiting: true, unread: true });
		Object.assign(tabs[3]!, { status: "error", waiting: true, unread: true });
		tabs[4]!.status = "error";
		Object.assign(tabs[12]!, { title: "Current title", status: "error", color: "cyan" });
		tabs[13]!.status = "running";
		tabs[14]!.status = "done";
		Object.assign(tabs[19]!, { status: "done", unread: true });
		tabs[20]!.status = "thinking";
		const projector = new TspDockProjector();
		const render = (cols: number) =>
			projector.project({
				...input,
				tabBarModel: { activeId: "12", tabs, maxRows: 1 },
				context: { ...input.context, cols },
			}).tabBarNode!.c![0]!.c!;
		const [left, current, right] = render(42);
		expect(current?.p).toMatchObject({ role: "mpi.tab.active", mark: "tab-color-cyan" });
		const handlers = { onSelectTab: vi.fn(), onSendPrompt: vi.fn(), onOpenTabJump: vi.fn() };
		for (const [chip, text, icons, details] of [
			[left!, "‹ 12", ["x-circle", "clock"], ["Error: 2", "Waiting: 1", "Running: 1", "Unread done: 1"]],
			[right!, "8 ›", ["play", "check"], ["Running: 2", "Unread done: 1"]],
		] as const) {
			expect(chip.p?.role).toBe("mpi.tab.more");
			expect(chip.c?.find((child) => child.p?.role === "mpi.tab.more.text")?.p?.text).toBe(text);
			expect(chip.c?.filter((child) => child.p?.role === "mpi.tab.status").map((child) => child.p?.name)).toEqual(
				icons,
			);
			const preview = cardText(chip);
			for (const detail of details) {
				expect(chip.p?.title).toContain(detail);
				expect(preview).toContain(detail);
			}
			const actions = chip.p?.actions as { click: string };
			projector.handleEvent({ ev: "action", sf: "main", id: chip.id, act: actions.click }, input.editor, handlers);
		}
		expect(handlers.onOpenTabJump).toHaveBeenCalledTimes(2);
		expect(handlers.onSelectTab).not.toHaveBeenCalled();
		const narrow = render(19);
		expect(narrow.map((chip) => chip.id)).toEqual(["mpi.tabs.tab.12"]);
		expect(narrow[0]?.c?.at(-1)?.p?.text).toBe("Current title");
	});

	it("aligns wrapped rows beside the Home rail and uses the full second row when a title needs a row of its own", () => {
		const input = makeDockInput();
		const projector = new TspDockProjector();
		const tabs: TabBarModel["tabs"][number][] = Array.from({ length: 5 }, (_, i) => ({
			id: String(i),
			title: "abcdefghijk",
			status: "idle",
			unread: false,
			recentRank: -1,
		}));
		const renderBar = (activeId: string, cols = 44) =>
			projector.project({
				...input,
				tabBarModel: { activeId, tabs, home: { id: "home", label: "MixCode Home" }, maxRows: 2 },
				context: { ...input.context, cols },
			}).tabBarNode!.c![0]!;
		const bar = renderBar("4");
		expect(bar.p?.mark).toBeUndefined();
		const rail = bar.c!.find((node) => node.id === "mpi.tabs.rail")!;
		expect(rail.p?.role).toBe("mpi.tabbar.rail");
		expect(rail.c![0]).toMatchObject({ id: "mpi.tabs.home", p: { role: "mpi.tab.home", mark: "icon-only" } });
		const rows = bar.c!.find((node) => node.id === "mpi.tabs.rows")!.c!;
		expect(rows.map((row) => row.c!.map((chip) => chip.id))).toEqual([
			["mpi.tabs.tab.0", "mpi.tabs.tab.1", "mpi.tabs.tab.2"],
			["mpi.tabs.tab.3", "mpi.tabs.tab.4"],
		]);
		tabs[0]!.title = "Session history with a very long title that cannot share the Home row";
		const home = renderBar("home", 40).c!;
		expect(home.map((chip) => chip.id)).toEqual(["mpi.tabs.home", "mpi.tabs.more"]);
		expect(home[0]!.p?.mark).toBeUndefined();
		expect(cardText(home[1]!)).toContain("5 hidden on the right");
		const focusedBar = renderBar("0", 40);
		expect(focusedBar.p?.mark).toBe("clipped");
		const focused = focusedBar.c![0]!.c!;
		expect(focused[0]!.c!.map((chip) => chip.id)).toEqual(["mpi.tabs.home", "mpi.tabs.more"]);
		expect(focused[1]!.c![0]!.p).toMatchObject({ role: "mpi.tab.active", title: tabs[0]!.title });
		expect(cardText(focused[0]!.c![1]!)).toContain("4 hidden on the right");
	});

	it("reports loading before stale unread or waiting flags and uses the configured jump shortcut", () => {
		const input = makeDockInput();
		const projector = new TspDockProjector();
		const tabs: TabBarModel["tabs"][number][] = [
			{
				id: "a",
				title: "Restoring session history",
				status: "loading",
				unread: true,
				waiting: true,
				recentRank: -1,
			},
			{ id: "b", title: "Current", status: "idle", unread: false, recentRank: -1 },
		];
		const render = () =>
			projector.project({
				...input,
				tabBarModel: { activeId: "b", tabs, maxRows: 1 },
				context: { ...input.context, cols: 26 },
			}).tabBarNode!.c![0]!.c![0]!;
		const previous = getKeybindings();
		try {
			setKeybindings(new KeybindingsManager({ "app.tab.jump": "ctrl+g" }));
			const preview = cardText(render());
			expect(preview).toContain("Loading: 1");
			expect(preview).not.toContain("Waiting:");
			expect(preview).toContain("Show all 2 tabs (Ctrl+G)");
			tabs[0]!.status = "running";
			setKeybindings(new KeybindingsManager({ "app.tab.jump": [] }));
			expect(cardText(render()).split("\n")).toEqual(["1 hidden on the left", "Waiting: 1", "Show all 2 tabs"]);
		} finally {
			setKeybindings(previous);
		}
	});

	it("keeps tab packing invariant across HiDPI physical cell scales and terminal font zoom", () => {
		const input = makeDockInput();
		const projector = new TspDockProjector();
		const titles = [
			"port-mixcode-pi-systemprompt",
			"optimize-bug-hunt-skill",
			"bug-hunt",
			"run-bug-hunt",
			"create-pi-merge-upstream-skill",
			"merge-upstream-feature-impact",
			"pi-agent-teams-research",
			"pi-subagents-subagentworkflow-explained",
			"tab-performance-faux-model-test",
			"review-stage-content",
			"test-many-tabs-faux-model",
			"pi-antigravity-tool-routing-analysis",
			"fix-pi-long-run-lag",
			"fix-pi-long-run-lag-cloned",
			"review-stage-content-1",
			"recover-missing-workdir-tabs-pr",
			"add-token-usage-heatmap",
			"shell-command-working-indicator",
			"word-level-diff-rendering",
			"fix-agents-page-scroll-click",
			"tern-tsp",
			"tern-tsp-cloned",
			"tern-tsp-cloned-cloned",
			"tern-tsp-cloned-cloned-cloned",
		];
		const tabs: TabBarModel["tabs"][number][] = titles.map((title, i) => ({
			id: `t${i}`,
			title,
			status: "idle",
			unread: i < 2,
			recentRank: -1,
		}));

		const rowIdsFor = (cols: number, cell: { w: number; h: number }) => {
			const bar = projector
				.project({
					...input,
					tabBarModel: { activeId: "t23", home: { id: "__home__", label: "Home" }, tabs, maxRows: 2 },
					context: {
						...input.context,
						cols,
						capabilities: { ...input.context.capabilities, cols, cell },
					},
				})
				.tabBarNode!.c![0]!.c!.find((node) => node.id === "mpi.tabs.rows")!.c!;
			return bar.map((row) => row.c!.map((chip) => chip.id));
		};

		// Same 1280px pane at 1x, 1.25x, 1.5x, 1.75x, and 2x DPR must pack identically
		// instead of letting 10–15px physical cell widths inflate the budget by 1.25x–1.75x.
		const scale1 = rowIdsFor(161, { w: 8, h: 16 });
		expect(rowIdsFor(161, { w: 10, h: 20 })).toEqual(scale1);
		expect(rowIdsFor(161, { w: 12, h: 24 })).toEqual(scale1);
		expect(rowIdsFor(161, { w: 14, h: 28 })).toEqual(scale1);
		expect(rowIdsFor(161, { w: 16, h: 33 })).toEqual(scale1);
		// Must hide overflow tabs on the left rather than cramming all 24 tabs into 2 rows.
		expect(scale1[0]).toContain("mpi.tabs.more.left");
		expect(scale1[1]?.at(-1)).toBe("mpi.tabs.tab.t23");

		// Zoomed 16px terminal font at 1.5x DPR (cols=130, cell=14x30) must fit strictly fewer tabs.
		const zoomed16 = rowIdsFor(130, { w: 14, h: 30 });
		const countVisibleTabs = (rows: string[][]) => rows.flat().filter((id) => id.startsWith("mpi.tabs.tab.")).length;
		expect(countVisibleTabs(zoomed16)).toBeLessThan(countVisibleTabs(scale1));
		expect(zoomed16[1]?.at(-1)).toBe("mpi.tabs.tab.t23");
	});

	it("hides >7d idle tabs, enforces visibleTabLimit priority, and merges off-screen + omitted tabs into one hidden chip", () => {
		const input = makeDockInput();
		const projector = new TspDockProjector();
		const now = Date.now();
		const dayMs = 24 * 60 * 60 * 1000;
		const tabs: TabBarModel["tabs"][number][] = [
			{
				id: "stale-idle",
				title: "old-idle",
				status: "idle",
				unread: false,
				recentRank: -1,
				lastActivityAt: now - 10 * dayMs,
			},
			{
				id: "stale-err",
				title: "old-err",
				status: "error",
				unread: false,
				recentRank: -1,
				lastActivityAt: now - 9 * dayMs,
			},
			{
				id: "stale-run",
				title: "old-run",
				status: "running",
				unread: false,
				recentRank: -1,
				lastActivityAt: now - 12 * dayMs,
			},
			{
				id: "wait",
				title: "need-input",
				status: "idle",
				unread: false,
				waiting: true,
				recentRank: -1,
				lastActivityAt: now - 8 * dayMs,
			},
			{
				id: "unread",
				title: "unread-done",
				status: "idle",
				unread: true,
				recentRank: -1,
				lastActivityAt: now - 8 * dayMs,
			},
			{
				id: "recent-1",
				title: "recent-one",
				status: "idle",
				unread: false,
				recentRank: 0,
				lastActivityAt: now - 5 * 60_000,
			},
			{
				id: "recent-2",
				title: "recent-two",
				status: "idle",
				unread: false,
				recentRank: 1,
				lastActivityAt: now - 2 * 3_600_000,
			},
			{
				id: "active",
				title: "current-tab",
				status: "idle",
				unread: false,
				recentRank: -1,
				lastActivityAt: now - 10_000,
			},
		];
		const model: TabBarModel = {
			activeId: "active",
			tabs,
			visibleTabLimit: 5,
			more: { id: TAB_BAR_MORE_ID, label: "⋯ 3 hidden" },
			home: { id: "home", label: "MixCode Home" },
			maxRows: 1,
		};

		// Wide: all 5 inline tabs (stale-err, stale-run, wait, unread, active) stay inline in original order.
		// Omitted: stale-idle (>7d), recent-1 & recent-2 (over strip limit).
		const wideChips = projector.project({
			...input,
			tabBarModel: model,
			context: { ...input.context, cols: 140 },
		}).tabBarNode!.c![0]!.c!;
		expect(wideChips.map((chip) => chip.id)).toEqual([
			"mpi.tabs.home",
			"mpi.tabs.tab.stale-err",
			"mpi.tabs.tab.stale-run",
			"mpi.tabs.tab.wait",
			"mpi.tabs.tab.unread",
			"mpi.tabs.tab.active",
			"mpi.tabs.more",
		]);
		const wideMore = wideChips.at(-1)!;
		expect(wideMore.p?.actions).toEqual({ click: "open-tab-jump:hidden" });
		expect(wideMore.c?.find((child) => child.p?.role === "mpi.tab.more.text")?.p?.text).toBe("⋯ 3 hidden");
		expect(wideMore.c?.filter((child) => child.p?.role === "mpi.tab.status")).toEqual([]);
		const widePreview = cardText(wideMore);
		expect(widePreview).toContain("3 hidden tabs");
		expect(widePreview).toContain("1 inactive >7d");
		expect(widePreview).toContain("2 over strip limit");
		expect(widePreview).toContain("Show all 8 tabs");

		// Idle tab hovercard includes relative Last active age; working tab omits it.
		const activeChip = wideChips.find((chip) => chip.id === "mpi.tabs.tab.active")!;
		expect(cardText(activeChip)).toContain("Last active: now");
		const runningChip = wideChips.find((chip) => chip.id === "mpi.tabs.tab.stale-run")!;
		expect(cardText(runningChip)).not.toContain("Last active:");

		// Narrow: active is first inline tab; right off-screen inline tabs merge with omitted tabs into ONE chip.
		const narrowChips = projector.project({
			...input,
			tabBarModel: { ...model, activeId: "stale-err" },
			context: { ...input.context, cols: 50 },
		}).tabBarNode!.c![0]!.c!;
		const moreChips = narrowChips.filter((chip) => chip.id === "mpi.tabs.more");
		expect(moreChips).toHaveLength(1);
		const narrowMore = moreChips[0]!;
		const visibleTabCount = narrowChips.filter((chip) => chip.id.startsWith("mpi.tabs.tab.")).length;
		expect(visibleTabCount).toBeLessThan(5);
		const expectedHidden = 8 - visibleTabCount;
		expect(narrowMore.c?.find((child) => child.p?.role === "mpi.tab.more.text")?.p?.text).toBe(
			`⋯ ${expectedHidden} hidden`,
		);
		const narrowPreview = cardText(narrowMore);
		expect(narrowPreview).toContain(`${expectedHidden} hidden tabs`);
		expect(narrowPreview).toContain(`${5 - visibleTabCount} off-screen right`);
		expect(narrowPreview).toContain("1 inactive >7d");
		expect(narrowPreview).toContain("2 over strip limit");
	});

	it("keeps <=6 stale tabs inline and falls back to the 3 most recent tabs when >6 tabs are all stale", () => {
		const input = makeDockInput();
		const projector = new TspDockProjector();
		const now = Date.now();
		const dayMs = 24 * 60 * 60 * 1000;
		const smallStaleTabs: TabBarModel["tabs"][number][] = Array.from({ length: 4 }, (_, i) => ({
			id: `old-${i}`,
			title: `old-tab-${i}`,
			status: "idle",
			unread: false,
			recentRank: -1,
			lastActivityAt: now - (10 + i) * dayMs,
		}));
		const smallRes = projector.project({
			...input,
			tabBarModel: {
				activeId: "home",
				tabs: smallStaleTabs,
				visibleTabLimit: 8,
				home: { id: "home", label: "MixCode Home" },
				maxRows: 2,
			},
			context: { ...input.context, cols: 100 },
		});
		expect(smallRes.tabBarRows).toBe(1);
		const smallChips = smallRes.tabBarNode!.c![0]!.c!;
		expect(smallChips.map((chip) => chip.id)).toEqual([
			"mpi.tabs.home",
			"mpi.tabs.tab.old-0",
			"mpi.tabs.tab.old-1",
			"mpi.tabs.tab.old-2",
			"mpi.tabs.tab.old-3",
		]);

		const largeStaleTabs: TabBarModel["tabs"][number][] = Array.from({ length: 7 }, (_, i) => ({
			id: `stale-${i}`,
			title: `stale-${i}`,
			status: "idle",
			unread: false,
			recentRank: -1,
			lastActivityAt: now - (10 + i) * dayMs,
		}));
		const largeRes = projector.project({
			...input,
			tabBarModel: {
				activeId: "home",
				tabs: largeStaleTabs,
				visibleTabLimit: 8,
				more: { id: TAB_BAR_MORE_ID, label: "⋯ 4 hidden" },
				home: { id: "home", label: "MixCode Home" },
				maxRows: 2,
			},
			context: { ...input.context, cols: 100 },
		});
		expect(largeRes.tabBarRows).toBe(1);
		const largeChips = largeRes.tabBarNode!.c![0]!.c!;
		expect(largeChips.map((chip) => chip.id)).toEqual([
			"mpi.tabs.home",
			"mpi.tabs.tab.stale-0",
			"mpi.tabs.tab.stale-1",
			"mpi.tabs.tab.stale-2",
			"mpi.tabs.more",
		]);
		const moreChip = largeChips.at(-1)!;
		expect(moreChip.p?.actions).toEqual({ click: "open-tab-jump:hidden" });
		expect(moreChip.c?.find((child) => child.p?.role === "mpi.tab.more.text")?.p?.text).toBe("⋯ 4 hidden");
		expect(cardText(moreChip)).toContain("4 inactive >7d");
	});

	it("routes tab bar overflow clicks directly to showTabJump and handles TAB_BAR_MORE_ID defensively", () => {
		const { session, editor, footerData } = makeDockInput();
		const showTabJump = vi.fn();
		const handleTabJumpShortcut = vi.fn();
		const activateTabById = vi.fn(async () => {});
		const mode = {
			activeTabIdForUi: "a",
			session,
			editor,
			footerDataProvider: footerData,
			ui: { requestRender: vi.fn(), terminal: { columns: 120, rows: 30 } },
			renderer: undefined,
			settingsManager: { getShowHardwareCursor: () => false },
			extensionWidgetsAbove: new Map(),
			extensionWidgetsBelow: new Map(),
			homeSelection: { active: false, surface: "none" },
			version: "test",
			tabsWorkdir: "/tmp",
			options: {},
			footer: { invalidate: vi.fn() },
			getTabBarModel: () => ({ activeId: "a", tabs: [] }),
			getHomeViewModel: () => ({
				version: "test",
				workdir: "/tmp",
				selectedIndex: 0,
				nonIdleOnly: false,
				workingCount: 0,
				waitingCount: 0,
				agents: [],
			}),
			openWorkdirPicker: vi.fn(),
			widgetPanelState: () => undefined,
			activateTabById,
			activateAgents: vi.fn(async () => {}),
			runHomeAction: vi.fn(async () => {}),
			showTabJump,
			handleTabJumpShortcut,
			handleResumeIntoTab: vi.fn(async () => {}),
			dropContextLimitOverride: vi.fn(),
			updateAvailableProviderCount: vi.fn(),
			updateEditorBorderColor: vi.fn(),
			maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(async () => {}),
			renderInitialMessages: vi.fn(),
			showSelector: vi.fn(),
			showModelSelector: vi.fn(),
			showThinkingSelector: vi.fn(),
			showTreeSelector: vi.fn(),
			selectThinkingLevel: vi.fn(),
			mixcodeCurrentThinkingLevel: () => "medium" as const,
			mixcodeThinkingLevels: () => ["medium" as const],
			disposeActiveSelector: vi.fn(),
			restoreQueuedMessagesToEditor: () => 0,
			flushCompactionQueue: vi.fn(async () => {}),
			showStatusIndicator: vi.fn(),
			clearSummaryStatusIndicator: vi.fn(),
			showExtensionSelector: vi.fn(async () => undefined),
			showExtensionEditor: vi.fn(async () => undefined),
			showStatus: vi.fn(),
			showError: vi.fn(),
		};
		const host = bindInteractiveModeTsp(mode, {
			getLogDirectory: () => "/tmp",
			getToastHost: () => undefined,
			onHomeSelect: () => {},
			onHomeAttach: () => {},
		});
		const bridgeHost = (
			host as unknown as {
				bridge: {
					host: {
						onOpenTabJump?: (options?: { focusHidden?: boolean }) => void;
						onSelectTab: (id: string) => void;
					};
				};
			}
		).bridge.host;
		bridgeHost.onOpenTabJump?.();
		bridgeHost.onOpenTabJump?.({ focusHidden: true });
		bridgeHost.onSelectTab(TAB_BAR_MORE_ID);
		expect(showTabJump).toHaveBeenCalledTimes(3);
		expect(showTabJump).toHaveBeenNthCalledWith(1, undefined);
		expect(showTabJump).toHaveBeenNthCalledWith(2, { focusHidden: true });
		expect(showTabJump).toHaveBeenNthCalledWith(3, { focusHidden: true });
		expect(handleTabJumpShortcut).not.toHaveBeenCalled();
		expect(activateTabById).not.toHaveBeenCalled();
	});

	it.each([48, 120])(
		"keeps a deferred tab alive from the strip and Board without switching focus at %i columns",
		(cols) => {
			const { session, editor, footerData, context } = makeDockInput();
			const viewport = { ...context, cols };
			const active = { id: "active", title: "Notes", status: "idle", unread: false, recentRank: -1 } as const;
			const deferred = {
				id: "batch:job.17",
				title: "Batch",
				status: "idle" as const,
				unread: false,
				recentRank: 0,
				deferred: { workdir: "/tmp/batch" },
				keepAlive: false,
			};
			const tabs = [active, deferred];
			const setKeepAlive = vi.fn((id: string, enabled: boolean) => {
				expect(id).toBe(deferred.id);
				deferred.keepAlive = enabled;
			});
			const homeSelection = { active: false, surface: "none", selectedIndex: 1 };
			const activateTabById = vi.fn();
			const onHomeSelect = vi.fn();
			const onHomeAttach = vi.fn();
			const mode = {
				activeTabIdForUi: active.id,
				session,
				editor,
				ui: { hasCapturingOverlay: () => false, requestRender: vi.fn() },
				footerDataProvider: footerData,
				extensionWidgetsAbove: new Map(),
				extensionWidgetsBelow: new Map(),
				widgetPanelState: () => undefined,
				tabManager: { get: (id: string) => tabs.find((tab) => tab.id === id), setKeepAlive },
				getTabBarModel: (): TabBarModel => ({
					activeId: homeSelection.active ? "home" : active.id,
					home: { id: "home", label: "Home" },
					tabs,
				}),
				homeSelection,
				getHomeViewModel: () => ({
					version: "test",
					workdir: "/tmp",
					selectedIndex: homeSelection.selectedIndex,
					nonIdleOnly: false,
					workingCount: 0,
					waitingCount: 0,
					agents: tabs.map((tab) => ({ card: { ...tab, tokens: null, contextWindow: 0 }, messages: [] })),
				}),
				activateTabById,
			};
			const { bridge } = bindInteractiveModeTsp(mode, {
				getLogDirectory: () => "/tmp",
				getToastHost: () => undefined,
				onHomeSelect,
				onHomeAttach,
			});
			const flatten = (nodes: readonly TspNode[]): TspNode[] => nodes.flatMap((n) => [n, ...flatten(n.c ?? [])]);
			const chat = bridge.buildInlineDocument(viewport, []);
			const chips = flatten(chat.layer!);
			expect(chips.find((n) => n.id === "mpi.tabs.home")?.p?.actions).toEqual({ click: "select-tab:home" });
			const chip = chips.find((n) => n.p?.title === deferred.title)!;
			const actions = chip.p?.actions as { menu: { id: string }[] };
			expect(actions.menu).toEqual([{ id: "keep-alive", label: "Keep alive", checked: false }]);
			const menuEvent = { ev: "action", sf: "mpi-main", id: chip.id, act: actions.menu[0]!.id, checked: true };
			bridge.handleTspEvent(menuEvent);
			expect(setKeepAlive).toHaveBeenCalledWith(deferred.id, true);
			expect(bridge.buildInlineDocument(viewport, []).focusId).toBe(TSP_EDITOR_NODE_ID);

			homeSelection.active = true;
			homeSelection.surface = "agents";
			const board = () => bridge.buildScreenDocument(viewport)!;
			const screen = board();
			expect(flatten(screen.layer!).find((n) => n.id === chip.id)?.p?.actions).toMatchObject({
				menu: [{ checked: true }],
			});
			expect(flatten(screen.layer!).find((n) => n.id === chip.id)?.c).toContainEqual(
				expect.objectContaining({ k: "icon", p: expect.objectContaining({ aria: "Keep alive" }) }),
			);
			const agents = flatten(screen.main!);
			const row = agents.find((n) => n.p?.role === "mpi.agents.row.selected")!;
			expect(row.c).toContainEqual(
				expect.objectContaining({ k: "badge", p: expect.objectContaining({ text: "Keep alive" }) }),
			);
			const toggle = agents.find((n) => n.k === "switch")!;
			expect(toggle.p).toMatchObject({ label: "Keep alive", on: true });

			tabs.reverse();
			const other = flatten(board().main!).find((n) => n.k === "switch")!;
			expect(other.id).not.toBe(toggle.id);
			expect(other.p?.on).toBe(false);
			const change = { ev: "change", sf: "mpi-home", id: toggle.id, value: false };
			bridge.handleTspEvent(change);
			expect(setKeepAlive).toHaveBeenLastCalledWith(deferred.id, false);
			expect(flatten(board().main!).some((n) => n.p?.text === "Keep alive")).toBe(false);
			bridge.handleTspEvent({ ...menuEvent, sf: "mpi-home" });
			expect(deferred.keepAlive).toBe(true);
			tabs.shift();
			bridge.handleTspEvent(change);
			expect(setKeepAlive).toHaveBeenCalledTimes(3);
			expect(activateTabById).not.toHaveBeenCalled();
			expect(onHomeSelect).not.toHaveBeenCalled();
			expect(onHomeAttach).not.toHaveBeenCalled();
		},
	);

	it("shares visible session snapshots across chat, launcher and agents without projecting background histories", () => {
		const { session, editor, footerData, context } = makeDockInput();
		const getContextUsage = vi.fn(session.getContextUsage);
		const backgroundUsage = vi.fn(() => {
			throw new Error("projected background history");
		});
		const messages = Array.from({ length: 500 }, () => ({ role: "user", content: "old", timestamp: 1 }));
		Object.defineProperty(messages, 0, {
			get: () => {
				throw new Error("read old history");
			},
		});
		messages.push({ role: "user", content: "Review\n\x1b[31mparser\x1b[0m", timestamp: 2 });
		messages.push({ role: "system", content: "not a user prompt", timestamp: 3 });
		const background = { ...session, messages, getContextUsage: backgroundUsage, thinkingLevel: "high" };
		const homeSelection = { active: false, surface: "none" };
		const title = "Parser regression with full title";
		const getHomeViewModel = vi.fn(() => ({
			version: "test",
			workdir: "/tmp",
			selectedIndex: 0,
			nonIdleOnly: false,
			workingCount: 1,
			waitingCount: 0,
			agents: [
				{ card: { id: "b", title, status: "thinking", tokens: 32_000, contextWindow: 200_000 }, messages: [] },
			],
		}));
		const mode = {
			activeTabIdForUi: "a",
			session: { ...session, getContextUsage, messages: [] },
			tabManager: {
				get: (id: string) =>
					id === "b"
						? {
								runtime: { cwd: "/tmp/background", session: background },
								workingStartedAt: new Date(Date.now() - 65_000).toISOString(),
							}
						: undefined,
			},
			getTabBarModel: (): TabBarModel => ({
				activeId: homeSelection.active ? "home" : "a",
				home: { id: "home", label: "MixCode Home" },
				tabs: [
					{ id: "a", title: "Active", status: "idle", unread: false, recentRank: -1 },
					{ id: "b", title, status: "thinking", unread: false, recentRank: 0 },
					{ id: "c", title: "Restoring", status: "loading", unread: false, recentRank: -1 },
				],
			}),
			footerDataProvider: footerData,
			editor,
			extensionWidgetsAbove: new Map(),
			extensionWidgetsBelow: new Map(),
			widgetPanelState: () => undefined,
			homeSelection,
			getHomeViewModel,
			tabsWorkdir: "/tmp",
			version: "test",
		};
		const { bridge } = bindInteractiveModeTsp(mode, {
			getLogDirectory: () => "/tmp",
			getToastHost: () => undefined,
			onHomeSelect: vi.fn(),
			onHomeAttach: vi.fn(),
		});
		const render = () => {
			const doc = homeSelection.active
				? bridge.buildScreenDocument(context)!
				: bridge.buildInlineDocument(context, []);
			return doc.layer![0]!.c![0]!.c!;
		};
		const chips = render();
		expect(cardText(chips[1]!)).toContain("24k / 200k");
		expect(cardText(chips[3]!)).toBe("Restoring\nLoading");
		for (const surface of ["none", "home", "agents"]) {
			homeSelection.active = surface !== "none";
			homeSelection.surface = surface;
			const chip = render()[2]!;
			expect(chip.p?.actions).toEqual({
				click: "select-tab:b",
				menu: [{ id: "keep-alive", label: "Keep alive", checked: false }],
			});
			const preview = cardText(chip);
			for (const value of [
				title,
				"Thinking",
				"1m 05s",
				"/tmp/background",
				"claude-sonnet-4-5",
				"high",
				"200k",
				"Review parser",
			]) {
				expect(preview).toContain(value);
			}
			expect(preview).not.toContain("not a user prompt");
			if (surface === "agents") expect(preview).toContain("32k");
		}
		expect(getHomeViewModel).toHaveBeenCalledTimes(1);
		messages.push({ role: "user", content: "Check new branch", timestamp: 4 });
		expect(cardText(render()[2]!)).toContain("Check new branch");
		expect(backgroundUsage).not.toHaveBeenCalled();
		expect(getContextUsage).toHaveBeenCalledTimes(1);
	});
});

describe("TspChatProjector", () => {
	it("folds long prompts independently without losing Markdown across streams and tab switches", () => {
		const sm = SessionManager.inMemory("/tmp/project");
		const source = `**Review**\n\n${"检查这个长段落，保留原文。".repeat(100)}`;
		sm.appendMessage({ role: "user", content: "Short prompt", timestamp: 1 });
		sm.appendMessage({ role: "user", content: source, timestamp: 2 });
		sm.appendMessage({ role: "user", content: "line\n".repeat(30), timestamp: 3 });
		const projector = new TspChatProjector();
		const input = {
			session: makeFakeSession(sm),
			context: makeContext(),
			tabId: "prompts",
			toolOutputExpanded: false,
			hideThinkingBlock: false,
		};
		const initial = projector.project(input);
		expect(initial.nodes[0]?.c).toHaveLength(1);
		const prompt = initial.nodes[1]!;
		expect(prompt.c?.[0]?.p).toMatchObject({ text: source, role: "mpi.prompt.preview" });
		const button = prompt.c![1]!;
		expect(button.p?.text).toBe("Show more");
		const action = { ev: "action", sf: "mpi-main", id: button.id, act: "toggle-prompt" } as const;
		expect(projector.handleComponentEvent(input.tabId, action)).toBe(true);
		projector.project({ ...input, tabId: "other" });
		expect(projector.handleComponentEvent("other", action)).toBe(false);
		const expanded = projector.project({ ...input, streamingMessage: fauxAssistantMessage("Checking") });
		expect(expanded.nodes[1]?.c?.[0]?.p?.text).toBe(source);
		expect(expanded.nodes[1]?.c?.[0]?.p?.role).not.toBe("mpi.prompt.preview");
		expect(expanded.nodes[1]?.c?.[1]?.p?.text).toBe("Show less");
		expect(expanded.nodes[2]?.c?.[1]?.p?.text).toBe("Show more");
		expect(expanded.scrollTargets[1]!.approxLines).toBeGreaterThan(initial.scrollTargets[1]!.approxLines);
		expect(projector.handleComponentEvent(input.tabId, action)).toBe(true);
		expect(projector.project(input).nodes[1]?.c?.[0]?.p?.role).toBe("mpi.prompt.preview");
	});

	it("applies the link URL setting to cached and streaming Markdown without changing code or stored text", () => {
		const sm = SessionManager.inMemory("/tmp/project");
		const link = "[docs](README.md)";
		const source = `\`${link}\` and ${link}`;
		sm.appendMessage({ role: "user", content: source, timestamp: 1 });
		sm.appendMessage(fauxAssistantMessage(source));
		const session = makeFakeSession(sm);
		const settings = SettingsManager.inMemory();
		Object.assign(session, { settingsManager: settings });
		const projector = new TspChatProjector();
		const input = {
			session,
			context: makeContext(),
			tabId: "links",
			toolOutputExpanded: false,
			hideThinkingBlock: false,
		};
		const texts = (streamingMessage?: AssistantMessage) =>
			projector
				.project({ ...input, streamingMessage })
				.nodes.flatMap((node) => node.c?.filter((child) => child.k === "md").map((child) => child.p?.text) ?? []);
		expect(texts()).toEqual([source, source]);
		settings.setShowLinkUrls(true);
		const annotated = `${source} (\`README.md\`)`;
		expect(texts()).toEqual([annotated, annotated]);
		expect(texts(fauxAssistantMessage("[web](https://example.org)"))).toEqual([
			annotated,
			annotated,
			"[web](https://example.org) (`https://example.org`)",
		]);
		settings.setShowLinkUrls(false);
		expect(texts()).toEqual([source, source]);
	});

	it("shows one native live compaction notice above retained messages, not on replay or another tab", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage({ role: "user", content: "Summarized", timestamp: 1 });
		const kept = sm.appendMessage({ role: "user", content: "Kept", timestamp: 2 });
		const tokensBefore = 42_000;
		const summary = sm.appendCompaction("Summary", kept, tokensBefore);
		const later = sm.appendMessage({ role: "user", content: "Later", timestamp: 4 });
		const notice = new CompactedHistoryNoticeComponent(tokensBefore);
		const keptComponent = new UserMessageComponent("Kept", undefined, 1, [], kept);
		const summaryComponent = new CompactionSummaryMessageComponent({
			role: "compactionSummary",
			summary: "Summary",
			tokensBefore,
			timestamp: 3,
		});
		const laterComponent = new UserMessageComponent("Later", undefined, 1, [], later);
		const transcript = [keptComponent, summaryComponent, laterComponent];
		const projector = new TspChatProjector();
		const input = {
			session: makeFakeSession(sm),
			tabId: "live",
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: { ...makeContext(), cols: 42 },
		};
		const live = { ...input, chatContainerChildren: [notice, ...transcript] };
		const frame = projector.project(live);
		const entryIds = [kept, summary, later].map((id) => `t.live.e.${id}`);
		expect(frame.nodes.slice(1).map((node) => node.id)).toEqual(entryIds);
		expect(frame.settleIds).toEqual(entryIds);
		expect(frame.nodes[0]).toMatchObject({
			k: "card",
			p: { head: "[earlier messages compacted]", chatPart: "notice" },
			c: [{ k: "text" }],
		});
		const text = frame.nodes[0]?.c?.[0]?.p?.text;
		expect(text).toContain(`${tokensBefore.toLocaleString()} tokens`);
		expect(text).toContain("summary below. /tree shows the full history.");
		expect(frame.scrollTargets[0]?.id).toBe(frame.nodes[0]?.id);
		expect(projector.project(live).nodes).toEqual(frame.nodes);

		const other = SessionManager.inMemory();
		other.appendMessage({ role: "user", content: "Nothing kept", timestamp: 1 });
		const only = other.appendCompaction("No retained messages", null, 500);
		const switched = projector.project({ ...input, session: makeFakeSession(other), tabId: "other" });
		expect(switched.nodes.map((node) => node.id)).toEqual([`t.other.e.${only}`]);
		expect(projector.project(live).nodes).toEqual(frame.nodes);

		const replay = projector.project({
			...input,
			chatContainerChildren: [...transcript, new Text("Session compacted 1 time", 0, 0)],
		});
		expect(replay.nodes.slice(0, 3).map((node) => node.id)).toEqual(entryIds);
		expect(replay.nodes.slice(3)).toMatchObject([
			{ k: "row", c: [{ k: "icon" }, { k: "text", p: { text: "Session compacted 1 time" } }] },
		]);
	});

	it("lets Tern group top-level tools and thought replies while preserving answers and failures across redraws", () => {
		const { session, editor, footerData, context } = makeDockInput();
		const sm = session.sessionManager;
		sm.appendMessage({ role: "user", content: "Check the files", timestamp: 1 });
		for (const id of ["first", "second", "third"]) {
			sm.appendMessage(
				fauxAssistantMessage(
					[fauxThinking(id === "second" ? "  " : id), fauxToolCall("read", { path: id }, { id })],
					{
						stopReason: "toolUse",
					},
				),
			);
			sm.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [fauxText(`${id} output`)],
				isError: false,
				timestamp: 5000,
				durationMs: 250,
			});
		}
		sm.appendMessage(fauxAssistantMessage([fauxThinking("Verify"), fauxText("All three files are present.")]));
		sm.appendMessage(
			fauxAssistantMessage([fauxThinking(""), fauxText("Retry")], { stopReason: "error", errorMessage: "Offline" }),
		);
		const mode = {
			activeTabIdForUi: "a",
			session,
			editor,
			ui: { hasCapturingOverlay: () => false },
			footerDataProvider: footerData,
			extensionWidgetsAbove: new Map(),
			extensionWidgetsBelow: new Map(),
			widgetPanelState: () => undefined,
			getTabBarModel: () => undefined,
			homeSelection: { active: false },
			toolOutputExpanded: false,
			hideThinkingBlock: false,
		};
		const { bridge } = bindInteractiveModeTsp(mode, {
			getLogDirectory: () => "/tmp",
			getToastHost: () => undefined,
			onHomeSelect: vi.fn(),
			onHomeAttach: vi.fn(),
		});
		const render = () => bridge.buildInlineDocument(context, []);
		const doc = render();
		const [prompt, thought, first, second, nextThought, third, answer, failure] = doc.main!;
		expect(doc.main).toHaveLength(8);
		expect(prompt?.p?.chatPart).toBe("prompt");
		for (const step of [thought, nextThought]) {
			expect(step).toMatchObject({ k: "col", p: { chatPart: "reply" }, c: [{ p: { chatPart: "thought" } }] });
		}
		expect([first, second, third].map((node) => node?.p?.target)).toEqual(["first", "second", "third"]);
		for (const tool of [first, second, third]) {
			expect(tool).toMatchObject({
				k: "tool",
				p: { status: "done", at: 4750, took: 250, collapsible: true, collapsed: true },
			});
		}
		expect(answer?.c).toMatchObject([
			{ p: { chatPart: "thought" } },
			{ p: { text: "All three files are present." } },
		]);
		expect(failure?.c?.at(-1)?.p?.role).toBe("omp.error");
		expect(doc.settleIds).toEqual(doc.main!.map((node) => node.id));
		const differ = new TspDocumentDiffer("mpi-main");
		differ.diff(doc);
		for (const collapsed of [false, true]) {
			bridge.handleTspEvent({ ev: "toggle", sf: "mpi-main", id: second!.id, collapsed });
			expect(differ.diff(render())).toContainEqual(["set", second!.id, { collapsed }]);
			expect(differ.diff(render())).toEqual([]);
		}
		mode.toolOutputExpanded = true;
		expect(
			render()
				.main?.filter((node) => node.k === "tool")
				.map((node) => node.p?.collapsed),
		).toEqual([false, false, false]);
	});

	it("presents adjacent file reads as one native step per prompt with independent file disclosures", () => {
		const sm = SessionManager.inMemory();
		const projector = new TspChatProjector();
		const input = {
			session: makeFakeSession(sm),
			tabId: "reads",
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		};
		const differ = new TspDocumentDiffer("mpi-main");
		const render = () => {
			const frame = projector.project(input);
			const ops = differ.diff({ main: frame.nodes, settleIds: frame.settleIds });
			return { ...frame, ops, reads: frame.nodes.filter((node) => node.k === "tool") };
		};
		for (const turn of [1, 2, 3]) {
			sm.appendMessage({ role: "user", content: `Check ${turn}`, timestamp: Date.now() });
			const paths = turn === 2 ? ["src/index.ts", "lib/index.ts"] : ["src/main.ts", "src/config.ts"];
			const calls = paths.map((path, i) => fauxToolCall("read", { path }, { id: `${turn}-${i}` }));
			sm.appendMessage(fauxAssistantMessage([fauxThinking("Inspect files"), ...calls], { stopReason: "toolUse" }));
			const pending = render();
			expect(pending.reads).toHaveLength(turn);
			const step = pending.reads.at(-1)!;
			expect(step.p).toMatchObject({
				name: "read",
				role: "omp.tool.read",
				frame: "inline",
				status: "running",
				target: turn === 2 ? "src/index.ts, lib/index.ts" : "main.ts, config.ts",
			});
			expect(pending.settleIds).not.toContain(step.id);
			for (const call of [...calls].reverse()) {
				sm.appendMessage({
					role: "toolResult",
					toolCallId: call.id,
					toolName: "read",
					content: [fauxText(`Contents ${call.id}`)],
					timestamp: Date.now(),
					isError: call.id === "2-1",
				});
			}
			sm.appendMessage(fauxAssistantMessage(`Answer ${turn}`));
			const done = render();
			const group = done.reads.at(-1)!;
			expect(group.id).toBe(step.id);
			expect(group.p?.status).toBe(turn === 2 ? "error" : "done");
			expect(group.c?.map((node) => node.p?.head)).toEqual(paths.map((t) => [{ t, href: resolve(sm.getCwd(), t) }]));
			expect(group.c?.map((node) => node.c?.[0]?.p?.text)).toEqual(calls.map((call) => `Contents ${call.id}`));
			expect(done.nodes.at(-1)?.c?.[0]?.p?.text).toBe(`Answer ${turn}`);
			expect(done.settleIds).toEqual(done.nodes.map((node) => node.id));
			expect(done.scrollTargets.filter((target) => target.id === group.id)).toHaveLength(1);
			expect(render().ops).toEqual([]);
		}
		const file = render().reads[0]!.c![0]!;
		projector.handleToggle(file.id, false);
		const expanded = render();
		expect(expanded.ops).toContainEqual(["set", file.id, { collapsed: false }]);
		expect(expanded.reads[2]?.c?.[0]?.p?.collapsed).toBe(true);
	});

	it("keeps interleaved streaming and pending calls at the same level as settled calls", () => {
		const sm = SessionManager.inMemory();
		const projector = new TspChatProjector();
		const message = fauxAssistantMessage(
			[
				fauxText("Before"),
				fauxToolCall("read", { path: "one" }, { id: "a" }),
				fauxText("Between"),
				fauxToolCall("read", { path: "two" }, { id: "b" }),
				fauxText("After"),
			],
			{ stopReason: "toolUse" },
		);
		const input = {
			session: makeFakeSession(sm),
			tabId: "chat",
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		};
		const stream = projector.project({ ...input, streamingMessage: message });
		sm.appendMessage(message);
		const pending = projector.project(input);
		for (const id of ["a", "b"]) {
			sm.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [fauxText(id)],
				timestamp: 5100,
				isError: id === "b",
			});
		}
		for (const frame of [stream, pending, projector.project(input), projector.project(input)]) {
			expect(frame.nodes.map((node) => node.k)).toEqual(["col", "tool", "col", "tool", "col"]);
			expect(frame.nodes.filter((node) => node.k === "col").map((node) => node.c?.[0]?.p?.text)).toEqual([
				"Before",
				"Between",
				"After",
			]);
			const tools = frame.nodes.filter((node) => node.k === "tool");
			const settled = frame !== stream && frame !== pending;
			expect(tools.map((tool) => tool.p?.status)).toEqual(settled ? ["done", "error"] : ["running", "running"]);
			expect(frame.settleIds).toEqual(settled ? frame.nodes.map((node) => node.id) : []);
			expect(frame.scrollTargets.map((target) => target.id)).toEqual(
				frame.nodes.map((node) => (node.k === "tool" ? node.id : node.c![0]!.id)),
			);
		}
	});

	it("projects user, assistant thinking/markdown, tool diff/image, bash, and custom extension rows", () => {
		const sm = SessionManager.inMemory("/tmp/project");
		sm.appendMessage({ role: "user", content: "Fix the parser", timestamp: Date.now() });
		sm.appendMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Inspecting edge cases" },
				{ type: "text", text: "Here is the fix:\n```ts\nconst x = 1;\n```" },
				{ type: "toolCall", id: "tc-edit", name: "edit", arguments: { path: "src/a.ts" } },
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
			stopReason: "toolUse",
			timestamp: Date.now(),
		});
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "tc-edit",
			toolName: "edit",
			content: [
				{ type: "text", text: "Updated src/a.ts" },
				{ type: "image", data: Buffer.from("pngdata").toString("base64"), mimeType: "image/png" },
			],
			isError: false,
			details: { diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new" },
			timestamp: Date.now(),
		});
		sm.appendMessage({
			role: "bashExecution",
			command: "npm test",
			output: "ok 1\n",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: Date.now(),
		});

		const blobs = new Map<string, string>();
		const customComp: Component = {
			render: () => ["custom-tool-line-1", "custom-tool-line-2"],
			invalidate: () => {},
		};
		const activeTools = new Map<string, ActiveToolSnapshot>([
			[
				"tc-custom",
				{
					toolCallId: "tc-custom",
					toolName: "custom_ext_tool",
					args: { q: "demo" },
					isPartial: true,
					customComponent: customComp,
				},
			],
		]);
		const streaming: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Still reasoning..." },
				{ type: "text", text: "Streaming reply" },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		const projector = new TspChatProjector();
		const res = projector.project({
			session: makeFakeSession(sm),
			tabId: "tab-1",
			streamingMessage: streaming,
			activeTools,
			toolOutputExpanded: false,
			hideThinkingBlock: true,
			context: makeContext(blobs),
		});

		const promptNode = res.nodes.find((n) => n.p?.chatPart === "prompt");
		expect(promptNode?.k).toBe("card");
		expect(promptNode?.p?.role).toBe("omp.user");

		const settledReply = res.nodes.find((n) => n.p?.chatPart === "reply" && n.id.startsWith("t.tab-1.e."));
		expect(settledReply).toBeDefined();
		expect(settledReply?.c?.[1]?.p?.text).toContain("Here is the fix");
		const thought = settledReply?.c?.find((n) => n.p?.chatPart === "thought");
		expect(thought?.p?.collapsed).toBe(true);
		expect(thought?.p?.live).toBeUndefined();

		const toolNode = res.nodes.find((n) => n.k === "tool" && n.p?.name === "edit");
		expect(toolNode?.p?.status).toBe("done");
		expect(toolNode?.c?.some((c) => c.k === "diff")).toBe(true);
		expect(toolNode?.c?.some((c) => c.k === "image")).toBe(true);
		expect(blobs.size).toBe(1);

		// Toggle fold updates subsequent projection.
		projector.handleToggle(toolNode!.id, false);
		const afterToggle = projector.project({
			session: makeFakeSession(sm),
			tabId: "tab-1",
			toolOutputExpanded: false,
			hideThinkingBlock: true,
			context: makeContext(),
		});
		const toggledTool = afterToggle.nodes.find((n) => n.id === toolNode!.id);
		expect(toggledTool?.p?.collapsed).toBe(false);

		// Streaming reply uses a stable turn alias (`t.tab-1.m.<seq>`), respects hideThinkingBlock, and is NOT in settleIds.
		const streamNode = res.nodes.find((n) => n.id.startsWith("t.tab-1.m."));
		expect(streamNode).toBeDefined();
		const streamThought = streamNode?.c?.find((c) => c.p?.chatPart === "thought");
		expect(streamThought?.p?.live).toBe(true);
		expect(streamThought?.p?.collapsed).toBe(true);
		expect(res.settleIds).not.toContain(streamNode!.id);

		// Custom extension tool uses canonical call ID and falls back to rows inside a tool node.
		const customTool = res.nodes.find((n) => n.id === "t.tab-1.tool.tc-custom");
		expect(customTool?.k).toBe("tool");
		expect(customTool?.p?.collapsible).toBe(true);
		expect(customTool?.p?.title).toBe("custom_ext_tool");
		expect(customTool?.c?.[0]?.k).toBe("rows");
		expect(customTool?.c?.[0]?.p?.lines).toEqual(["custom-tool-line-1", "custom-tool-line-2"]);
	});
});

describe("TspDockProjector and MixcodePromptEditor native edit/undo/send", () => {
	it("projects tabs top row, native editor, footer segments, and handles edit/undo/send/tab select", () => {
		const sm = SessionManager.inMemory("/tmp/demo");
		const session = makeFakeSession(sm);
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "feat/tsp",
			getExtensionStatuses: () => new Map([["sync", "synced"]]),
			getAvailableProviderCount: () => 2,
			onBranchChange: () => () => {},
		};
		const fakeTui = { requestRender: vi.fn() } as unknown as TUI;
		const editor = new MixcodePromptEditor(fakeTui, getEditorTheme(), KeybindingsManager.create());
		editor.setText("hello world");

		const tabBarModel: TabBarModel = {
			activeId: "t1",
			home: { id: "__home__", label: "Home" },
			tabs: [
				{ id: "t1", title: "Alpha", status: "running", unread: false, recentRank: -1 },
				{ id: "t2", title: "Beta", status: "idle", unread: true, waiting: true, recentRank: 0 },
			],
		};

		const richCtx: TspRenderContext = {
			...makeContext(),
			capabilities: normalizeTspCapabilities({
				r: "hello",
				v: 1,
				cols: 120,
				dark: true,
				hour12: false,
				kinds: [
					"col",
					"row",
					"text",
					"icon",
					"spinner",
					"shimmer",
					"elapsed",
					"meter",
					"editor",
					"button",
					"status",
					"seg",
					"kbd",
					"rows",
				],
			}),
		};
		const startedAtMs = Date.now() - 14_000;
		const dockProjector = new TspDockProjector();
		const res = dockProjector.project({
			session,
			footerData,
			tabBarModel,
			editor,
			workingMessage: "Thinking... (esc to interrupt)",
			workingStartedAtMs: startedAtMs,
			pendingMessages: [{ kind: "follow-up", text: "follow-up 1" }],
			inlineWidgets: [{ id: "w1", component: { render: () => ["Widget line"], invalidate: () => {} } }],
			isBusy: true,
			composerFocused: true,
			context: richCtx,
		});

		const queueNode = res.dockNodes.find((n) => n.id === "mpi.dock.queue");
		expect(queueNode?.p?.role).toBe("omp.queue");
		const firstQueueItem = queueNode?.c?.[0];
		expect(firstQueueItem?.k).toBe("row");
		expect(firstQueueItem?.p?.role).toBe("omp.queue.item");
		expect(firstQueueItem?.c?.some((c) => c.id === "mpi.dock.queue.edit" && c.p?.role === "omp.queue.edit")).toBe(
			true,
		);

		const widgetsNode = res.dockNodes.find((n) => n.id === "mpi.dock.widgets");
		expect(widgetsNode?.p?.role).toBe("mpi.dock.widgets");

		const activityNode = res.dockNodes.find((n) => n.id === "mpi.dock.activity");
		expect(activityNode?.p?.role).toBe("omp.hud.activity");
		const workingRow = activityNode?.c?.find((n) => n.id === "mpi.dock.working");
		expect(workingRow?.p?.role).toBe("omp.working");
		expect(workingRow?.c?.[0]).toMatchObject({ k: "spinner", p: { style: "starburst", tone: "accent" } });
		expect(workingRow?.c?.find((n) => n.id === "mpi.dock.working.text")?.k).toBe("shimmer");
		expect(workingRow?.c?.find((n) => n.id === "mpi.dock.working.text")?.p?.text).toBe("Thinking...");
		expect(workingRow?.c?.find((n) => n.id === "mpi.dock.working.sep")?.p?.role).toBe("omp.working.sep");
		const elapsedNode = workingRow?.c?.find((n) => n.k === "elapsed");
		expect(elapsedNode?.k).toBe("elapsed");
		expect(Number(elapsedNode?.p?.age)).toBeGreaterThanOrEqual(13_500);
		const workingHint = activityNode?.c?.find((n) => n.id === "mpi.dock.working.hint");
		expect(workingHint?.p?.actions).toEqual({ click: "stop-turn" });
		expect(workingHint?.c?.[0]).toMatchObject({ k: "kbd", p: { keys: ["Esc"] } });
		expect(workingHint?.c?.[1]?.p?.text).toBe("Stop");
		expect(activityNode?.p?.mark).toBe("thinking");
		expect(workingRow?.p?.aria).toBe("Thinking...");

		// Re-projecting the same active run keeps the elapsed `age` frozen (zero diff churn during streaming).
		const resSameRun = dockProjector.project({
			session,
			footerData,
			tabBarModel,
			editor,
			workingMessage: "Thinking... (esc to interrupt)",
			workingStartedAtMs: startedAtMs,
			isBusy: true,
			composerFocused: true,
			context: richCtx,
		});
		const elapsedSameRun = resSameRun.dockNodes
			.find((n) => n.id === "mpi.dock.activity")
			?.c?.find((n) => n.id === "mpi.dock.working")
			?.c?.find((n) => n.k === "elapsed");
		expect(elapsedSameRun?.id).toBe(elapsedNode?.id);
		expect(elapsedSameRun?.p?.age).toBe(elapsedNode?.p?.age);

		const retryRes = dockProjector.project({
			session: { ...session, isRetrying: true } as unknown as AgentSession,
			footerData,
			tabBarModel,
			editor,
			workingMessage: "Retrying (1/3) in 4s... (esc to cancel)",
			workingStartedAtMs: startedAtMs,
			isBusy: true,
			composerFocused: true,
			context: richCtx,
		});
		const retryActivity = retryRes.dockNodes.find((n) => n.id === "mpi.dock.activity");
		const retryRow = retryActivity?.c?.find((n) => n.id === "mpi.dock.working");
		expect(retryRow?.p?.role).toBe("omp.hint.retry");
		expect(retryRow?.c?.[0]).toMatchObject({ k: "icon", p: { name: "clock" } });
		expect(retryRow?.c?.find((n) => n.id === "mpi.dock.working.text")?.k).toBe("text");
		expect(retryActivity?.c?.[1]?.p?.actions).toEqual({ click: "stop-turn" });

		// Clicking `omp.queue.edit` invokes `onEditQueue`.
		const onEditQueue = vi.fn();
		expect(
			dockProjector.handleEvent({ ev: "action", sf: "s1", id: "mpi.dock.queue.edit", act: "edit-queue" }, editor, {
				onSelectTab: () => {},
				onSendPrompt: () => {},
				onEditQueue,
			}),
		).toBe(true);
		expect(onEditQueue).toHaveBeenCalledTimes(1);

		// Top-pinned Multi-Tab strip returned for `layer` mounting, with Home and native `spinner` on running tabs.
		expect(res.tabBarNode?.id).toBe("mpi.tabbar.wrap");
		expect(res.tabBarNode?.p?.role).toBe("mpi.tabbar.wrap");
		const tabsChild = res.tabBarNode?.c?.[0];
		expect(tabsChild?.id).toBe(TSP_TABS_NODE_ID);
		expect(tabsChild?.k).toBe("row");
		const tabRows = tabsChild?.c ?? [];
		expect(tabRows.map((t) => t.id)).toEqual([
			`${TSP_TABS_NODE_ID}.home`,
			`${TSP_TABS_NODE_ID}.tab.t1`,
			`${TSP_TABS_NODE_ID}.tab.t2`,
		]);
		expect(tabRows[1]?.p?.role).toBe("mpi.tab.active");
		const runningSpinner = tabRows[1]?.c?.find((c) => c.k === "spinner");
		expect(runningSpinner?.p?.style).toBe("orbit");
		expect(runningSpinner?.p?.tone).toBe("pending");
		expect(tabRows[2]?.c?.find((c) => c.k === "icon")?.p).toMatchObject({ name: "clock", tone: "warning" });

		// Native editor inside Tern `omp.editor` -> `omp.composer.context` hairline meter + `omp.composer.line` + inner `omp.composer.bar`.
		expect(res.focusId).toBe(TSP_EDITOR_NODE_ID);
		const composer = res.dockNodes.find((n) => n.id === "mpi.composer");
		expect(composer?.p?.role).toBe("omp.editor");
		expect(composer?.p?.composerPart).toBeUndefined();
		const contextHairline = composer?.c?.find((n) => n.id === "mpi.composer.context.bar");
		expect(contextHairline?.k).toBe("meter");
		expect(contextHairline?.p?.role).toBe("omp.composer.context");
		expect(contextHairline?.p?.style).toBe("bar");
		const lineRow = composer?.c?.find((n) => n.p?.role === "omp.composer.line");
		const edNode = lineRow?.c?.find((n) => n.id === TSP_EDITOR_NODE_ID);
		expect(edNode?.k).toBe("editor");
		expect(edNode?.p?.text).toBe("hello world");
		expect(edNode?.p?.sendable).toBe(true);
		const barRow = composer?.c?.find((n) => n.p?.composerPart === "bar");
		expect(barRow?.p?.role).toBe("omp.composer.bar");

		// Footer segments carry path, git branch, and extension status; provider stays on the composer model button.
		const footer = res.dockNodes.find((n) => n.id === "mpi.footer");
		expect(footer?.k).toBe("status");
		const segTexts = (footer?.c ?? []).map((s: TspNode) => String(s.p?.text ?? ""));
		expect(segTexts).toContain("feat/tsp");
		expect(segTexts).not.toContain("anthropic");
		expect(segTexts.join(" ")).not.toContain("claude-sonnet-4-5");
		expect(segTexts).toContain("synced");

		// Native edit (replace "world" with "TSP"), undo, send, and tab select.
		const onSelectTab = vi.fn();
		const onSendPrompt = vi.fn();
		expect(
			dockProjector.handleEvent(
				{ ev: "edit", sf: "s1", id: TSP_EDITOR_NODE_ID, from: 6, to: 11, text: "TSP" },
				editor,
				{ onSelectTab, onSendPrompt },
			),
		).toBe(true);
		expect(editor.getText()).toBe("hello TSP");

		expect(
			dockProjector.handleEvent({ ev: "undo", sf: "s1", id: TSP_EDITOR_NODE_ID }, editor, {
				onSelectTab,
				onSendPrompt,
			}),
		).toBe(true);
		expect(editor.getText()).toBe("hello world");

		expect(
			dockProjector.handleEvent({ ev: "send", sf: "s1", id: TSP_EDITOR_NODE_ID, text: "ship it" }, editor, {
				onSelectTab,
				onSendPrompt,
			}),
		).toBe(true);
		expect(onSendPrompt).toHaveBeenCalledWith("ship it");

		expect(
			dockProjector.handleEvent({ ev: "select", sf: "s1", id: TSP_TABS_NODE_ID, item: "t2" }, editor, {
				onSelectTab,
				onSendPrompt,
			}),
		).toBe(true);
		expect(onSelectTab).toHaveBeenCalledWith("t2");
	});

	it("remounts elapsed on tab and run changes but sends no age updates within a run", () => {
		const { session, editor, footerData, context } = makeDockInput();
		const starts = new Map<string, string>();
		const mode = {
			activeTabIdForUi: "a",
			tabManager: {
				activeTab: () => ({ workingStartedAt: starts.get("b") }),
				get: (id: string) => ({ workingStartedAt: starts.get(id) }),
			},
			session: { ...session, isStreaming: true },
			footerDataProvider: footerData,
			editor,
			extensionWidgetsAbove: new Map(),
			extensionWidgetsBelow: new Map(),
			widgetPanelState: () => undefined,
			getTabBarModel: () => undefined,
			homeSelection: { active: false },
			version: "test",
		};
		const { bridge } = bindInteractiveModeTsp(mode, {
			getLogDirectory: () => "/tmp",
			getToastHost: () => undefined,
			onHomeSelect: vi.fn(),
			onHomeAttach: vi.fn(),
		});
		const differ = new TspDocumentDiffer("test");
		const render = () => {
			const { dock } = bridge.buildInlineDocument(context, []);
			const elapsed = dock
				?.find((node) => node.id === "mpi.dock.activity")
				?.c?.find((node) => node.id === "mpi.dock.working")
				?.c?.find((node) => node.k === "elapsed");
			return { elapsed, ops: differ.diff({ dock }) };
		};

		vi.useFakeTimers();
		try {
			vi.setSystemTime(10_000);
			const first = render();
			expect(first.elapsed?.p?.age).toBe(0);
			vi.setSystemTime(15_000);
			expect(render().ops).toEqual([]);
			mode.activeTabIdForUi = "b";
			const switched = render();
			expect(switched.elapsed?.p?.age).toBe(0);
			expect(switched.ops).toContainEqual(["del", first.elapsed?.id]);
			expect(switched.ops).toContainEqual(["add", switched.elapsed?.id, "mpi.dock.working", null, switched.elapsed]);

			mode.session.isStreaming = false;
			const settled = render();
			expect(settled.elapsed).toBeUndefined();
			expect(settled.ops).toContainEqual(["del", "mpi.dock.activity"]);
			expect(settled.ops).toContainEqual(["del", TSP_STOP_BTN_ID]);
			mode.session.isStreaming = true;
			expect(render().elapsed?.id).not.toBe(switched.elapsed?.id);

			starts.set("b", new Date(5_000).toISOString());
			mode.activeTabIdForUi = "a";
			expect(render().elapsed?.p?.age).toBe(0);
			starts.set("a", new Date(12_000).toISOString());
			const stamped = render();
			expect(stamped.elapsed?.p?.age).toBe(3_000);
			vi.setSystemTime(20_000);
			expect(render().ops).toEqual([]);
			starts.set("a", new Date(17_000).toISOString());
			const restarted = render();
			expect(restarted.elapsed?.p?.age).toBe(3_000);
			expect(restarted.elapsed?.id).not.toBe(stamped.elapsed?.id);
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows the live compaction boundary, exact counts on tap and no stale details across tabs", () => {
		const input = makeDockInput();
		const settingsManager = SettingsManager.inMemory({ compaction: { reserveTokens: 16_384 } });
		const session = Object.assign(input.session, { settingsManager });
		Object.defineProperty(session, "autoCompactionEnabled", { get: () => settingsManager.getCompactionEnabled() });
		const projector = new TspDockProjector();
		const render = (tabId = "a") => projector.project({ ...input, session, tabId }).dockNodes;
		const meter = () =>
			render()
				.find((n) => n.id === "mpi.composer")
				?.c?.find((n) => n.k === "meter");
		const bar = meter()!;
		expect(bar.p).toMatchObject({
			label: "12%",
			total: "200K",
			value: 0.12,
			marks: [{ at: 183616 / 200000, icon: "context.compaction" }],
			actions: { click: "toggle-context" },
		});
		expect(bar.p?.title).toContain("24,000 / 200,000 tokens");
		const tap = () =>
			projector.handleEvent({ ev: "action", sf: "mpi-main", id: bar.id, act: "toggle-context" }, input.editor, {
				onSelectTab: vi.fn(),
				onSendPrompt: vi.fn(),
			});
		expect(tap()).toBe(true);
		expect(render().find((n) => n.id === "mpi.dock.context.details")?.c?.[0]?.p?.text).toContain("183,616");
		expect(render("b").find((n) => n.id === "mpi.dock.context.details")).toBeUndefined();
		input.context.cols = 46;
		const boundary = [{ at: 183_616 / 200_000, icon: "context.compaction" }];
		expect(meter()?.p).toMatchObject({ label: "12%", total: "200K", marks: boundary });
		expect(meter()?.p?.title).toContain("183,616");
		input.context.cols = 120;
		const usage = vi.spyOn(session, "getContextUsage");
		usage.mockReturnValue({ tokens: 180_000, percent: 90, contextWindow: 200_000 });
		session.sessionManager.appendMessage({ role: "user", content: "Near limit", timestamp: 14 });
		const marked = meter()!;
		expect(marked.id).toBe(bar.id);
		expect(marked.p).toMatchObject({ label: "90%", total: "200K", value: 0.9, marks: boundary, mark: "start" });
		settingsManager.setCompactionEnabled(false);
		const plain = meter()!;
		expect(plain.id).not.toBe(marked.id);
		expect(plain.p).toMatchObject({ label: "90%", total: "200K" });
		settingsManager.setCompactionEnabled(true);
		expect(meter()?.id).toBe(marked.id);
		usage.mockReturnValue({ tokens: 10_000, percent: 1, contextWindow: 1_000_000 });
		session.sessionManager.appendMessage({ role: "user", content: "Larger window", timestamp: 15 });
		expect(meter()?.p).toMatchObject({
			label: "1%",
			total: "1.0M",
			marks: [{ at: 983_616 / 1_000_000, icon: "context.compaction" }],
		});
		settingsManager.setCompactionEnabled(false);
		expect(meter()?.p?.marks).toBeUndefined();
		expect(meter()?.p?.title).not.toContain("Auto-compact");
		usage.mockReturnValue({ tokens: null, percent: null, contextWindow: 200_000 });
		session.sessionManager.appendMessage({ role: "user", content: "After compaction", timestamp: 16 });
		expect(meter()?.p?.label).toBe("?");
		expect(meter()?.p?.value).toBeUndefined();
		settingsManager.setCompactionEnabled(true);
		input.context.cols = 46;
		usage.mockReturnValue({ tokens: 220_000, percent: 110, contextWindow: 200_000 });
		session.sessionManager.appendMessage({ role: "user", content: "Over limit", timestamp: 17 });
		expect(meter()?.p).toMatchObject({ label: "110%", total: "200K", value: 1, mark: "start" });
	});

	it("refreshes usage for busy transitions, persisted entries and routed limits, not animation frames", () => {
		const input = makeDockInput();
		let tokens = 100;
		let routedModel = { model: { contextWindow: 1_000 } };
		const getContextUsage = vi.fn(() => ({ tokens, contextWindow: routedModel.model.contextWindow }));
		const session = {
			...input.session,
			get routedModel() {
				return routedModel;
			},
			getContextUsage,
		} as unknown as AgentSession;
		const projector = new TspDockProjector();
		const meter = (isBusy: boolean) => {
			const result = projector.project({ ...input, session, isBusy });
			return result.dockNodes
				.find((node) => node.id === "mpi.composer")
				?.c?.find((node) => node.p?.role === "omp.composer.context")?.p?.value;
		};

		expect(meter(false)).toBe(0.1);
		tokens = 200;
		expect(meter(true)).toBe(0.2);
		for (let frame = 0; frame < 30; frame++) meter(true);
		expect(getContextUsage).toHaveBeenCalledTimes(2);

		tokens = 300;
		session.sessionManager.appendMessage({ role: "user", content: "new context", timestamp: 10 });
		expect(meter(true)).toBe(0.3);
		routedModel = { model: { contextWindow: 2_000 } };
		expect(meter(true)).toBe(0.15);
		tokens = 400;
		expect(meter(false)).toBe(0.2);
		expect(meter(false)).toBe(0.2);
		expect(getContextUsage).toHaveBeenCalledTimes(5);
	});

	it("keeps the full cross-tab prompt behind a single-line queue preview and a separate Edit action", () => {
		const input = makeDockInput();
		const projector = new TspDockProjector();
		const request = "Review the pending changes. ".repeat(40);
		const body = `[Swarm "Swarm #2" · Board Message #9]\n${request}`;
		const text = wrapCtlSubmitText(body, "S:review");
		const render = (message: string, cols: number) =>
			projector
				.project({
					...input,
					context: { ...input.context, cols },
					pendingMessages: [{ kind: "steer", text: message }],
				})
				.dockNodes.find((node) => node.id === "mpi.dock.queue")!.c![0]!.c!;

		for (const cols of [36, 160]) {
			const parts = render(text, cols);
			expect(parts.find((node) => node.p?.role === "mpi.queue.preview")?.p).toMatchObject({
				spans: [{ t: "[S:review]", s: "accent" }, { t: ` [Swarm #2] Board Message #9 · ${request}` }],
				title: text,
				truncate: "end",
			});
			expect(parts.at(-1)?.p).toMatchObject({ role: "omp.queue.edit", actions: { click: "edit-queue" } });
		}
		const literal = `Example: ${text}`;
		expect(render(literal, 36).find((node) => node.p?.role === "mpi.queue.preview")?.p).toMatchObject({
			text: literal.replace(/\n+/g, " "),
			title: literal,
			truncate: "end",
		});
	});

	it("folds long queues per tab, keeps Edit separate and preserves original message text", () => {
		const input = makeDockInput();
		const projector = new TspDockProjector();
		const message = "[Steer] A long literal prefix in a follow-up\nSecond line";
		const pendingMessages = [
			{ kind: "follow-up", text: message },
			{ kind: "steer", text: "Run tests" },
			{ kind: "paused", text: "Report results" },
		] as const;
		const render = (tabId: string, cols: number, count = 3) =>
			projector
				.project({
					...input,
					tabId,
					pendingMessages: pendingMessages.slice(0, count),
					context: { ...input.context, cols },
				})
				.dockNodes.find((node) => node.id === "mpi.dock.queue");
		const handlers = { onSelectTab: vi.fn(), onSendPrompt: vi.fn(), onEditQueue: vi.fn() };
		const click = (node: TspNode) => {
			const action = node.p?.actions as { click: string };
			expect(
				projector.handleEvent({ ev: "action", sf: "s1", id: node.id, act: action.click }, input.editor, handlers),
			).toBe(true);
		};
		const queue = render("a", 32)!;
		const [header] = queue.c!;
		expect(queue.c).toHaveLength(1);
		expect(header?.p?.role).toBe("mpi.queue.header");
		const toggle = header!.c![0]!;
		expect(toggle.p?.aria).toBe("Show 3 queued messages");
		expect(toggle.c?.some((node) => node.p?.text === "3 messages")).toBe(true);
		expect(header?.c?.some((node) => node.p?.text === "Paused")).toBe(true);
		click(header!.c!.find((n) => n.id === "mpi.dock.queue.edit")!);
		expect(handlers.onEditQueue).toHaveBeenCalledOnce();
		expect(render("a", 32)?.c).toHaveLength(1);
		click(toggle);
		const expanded = render("a", 32)!;
		const first = expanded.c?.[1];
		expect(expanded.c?.flatMap((item) => item.c ?? []).some((n) => n.k === "badge")).toBe(false);
		expect(first?.p?.role).toBe("omp.queue.item");
		expect(first?.c?.find((n) => n.p?.role === "mpi.queue.kind")?.p?.text).toBe("Follow-up");
		expect(first?.c?.find((n) => n.p?.role === "mpi.queue.preview")?.p).toMatchObject({
			text: message.replace("\n", " "),
			wrap: "none",
			title: message,
		});
		expect(expanded.c?.slice(1).map((item) => item.c?.find((n) => n.p?.role === "mpi.queue.kind")?.p?.text)).toEqual([
			"Follow-up",
			"Steer",
			"Paused",
		]);
		expect(render("b", 32)?.c).toHaveLength(1);
		expect(render("b", 120, 2)?.c).toHaveLength(3);
		expect(render("a", 120)?.c).toHaveLength(4);
		click(expanded.c![0]!.c![0]!);
		expect(render("a", 120)?.c).toHaveLength(1);
		expect(render("a", 120, 0)).toBeUndefined();
		expect(render("a", 120, 2)?.c).toHaveLength(3);
		expect(MPI_TSP_STYLESHEET).toContain("text-overflow: ellipsis");
	});

	it("keeps configured interrupt keys and retry styling in a narrow composer without affecting idle frames", () => {
		const input = makeDockInput();
		const projector = new TspDockProjector();
		const dock = projector.project({
			...input,
			isBusy: true,
			workingMessage: "Retrying (1/3) in 4s... (ctrl+x to cancel)",
			context: { ...input.context, cols: 46, reduceMotion: true },
		}).dockNodes;
		const activity = dock.find((n) => n.id === "mpi.dock.activity");
		expect(activity?.c?.[0]?.p?.role).toBe("omp.hint.retry");
		expect(activity?.c?.[0]?.p?.aria).toContain("Retrying");
		expect(activity?.c?.[1]?.c?.[0]?.p?.keys).toEqual(["Ctrl+X"]);
		expect(activity?.c?.[1]?.c?.[1]?.p?.text).toBe("Cancel");
		const composer = dock.find((n) => n.id === "mpi.composer");
		expect(composer?.p).toMatchObject({ tone: "pending", mark: "retry" });
		const bar = composer?.c?.find((n) => n.id === "mpi.composer.bar");
		expect(bar?.c?.find((n) => n.id === "mpi.composer.usage")).toBeUndefined();
		expect(composer?.c?.find((n) => n.k === "meter")?.p).toMatchObject({ label: "12%", total: "200K" });
		expect(bar?.c?.find((n) => n.id === TSP_STOP_BTN_ID)?.p?.actions).toEqual({ click: "stop-turn" });
		const idle = projector.project(input).dockNodes.find((n) => n.id === "mpi.composer");
		expect(idle?.p?.tone).toBeUndefined();
	});

	it("triggers caret-anchored autocomplete overlay on TSP edit and applies item on click", async () => {
		const sm = SessionManager.inMemory("/tmp/demo");
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const fakeTui = { requestRender: vi.fn() } as unknown as TUI;
		const editor = new MixcodePromptEditor(fakeTui, getEditorTheme(), KeybindingsManager.create());
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider(
				[
					{ name: "model", description: "Switch model" },
					{ name: "settings", description: "Open settings" },
				],
				"/tmp/demo",
			),
		);

		const dockProjector = new TspDockProjector();
		dockProjector.handleEvent({ ev: "edit", sf: "s1", id: TSP_EDITOR_NODE_ID, from: 0, to: 0, text: "/mo" }, editor, {
			onSelectTab: () => {},
			onSendPrompt: () => {},
		});
		await new Promise((resolve) => setTimeout(resolve, 20));

		const projected = dockProjector.project({
			session: makeFakeSession(sm),
			footerData,
			editor,
			composerFocused: true,
			context: makeContext(),
		});
		expect(projected.caretOverlay?.id).toBe(TSP_AUTOCOMPLETE_OVERLAY_ID);
		expect(projected.caretOverlay?.p?.role).toBe("omp.autocomplete");
		expect(projected.caretOverlay?.p?.anchor).toEqual({ caret: TSP_EDITOR_NODE_ID });
		expect(projected.caretOverlay?.p?.foot).toBe(`${TSP_AUTOCOMPLETE_OVERLAY_ID}.foot`);
		const acListNode = projected.caretOverlay?.c?.find((n) => n.id === `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list`);
		expect(acListNode?.p?.filter).toBe("mo");
		expect(String(acListNode?.p?.mark ?? "")).toMatch(/^col-/);
		const acFootNode = projected.caretOverlay?.c?.find((n) => n.id === `${TSP_AUTOCOMPLETE_OVERLAY_ID}.foot`);
		expect(acFootNode?.c?.find((n) => n.id === `${TSP_AUTOCOMPLETE_OVERLAY_ID}.foot.desc`)?.p?.text).toBe(
			"Switch model",
		);

		let selectedIdx = -1;
		const submitted: string[] = [];
		editor.onSubmit = (val) => submitted.push(val);
		expect(
			dockProjector.handleEvent(
				{ ev: "select", sf: "s1", id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list`, item: "ac.0" },
				editor,
				{
					onSelectTab: () => {},
					onSendPrompt: () => {},
					onSelectAutocomplete: (idx) => {
						selectedIdx = idx;
						editor.handleTspAutocompleteSelect(idx);
					},
				},
			),
		).toBe(true);
		expect(selectedIdx).toBe(0);
		expect(submitted).toEqual(["/model"]);
	});

	it("renders compact mobile autocomplete with close button and 5-line cap on phone viewports", async () => {
		const sm = SessionManager.inMemory("/tmp/demo");
		const fakeTui = { requestRender: vi.fn() } as unknown as TUI;
		const editor = new MixcodePromptEditor(fakeTui, getEditorTheme(), KeybindingsManager.create());
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider(
				[
					{ name: "model", description: "Switch model" },
					{ name: "compact", description: "Compact conversation" },
					{ name: "settings", description: "Open settings" },
					{ name: "thinking", description: "Change effort" },
					{ name: "resume", description: "Resume session" },
					{ name: "tree", description: "Browse session tree" },
				],
				"/tmp/demo",
			),
		);
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const dockProjector = new TspDockProjector();
		dockProjector.handleEvent({ ev: "edit", sf: "s1", id: TSP_EDITOR_NODE_ID, from: 0, to: 0, text: "/" }, editor, {
			onSelectTab: () => {},
			onSendPrompt: () => {},
		});
		await new Promise((resolve) => setTimeout(resolve, 20));

		// Simulate a 390x844@2x Retina phone: physical cell is 16x32px (ratio 0.5 -> ~384 CSS px).
		const phoneCaps = normalizeTspCapabilities({
			r: "hello",
			v: 1,
			cols: 48,
			cell: { w: 16, h: 32 },
			dark: true,
			hour12: false,
		});
		const phoneCtx: TspRenderContext = {
			cols: 48,
			rows: 42,
			dark: true,
			reduceMotion: false,
			hour12: false,
			capabilities: phoneCaps,
			registerBlob: () => "b0",
		};
		const projected = dockProjector.project({
			session: makeFakeSession(sm),
			footerData,
			editor,
			composerFocused: true,
			context: phoneCtx,
		});

		expect(projected.caretOverlay?.id).toBe(TSP_AUTOCOMPLETE_OVERLAY_ID);
		expect(projected.caretOverlay?.p?.mark).toBe("mobile");
		expect(projected.caretOverlay?.p?.foot).toBeUndefined();
		expect(projected.caretOverlay?.p?.actions).toEqual({ outside: "dismiss-autocomplete" });

		const mhead = projected.caretOverlay?.c?.find((n) => n.id === `${TSP_AUTOCOMPLETE_OVERLAY_ID}.mhead`);
		expect(mhead?.c?.find((n) => n.id === `${TSP_AUTOCOMPLETE_OVERLAY_ID}.mhead.t`)?.p?.text).toBe("Commands · 6");
		const closeBtn = mhead?.c?.find((n) => n.id === TSP_AUTOCOMPLETE_CLOSE_BTN_ID);
		expect(closeBtn?.p?.actions).toEqual({ click: "dismiss-autocomplete" });

		const acList = projected.caretOverlay?.c?.find((n) => n.id === `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list`);
		expect(acList?.p?.max).toEqual({ lines: 5 });
		expect(acList?.p?.mark).toBeUndefined();
		// All matches stay scrollable inside the 5-line viewport.
		expect(acList?.c?.length).toBe(6);

		// Clicking the close button dismisses autocomplete on the editor.
		expect(
			dockProjector.handleEvent(
				{ ev: "action", sf: "s1", id: TSP_AUTOCOMPLETE_CLOSE_BTN_ID, act: "dismiss-autocomplete" },
				editor,
				{
					onSelectTab: () => {},
					onSendPrompt: () => {},
					onDismissAutocomplete: () => editor.dismissTspAutocomplete(),
				},
			),
		).toBe(true);
		const afterDismiss = dockProjector.project({
			session: makeFakeSession(sm),
			footerData,
			editor,
			composerFocused: true,
			context: phoneCtx,
		});
		expect(afterDismiss.caretOverlay).toBeUndefined();
	});

	it("falls back to rows when an extension replaces the editor component", () => {
		const sm = SessionManager.inMemory("/tmp/demo");
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const customEditor = {
			getText: () => "",
			setText: () => {},
			render: () => ["[custom-editor-box]"],
			invalidate: () => {},
		};
		const dock = new TspDockProjector().project({
			session: makeFakeSession(sm),
			footerData,
			editor: customEditor as unknown as EditorComponent,
			composerFocused: true,
			context: makeContext(),
		});
		const customNode = dock.dockNodes.find((n) => n.id === "mpi.composer.custom");
		expect(customNode?.k).toBe("rows");
		expect(customNode?.p?.lines).toEqual(["[custom-editor-box]"]);
	});

	it("folds notice details by logical line and keeps toggles across resizes without hiding errors", () => {
		const projector = new TspChatProjector();
		const status = "Restored 5 tabs from the previous workspace in the project directory.";
		const details = "  reports: could not resolve the configured authorization header.\nRun /mcp to fix.";
		const input = {
			session: makeFakeSession(SessionManager.inMemory("/tmp/demo")),
			tabId: "notices",
			chatContainerChildren: [
				new ThemedText(() => status, 1, 0),
				new Spacer(1),
				new ThemedText(() => `\x1b[33mWarning: MCP servers need attention:\n${details}\x1b[0m`, 1, 0),
				new Text("Saved workspace\n3 tabs", 1, 1),
				new ThemedText(() => "Error: Restore failed\nMissing session file", 1, 0),
			],
			toolOutputExpanded: false,
			hideThinkingBlock: false,
		};
		const notices = (cols: number) =>
			projector
				.project({ ...input, context: { ...makeContext(), cols } })
				.nodes.filter((n) => n.p?.chatPart === "notice");
		const [single, warning, info, error] = notices(36);
		expect(single?.k).toBe("row");
		expect(single?.c?.[1]?.p?.text).toBe(status);
		expect(warning).toMatchObject({
			k: "card",
			p: {
				role: "omp.notice.warning",
				variant: "bare",
				head: "Warning: MCP servers need attention:",
				meta: "2 more lines",
				collapsible: true,
				collapsed: true,
			},
		});
		expect(warning?.c?.[0]?.p?.text).toBe(details);
		expect(info?.p).toMatchObject({ collapsed: true, meta: "1 more line" });
		expect(error?.p).toMatchObject({ role: "omp.notice.error", collapsed: false });
		projector.handleToggle(warning!.id, false);
		expect(notices(120)[1]).toMatchObject({ id: warning!.id, p: { collapsed: false } });
		projector.handleToggle(warning!.id, true);
		expect(notices(36)[1]?.p?.collapsed).toBe(true);
	});

	it("projects live/pending bash commands as standalone omp.jobs.run cards, bash composer bud, windowed tabs, and monospace notices", () => {
		const sm = SessionManager.inMemory("/tmp/demo");
		const fakeTui = { requestRender: vi.fn() } as unknown as TUI;
		const liveBash = new BashExecutionComponent("sleep 2 && echo hi", fakeTui, false);
		liveBash.appendOutput("step1\n");
		const pendingNoCtxBash = new BashExecutionComponent("echo secret", fakeTui, true);
		pendingNoCtxBash.appendOutput("secret\n");
		pendingNoCtxBash.setComplete(0, false);

		const hotkeysNotice: Component = {
			render: () => ["┌─────────┬──────────┐", "│ Ctrl+P  │ Commands │", "└─────────┴──────────┘"],
			invalidate: () => {},
		};
		const chatRes = new TspChatProjector().project({
			session: makeFakeSession(sm),
			tabId: "t1",
			chatContainerChildren: [liveBash, hotkeysNotice],
			pendingBashComponents: [pendingNoCtxBash],
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: {
				...makeContext(),
				capabilities: normalizeTspCapabilities({
					r: "hello",
					v: 1,
					cols: 120,
					dark: true,
					kinds: ["shell", "code", "ansi", "col", "row", "text", "badge", "spinner"],
				}),
			},
		});

		const bashCards = chatRes.nodes.filter((n) => n.p?.role === "omp.jobs.run");
		expect(bashCards.length).toBe(2);
		// Must use `code` (`lang: "bash"`), never `shell`, even when `hello.kinds` includes `"shell"`.
		expect(bashCards[0]?.c?.[0]?.k).toBe("code");
		expect(bashCards[0]?.c?.[0]?.p?.lang).toBe("bash");
		expect(bashCards[0]?.c?.[0]?.p?.text).toBe("sleep 2 && echo hi");
		expect(JSON.stringify(bashCards[0])).toContain("step1");
		expect(JSON.stringify(bashCards[0])).toContain("Running");
		expect(JSON.stringify(bashCards[1])).toContain("!! no context");

		const monoNotice = chatRes.nodes.find((n) => n.p?.role === "mpi.notice.mono");
		expect(monoNotice?.p?.wrap).toBe("none");

		// Composer bash mode (`!!echo hi`), context meter, Stop button while bash running, and windowed tab bar.
		const editor = new MixcodePromptEditor(fakeTui, getEditorTheme(), KeybindingsManager.create());
		editor.setText("!!echo hi");
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const manyTabs: TabBarModel = {
			activeId: "tab-10",
			home: { id: "__home__", label: "Home" },
			tabs: Array.from({ length: 12 }, (_, idx) => ({
				id: `tab-${idx}`,
				title: `Agent session ${idx}`,
				status: idx === 8 ? "running" : "idle",
				unread: false,
				recentRank: idx === 10 ? 0 : idx === 9 ? 1 : -1,
			})),
		};
		const dockProjector = new TspDockProjector();
		const dockRes = dockProjector.project({
			session: { ...makeFakeSession(sm), isBashRunning: true } as unknown as AgentSession,
			footerData,
			tabBarModel: manyTabs,
			editor,
			isBusy: true,
			composerFocused: true,
			context: makeContext(),
		});

		const composer = dockRes.dockNodes.find((n) => n.id === "mpi.composer");
		expect(composer?.p?.role).toBe("omp.editor.bash");
		expect(composer?.p?.composerPart).toBeUndefined();
		const lineRow = composer?.c?.find((n) => n.p?.role === "omp.composer.line");
		const modeBud = lineRow?.c?.find((n) => n.p?.role === "omp.composer.mode");
		expect(JSON.stringify(modeBud)).toContain("Bash · no context");
		const edNode = lineRow?.c?.find((n) => n.id === TSP_EDITOR_NODE_ID);
		expect(edNode?.p?.lang).toBe("bash");
		const barRow = composer?.c?.find((n) => n.p?.composerPart === "bar");
		const usageGroup = barRow?.c?.find((n) => n.id === "mpi.composer.usage");
		expect(usageGroup?.c?.[0]?.k).toBe("text");
		expect(usageGroup?.c?.[0]?.p?.text).toBe("24k / 200k · 12%");
		expect(usageGroup?.c).toHaveLength(1);
		expect(barRow?.c?.some((n) => n.id === TSP_STOP_BTN_ID)).toBe(true);

		// TUI-aligned multi-row packing fits tabs across 2 compact rows, pinning Home in its own aligned left rail,
		// with active tab, running spinner, and MRU recent rank styling (plus overflow chips when total exceeds 2 rows).
		const barChildren = dockRes.tabBarNode?.c?.[0]?.c ?? [];
		const railCol = barChildren.find((t) => t.id === `${TSP_TABS_NODE_ID}.rail`);
		expect(railCol?.p?.role).toBe("mpi.tabbar.rail");
		expect(railCol?.c?.[0]?.id).toBe(`${TSP_TABS_NODE_ID}.home`);
		const rowsCol = barChildren.find((t) => t.id === `${TSP_TABS_NODE_ID}.rows`);
		expect(rowsCol?.k).toBe("col");
		expect(dockRes.tabBarRows).toBe(2);
		const flattenedChips = (rowsCol?.c ?? []).flatMap((row) => row.c ?? []);
		expect(flattenedChips.some((t) => t.id === `${TSP_TABS_NODE_ID}.tab.tab-10`)).toBe(true);
		expect(flattenedChips.find((t) => t.id === `${TSP_TABS_NODE_ID}.tab.tab-10`)?.p?.role).toBe("mpi.tab.active");
		expect(flattenedChips.find((t) => t.id === `${TSP_TABS_NODE_ID}.tab.tab-9`)?.p?.role).toBe("mpi.tab.recent");
		const runningTabRow = flattenedChips.find((t) => t.id === `${TSP_TABS_NODE_ID}.tab.tab-8`);
		expect(
			runningTabRow?.c?.some((c) => c.k === "spinner" && c.p?.style === "orbit" && c.p?.tone === "pending"),
		).toBe(true);

		// With many tabs (35) focused in the middle, stays capped at 2 compact rows with balanced left & right overflow chips
		// (`‹ N` leading row 0 beside the Home rail, `M ›` trailing the last row, active tab always visible).
		const overflowTabs: TabBarModel = {
			activeId: "tab-16",
			home: { id: "__home__", label: "Home" },
			tabs: Array.from({ length: 35 }, (_, idx) => ({
				id: `tab-${idx}`,
				title: `Agent session ${idx}`,
				status: "idle",
				unread: false,
				recentRank: -1,
			})),
		};
		const overflowRes = dockProjector.project({
			session: { ...makeFakeSession(sm), isBashRunning: true } as unknown as AgentSession,
			footerData,
			tabBarModel: overflowTabs,
			editor,
			isBusy: true,
			composerFocused: true,
			context: makeContext(),
		});
		expect(overflowRes.tabBarRows).toBe(2);
		const overflowBarChildren = overflowRes.tabBarNode?.c?.[0]?.c ?? [];
		expect(overflowBarChildren.find((t) => t.id === `${TSP_TABS_NODE_ID}.rail`)?.c?.[0]?.id).toBe(
			`${TSP_TABS_NODE_ID}.home`,
		);
		const overflowRows = overflowBarChildren.find((t) => t.id === `${TSP_TABS_NODE_ID}.rows`)?.c ?? [];
		expect(overflowRows[0]?.c?.[0]?.id).toBe(`${TSP_TABS_NODE_ID}.more.left`);
		const overflowChips = overflowRows.flatMap((row) => row.c ?? []);
		expect(overflowChips.some((t) => t.id === `${TSP_TABS_NODE_ID}.tab.tab-16`)).toBe(true);
		expect(overflowChips.find((t) => t.id === `${TSP_TABS_NODE_ID}.tab.tab-16`)?.p?.role).toBe("mpi.tab.active");
		expect(overflowChips[overflowChips.length - 1]?.id).toBe(`${TSP_TABS_NODE_ID}.more`);
		// Calibrated width metrics + edge-only hints should pack >= 12 visible tabs across 2 rows at 120 cols (960px).
		const visibleTabCount = overflowChips.filter((t) => t.id.startsWith(`${TSP_TABS_NODE_ID}.tab.`)).length;
		expect(visibleTabCount).toBeGreaterThanOrEqual(12);

		// HiDPI physical cell widths (e.g. cell.w = 16 at 2x scale) normalize to CSS px instead of over-packing rows.
		const baseCtx = makeContext();
		const hidpiRes = dockProjector.project({
			session: { ...makeFakeSession(sm), isBashRunning: true } as unknown as AgentSession,
			footerData,
			tabBarModel: overflowTabs,
			editor,
			isBusy: true,
			composerFocused: true,
			context: { ...baseCtx, capabilities: { ...baseCtx.capabilities, cell: { w: 16, h: 32 } } },
		});
		const hidpiRows = hidpiRes.tabBarNode?.c?.[0]?.c?.find((t) => t.id === `${TSP_TABS_NODE_ID}.rows`)?.c ?? [];
		expect(hidpiRows.flatMap((row) => row.c ?? []).length).toBe(overflowChips.length);

		// When constrained to 1 row, picks the contiguous balanced window around `tab-16` with left & right overflow chips.
		const singleRowRes = dockProjector.project({
			session: { ...makeFakeSession(sm), isBashRunning: true } as unknown as AgentSession,
			footerData,
			tabBarModel: { ...overflowTabs, maxRows: 1 },
			editor,
			isBusy: true,
			composerFocused: true,
			context: makeContext(),
		});
		expect(singleRowRes.tabBarRows).toBe(1);
		const singleRowChildren = singleRowRes.tabBarNode?.c?.[0]?.c ?? [];
		expect(singleRowChildren.some((t) => t.id === `${TSP_TABS_NODE_ID}.more.left`)).toBe(true);
		expect(singleRowChildren.some((t) => t.id === `${TSP_TABS_NODE_ID}.tab.tab-16`)).toBe(true);
		expect(singleRowChildren[singleRowChildren.length - 1]?.id).toBe(`${TSP_TABS_NODE_ID}.more`);

		const onOpenTabJump = vi.fn();
		const onSelectTab = vi.fn();
		expect(
			dockProjector.handleEvent(
				{ ev: "action", sf: "s1", id: `${TSP_TABS_NODE_ID}.more`, act: "open-tab-jump" },
				editor,
				{ onSelectTab, onOpenTabJump, onSendPrompt: () => {} },
			),
		).toBe(true);
		expect(
			dockProjector.handleEvent(
				{ ev: "action", sf: "s1", id: `${TSP_TABS_NODE_ID}.more`, act: "open-tab-jump:hidden" },
				editor,
				{ onSelectTab, onOpenTabJump, onSendPrompt: () => {} },
			),
		).toBe(true);
		expect(onOpenTabJump).toHaveBeenCalledTimes(2);
		expect(onOpenTabJump).toHaveBeenNthCalledWith(1);
		expect(onOpenTabJump).toHaveBeenNthCalledWith(2, { focusHidden: true });
		expect(
			dockProjector.handleEvent(
				{ ev: "action", sf: "s1", id: `${TSP_TABS_NODE_ID}.tab.tab-3`, act: "select-tab:tab-3" },
				editor,
				{ onSelectTab, onOpenTabJump, onSendPrompt: () => {} },
			),
		).toBe(true);
		expect(onSelectTab).toHaveBeenCalledWith("tab-3");
	});

	it("deduplicates colliding/empty toolCall IDs, prefers unified patch + path on edit diffs, and settles aborted unexecuted tools as error", () => {
		const sm = SessionManager.inMemory("/tmp/demo-regress");
		sm.appendMessage({ role: "user", content: "edit and abort", timestamp: 100 });
		sm.appendMessage({
			role: "assistant",
			content: [
				{ type: "toolCall", id: "", name: "read", arguments: {} },
				{ type: "toolCall", id: "dup", name: "edit", arguments: { path: "src/app.ts" } },
				{ type: "toolCall", id: "dup", name: "bash", arguments: { command: "echo hi" } },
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
			stopReason: "aborted",
			errorMessage: "Cancelled by user",
			timestamp: 200,
		});
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "dup",
			toolName: "edit",
			content: [{ type: "text", text: "updated" }],
			details: {
				diff: "+1 const x = 2;",
				patch: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-const x = 1;\n+const x = 2;\n",
			},
			isError: false,
			timestamp: 210,
		});

		const projector = new TspChatProjector();
		const res = projector.project({
			tabId: "t-reg",
			session: makeFakeSession(sm),
			toolOutputExpanded: true,
			hideThinkingBlock: false,
			context: makeContext(),
		});

		// Collect every node ID recursively and assert strict uniqueness.
		const ids: string[] = [];
		const walk = (nodes: readonly TspNode[]) => {
			for (const n of nodes) {
				ids.push(n.id);
				if (n.c) walk(n.c);
			}
		};
		walk(res.nodes);
		expect(new Set(ids).size).toBe(ids.length);

		// Edit diff prefers unified patch + carries file path for syntax highlighting.
		const wire = JSON.stringify(res.nodes);
		expect(wire).toContain("@@ -1 +1 @@");
		expect(wire).toContain('"path":"src/app.ts"');
		// Aborted message with unexecuted tool calls still settles and marks error tone.
		expect(res.settleIds.length).toBeGreaterThanOrEqual(2);
		expect(wire).toContain("Cancelled by user");
	});

	it("windows caret autocomplete past index 12 and enforces edit event len + explicit cursor", async () => {
		const sm = SessionManager.inMemory("/tmp/demo-ac-window");
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const fakeTui = { requestRender: vi.fn() } as unknown as TUI;
		const editor = new MixcodePromptEditor(fakeTui, getEditorTheme(), KeybindingsManager.create());
		const commands = Array.from({ length: 20 }, (_, i) => ({
			name: `cmd${String(i).padStart(2, "0")}`,
			description: `Command ${i}`,
		}));
		editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, "/tmp/demo-ac-window"));

		const dockProjector = new TspDockProjector();
		// Stale edit with wrong len must be rejected without corrupting buffer.
		editor.setText("hello");
		expect(
			dockProjector.handleEvent(
				{ ev: "edit", sf: "s1", id: TSP_EDITOR_NODE_ID, from: 0, to: 5, text: "stale", len: 99, cursor: 5 },
				editor,
				{ onSelectTab: () => {}, onSendPrompt: () => {} },
			),
		).toBe(true);
		expect(editor.getText()).toBe("hello");

		// Matching len + explicit cursor updates buffer and cursor.
		dockProjector.handleEvent(
			{ ev: "edit", sf: "s1", id: TSP_EDITOR_NODE_ID, from: 0, to: 5, text: "/cmd", len: 5, cursor: 4 },
			editor,
			{ onSelectTab: () => {}, onSendPrompt: () => {} },
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		// Move selection down 15 times so selectedIndex === 15 (>= 12).
		for (let i = 0; i < 15; i++) {
			editor.handleInput("\x1b[B");
		}
		const projected = dockProjector.project({
			session: makeFakeSession(sm),
			footerData,
			editor,
			composerFocused: true,
			context: makeContext(),
		});
		const listNode = projected.caretOverlay?.c?.[0];
		expect(listNode?.p?.selected).toBe("ac.15");
		const itemIds = (listNode?.c ?? []).map((n) => n.id);
		expect(itemIds).toHaveLength(12);
		expect(itemIds).toContain("ac.15");
	});

	it("prepends an unsettled top clearance spacer when hasTabBar is true on both empty welcome and non-empty chat", () => {
		const projector = new TspChatProjector();
		const emptySm = SessionManager.inMemory("/tmp/demo-clearance-empty");
		const emptyRes = projector.project({
			tabId: "t-empty",
			session: makeFakeSession(emptySm),
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			hasTabBar: true,
			tabBarRows: 2,
			context: makeContext(),
		});
		expect(emptyRes.topClearanceNodeId).toBe("t.t-empty.tabbar.clearance");
		expect(emptyRes.nodes[0]).toEqual({
			id: "t.t-empty.tabbar.clearance",
			k: "spacer",
			p: { role: "mpi.tabbar.clearance", mark: "rows-2" },
		});
		expect(emptyRes.nodes[1]?.p?.role).toBe("omp.welcome");
		expect(emptyRes.settleIds).not.toContain("t.t-empty.tabbar.clearance");

		const noTabBarRes = projector.project({
			tabId: "t-empty-notab",
			session: makeFakeSession(emptySm),
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			hasTabBar: false,
			context: makeContext(),
		});
		expect(noTabBarRes.topClearanceNodeId).toBeUndefined();
		expect(noTabBarRes.nodes[0]?.p?.role).toBe("omp.welcome");

		const nonEmptySm = SessionManager.inMemory("/tmp/demo-clearance-chat");
		nonEmptySm.appendMessage({ role: "user", content: "Top message", timestamp: 100 });
		const chatRes = projector.project({
			tabId: "t-chat",
			session: makeFakeSession(nonEmptySm),
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			hasTabBar: true,
			context: makeContext(),
		});
		expect(chatRes.topClearanceNodeId).toBe("t.t-chat.tabbar.clearance");
		expect(chatRes.nodes[0]).toEqual({
			id: "t.t-chat.tabbar.clearance",
			k: "spacer",
			p: { role: "mpi.tabbar.clearance" },
		});
		expect(chatRes.settleIds).not.toContain("t.t-chat.tabbar.clearance");
	});

	it("compacts long working directories on the empty welcome button for narrow mobile viewports while preserving full title", () => {
		const projector = new TspChatProjector();
		const longDir = "/tmp/mpi-long-path/workspace/project/mixcode-pi-phone-test";
		const emptySm = SessionManager.inMemory(longDir);
		const mobileRes = projector.project({
			tabId: "t-mobile-cwd",
			session: makeFakeSession(emptySm),
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			hasTabBar: true,
			context: { ...makeContext(), cols: 47, rows: 24 },
		});
		const welcomeCard = mobileRes.nodes.find((n) => n.p?.role === "omp.welcome");
		const tipBtn = welcomeCard?.c?.find((n) => n.id.endsWith(".welcome.tip"));
		expect(tipBtn?.k).toBe("button");
		expect(typeof tipBtn?.p?.text).toBe("string");
		expect((tipBtn?.p?.text as string).length).toBeLessThanOrEqual(35);
		expect(tipBtn?.p?.text).toContain("mixcode-pi-phone-test");
		expect(tipBtn?.p?.title).toBe(`Change working directory: ${longDir}`);
	});

	it("projects custom session entries (e.g. agy-poll-run) and notices in chronological order instead of pinning them to the bottom", () => {
		const sm = SessionManager.inMemory("/tmp/demo-custom-entry");
		const u1Id = sm.appendMessage({ role: "user", content: "First prompt", timestamp: 100 });
		const pollId = sm.appendCustomEntry("agy-poll-run", { target: "fetch_content", count: 1 });
		sm.appendCustomEntry("internal-state-no-renderer", { silent: true });

		const pollRenderer: EntryRenderer<{ target: string; count: number }> = (entry, { expanded }) => {
			const data = entry.data!;
			const text = expanded
				? `♊︎ bridge_poll_result Poll ${data.target} (x${data.count})\n1 poll`
				: `♊︎ bridge_poll_result Poll ${data.target} (x${data.count})`;
			return new Text(text, 0, 0);
		};
		const session = {
			...makeFakeSession(sm),
			extensionRunner: {
				getEntryRenderer: (customType: string) => (customType === "agy-poll-run" ? pollRenderer : undefined),
			},
		} as unknown as AgentSession;

		const pollEntry = sm.getEntry(pollId) as CustomEntry<{ target: string; count: number }>;
		const userComp1 = new UserMessageComponent("First prompt");
		const pollComp = new CustomEntryComponent(pollEntry, pollRenderer as EntryRenderer);
		const midNotice: Component = {
			render: () => ["Warning: Cache miss after idle"],
			invalidate: () => {},
		};

		const projector = new TspChatProjector();
		const turn1 = projector.project({
			tabId: "t-order",
			session,
			chatContainerChildren: [userComp1, pollComp, midNotice],
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		});

		// Turn 1 order: u1 -> pollEntry -> midNotice (no duplicated omp.notice for CustomEntryComponent).
		expect(turn1.nodes.map((n) => n.id)).toEqual([
			`t.t-order.e.${u1Id}`,
			`t.t-order.e.${pollId}`,
			"t.t-order.notice.0",
		]);
		expect(turn1.nodes[1]?.k).toBe("rows");
		expect(turn1.nodes[1]?.p?.role).toBe("mpi.custom-entry");
		expect((turn1.nodes[1]?.p?.lines as string[]).map((l) => l.trimEnd())).toEqual([
			"♊︎ bridge_poll_result Poll fetch_content (x1)",
		]);
		expect(turn1.settleIds).toContain(`t.t-order.e.${pollId}`);

		// Turn 2 adds a newer user message; both pollEntry and midNotice must stay ABOVE u2.
		const u2Id = sm.appendMessage({ role: "user", content: "Second prompt", timestamp: 200 });
		const userComp2 = new UserMessageComponent("Second prompt");
		const turn2 = projector.project({
			tabId: "t-order",
			session,
			chatContainerChildren: [userComp1, pollComp, midNotice, userComp2],
			toolOutputExpanded: true,
			hideThinkingBlock: false,
			context: makeContext(),
		});

		expect(turn2.nodes.map((n) => n.id)).toEqual([
			`t.t-order.e.${u1Id}`,
			`t.t-order.e.${pollId}`,
			"t.t-order.notice.0",
			`t.t-order.e.${u2Id}`,
		]);
		// Expanding tool output re-renders the custom entry with expanded details.
		expect((turn2.nodes[1]?.p?.lines as string[]).map((l) => l.trimEnd())).toEqual([
			"♊︎ bridge_poll_result Poll fetch_content (x1)",
			"1 poll",
		]);
	});

	it("uses registered message renderers for TSP custom messages instead of rendering raw extension content", () => {
		const sm = SessionManager.inMemory("/tmp/demo-custom-message-renderer");
		const messageId = sm.appendCustomMessageEntry(
			"bash-detached-exit",
			'<bash_completion job_id="3838400">raw extension payload</bash_completion>',
			true,
			{ marker: "rendered by extension" },
		);
		const messageRenderer = (message: { customType: string; details?: { marker: string } }): Component =>
			new Text(`${message.customType}: ${message.details?.marker ?? "missing"}`, 0, 0);
		const session = {
			...makeFakeSession(sm),
			extensionRunner: {
				getMessageRenderer: (customType: string) =>
					customType === "bash-detached-exit" ? messageRenderer : undefined,
			},
			settingsManager: { getOutputPad: () => 1 },
		} as unknown as AgentSession;

		const result = new TspChatProjector().project({
			tabId: "t-custom-message",
			session,
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		});

		const node = result.nodes.find((candidate) => candidate.id === `t.t-custom-message.e.${messageId}`);
		expect(node?.k).toBe("rows");
		expect(node?.p?.role).toBe("mpi.custom-message");
		expect((node?.p?.lines as string[]).map((line) => line.trimEnd())).toEqual([
			"bash-detached-exit: rendered by extension",
		]);
		expect(node?.p?.lines).not.toContain(expect.stringContaining("<bash_completion"));
	});

	it("reprojects visible custom messages across renderer reloads, expansion and resize without losing fallback images", () => {
		const sm = SessionManager.inMemory("/tmp/demo-message-reload");
		const id = sm.appendCustomMessageEntry(
			"job",
			[
				{ type: "text", text: "Stored job result" },
				{ type: "image", mimeType: "image/png", data: "AQID" },
			],
			true,
		);
		sm.appendCustomMessageEntry("job", "hidden", false);
		const base = `t.jobs.e.${id}`;
		let renderer: MessageRenderer | undefined;
		let padding = 0;
		const session = {
			...makeFakeSession(sm),
			extensionRunner: { getMessageRenderer: () => renderer },
			settingsManager: { getOutputPad: () => padding },
		} as unknown as AgentSession;
		const projector = new TspChatProjector();
		const context = makeContext();
		const project = (expanded = false, cols = 80) =>
			projector.project({
				tabId: "jobs",
				session,
				toolOutputExpanded: expanded,
				hideThinkingBlock: false,
				context: { ...context, cols },
			});
		const fallback = project();
		expect(fallback.nodes).toMatchObject([
			{
				id: base,
				k: "card",
				c: [
					{ k: "md", p: { text: "Stored job result" } },
					{ k: "row", c: [{ k: "image" }] },
				],
			},
		]);
		const render = vi.fn(() => ["unexpected rows"]);
		renderer = () => ({
			render,
			invalidate() {},
			renderTsp: () => [{ id: "result", k: "col", c: [{ id: "status", k: "text", p: { text: "Done" } }] }],
		});
		const native = project();
		expect(native.nodes).toMatchObject([
			{ id: base, k: "col", c: [{ id: `${base}.result`, c: [{ id: `${base}.status`, p: { text: "Done" } }] }] },
		]);
		expect(native.settleIds).toContain(base);
		expect(render).not.toHaveBeenCalled();
		renderer = (_message, { expanded, outputPad }) => ({
			renderTsp: () => null,
			render: (width) => ["", `${expanded ? "details" : "summary"} ${width} ${outputPad}`, ""],
			invalidate() {},
		});
		expect(project().nodes[0]?.p?.lines).toEqual(["summary 76 0"]);
		padding = 1;
		expect(project().nodes[0]?.p?.lines).toEqual(["summary 76 1"]);
		expect(project(true, 50).nodes[0]?.p?.lines).toEqual(["details 46 1"]);
		renderer = () => {
			throw new Error("Renderer unavailable");
		};
		expect(project().nodes).toEqual(fallback.nodes);
		renderer = () => undefined;
		expect(project().nodes).toEqual(fallback.nodes);
		renderer = undefined;
		expect(project().nodes).toEqual(fallback.nodes);
	});

	it("anchors replayed mid-transcript notices (e.g. Cache miss) to their preceding assistant messages on first render", () => {
		const sm = SessionManager.inMemory("/tmp/demo-replayed-notices");
		const u1Id = sm.appendMessage({ role: "user", content: "Turn 1", timestamp: 100 });
		const a1Msg: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Reply 1" }],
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
			timestamp: 200,
		};
		const a1Id = sm.appendMessage(a1Msg);
		const u2Id = sm.appendMessage({ role: "user", content: "Turn 2", timestamp: 300 });
		const a2Msg: AssistantMessage = {
			...a1Msg,
			content: [{ type: "text", text: "Reply 2" }],
			timestamp: 400,
		};
		const a2Id = sm.appendMessage(a2Msg);

		// Simulate InteractiveMode.renderSessionItems() replaying historical notices inline in chatContainer.children:
		// [user1, assistant1, cacheMiss1, user2, assistant2, cacheMiss2, restoredTabsNotice]
		const user1Comp = new UserMessageComponent("Turn 1", undefined, 1, [], u1Id);
		const assistant1Comp = new AssistantMessageComponent(a1Msg, false, undefined, undefined, 1, [], a1Id);
		const cacheMiss1: Component = {
			render: () => ["Cache miss after 120m idle: 55k tokens re-billed"],
			invalidate: () => {},
		};
		const user2Comp = new UserMessageComponent("Turn 2", undefined, 1, [], u2Id);
		const assistant2Comp = new AssistantMessageComponent(a2Msg, false, undefined, undefined, 1, [], a2Id);
		const cacheMiss2: Component = {
			render: () => ["Cache miss after 72m idle: 81k tokens re-billed"],
			invalidate: () => {},
		};
		const restoredNotice: Component = {
			render: () => ["Restored 32 tab(s)."],
			invalidate: () => {},
		};

		const projector = new TspChatProjector();
		const res = projector.project({
			tabId: "t-replay",
			session: makeFakeSession(sm),
			chatContainerChildren: [
				user1Comp,
				assistant1Comp,
				cacheMiss1,
				user2Comp,
				assistant2Comp,
				cacheMiss2,
				restoredNotice,
			],
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		});

		expect(res.nodes.map((n) => n.id)).toEqual([
			`t.t-replay.e.${u1Id}`,
			`t.t-replay.e.${a1Id}`,
			"t.t-replay.notice.0",
			`t.t-replay.e.${u2Id}`,
			`t.t-replay.e.${a2Id}`,
			"t.t-replay.notice.1",
			"t.t-replay.notice.2",
		]);
		expect(JSON.stringify(res.nodes[2])).toContain("55k tokens re-billed");
		expect(JSON.stringify(res.nodes[5])).toContain("81k tokens re-billed");
		expect(JSON.stringify(res.nodes[6])).toContain("Restored 32 tab(s).");
	});

	it("reuses settled projection identity across no-op/streaming frames and invalidates only toggled entries", () => {
		const sm = SessionManager.inMemory("/tmp/perf");
		for (let i = 0; i < 4; i++) {
			sm.appendMessage({ role: "user", content: `Prompt ${i}`, timestamp: i * 10 });
			const callId = `call-${i}`;
			sm.appendMessage(
				fauxAssistantMessage([fauxToolCall("bash", { command: `echo ${i}` }, { id: callId })], {
					stopReason: "toolUse",
				}),
			);
			sm.appendMessage({
				role: "toolResult",
				toolCallId: callId,
				toolName: "bash",
				content: [fauxText(`out-${i}`)],
				isError: false,
				timestamp: i * 10 + 1,
			});
		}
		const session = makeFakeSession(sm);
		const projector = new TspChatProjector();
		const ctx = makeContext();
		const baseInput = {
			tabId: "t-perf",
			session,
			toolOutputExpanded: false,
			hideThinkingBlock: true,
			context: ctx,
		};

		const first = projector.project(baseInput);
		const second = projector.project(baseInput);
		expect(second.nodes).toBe(first.nodes);
		expect(second.settleIds).toBe(first.settleIds);

		// Streaming delta reuses the settled prefix nodes and settleIds without rebuilding settled entries.
		const streamMsg = fauxAssistantMessage("streaming");
		const streaming = projector.project({ ...baseInput, streamingMessage: streamMsg });
		expect(streaming.settleIds).toBe(first.settleIds);
		expect(streaming.nodes.slice(0, first.nodes.length)).toEqual(first.nodes);
		expect(streaming.nodes[0]).toBe(first.nodes[0]);

		// Toggling a single tool card invalidates only that tool's entry, keeping all other entries identical by ref.
		const tools = first.nodes.filter((n) => n.k === "tool");
		expect(tools.length).toBe(4);
		projector.handleToggle(tools[1]!.id, false);
		const toggled = projector.project(baseInput);
		const toggledTools = toggled.nodes.filter((n) => n.k === "tool");
		expect(toggledTools[0]).toBe(tools[0]);
		expect(toggledTools[1]).not.toBe(tools[1]);
		expect(toggledTools[1]?.p?.collapsed).toBe(false);
		expect(toggledTools[2]).toBe(tools[2]);
		expect(toggledTools[3]).toBe(tools[3]);
	});

	it("keeps streaming thinking collapsed when hideThinkingBlock is enabled and classifies work-fold reveal targets", () => {
		const sm = SessionManager.inMemory("/tmp/work-fold-targets");
		sm.appendMessage({ role: "user", content: "Inspect workspace", timestamp: 100 });
		for (let i = 0; i < 3; i++) {
			const callId = `wf-${i}`;
			sm.appendMessage(
				fauxAssistantMessage([fauxToolCall("bash", { command: `echo ${i}` }, { id: callId })], {
					stopReason: "toolUse",
				}),
			);
			sm.appendMessage({
				role: "toolResult",
				toolCallId: callId,
				toolName: "bash",
				content: [fauxText(`out-${i}`)],
				isError: false,
				timestamp: 100 + i * 10 + 5,
			});
		}
		const session = makeFakeSession(sm);
		const projector = new TspChatProjector();
		const ctx = makeContext();

		// Prime settled projection cache (ends inside an open work run of 3 tools).
		const settledTools = projector.project({
			session,
			tabId: "wf",
			toolOutputExpanded: false,
			hideThinkingBlock: true,
			context: ctx,
		});
		const settledToolTargets = settledTools.scrollTargets.filter((t) => t.id.includes(".tool."));
		expect(settledToolTargets).toHaveLength(3);
		expect(settledTools.tailRevealNodeId).toBe(settledToolTargets.at(-1)!.id);
		expect(settledToolTargets.every((t) => t.inWorkFold === true)).toBe(true);
		expect(
			settledTools.scrollTargets.find((t) => t.id === settledTools.userMessages[0]!.id)?.inWorkFold,
		).toBeUndefined();

		// Streaming thinking hits the settled-prefix fast path and stays collapsed when hideThinkingBlock=true.
		const streamThinkMsg = fauxAssistantMessage([{ type: "thinking", thinking: "Step by step..." }]);
		const hiddenLive = projector.project({
			session,
			tabId: "wf",
			streamingMessage: streamThinkMsg,
			toolOutputExpanded: false,
			hideThinkingBlock: true,
			context: ctx,
		});
		const hiddenReply = hiddenLive.nodes.find((n) => n.id.startsWith("t.wf.m."));
		const hiddenThinkNode = hiddenReply?.c?.find((c) => c.p?.chatPart === "thought");
		expect(hiddenThinkNode?.p?.live).toBe(true);
		expect(hiddenThinkNode?.p?.collapsed).toBe(true);
		expect(hiddenLive.tailRevealNodeId).toBe(hiddenReply!.id);
		expect(hiddenLive.scrollTargets.find((t) => t.id === hiddenThinkNode!.id)?.inWorkFold).toBe(true);

		// When hideThinkingBlock=false, streaming thinking stays expanded by default and keeps the same reply ID.
		const visibleLive = projector.project({
			session,
			tabId: "wf",
			streamingMessage: streamThinkMsg,
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: ctx,
		});
		const visibleThinkNode = visibleLive.nodes
			.find((n) => n.id === hiddenReply!.id)
			?.c?.find((c) => c.p?.chatPart === "thought");
		expect(visibleThinkNode?.p?.collapsed).toBe(false);

		// Trailing notice anchored after an open work run shares `.sf-work-now` for tail reveal,
		// while remaining marked `inWorkFold` so Vim step scrolling never targets it.
		const noticeComp: Component = {
			render: () => ["Retrying after transient error..."],
			invalidate() {},
		};
		const withGluedNotice = projector.project({
			session,
			tabId: "wf",
			chatContainerChildren: [new UserMessageComponent("Inspect workspace"), noticeComp],
			toolOutputExpanded: false,
			hideThinkingBlock: true,
			context: ctx,
		});
		const noticeNode = withGluedNotice.nodes.at(-1);
		expect(noticeNode?.p?.chatPart).toBe("notice");
		expect(withGluedNotice.tailRevealNodeId).toBe(noticeNode!.id);
		expect(withGluedNotice.scrollTargets.find((t) => t.id === noticeNode!.id)?.inWorkFold).toBe(true);

		// Aborted empty reply closes the work run, so tailRevealNodeId falls back to "main"
		// rather than revealing the now-folded prior tool step.
		const smAborted = SessionManager.inMemory("/tmp/work-fold-aborted");
		smAborted.appendMessage({ role: "user", content: "Run and abort", timestamp: 100 });
		smAborted.appendMessage(
			fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 10" }, { id: "ab-1" })], {
				stopReason: "toolUse",
			}),
		);
		smAborted.appendMessage({
			role: "toolResult",
			toolCallId: "ab-1",
			toolName: "bash",
			content: [fauxText("done")],
			isError: false,
			timestamp: 110,
		});
		smAborted.appendMessage(fauxAssistantMessage([], { stopReason: "aborted" }));
		const abortedProj = projector.project({
			session: makeFakeSession(smAborted),
			tabId: "wf-ab",
			toolOutputExpanded: false,
			hideThinkingBlock: true,
			context: ctx,
		});
		expect(abortedProj.tailRevealNodeId).toBe("main");

		// Once a mixed final reply `[thought, answer]` arrives, tailRevealNodeId switches to the answer md node.
		const mixedReply = fauxAssistantMessage([
			{ type: "thinking", thinking: "Wrapping up" },
			{ type: "text", text: "Final answer." },
		]);
		sm.appendMessage(mixedReply);
		const finished = projector.project({
			session,
			tabId: "wf",
			toolOutputExpanded: false,
			hideThinkingBlock: true,
			context: ctx,
		});
		const replyNode = finished.nodes.at(-1)!;
		const thoughtChild = replyNode.c!.find((c) => c.p?.chatPart === "thought")!;
		const answerChild = replyNode.c!.find((c) => c.k === "md")!;
		expect(finished.tailRevealNodeId).toBe(answerChild.id);
		expect(finished.scrollTargets.find((t) => t.id === thoughtChild.id)?.inWorkFold).toBe(true);
		expect(finished.scrollTargets.find((t) => t.id === answerChild.id)?.inWorkFold).toBeUndefined();
	});

	it("does not run an 80ms Loader animation timer for BashExecutionComponent under TuiTspRenderer", () => {
		vi.useFakeTimers();
		try {
			const noopTerminal: Terminal = {
				columns: 100,
				rows: 30,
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
				setProgramStatus(_status: ProgramStatus) {},
			};
			const adapter = new TspTerminalAdapter(noopTerminal, {
				capabilities: normalizeTspCapabilities({ r: "hello", v: 1 }),
			});
			const tspUi = new TuiTspRenderer(adapter);
			const renderSpy = vi.spyOn(tspUi, "requestRender");
			const bash = new BashExecutionComponent("sleep 10", tspUi);
			renderSpy.mockClear();
			vi.advanceTimersByTime(500);
			expect(renderSpy).not.toHaveBeenCalled();
			bash.setComplete(0, false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("aligns built-in tool meta, access, preview, exit code, write diff, and live timers with native Tern omp", () => {
		const { session, editor, footerData, context } = makeDockInput();
		const sm = session.sessionManager;
		sm.appendMessage({ role: "user", content: "Inspect, edit, write, and test", timestamp: 100 });
		sm.appendMessage(
			fauxAssistantMessage(
				[
					fauxToolCall("read", { path: "src/parser.ts", offset: 1, limit: 12 }, { id: "r1" }),
					fauxToolCall("read", { path: "ui.png" }, { id: "r2" }),
				],
				{ stopReason: "toolUse" },
			),
		);
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "r1",
			toolName: "read",
			content: [fauxText("export const ok = true;")],
			isError: false,
			timestamp: 120,
			durationMs: 20,
		});
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "r2",
			toolName: "read",
			content: [
				fauxText("Read image file [image/png]"),
				{ type: "image", data: Buffer.from("png").toString("base64"), mimeType: "image/png" },
			],
			isError: false,
			timestamp: 150,
			durationMs: 30,
		});
		sm.appendMessage(
			fauxAssistantMessage([fauxToolCall("edit", { path: "src/parser.ts" }, { id: "e1" })], {
				stopReason: "toolUse",
			}),
		);
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "e1",
			toolName: "edit",
			content: [fauxText("Successfully replaced 1 block(s) in src/parser.ts.")],
			details: {
				patch: "--- src/parser.ts\n+++ src/parser.ts\n@@ -1,2 +1,4 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;\n+const c = 4;\n",
			},
			isError: false,
			timestamp: 200,
			durationMs: 40,
		});
		sm.appendMessage(
			fauxAssistantMessage(
				[
					fauxToolCall(
						"write",
						{ path: "src/new.ts", content: "export const x = 1;\nexport const y = 2;\n" },
						{ id: "w1" },
					),
					fauxToolCall("write", { path: "src/fail.ts", content: "ignored" }, { id: "w2" }),
				],
				{ stopReason: "toolUse" },
			),
		);
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "w1",
			toolName: "write",
			content: [fauxText("Successfully wrote to src/new.ts")],
			isError: false,
			timestamp: 250,
			durationMs: 10,
		});
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "w2",
			toolName: "write",
			content: [fauxText("EACCES: permission denied")],
			isError: true,
			timestamp: 260,
			durationMs: 5,
		});
		sm.appendMessage(
			fauxAssistantMessage([fauxToolCall("bash", { command: "npm test" }, { id: "b1" })], { stopReason: "toolUse" }),
		);
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "b1",
			toolName: "bash",
			content: [fauxText("line 1\nFAIL test\n\nCommand exited with code 2")],
			isError: true,
			timestamp: 400,
			durationMs: 140,
		});

		const builtInLiveBash = {
			toolName: "bash",
			args: { command: "sleep 10" },
			isPartial: true,
			executionStarted: true,
			rendererState: { startedAt: Date.now() - 2500 },
			toolDefinition: { renderCall: () => ({ render: () => ["TUI fallback should not be used"], invalidate() {} }) },
			result: { content: [{ type: "text", text: "running..." }], isError: false },
			render: () => ["TUI fallback should not be used"],
			invalidate() {},
		} as unknown as Component & Record<string, unknown>;
		const customLiveTool = {
			toolName: "my_ext_tool",
			args: { q: "x" },
			isPartial: true,
			executionStarted: true,
			toolDefinition: { renderCall: () => ({ render: () => ["custom"], invalidate() {} }) },
			render: () => ["custom-ext-row"],
			invalidate() {},
		} as unknown as Component & Record<string, unknown>;

		const pendingTools = new Map<string, Component & Record<string, unknown>>([
			["live-bash", builtInLiveBash],
			["live-ext", customLiveTool],
		]);
		const mode = {
			activeTabIdForUi: "align",
			session,
			editor,
			ui: { hasCapturingOverlay: () => false },
			footerDataProvider: footerData,
			pendingTools,
			extensionWidgetsAbove: new Map(),
			extensionWidgetsBelow: new Map(),
			widgetPanelState: () => undefined,
			getTabBarModel: () => undefined,
			homeSelection: { active: false },
			toolOutputExpanded: false,
			hideThinkingBlock: false,
		};
		const { bridge } = bindInteractiveModeTsp(mode, {
			getLogDirectory: () => "/tmp",
			getToastHost: () => undefined,
			onHomeSelect: vi.fn(),
			onHomeAttach: vi.fn(),
		});

		const firstDoc = bridge.buildInlineDocument(context, []);
		const tools = firstDoc.main!.filter((n) => n.k === "tool");

		const readGroup = tools.find((t) => t.p?.name === "read")!;
		expect(readGroup.p).toMatchObject({
			role: "omp.tool.read",
			frame: "inline",
			access: "read",
			target: "parser.ts, ui.png",
			took: 50,
		});
		expect(readGroup.p?.preview).toBeUndefined();
		expect(readGroup.c?.[0]?.p?.head).toEqual([
			{ t: "src/parser.ts:1-12", href: `${resolve(sm.getCwd(), "src/parser.ts")}:1-12` },
		]);
		expect(readGroup.c?.[1]?.c?.find((c) => c.k === "image")?.p?.alt).toBe("ui.png");

		const editTool = tools.find((t) => t.p?.name === "edit")!;
		expect(editTool.p).toMatchObject({
			access: "write",
			meta: ["+3 \u22121"],
			preview: { lines: 6 },
		});

		const writeOk = tools.find((t) => t.p?.name === "write" && t.p?.status === "done")!;
		expect(writeOk.p).toMatchObject({
			access: "write",
			meta: ["+2"],
			preview: { lines: 6 },
		});
		expect(writeOk.c?.[0]).toMatchObject({
			k: "diff",
			p: {
				path: "src/new.ts",
				hunks: [{ oldStart: 0, newStart: 1, lines: ["+export const x = 1;", "+export const y = 2;"] }],
			},
		});

		const writeErr = tools.find((t) => t.p?.name === "write" && t.p?.status === "error")!;
		expect(writeErr.p?.meta).toBeUndefined();
		expect(writeErr.c?.[0]?.k).toBe("code");
		expect(writeErr.c?.[0]?.p?.text).toBe("EACCES: permission denied");

		const settledBash = tools.find((t) => t.p?.name === "bash" && t.p?.status === "error")!;
		expect(settledBash.p).toMatchObject({
			access: "execute",
			exit: 2,
			preview: { tail: 6 },
		});

		// Built-in running bash renders natively (ansi + tail preview + live age) rather than TUI rows fallback.
		const liveBash = tools.find((t) => t.id === "t.align.tool.live-bash")!;
		expect(liveBash.p).toMatchObject({
			name: "bash",
			access: "execute",
			status: "running",
			preview: { tail: 6 },
		});
		expect(typeof liveBash.p?.age).toBe("number");
		expect(liveBash.p?.age as number).toBeGreaterThanOrEqual(2000);
		expect(liveBash.c?.[0]).toMatchObject({ k: "ansi", p: { text: "running...", follow: true } });

		// Custom extension tool keeps its customComponent fallback rows.
		const liveExt = tools.find((t) => t.id === "t.align.tool.live-ext")!;
		expect(liveExt.c?.[0]).toMatchObject({ k: "rows", p: { lines: ["custom-ext-row"] } });

		// Subsequent redraw keeps the same live age prop so diff produces zero churn ops.
		const differ = new TspDocumentDiffer("mpi-main");
		differ.diff(firstDoc);
		const secondDoc = bridge.buildInlineDocument(context, []);
		expect(differ.diff(secondDoc)).toEqual([]);
	});

	it("records real thinking duration from streaming to settled without fabricating took on reload", () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date("2026-12-24T00:00:00.000Z"));
			const sm = SessionManager.inMemory("/tmp/think-took");
			const session = makeFakeSession(sm);
			const projector = new TspChatProjector();
			const ctx = makeContext();

			const liveBlock = { type: "thinking" as const, thinking: "Step 1..." };
			const liveMsg = fauxAssistantMessage([liveBlock]);
			const liveFrame = projector.project({
				session,
				tabId: "tt",
				streamingMessage: liveMsg,
				toolOutputExpanded: false,
				hideThinkingBlock: false,
				context: ctx,
			});
			const liveReply = liveFrame.nodes.find((n) => n.id.startsWith("t.tt.m."));
			const liveThought = liveReply?.c?.[0];
			expect(liveThought?.p?.live).toBe(true);
			expect(liveThought?.p?.took).toBeUndefined();

			vi.advanceTimersByTime(1500);
			sm.appendMessage(liveMsg);
			const settledFrame = projector.project({
				session,
				tabId: "tt",
				toolOutputExpanded: false,
				hideThinkingBlock: false,
				context: ctx,
			});
			expect(settledFrame.nodes[0]?.id).toBe(liveReply!.id);
			const settledThought = settledFrame.nodes[0]?.c?.[0];
			expect(settledThought?.p?.took).toBe(1500);

			// A fresh projector (simulating session reload) does not fabricate `took`.
			const reloaded = new TspChatProjector().project({
				session,
				tabId: "tt",
				toolOutputExpanded: false,
				hideThinkingBlock: false,
				context: ctx,
			});
			expect(reloaded.nodes[0]?.c?.[0]?.p?.took).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps provider in model button tooltip and omits duplicate provider segment from normal footer", () => {
		const base = makeDockInput();
		const input = {
			...base,
			footerData: {
				...base.footerData,
				getGitBranch: () => "pi-fork",
			},
		};
		const projector = new TspDockProjector();

		const normal = projector.project(input);
		const flatten = (nodes: readonly TspNode[]): TspNode[] => nodes.flatMap((n) => [n, ...flatten(n.c ?? [])]);
		const normalFlat = flatten(normal.dockNodes);

		const modelChip = normalFlat.find((n) => n.id === "mpi.composer.model")!;
		expect(modelChip.p?.title).toBe("anthropic / claude-sonnet-4-5 · Switch model (/model)");

		const cwdSeg = normalFlat.find((n) => n.id === "mpi.ft.cwd")!;
		expect(cwdSeg.p?.role).toBe("omp.status.path");
		expect(cwdSeg.p?.spans).toEqual([{ t: "/tmp/demo", s: "path" }]);
		expect(cwdSeg.p?.text).toBeUndefined();

		const gitSeg = normalFlat.find((n) => n.id === "mpi.ft.git")!;
		expect(gitSeg.p?.role).toBe("omp.status.git");
		expect(gitSeg.p?.text).toBe("pi-fork");

		expect(normalFlat.find((n) => n.id === "mpi.ft.model")).toBeUndefined();

		// Vim mode collapses the composer model button, so footer keeps a plain-text model label without a colored icon.
		input.editor.setCardChrome(() => ({ title: "Prompt", contextText: "", vimMode: true }));
		const vim = projector.project(input);
		const vimFooterModel = flatten(vim.dockNodes).find((n) => n.id === "mpi.ft.model")!;
		expect(vimFooterModel.p?.text).toBe("anthropic/claude-sonnet-4-5");
		expect(vimFooterModel.p?.icon).toBeUndefined();
	});

	it("avoids tool-call del+add churn, post-end output blackout, empty-reply fold flips, and streaming read morphs", () => {
		const sm = SessionManager.inMemory("/tmp/flicker-free");
		sm.appendMessage({ role: "user", content: "Inspect and test", timestamp: 100 });
		const session = makeFakeSession(sm);
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "master",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const fakeTui = { requestRender: vi.fn(), hasCapturingOverlay: () => false } as unknown as TUI;
		const editor = new MixcodePromptEditor(fakeTui, getEditorTheme(), KeybindingsManager.create());
		const context = makeContext();

		const pendingTools = new Map<string, Component & Record<string, unknown>>();
		const chatChildren: Component[] = [new UserMessageComponent("Inspect and test")];
		let streamingMessage: AssistantMessage | undefined;

		const mode = {
			activeTabIdForUi: "s1",
			session,
			editor,
			ui: fakeTui,
			footerDataProvider: footerData,
			pendingTools,
			chatContainer: { children: chatChildren },
			get streamingMessage() {
				return streamingMessage;
			},
			extensionWidgetsAbove: new Map(),
			extensionWidgetsBelow: new Map(),
			widgetPanelState: () => undefined,
			getTabBarModel: () => undefined,
			homeSelection: { active: false },
			toolOutputExpanded: false,
			hideThinkingBlock: false,
		};
		const { bridge } = bindInteractiveModeTsp(mode, {
			getLogDirectory: () => "/tmp",
			getToastHost: () => undefined,
			onHomeSelect: vi.fn(),
			onHomeAttach: vi.fn(),
		});

		const differ = new TspDocumentDiffer("mpi-main");
		const step = () => {
			const doc = bridge.buildInlineDocument(context, []);
			const ops = differ.diff(doc);
			return { doc, ops };
		};

		// Baseline frame with user message only.
		step();

		// 1. Empty message_start must not emit an empty omp.assistant reply (which would prematurely close Tern's work-fold).
		const turnTs = 200;
		streamingMessage = fauxAssistantMessage([], { timestamp: turnTs });
		const emptyStart = step();
		expect(emptyStart.doc.main!.filter((n) => n.p?.chatPart === "reply")).toHaveLength(0);
		expect(emptyStart.ops.filter((op) => op[0] === "del")).toEqual([]);

		// 2. Streaming thinking + partial-arg read #1 (`{}`): read starts inline (never bordered card).
		const read1Comp = new ToolExecutionComponent("read", "r1", {}, {}, undefined, fakeTui, "/tmp/flicker-free");
		chatChildren.push(read1Comp);
		pendingTools.set("r1", read1Comp as unknown as Component & Record<string, unknown>);
		streamingMessage = fauxAssistantMessage(
			[fauxThinking("Checking files"), fauxToolCall("read", {}, { id: "r1" })],
			{ timestamp: turnTs },
		);
		const read1Partial = step();
		const r1Node = read1Partial.doc.main!.find((n) => n.id === "t.s1.tool.r1")!;
		expect(r1Node.p).toMatchObject({ role: "omp.tool.read", frame: "inline", status: "running" });

		// 3. Partial-arg read #2 arrives while read #1 gets path: merges into read #1 group with 0 `del` ops.
		read1Comp.updateArgs({ path: "a.ts" });
		const read2Comp = new ToolExecutionComponent("read", "r2", {}, {}, undefined, fakeTui, "/tmp/flicker-free");
		chatChildren.push(read2Comp);
		pendingTools.set("r2", read2Comp as unknown as Component & Record<string, unknown>);
		streamingMessage = fauxAssistantMessage(
			[
				fauxThinking("Checking files"),
				fauxToolCall("read", { path: "a.ts" }, { id: "r1" }),
				fauxToolCall("read", {}, { id: "r2" }),
			],
			{ timestamp: turnTs },
		);
		const read2Merge = step();
		expect(read2Merge.ops.filter((op) => op[0] === "del")).toEqual([]);
		const mergedGroup = read2Merge.doc.main!.find((n) => n.id === "t.s1.tool.r1")!;
		expect(mergedGroup.c?.map((c) => ({ id: c.id, k: c.k }))).toEqual([
			{ id: "t.s1.tool.r1.file", k: "section" },
			{ id: "t.s1.tool.r2.file", k: "section" },
		]);

		// 4. Read #2 gets path + bash tool streams in, then message_end persists entry + tool_execution_start runs.
		read2Comp.updateArgs({ path: "b.ts" });
		const bashComp = new ToolExecutionComponent(
			"bash",
			"b1",
			{ command: "npm test" },
			{},
			undefined,
			fakeTui,
			"/tmp/flicker-free",
		);
		chatChildren.push(bashComp);
		pendingTools.set("b1", bashComp as unknown as Component & Record<string, unknown>);
		const finalAssistant = fauxAssistantMessage(
			[
				fauxThinking("Checking files"),
				fauxToolCall("read", { path: "a.ts" }, { id: "r1" }),
				fauxToolCall("read", { path: "b.ts" }, { id: "r2" }),
				fauxToolCall("bash", { command: "npm test" }, { id: "b1" }),
			],
			{ stopReason: "toolUse", timestamp: turnTs },
		);
		streamingMessage = finalAssistant;
		step();

		// message_end: streamingMessage cleared, entry persisted, execution started -> ZERO del+add ops!
		streamingMessage = undefined;
		sm.appendMessage(finalAssistant);
		read1Comp.markExecutionStarted();
		read2Comp.markExecutionStarted();
		bashComp.markExecutionStarted();
		const afterMessageEnd = step();
		expect(afterMessageEnd.ops.filter((op) => op[0] === "del")).toEqual([]);

		// 5. Parallel tool updates & finishes BEFORE toolResults persist (the pendingTools.delete gap!):
		bashComp.updateResult({ content: [{ type: "text", text: "line 1\nline 2" }], isError: false }, true);
		step();

		// Read #1 finishes first while read #2 and bash are still running.
		read1Comp.updateResult({
			content: [{ type: "text", text: "export const a = 1;" }],
			isError: false,
			durationMs: 25,
		});
		pendingTools.delete("r1");
		const afterRead1End = step();
		expect(afterRead1End.ops.filter((op) => op[0] === "del")).toEqual([]);
		const groupAfterRead1 = afterRead1End.doc.main!.find((n) => n.id === "t.s1.tool.r1")!;
		expect(groupAfterRead1.c?.[0]).toMatchObject({
			k: "section",
			p: { head: [{ t: "a.ts", href: resolve(sm.getCwd(), "a.ts") }], collapsible: true },
		});
		expect(groupAfterRead1.c?.[0]?.c?.[0]?.p?.text).toBe("export const a = 1;");

		// Read #2 finishes while bash is still running -> read group immediately marks `done` (no limbo!).
		read2Comp.updateResult({
			content: [{ type: "text", text: "export const b = 2;" }],
			isError: false,
			durationMs: 45,
		});
		pendingTools.delete("r2");
		const afterRead2End = step();
		expect(afterRead2End.ops.filter((op) => op[0] === "del")).toEqual([]);
		expect(afterRead2End.doc.main!.find((n) => n.id === "t.s1.tool.r1")?.p?.status).toBe("done");

		// Bash finishes -> pendingTools.delete("b1") BEFORE toolResult persists: output stays intact & status flips `done`!
		bashComp.updateResult({
			content: [{ type: "text", text: "line 1\nline 2\nALL OK" }],
			details: { exitCode: 0 },
			isError: false,
			durationMs: 180,
		});
		pendingTools.delete("b1");
		const afterBashEnd = step();
		expect(afterBashEnd.ops.filter((op) => op[0] === "del")).toEqual([]);
		const bashAfterEnd = afterBashEnd.doc.main!.find((n) => n.id === "t.s1.tool.b1")!;
		expect(bashAfterEnd.p).toMatchObject({ status: "done", took: 180, preview: { tail: 6 } });
		expect(bashAfterEnd.c?.[0]?.p?.text).toBe("line 1\nline 2\nALL OK");

		// 6. toolResults persist + Turn 2 empty message_start -> ZERO visual ops on tool nodes (only settle), ZERO del ops!
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "r1",
			toolName: "read",
			content: [fauxText("export const a = 1;")],
			isError: false,
			durationMs: 25,
			timestamp: Date.now(),
		});
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "r2",
			toolName: "read",
			content: [fauxText("export const b = 2;")],
			isError: false,
			durationMs: 45,
			timestamp: Date.now(),
		});
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "b1",
			toolName: "bash",
			content: [fauxText("line 1\nline 2\nALL OK")],
			details: { exitCode: 0 },
			isError: false,
			durationMs: 180,
			timestamp: Date.now(),
		});
		streamingMessage = fauxAssistantMessage([], { timestamp: turnTs + 500 });
		const afterSettled = step();
		expect(afterSettled.ops.filter((op) => op[0] === "del")).toEqual([]);
		expect(
			afterSettled.ops.filter((op) => op[0] !== "settle" && typeof op[1] === "string" && op[1].startsWith("t.s1.")),
		).toEqual([]);
	});

	it("delegates to inner resultRendererComponent.renderTsp on custom tool wrapper components", () => {
		const sm = SessionManager.inMemory("/tmp/custom-tool-tsp");
		sm.appendMessage({ role: "user", content: "Ask me", timestamp: 100 });
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "ask-1", name: "ask_user_question", arguments: { questions: [] } }],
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
			timestamp: 200,
		});
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "ask-1",
			toolName: "ask_user_question",
			content: [{ type: "text", text: "Layout: Split view" }],
			isError: false,
			timestamp: 300,
		});

		const innerResultRender = vi.fn(() => ["fallback ansi"]);
		const wrapperComp = {
			render: () => ["wrapper ansi"],
			invalidate() {},
			resultRendererComponent: {
				render: innerResultRender,
				invalidate() {},
				renderTsp: () => ({
					id: "summary",
					k: "row",
					c: [{ id: "ans", k: "badge", p: { text: "Split view", tone: "accent" } }],
				}),
			},
		};

		const projector = new TspChatProjector();
		const session = { sessionManager: sm, cwd: "/tmp/custom-tool-tsp" } as unknown as AgentSession;
		const projected = projector.project({
			session,
			tabId: "t1",
			resolveCustomToolComponent: (callId) => (callId === "ask-1" ? wrapperComp : undefined),
			toolOutputExpanded: true,
			hideThinkingBlock: false,
			context: makeContext(),
		});

		const toolNode = projected.nodes.find((n) => n.k === "tool");
		expect(toolNode).toBeDefined();
		expect(JSON.stringify(toolNode)).toContain('"text":"Split view"');
		expect(JSON.stringify(toolNode)).not.toContain('"k":"rows"');
		expect(innerResultRender).not.toHaveBeenCalled();
	});

	it("wires clickable actions for running bash cancel, queue rows, bash mode pill exit, and welcome cwd", () => {
		const sm = SessionManager.inMemory("/tmp/dead-tap-chat");
		const fakeTui = { requestRender: vi.fn() } as unknown as TUI;
		const editor = new MixcodePromptEditor(fakeTui, getEditorTheme(), KeybindingsManager.create());
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const chatProjector = new TspChatProjector();
		const dockProjector = new TspDockProjector();

		// Welcome screen cwd tip is a clickable button routed through dockProjector.
		const welcomeProj = chatProjector.project({
			session: { sessionManager: sm, cwd: "/tmp/dead-tap-chat" } as unknown as AgentSession,
			tabId: "t1",
			version: "1.0.0",
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		});
		const findNode = (nodes: readonly TspNode[], pred: (n: TspNode) => boolean): TspNode | undefined => {
			for (const n of nodes) {
				if (pred(n)) return n;
				if (n.c) {
					const inner = findNode(n.c, pred);
					if (inner) return inner;
				}
			}
			return undefined;
		};
		const welcomeCwdBtn = findNode(welcomeProj.nodes, (n) => n.id.endsWith(".welcome.tip"));
		expect(welcomeCwdBtn?.k).toBe("button");
		expect(welcomeCwdBtn?.p?.actions).toEqual({ click: "open-workdir" });

		let workdirOpened = 0;
		expect(
			dockProjector.handleEvent({ ev: "action", sf: "s1", id: welcomeCwdBtn!.id, act: "open-workdir" }, editor, {
				onSelectTab: () => {},
				onSendPrompt: () => {},
				onOpenWorkdirPicker: () => {
					workdirOpened++;
				},
			}),
		).toBe(true);
		expect(workdirOpened).toBe(1);

		// Running Bash execution block exposes a clickable Cancel button both before and during streaming output.
		const runningBash = new BashExecutionComponent("sleep 60", fakeTui);
		const bashProjEmpty = chatProjector.project({
			session: { sessionManager: sm, cwd: "/tmp/dead-tap-chat" } as unknown as AgentSession,
			tabId: "t1",
			chatContainerChildren: [runningBash],
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		});
		expect(findNode(bashProjEmpty.nodes, (n) => n.id.endsWith(".cancel"))?.p?.actions).toEqual({
			click: "stop-turn",
		});

		runningBash.appendOutput("running check...\n");
		const bashProj = chatProjector.project({
			session: { sessionManager: sm, cwd: "/tmp/dead-tap-chat" } as unknown as AgentSession,
			tabId: "t1",
			chatContainerChildren: [runningBash],
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		});
		const cancelBtn = findNode(bashProj.nodes, (n) => n.id.endsWith(".cancel"));
		expect(cancelBtn?.k).toBe("button");
		expect(cancelBtn?.p?.text).toBe("Cancel");
		expect(cancelBtn?.p?.actions).toEqual({ click: "stop-turn" });

		let stopped = 0;
		expect(
			dockProjector.handleEvent({ ev: "action", sf: "s1", id: cancelBtn!.id, act: "stop-turn" }, editor, {
				onSelectTab: () => {},
				onSendPrompt: () => {},
				onStopTurn: () => {
					stopped++;
				},
			}),
		).toBe(true);
		expect(stopped).toBe(1);

		// Every queued item row is clickable to edit the queue.
		// Bash mode pill (`!` and `!!`) has exit-bash-mode action and strips the bang prefix preserving text & cursor.
		editor.setText("!!git status");
		const dockProj = dockProjector.project({
			session: makeFakeSession(sm),
			footerData,
			editor,
			pendingMessages: [
				{ kind: "steer", text: "First queued note" },
				{ kind: "follow-up", text: "Second queued note" },
			],
			composerFocused: true,
			context: makeContext(),
		});
		const queueRow0 = findNode(dockProj.dockNodes, (n) => n.id === "mpi.dock.queue.0");
		const queueRow1 = findNode(dockProj.dockNodes, (n) => n.id === "mpi.dock.queue.1");
		expect(queueRow0?.p?.actions).toEqual({ click: "edit-queue" });
		expect(queueRow1?.p?.actions).toEqual({ click: "edit-queue" });

		let editedQueue = 0;
		expect(
			dockProjector.handleEvent({ ev: "action", sf: "s1", id: "mpi.dock.queue.1", act: "edit-queue" }, editor, {
				onSelectTab: () => {},
				onSendPrompt: () => {},
				onEditQueue: () => {
					editedQueue++;
				},
			}),
		).toBe(true);
		expect(editedQueue).toBe(1);

		const bashModePill = findNode(dockProj.dockNodes, (n) => n.id === "mpi.composer.mode");
		expect(bashModePill?.p?.actions).toEqual({ click: "exit-bash-mode" });
		expect(bashModePill?.c?.some((n) => n.id === "mpi.composer.mode.x")).toBe(true);

		expect(
			dockProjector.handleEvent({ ev: "action", sf: "s1", id: "mpi.composer.mode", act: "exit-bash-mode" }, editor, {
				onSelectTab: () => {},
				onSendPrompt: () => {},
			}),
		).toBe(true);
		expect(editor.getText()).toBe("git status");

		editor.setText("!ls -la");
		expect(editor.exitTspShellMode()).toBe(true);
		expect(editor.getText()).toBe("ls -la");
		expect(editor.exitTspShellMode()).toBe(false);

		editor.setText("  !!git diff");
		expect(editor.exitTspShellMode()).toBe(true);
		expect(editor.getText()).toBe("  git diff");
	});

	it("handles desktop click (`select`/`activate`) and phone strip (`activate`=confirm, `select`=fill) on autocomplete lists", async () => {
		const sm = SessionManager.inMemory("/tmp/demo");
		const fakeTui = { requestRender: vi.fn() } as unknown as TUI;
		const editor = new MixcodePromptEditor(fakeTui, getEditorTheme(), KeybindingsManager.create());
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider(
				[
					{ name: "model", description: "Switch model" },
					{ name: "settings", description: "Open settings" },
					{ name: "resume", description: "Resume session" },
				],
				"/tmp/demo",
			),
		);
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const dockProjector = new TspDockProjector();
		const submitted: string[] = [];
		const changed: string[] = [];
		editor.onSubmit = (val) => submitted.push(val);
		editor.onChange = (val) => changed.push(val);

		const openSlashMenu = async (context: TspRenderContext) => {
			editor.setText("");
			dockProjector.handleEvent(
				{ ev: "edit", sf: "s1", id: TSP_EDITOR_NODE_ID, from: 0, to: 0, text: "/" },
				editor,
				{
					onSelectTab: () => {},
					onSendPrompt: () => {},
				},
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
			const projected = dockProjector.project({
				session: makeFakeSession(sm),
				footerData,
				editor,
				composerFocused: true,
				context,
			});
			expect(projected.caretOverlay?.id).toBe(TSP_AUTOCOMPLETE_OVERLAY_ID);
		};

		// 1. Desktop viewport: both `select` (single click) and `activate` (double click) confirm and submit.
		const desktopCtx = makeContext();
		await openSlashMenu(desktopCtx);
		const desktopModes: string[] = [];
		expect(
			dockProjector.handleEvent(
				{ ev: "activate", sf: "s1", id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list`, item: "ac.0" },
				editor,
				{
					onSelectTab: () => {},
					onSendPrompt: () => {},
					onSelectAutocomplete: (idx, mode = "confirm") => {
						desktopModes.push(mode);
						editor.handleTspAutocompleteSelect(idx, mode);
					},
				},
			),
		).toBe(true);
		expect(desktopModes).toEqual(["confirm"]);
		expect(submitted).toEqual(["/model"]);

		// 2. Phone viewport (<= 600px): `activate` (row tap) confirms & submits; `select` (fill arrow) fills without submitting.
		const phoneCtx: TspRenderContext = {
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
		await openSlashMenu(phoneCtx);
		editor.handleInput("m");
		editor.handleInput("o");
		await vi.waitFor(() => expect(editor.getTspEditorSnapshot().autocomplete?.items[0]?.label).toBe("model"));
		dockProjector.handleEvent(
			{ ev: "edit", sf: "s1", id: TSP_EDITOR_NODE_ID, from: 1, to: 3, text: "res", cursor: 4, len: 3 },
			editor,
			{ onSelectTab: vi.fn(), onSendPrompt: vi.fn() },
		);
		await vi.waitFor(() => expect(editor.getTspEditorSnapshot().autocomplete?.items[0]?.label).toBe("resume"));
		expect(editor.getText()).toBe("/res");
		expect(submitted).toEqual(["/model"]);
		await openSlashMenu(phoneCtx);
		const phoneModes: string[] = [];
		expect(
			dockProjector.handleEvent(
				{ ev: "activate", sf: "s1", id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list`, item: "ac.1" },
				editor,
				{
					onSelectTab: () => {},
					onSendPrompt: () => {},
					onSelectAutocomplete: (idx, mode = "confirm") => {
						phoneModes.push(mode);
						editor.handleTspAutocompleteSelect(idx, mode);
					},
				},
			),
		).toBe(true);
		expect(phoneModes).toEqual(["confirm"]);
		expect(submitted).toEqual(["/model", "/settings"]);

		await openSlashMenu(phoneCtx);
		changed.length = 0;
		expect(
			dockProjector.handleEvent(
				{ ev: "select", sf: "s1", id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list`, item: "ac.2" },
				editor,
				{
					onSelectTab: () => {},
					onSendPrompt: () => {},
					onSelectAutocomplete: (idx, mode = "confirm") => {
						phoneModes.push(mode);
						editor.handleTspAutocompleteSelect(idx, mode);
					},
				},
			),
		).toBe(true);
		expect(phoneModes).toEqual(["confirm", "fill"]);
		expect(submitted).toEqual(["/model", "/settings"]);
		expect(editor.getText()).toBe("/resume ");
		expect(editor.isShowingAutocomplete()).toBe(false);
		expect(changed.at(-1)).toBe("/resume ");

		// 3. Mobile stylesheet hides MixCode's duplicate mobile header when Tern's native `.ph-strip` chrome is active,
		// and both stylesheets stay below the 64 KiB single-frame APC cap.
		expect(MPI_MOBILE_STYLESHEET).toContain(
			".sf-overlay[data-role='omp.autocomplete'].ph-strip [data-role='mpi.ac.mhead']",
		);
		expect(Buffer.byteLength(MPI_TSP_STYLESHEET, "utf8")).toBeLessThan(65_536);
		expect(Buffer.byteLength(MPI_MOBILE_STYLESHEET, "utf8")).toBeLessThan(65_536);
	});

	it("surfaces nested edit/write diffs from codemode calls for Tern work-head stats and review", () => {
		const { session, editor, footerData, context } = makeDockInput();
		const listeners: Array<(event: unknown) => void> = [];
		(session as unknown as { subscribe: (fn: (event: unknown) => void) => () => void }).subscribe = (fn) => {
			listeners.push(fn);
			return () => {};
		};
		const emit = (event: unknown) => {
			for (const listener of listeners) listener(event);
		};

		const sm = session.sessionManager;
		sm.appendMessage({ role: "user", content: "Batch edit via codemode", timestamp: 1 });
		sm.appendMessage(
			fauxAssistantMessage(
				[fauxToolCall("codemode", { code: 'await tools.edit({ path: "src/a.ts" });' }, { id: "call/cm1" })],
				{ stopReason: "toolUse" },
			),
		);
		const mode = {
			activeTabIdForUi: "a",
			session,
			editor,
			ui: { hasCapturingOverlay: () => false },
			footerDataProvider: footerData,
			extensionWidgetsAbove: new Map(),
			extensionWidgetsBelow: new Map(),
			widgetPanelState: () => undefined,
			getTabBarModel: () => undefined,
			homeSelection: { active: false },
			toolOutputExpanded: false,
			hideThinkingBlock: false,
		};
		const { bridge } = bindInteractiveModeTsp(mode, {
			getLogDirectory: () => "/tmp",
			getToastHost: () => undefined,
			onHomeSelect: vi.fn(),
			onHomeAttach: vi.fn(),
		});

		// Nested edits starting before the first chat render (and with slash-bearing parent IDs) are still captured.
		emit({
			type: "tool_execution_start",
			toolCallId: "call/cm1/1",
			toolName: "edit",
			args: { path: "src/a.ts" },
			parentToolCallId: "call/cm1",
		});
		emit({
			type: "tool_execution_end",
			toolCallId: "call/cm1/1",
			toolName: "edit",
			result: {
				content: [{ type: "text", text: "Successfully replaced 1 block(s) in src/a.ts." }],
				details: { diff: "@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 20;\n+const c = 30;" },
			},
			isError: false,
			durationMs: 14,
			parentToolCallId: "call/cm1",
		});
		emit({
			type: "tool_execution_start",
			toolCallId: "call/cm1/2",
			toolName: "write",
			args: { path: "src/b.ts", content: "export const x = 1;\nexport const y = 2;\n" },
			parentToolCallId: "call/cm1",
		});
		emit({
			type: "tool_execution_end",
			toolCallId: "call/cm1/2",
			toolName: "write",
			result: { content: [{ type: "text", text: "Successfully wrote to src/b.ts" }], details: undefined },
			isError: false,
			durationMs: 9,
			parentToolCallId: "call/cm1",
		});
		emit({
			type: "tool_execution_start",
			toolCallId: "call/cm1/3",
			toolName: "read",
			args: { path: "src/a.ts" },
			parentToolCallId: "call/cm1",
		});
		emit({
			type: "tool_execution_end",
			toolCallId: "call/cm1/3",
			toolName: "read",
			result: { content: [{ type: "text", text: "const a = 1;" }], details: undefined },
			isError: false,
			durationMs: 4,
			parentToolCallId: "call/cm1",
		});
		emit({
			type: "tool_execution_start",
			toolCallId: "call/cm1/4",
			toolName: "edit",
			args: { path: "src/fail.ts" },
			parentToolCallId: "call/cm1",
		});
		emit({
			type: "tool_execution_end",
			toolCallId: "call/cm1/4",
			toolName: "edit",
			result: { content: [{ type: "text", text: "No match" }], details: { diff: "-x\n+y" } },
			isError: true,
			durationMs: 5,
			parentToolCallId: "call/cm1",
		});

		sm.appendMessage({
			role: "toolResult",
			toolCallId: "call/cm1",
			toolName: "codemode",
			content: [fauxText("Script completed\nWall time 0.1 seconds\nOutput:\nok")],
			isError: false,
			timestamp: 5000,
			durationMs: 120,
		});
		sm.appendMessage(fauxAssistantMessage([fauxText("Updated both files.")]));

		const doc = bridge.buildInlineDocument(context, []);
		const codemodeTool = doc.main?.find((n) => n.k === "tool" && n.p?.name === "codemode");
		expect(codemodeTool?.p?.access).toBe("write");
		const nestedTools = (codemodeTool?.c ?? []).filter((n) => n.k === "tool");
		expect(nestedTools).toHaveLength(2);
		expect(nestedTools[0]).toMatchObject({
			k: "tool",
			p: { name: "edit", title: "Edit", target: "src/a.ts", targetKind: "path", meta: ["+2 −1"] },
			c: [{ k: "diff", p: { path: "src/a.ts" } }],
		});
		expect(nestedTools[1]).toMatchObject({
			k: "tool",
			p: { name: "write", title: "Write", target: "src/b.ts", targetKind: "path", meta: ["+2"] },
			c: [{ k: "diff", p: { path: "src/b.ts" } }],
		});

		// Toggling a nested diff tool keeps its fold override across re-renders.
		const nestedId = nestedTools[0]!.id;
		expect(nestedTools[0]!.p?.collapsed).toBe(true);
		bridge.handleTspEvent({ ev: "toggle", sf: "s1", id: nestedId, collapsed: false });
		const reopened = bridge.buildInlineDocument(context, []);
		const reopenedNested = reopened.main
			?.find((n) => n.k === "tool" && n.p?.name === "codemode")
			?.c?.find((n) => n.id === nestedId);
		expect(reopenedNested?.p?.collapsed).toBe(false);
	});

	it("trims TUI box padding rows and avoids 6-line clamping on running custom extension tools", () => {
		const sm = SessionManager.inMemory("/tmp/running-custom-tool");
		sm.appendMessage({ role: "user", content: "Run foreground subagent and search", timestamp: 1000 });
		sm.appendMessage(
			fauxAssistantMessage(
				[
					fauxToolCall(
						"Agent",
						{
							subagent_type: "Explore",
							description: "Inspect TSP tool folding and ctrl+b hint rendering across projector and Tern",
						},
						{ id: "call-agent-1" },
					),
					fauxToolCall("web_search", { queries: ["q1", "q2", "q3"] }, { id: "call-web-1" }),
				],
				{ stopReason: "toolUse" },
			),
		);

		const fakeUi = { requestRender: vi.fn() } as unknown as TUI;
		const agentComp = new ToolExecutionComponent(
			"Agent",
			"call-agent-1",
			{
				subagent_type: "Explore",
				description: "Inspect TSP tool folding and ctrl+b hint rendering across projector and Tern",
			},
			{},
			{
				renderCall: (args, t) =>
					new Text(
						`▸ ${t.fg("toolTitle", t.bold((args as { subagent_type: string }).subagent_type))}  ${t.fg("muted", (args as { description: string }).description)}`,
						0,
						0,
					),
				renderResult: (_result, { isPartial }, t) => {
					if (isPartial) {
						const box = new Container();
						box.addChild(
							new Text(`${t.fg("accent", "⠋")} ${t.fg("dim", "haiku · ↻3 · 5 tool uses · 33.8k tokens")}`, 0, 0),
						);
						box.addChild(
							new Text(
								t.fg(
									"dim",
									"  ⎿  Reading packages/coding-agent/src/modes/interactive/mixcode/tsp/chat-projector.ts and checking preview clamping…",
								),
								0,
								0,
							),
						);
						box.addChild(new Text(t.fg("dim", "     (ctrl+b to run in background)"), 0, 0));
						return box;
					}
					return new Text(t.fg("dim", "  ⎿  Done"), 0, 0);
				},
			},
			fakeUi,
			"/tmp/running-custom-tool",
		);
		agentComp.markExecutionStarted();
		agentComp.updateResult(
			{ content: [{ type: "text", text: "5 tool uses..." }], details: { status: "running" }, isError: false },
			true,
		);

		// A second custom tool with an internal Spacer(1) between sections verifies internal blank rows stay intact.
		const webComp = new ToolExecutionComponent(
			"web_search",
			"call-web-1",
			{ queries: ["q1", "q2", "q3"] },
			{},
			{
				renderCall: (_args, t) => new Text(`${t.fg("toolTitle", "web_search")}\n  "q1"\n  "q2"\n  "q3"`, 0, 0),
				renderResult: (_result, { isPartial }, t) => {
					if (!isPartial) return new Text("Done", 0, 0);
					const c = new Container();
					c.addChild(new Spacer(1));
					c.addChild(new Text(`${t.fg("warning", "Open curator:")}\n  ctrl+k reopens`, 0, 0));
					return c;
				},
			},
			fakeUi,
			"/tmp/running-custom-tool",
		);
		webComp.markExecutionStarted();
		webComp.updateResult({ content: [{ type: "text", text: "waiting..." }], isError: false }, true);

		const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
		const projector = new TspChatProjector();
		const runningRes = projector.project({
			session: makeFakeSession(sm),
			tabId: "t1",
			activeTools: new Map<string, ActiveToolSnapshot>([
				[
					"call-agent-1",
					{
						toolCallId: "call-agent-1",
						toolName: "Agent",
						args: {
							subagent_type: "Explore",
							description: "Inspect TSP tool folding and ctrl+b hint rendering across projector and Tern",
						},
						isPartial: true,
						isError: false,
						customComponent: agentComp,
					},
				],
				[
					"call-web-1",
					{
						toolCallId: "call-web-1",
						toolName: "web_search",
						args: { queries: ["q1", "q2", "q3"] },
						isPartial: true,
						isError: false,
						customComponent: webComp,
					},
				],
			]),
			toolOutputExpanded: false,
			hideThinkingBlock: true,
			context: makeContext(),
		});

		const runningAgent = runningRes.nodes.find((n) => n.k === "tool" && n.p?.name === "Agent")!;
		expect(runningAgent.p?.status).toBe("running");
		expect(runningAgent.p?.preview).toEqual({ lines: 24 });
		const agentLines = (runningAgent.c?.[0]?.p?.lines as string[]).map(strip);
		expect(agentLines[0]!.trim()).toContain("Explore");
		expect(agentLines[agentLines.length - 1]!.trim()).toBe("(ctrl+b to run in background)");

		const runningWeb = runningRes.nodes.find((n) => n.k === "tool" && n.p?.name === "web_search")!;
		expect(runningWeb.p?.preview).toEqual({ lines: 24 });
		const webLines = (runningWeb.c?.[0]?.p?.lines as string[]).map(strip);
		expect(webLines[0]!.trim()).toBe("web_search");
		expect(webLines[webLines.length - 1]!.trim()).toBe("ctrl+k reopens");
		// Internal blank separator row between call queries and curator result is preserved.
		expect(webLines.slice(1, -1).some((l) => l.trim().length === 0)).toBe(true);

		// Once settled, preview returns to the normal 6-line cap while keeping trimmed outer rows.
		agentComp.updateResult(
			{
				content: [{ type: "text", text: "Done" }],
				details: { status: "completed" },
				isError: false,
				durationMs: 3200,
			},
			false,
		);
		sm.appendMessage({
			role: "toolResult",
			toolCallId: "call-agent-1",
			toolName: "Agent",
			content: [fauxText("Done")],
			isError: false,
			timestamp: 4200,
			durationMs: 3200,
		});
		const settledRes = projector.project({
			session: makeFakeSession(sm),
			tabId: "t1",
			resolveCustomToolComponent: (id) => (id === "call-agent-1" ? agentComp : undefined),
			toolOutputExpanded: false,
			hideThinkingBlock: true,
			context: makeContext(),
		});
		const settledAgent = settledRes.nodes.find((n) => n.k === "tool" && n.p?.name === "Agent")!;
		expect(settledAgent.p?.status).toBe("done");
		expect(settledAgent.p?.preview).toEqual({ lines: 6 });
		const settledLines = (settledAgent.c?.[0]?.p?.lines as string[]).map(strip);
		expect(settledLines[0]!.trim()).toContain("Explore");
		expect(settledLines[settledLines.length - 1]!.trim()).toContain("Done");
	});
});
