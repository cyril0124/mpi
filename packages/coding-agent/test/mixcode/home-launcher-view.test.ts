import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	stripTerminalSequences,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	createHomeSelection,
	HOME_LAUNCHER_SLASH_COMMANDS,
	isAgentsSurfaceActive,
	isAllowedHomeLauncherCommand,
	isHomeLauncherActive,
	setHomeSurface,
} from "../../src/core/mixcode/home/home-state.ts";
import type { AgentTab, TabManager } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import {
	type HomeLauncherAction,
	type HomeLauncherModel,
	HomeLauncherView,
} from "../../src/modes/interactive/components/mixcode/home/home-launcher-view.ts";
import {
	type ComposerContext,
	composerPlaceholder,
	editorCardChrome,
} from "../../src/modes/interactive/components/mixcode/input-dock/composer-state.ts";
import type { MetaAction } from "../../src/modes/interactive/components/mixcode/input-dock/input-meta.ts";
import { type CommandSource, collectSlashCommands } from "../../src/modes/interactive/mixcode/command-list.ts";
import {
	HomeController,
	type HomeControllerHost,
	type HomeRosterEntry,
} from "../../src/modes/interactive/mixcode/home/home-controller.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

beforeEach(() => {
	initTheme("dark");
});

class StubEditor implements Component {
	receivedMouse: TuiMouseEvent[] = [];
	lastWidth = 0;

	invalidate(): void {}

	render(width: number): string[] {
		this.lastWidth = width;
		const inner = Math.max(0, width - 2);
		return [`╭${"─".repeat(inner)}╮`, `│${" ".repeat(inner)}│`, `╰${"─".repeat(inner)}╯`];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		this.receivedMouse.push(event);
		return { handled: true };
	}
}

function mouse(
	type: TuiMouseEvent["type"],
	x: number,
	y: number,
	button: TuiMouseEvent["button"] = "left",
): TuiMouseEvent {
	return {
		type,
		button,
		x,
		y,
		screenX: x,
		screenY: y,
		width: 100,
		height: 24,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

function makeModel(overrides: Partial<HomeLauncherModel> = {}): HomeLauncherModel {
	return {
		version: "1.0.0-test",
		workdir: "/tmp/demo-repo",
		model: "anthropic/claude-sonnet-4",
		thinking: "Medium",
		iconMode: "ascii",
		agentCount: 3,
		workingCount: 1,
		waitingCount: 1,
		loadingCount: 0,
		overlayOpen: false,
		...overrides,
	};
}

describe("HomeLauncherView", () => {
	it("renders a centered composer, meta pills, and Agents/Resume buttons", () => {
		const editor = new StubEditor();
		const view = new HomeLauncherView({
			editor,
			getModel: () => makeModel(),
			getHeight: () => 24,
			onMetaAction: () => {},
			onAction: () => {},
		});

		const lines = view.render(100);
		expect(lines).toHaveLength(24);
		expect(editor.lastWidth).toBe(84);

		const plain = lines.map((line) => stripTerminalSequences(line));
		const frame = plain.join("\n");
		expect(frame).toContain(" HOME ");
		expect(frame).toContain("█▄ ▄█  ▀█▀  ▀▄ ▄▀  ▄▀▀▀▄  ▄▀▀▀▄  █▀▀▀▄  █▀▀▀▀");
		expect(frame).toContain("█   █  ▄█▄  ▄▀ ▀▄  ▀▄▄▄▀  ▀▄▄▄▀  █▄▄▄▀  █▄▄▄▄");
		expect(frame).toContain("MixCode / HOME");
		expect(frame).toContain("MixCode v1.0.0-test");
		expect(frame).toContain("/tmp/demo-repo");
		expect(frame).toContain("claude-sonnet-4");
		expect(frame).toContain("Medium");
		expect(frame).toContain("[ Agents (3: 1 working, 1 input) ]");
		expect(frame).toContain("[ Resume ]");
		expect(frame).toContain("Enter: new agent");
		expect(frame).toContain("→: agents");
	});

	it("hit-tests top-left Agents badge, meta pills, Resume button, and translates editor mouse coordinates", () => {
		const editor = new StubEditor();
		const metaClicks: MetaAction[] = [];
		const actions: HomeLauncherAction[] = [];
		const view = new HomeLauncherView({
			editor,
			getModel: () => makeModel(),
			getHeight: () => 24,
			onMetaAction: (action) => metaClicks.push(action),
			onAction: (action) => actions.push(action),
		});

		const plain = view.render(100).map((line) => stripTerminalSequences(line));

		const metaRow = plain.findIndex((line) => line.includes("claude-sonnet-4"));
		expect(metaRow).toBeGreaterThan(0);
		const workdirX = plain[metaRow]!.indexOf("/tmp/demo-repo");
		const modelX = plain[metaRow]!.indexOf("claude-sonnet-4");
		const thinkingX = plain[metaRow]!.indexOf("Medium");

		view.handleMouse(mouse("press", workdirX + 1, metaRow));
		view.handleMouse(mouse("press", modelX + 1, metaRow));
		view.handleMouse(mouse("press", thinkingX + 1, metaRow));
		expect(metaClicks).toEqual(["workdir", "models", "thinking"]);

		const topBarRow = plain.findIndex((line) => line.includes("[ Agents"));
		expect(topBarRow).toBe(1);
		const agentsX = plain[topBarRow]!.indexOf("[ Agents");

		const resumeRow = plain.findIndex((line) => line.includes("[ Resume ]"));
		expect(resumeRow).toBeGreaterThan(metaRow);
		const resumeX = plain[resumeRow]!.indexOf("[ Resume ]");

		view.handleMouse(mouse("press", agentsX + 2, topBarRow));
		view.handleMouse(mouse("release", agentsX + 2, topBarRow));
		view.handleMouse(mouse("press", resumeX + 2, resumeRow));
		view.handleMouse(mouse("release", resumeX + 2, resumeRow));
		expect(actions).toEqual(["agents", "resume"]);

		const editorRow = plain.findIndex((line) => line.includes("╭"));
		const editorLeft = plain[editorRow]!.indexOf("╭");
		view.handleMouse(mouse("press", editorLeft + 5, editorRow + 1));
		expect(editor.receivedMouse).toHaveLength(1);
		expect(editor.receivedMouse[0]!.x).toBe(5);
		expect(editor.receivedMouse[0]!.y).toBe(1);
	});

	it("disables the Agents button and hides the right-arrow hint when zero tabs exist", () => {
		const editor = new StubEditor();
		const actions: HomeLauncherAction[] = [];
		const view = new HomeLauncherView({
			editor,
			getModel: () => makeModel({ agentCount: 0, workingCount: 0, waitingCount: 0 }),
			getHeight: () => 20,
			onMetaAction: () => {},
			onAction: (action) => actions.push(action),
		});

		const plain = view.render(90).map((line) => stripTerminalSequences(line));
		const frame = plain.join("\n");
		expect(frame).toContain("[ Agents (0) ]");
		expect(frame).not.toContain("→: agents");

		const buttonRow = plain.findIndex((line) => line.includes("[ Agents (0) ]"));
		const agentsX = plain[buttonRow]!.indexOf("[ Agents (0) ]");
		view.handleMouse(mouse("press", agentsX + 2, buttonRow));
		view.handleMouse(mouse("release", agentsX + 2, buttonRow));
		expect(actions).toEqual([]);
	});

	it("renders full Package Updates Available block below Resume without shifting the centered editor", () => {
		const editor = new StubEditor();
		const baseline = new HomeLauncherView({
			editor,
			getModel: () => makeModel({ packageUpdates: [] }),
			getHeight: () => 28,
			onMetaAction: () => {},
			onAction: () => {},
		})
			.render(100)
			.map((line) => stripTerminalSequences(line));

		const withUpdates = new HomeLauncherView({
			editor,
			getModel: () => makeModel({ packageUpdates: ["@scope/ext-alpha", "@scope/ext-beta"] }),
			getHeight: () => 28,
			onMetaAction: () => {},
			onAction: () => {},
		})
			.render(100)
			.map((line) => stripTerminalSequences(line));

		const baseEditorRow = baseline.findIndex((line) => line.includes("╭"));
		const updatesEditorRow = withUpdates.findIndex((line) => line.includes("╭"));
		const resumeRow = withUpdates.findIndex((line) => line.includes("[ Resume ]"));
		const headingRow = withUpdates.findIndex((line) => line.includes("Package Updates Available"));
		expect(updatesEditorRow).toBe(baseEditorRow);
		expect(headingRow).toBeGreaterThan(resumeRow);
		expect(withUpdates[headingRow]!.indexOf("Package Updates Available")).toBe(
			withUpdates[updatesEditorRow]!.indexOf("╭"),
		);

		const frame = withUpdates.join("\n");
		expect(frame).toContain("Package updates are available. Run pi update --extensions");
		expect(frame).toContain("Packages:");
		expect(frame).toContain("- @scope/ext-alpha");
		expect(frame).toContain("- @scope/ext-beta");

		// Tight viewport clips the package list with a continuation line while keeping the editor visible.
		const tight = new HomeLauncherView({
			editor,
			getModel: () =>
				makeModel({
					packageUpdates: ["@scope/a", "@scope/b", "@scope/c", "@scope/d", "@scope/e", "@scope/f"],
				}),
			getHeight: () => 18,
			onMetaAction: () => {},
			onAction: () => {},
		})
			.render(100)
			.map((line) => stripTerminalSequences(line));
		expect(tight).toHaveLength(18);
		const tightFrame = tight.join("\n");
		expect(tightFrame).toContain("╭");
		expect(tightFrame).toContain("Package Updates Available");
		expect(tightFrame).toContain("… more package updates · pi update --extensions");
	});

	it("degrades the hero logo to one line on narrow, short, or selector-expanded viewports, and hides it when cramped", () => {
		const heroMarker = "█▄ ▄█  ▀█▀  ▀▄ ▄▀";
		const editor = new StubEditor();
		const renderFrame = (width: number, height: number, customEditor: Component = editor): string[] =>
			new HomeLauncherView({
				editor: customEditor,
				getModel: () => makeModel(),
				getHeight: () => height,
				onMetaAction: () => {},
				onAction: () => {},
			})
				.render(width)
				.map((line) => stripTerminalSequences(line));

		// Narrow width (`cardWidth = 46 < 47`) falls back to the single-line header.
		const narrow = renderFrame(48, 24);
		expect(narrow).toHaveLength(24);
		expect(narrow.join("\n")).not.toContain(heroMarker);
		expect(narrow.join("\n")).toContain("MixCode / HOME");

		// Short height (`bodyBudget = 11 < 16`) falls back to the single-line header.
		const short = renderFrame(100, 14);
		expect(short).toHaveLength(14);
		expect(short.join("\n")).not.toContain(heroMarker);
		expect(short.join("\n")).toContain("MixCode / HOME");

		// Expanded inline selector (10 rows inside editor slot on a 24-row screen) collapses the hero logo.
		const expandedEditor: Component = {
			invalidate() {},
			render: (width) => Array.from({ length: 10 }, (_, idx) => `selector-row-${idx}`.padEnd(width, " ")),
		};
		const expanded = renderFrame(100, 24, expandedEditor);
		expect(expanded).toHaveLength(24);
		expect(expanded.join("\n")).not.toContain(heroMarker);
		expect(expanded.join("\n")).toContain("MixCode / HOME");
		expect(expanded.join("\n")).toContain("selector-row-9");

		// Ultra-cramped height (`bodyBudget = 5 < compactRows = 6`) drops the header while keeping the full editor visible.
		const cramped = renderFrame(100, 7);
		expect(cramped).toHaveLength(7);
		expect(cramped.join("\n")).not.toContain(heroMarker);
		expect(cramped.join("\n")).not.toContain("MixCode / HOME");
		expect(cramped.join("\n")).toContain("╭");
		expect(cramped.join("\n")).toContain("╰");
	});

	it("animates the hero logo shimmer and paints ambient stars strictly outside the card safe zone", () => {
		const editor = new StubEditor();
		const renderRaw = (overrides: Partial<HomeLauncherModel>) =>
			new HomeLauncherView({
				editor,
				getModel: () => makeModel(overrides),
				getHeight: () => 28,
				onMetaAction: () => {},
				onAction: () => {},
			}).render(110);

		const frameA = renderRaw({ animate: true, now: 500 });
		const frameB = renderRaw({ animate: true, now: 1200 });
		const staticFrame = renderRaw({ animate: false, now: 500 });

		// Different timestamps during the sweep produce distinct shimmer SGR frames on the logo rows.
		expect(frameA).not.toEqual(frameB);

		const plainAnimated = frameA.map((line) => stripTerminalSequences(line));
		const plainStatic = staticFrame.map((line) => stripTerminalSequences(line));

		// Stars appear in outer blank margins when animated, and disappear when animation is disabled.
		const editorRow = plainAnimated.findIndex((line) => line.includes("╭"));
		const editorLeft = plainAnimated[editorRow]!.indexOf("╭");
		const editorRight = plainAnimated[editorRow]!.indexOf("╮");
		expect(plainAnimated[editorRow]!.slice(editorLeft, editorRight + 1)).toBe(
			plainStatic[editorRow]!.slice(editorLeft, editorRight + 1),
		);
		expect(plainAnimated[editorRow + 1]!.slice(editorLeft, editorRight + 1)).toBe(
			plainStatic[editorRow + 1]!.slice(editorLeft, editorRight + 1),
		);

		// At least one ambient star renders in the outer margin rows when animated, and none when disabled.
		const marginStars = (lines: string[]) =>
			lines
				.slice(2, -1)
				.map((line, index) => {
					const y = index + 2;
					if (y >= editorRow - 5 && y <= editorRow + 6) {
						return `${line.slice(0, Math.max(0, editorLeft - 3))}${line.slice(editorRight + 4)}`;
					}
					return line;
				})
				.join("");
		expect(marginStars(plainAnimated)).toMatch(/[.+*]/);
		expect(marginStars(plainStatic).trim()).toBe("");
	});
});

describe("HomeController three-surface navigation and launch flow", () => {
	function makeTab(options: {
		id: string;
		title: string;
		cwd: string;
		messages?: unknown[];
		getContextUsage?: () => unknown;
	}): AgentTab {
		const session = {
			messages: options.messages ?? [],
			isStreaming: false,
			model: { provider: "anthropic", id: "claude-sonnet-4", reasoning: true } as Model<Api>,
			setModel: vi.fn(async function (this: { model: Model<Api> }, model: Model<Api>) {
				this.model = model;
			}),
			setThinkingLevel: vi.fn(),
			prompt: vi.fn(async () => {}),
			getContextUsage: options.getContextUsage ?? vi.fn(() => ({ tokens: 50, contextWindow: 1000 })),
		};
		return {
			id: options.id,
			title: options.title,
			status: "idle",
			unread: false,
			loading: false,
			runtime: {
				cwd: options.cwd,
				session,
			},
		} as unknown as AgentTab;
	}

	function createControllerHarness(initialTabs: AgentTab[]) {
		const tabs = [...initialTabs];
		let activeTab = tabs[0]!;
		const homeSelection = createHomeSelection();
		let editorValue = "";
		const mountedSurfaces: string[] = [];
		const activatedTabs: string[] = [];
		const createdTabWorkdirs: string[] = [];
		let homeInFront = false;

		const tabManager = {
			list: () => tabs,
			getActive: () => activeTab,
			setDraft: vi.fn(),
			setHomeInFront: (value: boolean) => {
				homeInFront = value;
			},
		} as unknown as TabManager;

		let controller!: HomeController;
		const host: HomeControllerHost = {
			tabManager,
			restoringTabs: [],
			homeSelection,
			homeView: undefined,
			homeLauncherView: undefined,
			version: "1.0.0",
			tabsWorkdir: "/tmp/project",
			iconMode: "ascii",
			homeAnimation: true,
			packageUpdates: [],
			activeTabIdForUi: activeTab.id,
			ui: {
				hasOverlay: () => false,
				hasCapturingOverlay: () => false,
				requestRender: vi.fn(),
				terminal: { columns: 100, rows: 30 },
			} as unknown as HomeControllerHost["ui"],
			editor: {
				getExpandedText: () => editorValue,
			} as unknown as HomeControllerHost["editor"],
			tabBarContainer: undefined,
			documentContainer: new Container(),
			footerContainer: new Container(),
			statusContainer: new Container(),
			windowedTranscript: undefined,
			transcriptScrollView: undefined,
			activeStatusIndicator: undefined,
			setActiveWorkingIndicatorEmbedded: () => {},
			setProgramResumeTabId: () => {},
			reportProgramResume: () => {},
			enqueueTabSwitch: async (run) => {
				await run();
			},
			clearCompactionHistoryNotice: () => {},
			parkTabInteractions: () => {},
			detachExtensionTerminalInputListeners: () => {},
			applyFullscreenScrollbarSetting: () => {},
			leaveVimMode: () => {},
			editorText: () => editorValue,
			setEditorText: (text) => {
				editorValue = text;
			},
			updateEditorBorderColor: () => {},
			requestWidgetRender: () => {},
			captureScroll: () => {},
			updateTerminalTitle: () => {},
			buildDocumentChildren: () => {},
			setEditorWorkingStatusIndicator: () => false,
			displayOverride: () => undefined,
			displayWorkdir: (fallback) => fallback,
			tabWaitingForInput: () => false,
			activateTab: async (tab) => {
				activeTab = tab;
				activatedTabs.push(tab.id);
				controller.leaveHome();
			},
			activateHome: () => controller.activateHome(),
			activateAgents: () => controller.activateAgents(),
			mountHomeSurface: (surface) => {
				mountedSurfaces.push(surface);
			},
			defaultLaunchModel: () => activeTab.runtime?.session.model,
			defaultLaunchThinkingLevel: () => "medium",
			setDefaultModelAndProvider: vi.fn(),
			setDefaultThinkingLevel: vi.fn(),
			setupAutocompleteProvider: vi.fn(),
			openWorkdirPicker: vi.fn(),
			createLaunchTab: async (workdir) => {
				createdTabWorkdirs.push(workdir);
				const created = makeTab({ id: `tab-${tabs.length + 1}`, title: `Agent ${tabs.length + 1}`, cwd: workdir });
				tabs.push(created);
				return created;
			},
			notifyToast: vi.fn(),
			showError: vi.fn(),
			submitHomeCommand: vi.fn(async () => {}),
			recordPromptHistory: vi.fn(),
			restoreFailedPrompt: vi.fn(),
			runInTabConsole: async (_tab, fn) => await fn(),
			isShowingAutocomplete: () => false,
			homeRoster: (): HomeRosterEntry[] => controller.roster(),
			homeRosterEntry: (tab, phase) => controller.rosterEntry(tab, phase),
			parkFooterForHome: () => controller.parkFooterForHome(),
			hideStatusForHome: () => controller.hideStatusForHome(),
			restoreFooterAfterHome: () => controller.restoreFooterAfterHome(),
			restoreStatusAfterHome: () => controller.restoreStatusAfterHome(),
		};

		controller = new HomeController(host);
		return {
			controller,
			host,
			homeSelection,
			tabs,
			mountedSurfaces,
			activatedTabs,
			createdTabWorkdirs,
			getHomeInFront: () => homeInFront,
			setEditor: (value: string) => {
				editorValue = value;
			},
		};
	}

	it("navigates symmetrically along Home <-> Agents <-> Agent Tab with left/right on an empty composer", async () => {
		const tab1 = makeTab({ id: "t1", title: "Agent 1", cwd: "/tmp/project" });
		const harness = createControllerHarness([tab1]);

		// From Agent Tab: left enters Agents.
		expect(harness.controller.handleReturn()).toBe(true);
		await Promise.resolve();
		expect(isAgentsSurfaceActive(harness.homeSelection)).toBe(true);
		expect(harness.getHomeInFront()).toBe(true);

		// From Agents: left enters Home.
		expect(harness.controller.handleReturn()).toBe(true);
		await Promise.resolve();
		expect(isHomeLauncherActive(harness.homeSelection)).toBe(true);
		expect(harness.mountedSurfaces).toEqual(["agents", "home"]);

		// From Home: up/down and Ctrl+F stay with the composer; right stays with the composer while typing.
		expect(harness.controller.handleSelect(1)).toBe(false);
		expect(harness.controller.handleToggleNonIdle()).toBe(false);
		harness.setEditor("draft");
		expect(harness.controller.handleAttach()).toBe(false);
		expect(isHomeLauncherActive(harness.homeSelection)).toBe(true);

		// Empty composer on Home: right enters Agents, and left returns to Home.
		harness.setEditor("");
		expect(harness.controller.handleAttach()).toBe(true);
		await Promise.resolve();
		expect(isAgentsSurfaceActive(harness.homeSelection)).toBe(true);
		expect(harness.controller.handleReturn()).toBe(true);
		await Promise.resolve();
		expect(isHomeLauncherActive(harness.homeSelection)).toBe(true);

		// Explicit action button enters Agents, then right attaches back to the selected tab.
		await harness.controller.runLauncherAction("agents");
		expect(isAgentsSurfaceActive(harness.homeSelection)).toBe(true);
		expect(harness.controller.handleAttach()).toBe(true);
		await Promise.resolve();
		expect(harness.homeSelection.active).toBe(false);
		expect(harness.homeSelection.surface).toBe("none");
		expect(harness.activatedTabs).toEqual(["t1"]);

		// Empty roster on Home: right is declined instead of opening an empty Agents board.
		setHomeSurface(harness.homeSelection, "home");
		harness.tabs.length = 0;
		expect(harness.controller.handleAttach()).toBe(false);
		expect(isHomeLauncherActive(harness.homeSelection)).toBe(true);
	});

	it("reuses the sole empty startup tab in matching workdir and applies pre-launch model/thinking", async () => {
		const tab1 = makeTab({ id: "t1", title: "Agent 1", cwd: "/tmp/project" });
		const harness = createControllerHarness([tab1]);
		await harness.controller.activateHome();

		const customModel = { provider: "openai", id: "gpt-5", reasoning: true } as Model<Api>;
		harness.controller.setLaunchModel(customModel);
		harness.controller.setLaunchThinkingLevel("high");
		harness.setEditor("Fix the home layout");

		expect(harness.controller.handleSend("\r")).toBe(true);
		await vi.waitFor(() => expect(harness.activatedTabs).toEqual(["t1"]));

		expect(harness.createdTabWorkdirs).toEqual([]);
		expect(tab1.runtime!.session.setModel).toHaveBeenCalledWith(customModel, { persist: false });
		expect(tab1.runtime!.session.setThinkingLevel).toHaveBeenCalledWith("high", { persist: false });
		expect(tab1.runtime!.session.prompt).toHaveBeenCalledWith("Fix the home layout");
	});

	it("spawns a new tab when Home launch workdir differs from the startup tab", async () => {
		const tab1 = makeTab({ id: "t1", title: "Agent 1", cwd: "/tmp/project" });
		const harness = createControllerHarness([tab1]);
		await harness.controller.activateHome();

		harness.controller.setLaunchWorkdir("/tmp/other-repo");
		harness.setEditor("Inspect other repo");

		expect(harness.controller.handleSend("\r")).toBe(true);
		await vi.waitFor(() => expect(harness.activatedTabs).toEqual(["tab-2"]));

		expect(harness.createdTabWorkdirs).toEqual(["/tmp/other-repo"]);
		expect(harness.tabs[1]!.runtime!.session.prompt).toHaveBeenCalledWith("Inspect other repo");
	});

	it("attaches to the selected agent when Enter is pressed on Agents", async () => {
		const tab1 = makeTab({ id: "t1", title: "Agent 1", cwd: "/tmp/project" });
		const tab2 = makeTab({ id: "t2", title: "Agent 2", cwd: "/tmp/project" });
		const harness = createControllerHarness([tab1, tab2]);
		await harness.controller.activateAgents();
		harness.controller.handleSelect(1);

		expect(harness.controller.handleSend("\r")).toBe(true);
		await vi.waitFor(() => expect(harness.activatedTabs).toEqual(["t2"]));
	});

	it("does not read transcript context usage when building HomeLauncherModel", async () => {
		const getContextUsage = vi.fn(() => ({ tokens: 123, contextWindow: 1000 }));
		const tab1 = makeTab({ id: "t1", title: "Agent 1", cwd: "/tmp/project", getContextUsage });
		const harness = createControllerHarness([tab1]);
		await harness.controller.activateHome();

		const model = harness.controller.getLauncherModel();
		expect(model.agentCount).toBe(1);
		expect(getContextUsage).not.toHaveBeenCalled();
	});

	it("renders distinct composer placeholder and card title for Home vs Agents", () => {
		const tab1 = makeTab({ id: "t1", title: "Agent Alpha", cwd: "/tmp/project" });
		const selection = createHomeSelection();
		const base: ComposerContext = {
			homeSelection: selection,
			tabs: [tab1],
			activeTabTitle: "Agent Alpha",
			vimActive: false,
			zenMode: false,
			shellMode: false,
			uiMode: "fullscreen",
			readUsage: () => undefined,
			fallbackContextWindow: 0,
			contextLimitOverridden: false,
		};

		setHomeSurface(selection, "home");
		expect(stripTerminalSequences(composerPlaceholder(base))).toContain("Ask MixCode to build, fix, or explain...");
		expect(editorCardChrome(base).title).toBe("New agent");

		setHomeSurface(selection, "agents");
		expect(stripTerminalSequences(composerPlaceholder(base))).toContain("Send to Agent Alpha...");
		expect(editorCardChrome(base).title).toBe("Agent Alpha");
	});

	it("allows only allowlisted slash commands on Home and rejects session commands and !shell", async () => {
		const tab1 = makeTab({ id: "t1", title: "Agent 1", cwd: "/tmp/project" });
		const harness = createControllerHarness([tab1]);
		await harness.controller.activateHome();

		// Disallowed session-scoped slash command is rejected via toast without attaching or losing input.
		harness.setEditor("/compact");
		expect(harness.controller.handleSend("\r")).toBe(true);
		expect(harness.host.notifyToast).toHaveBeenCalledWith(
			"warning",
			"/compact is not available on Home. Start or open an agent tab first.",
		);
		expect(harness.host.showError).not.toHaveBeenCalled();
		expect(harness.host.submitHomeCommand).not.toHaveBeenCalled();
		expect(harness.activatedTabs).toEqual([]);
		expect(harness.host.editorText()).toBe("/compact");

		// Shell `!` command is rejected via toast on Home as well.
		harness.setEditor("!ls");
		expect(harness.controller.handleSend("\r")).toBe(true);
		expect(harness.host.notifyToast).toHaveBeenCalledWith(
			"warning",
			"Shell commands (!) are not available on Home. Start or open an agent tab first.",
		);
		expect(harness.host.submitHomeCommand).not.toHaveBeenCalled();
		expect(harness.host.editorText()).toBe("!ls");

		// Allowlisted command dispatches directly from Home without attaching a background tab.
		harness.setEditor("/model sonnet");
		expect(harness.controller.handleSend("\r")).toBe(true);
		expect(harness.host.submitHomeCommand).toHaveBeenCalledWith("/model sonnet");
		expect(harness.activatedTabs).toEqual([]);
		expect(harness.host.editorText()).toBe("");
		expect(isAllowedHomeLauncherCommand("/resume")).toBe(true);
		expect(isAllowedHomeLauncherCommand("/delete-session")).toBe(false);
	});

	it("filters collectSlashCommands to the Home allowlist when homeLauncher is true", () => {
		const source: CommandSource = {
			session: {
				scopedModels: [],
				modelRuntime: { getAvailableSnapshot: () => [] },
				getAvailableThinkingLevels: () => ["off", "medium", "high"],
				promptTemplates: [{ name: "my-template", description: "tmpl", sourceInfo: { kind: "project", path: "" } }],
				extensionRunner: {
					getRegisteredCommands: () => [
						{
							name: "ext-cmd",
							invocationName: "ext-cmd",
							description: "ext",
							sourceInfo: { kind: "extension", path: "" },
						},
					],
				},
				resourceLoader: {
					getSkills: () => ({
						skills: [
							{
								name: "my-skill",
								filePath: "/tmp/s",
								description: "s",
								sourceInfo: { kind: "project", path: "" },
							},
						],
					}),
				},
			} as unknown as CommandSource["session"],
			settingsManager: { getEnableSkillCommands: () => true } as unknown as CommandSource["settingsManager"],
			skillCommands: new Map(),
			describe: (description) => description,
			loginProviders: () => [],
			tabArguments: () => [],
			widgetKeys: () => [],
			homeLauncher: true,
		};

		const names = collectSlashCommands(source).map((command) => command.name);
		expect(names.every((name) => HOME_LAUNCHER_SLASH_COMMANDS.has(name))).toBe(true);
		expect(names).toContain("model");
		expect(names).toContain("workdir");
		expect(names).toContain("resume");
		expect(names).not.toContain("compact");
		expect(names).not.toContain("delete-session");
		expect(names).not.toContain("my-template");
		expect(names).not.toContain("ext-cmd");
		expect(names).not.toContain("skill:my-skill");
	});
});
