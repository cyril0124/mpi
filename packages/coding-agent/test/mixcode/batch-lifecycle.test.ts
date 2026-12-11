import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
} from "../../src/core/agent-session-runtime.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/index.ts";
import {
	type BatchLifecyclePort,
	type BatchLifecycleTab,
	createBatchTab,
} from "../../src/core/mixcode/batch/batch-lifecycle.ts";
import { type AgentTab, type MaterializedAgentTab, TabManager } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import { CachedResourceLoader, ResourceDiscoveryCache } from "../../src/core/mixcode/resource-discovery-cache.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import {
	type BatchCommandHost,
	enqueueBatchPrompts,
	followUpStateFor,
	handleBatchCommand,
	runOwnerLocalCommand,
	runStartupBatch,
} from "../../src/modes/interactive/mixcode/batch/batch-command.ts";
import { TabExtensionLoader } from "../../src/modes/interactive/mixcode/ctl/ctl-load-extension.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { createTabClient } from "./helpers/tab-runtime.ts";

let root: string;
let workdir: string;
let sessionDir: string;
let harness: Harness;
const clients: Awaited<ReturnType<typeof createTabClient>>[] = [];

interface Setup {
	client: Awaited<ReturnType<typeof createTabClient>>;
	events: string[];
	widgetLogs: Map<string, string[]>;
	bound: Set<AgentSession>;
	bindCounts: Map<string, number>;
}

function createSetup(client: Awaited<ReturnType<typeof createTabClient>>): Setup {
	return {
		client,
		events: [],
		widgetLogs: new Map(),
		bound: new Set(),
		bindCounts: new Map(),
	};
}

/** UI stub whose setWidget rows land in the tab's own log. */
function createWidgetUi(setup: Setup, tab: BatchLifecycleTab): ExtensionUIContext {
	const rows: string[] = [];
	setup.widgetLogs.set(tab.id, rows);
	return {
		setWidget: (key: string, content: string[] | undefined) => {
			if (Array.isArray(content)) rows.push(...content);
			else rows.push(`<cleared:${key}>`);
		},
		notify: () => {},
		setStatus: () => {},
	} as unknown as ExtensionUIContext;
}

function createPort(setup: Setup, bindDelayMs = 10): BatchLifecyclePort<MaterializedAgentTab> {
	const { client, events } = setup;
	return {
		createRawTab: async (request) => {
			events.push(`create:${request.name}`);
			return client.manager.createTab({ title: request.name, workdir: request.workdir });
		},
		configureTab: async (tab) => {
			events.push(`configure:${tab.title}`);
		},
		bindExtensions: async (tab) => {
			const count = (setup.bindCounts.get(tab.id) ?? 0) + 1;
			setup.bindCounts.set(tab.id, count);
			events.push(`bind:start:${tab.title}`);
			if (bindDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, bindDelayMs));
			await tab.runtime.session.bindExtensions({
				uiContext: createWidgetUi(setup, tab),
				mode: "tui",
			});
			// The real bind is a background queue; a session is bound only once it settled.
			setup.bound.add(tab.runtime.session);
			events.push(`bind:end:${tab.title}`);
		},
		isExtensionsBound: (tab) => setup.bound.has(tab.runtime.session),
		persistSessionName: (tab, name) => {
			events.push(`name:${name}`);
			tab.runtime.session.setSessionName(name);
		},
		lockTitle: (_tab, name) => {
			events.push(`lock:${name}`);
		},
		showTab: async (tab) => {
			events.push(`show:${tab.title}`);
			await client.host.enqueueTabSwitch(() => client.switchActiveTab(tab));
		},
	};
}

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "pi-batch-lifecycle-"));
	workdir = join(root, "project");
	sessionDir = join(root, "sessions");
	mkdirSync(workdir);
	harness = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					ctx.ui.setWidget("probe-widget", ["session_start-widget"]);
				});
				pi.registerCommand("probe", {
					handler: async (args, ctx) => {
						ctx.ui.setWidget("probe-widget", [`probe:${args}`]);
					},
				});
			},
		],
	});
});

afterEach(async () => {
	for (const client of clients.splice(0)) {
		client.shared.dispose();
		await client.manager.dispose();
	}
	harness?.cleanup();
	rmSync(root, { recursive: true, force: true });
});

async function client(): Promise<Awaited<ReturnType<typeof createTabClient>>> {
	const result = await createTabClient({ harness, workdir, sessionDir, agentDir: join(root, "agent") });
	clients.push(result);
	return result;
}

describe("batch tab lifecycle", () => {
	it("configures before binding, names after a successful bind, and shows the tab", async () => {
		const setup = createSetup(await client());
		const port = createPort(setup);
		const tab = await createBatchTab(port, { name: "Alpha" }, {});

		expect(setup.events).toEqual([
			"create:Alpha",
			"configure:Alpha",
			"bind:start:Alpha",
			"bind:end:Alpha",
			"name:Alpha",
			"lock:Alpha",
			"show:Alpha",
		]);
		expect(tab.runtime.session.sessionManager.getSessionName()).toBe("Alpha");
		expect(setup.client.manager.getActive().id).toBe(tab.id);
		expect(setup.client.displayedTabId).toBe(tab.id);
		// The extension's session_start ran during the bind, so its widget is present.
		expect(setup.widgetLogs.get(tab.id)).toEqual(["session_start-widget"]);
	});

	it("keeps each tab's extensions bound across a focus change between delayed creates", async () => {
		const setup = createSetup(await client());
		const port = createPort(setup, 15);
		const first = await createBatchTab(port, { name: "First" }, {});
		const firstSession = first.runtime.session;
		// Move focus away before the second tab binds; its bind must not touch the first.
		setup.client.manager.activate(first.id);
		const second = await createBatchTab(port, { name: "Second" }, {});

		expect(setup.bound.has(firstSession)).toBe(true);
		expect(setup.bound.has(second.runtime.session)).toBe(true);
		expect(setup.client.manager.getActive().id).toBe(second.id);
		expect(setup.client.displayedTabId).toBe(second.id);
		expect(setup.bindCounts.get(first.id)).toBe(1);
		expect(setup.widgetLogs.get(first.id)).toEqual(["session_start-widget"]);
		expect(setup.widgetLogs.get(second.id)).toEqual(["session_start-widget"]);
	});

	it("aborts before naming and showing when the extension bind fails", async () => {
		const setup = createSetup(await client());
		const port = createPort(setup);
		port.bindExtensions = async (tab) => {
			setup.events.push(`bind:start:${tab.title}`);
			setup.bound.delete(tab.runtime.session);
			setup.events.push(`bind:end:${tab.title}`);
		};
		await expect(createBatchTab(port, { name: "Broken" }, {})).rejects.toThrow(/failed to initialize extensions/);
		expect(setup.events).toContain("configure:Broken");
		expect(setup.events).not.toContain("name:Broken");
		expect(setup.events).not.toContain("show:Broken");
	});
});

/** A `BatchCommandHost` over a real tab runtime, with widget-recording binds. */
function createBatchHost(setup: Setup): BatchCommandHost {
	const { client } = setup;
	return {
		tabManager: client.manager,
		homeActive: false,
		homeWorkdir: workdir,
		followUpStates: new Map(),
		boundSessions: setup.bound,
		compactionClaimed: false,
		ensureTabLoaded: async (tab) => {
			if (tab.runtime) return true;
			setup.events.push(`ensureTabLoaded:${tab.title}`);
			await client.manager.materializeTab(tab.id);
			return Boolean(tab.runtime);
		},
		bindTabExtensions: async (tab) => {
			if (!tab.runtime) return;
			setup.bindCounts.set(tab.id, (setup.bindCounts.get(tab.id) ?? 0) + 1);
			await tab.runtime.session.bindExtensions({
				uiContext: createWidgetUi(setup, tab as MaterializedAgentTab),
				mode: "tui",
			});
			setup.bound.add(tab.runtime.session);
			client.manager.markLoaded(tab.id);
		},
		showTab: (tab) => client.host.enqueueTabSwitch(() => client.switchActiveTab(tab)),
		// The harness has no mounted transcript, so there is nothing to rebuild.
		resyncTabTranscript: () => {},
		withTabConsole: (_tab, run) => run(),
		requestRender: () => {},
		showError: (message) => {
			setup.events.push(`error:${message}`);
		},
		showStatus: () => {},
	};
}

describe("batch commands on a live tab fleet", () => {
	it("binds on demand and runs a plugin command in the owner tab while another tab is focused", async () => {
		const setup = createSetup(await client());
		const manager = setup.client.manager;
		const host = createBatchHost(setup);
		const owner = await manager.createTab({ title: "Owner" });
		const other = await manager.createTab({ title: "Other" });
		// Bind both tabs so a wrong-tab dispatch is observable, then focus the other tab.
		await host.bindTabExtensions(owner);
		await host.bindTabExtensions(other);
		manager.activate(other.id);
		await setup.client.host.enqueueTabSwitch(() => setup.client.switchActiveTab(other));

		await enqueueBatchPrompts(host, owner, ["/probe via-mode"]);
		await followUpStateFor(host, owner.id).followUpDrain;

		expect(setup.events.filter((event) => event.startsWith("error:"))).toEqual([]);
		expect(setup.widgetLogs.get(owner.id)).toEqual(["session_start-widget", "probe:via-mode"]);
		expect(setup.widgetLogs.get(other.id)).toEqual(["session_start-widget"]);
		// Owner dispatch never steals visible focus.
		expect(manager.getActive().id).toBe(other.id);
		expect(setup.client.displayedTabId).toBe(other.id);
	});

	it("reports a local command the adapter cannot run on a background tab", async () => {
		const setup = createSetup(await client());
		const host = createBatchHost(setup);
		const tab = await setup.client.manager.createTab({ title: "Owner" });
		await host.bindTabExtensions(tab);

		await expect(runOwnerLocalCommand(host, tab, "/settings")).rejects.toThrow(
			/not supported on a background batch tab/,
		);
	});
});

function writePersistedSession(options: {
	sessionId: string;
	provider: string;
	modelId: string;
	thinking?: string;
	messageText?: string;
}): string {
	mkdirSync(sessionDir, { recursive: true });
	const saved = SessionManager.inMemory(workdir, { id: options.sessionId });
	saved.appendModelChange(options.provider, options.modelId);
	if (options.thinking) saved.appendThinkingLevelChange(options.thinking);
	if (options.messageText) {
		saved.appendMessage({ role: "user", content: options.messageText, timestamp: 1 });
	}
	const file = join(sessionDir, `2026-01-01T00-00-00-000Z_${options.sessionId}.jsonl`);
	const entries = [saved.getHeader(), ...saved.getEntries()];
	writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

describe("batch commands on deferred tabs", () => {
	it("exposes persisted model and thinking in listTabs and validates implicit thinking without materializing", async () => {
		const multiHarness = await createHarness({
			models: [
				{ id: "reasoning-model", reasoning: true },
				{ id: "plain-model", reasoning: false },
			],
		});
		try {
			const tabClient = await createTabClient({
				harness: multiHarness,
				workdir,
				sessionDir,
				agentDir: join(root, "agent-multi"),
			});
			clients.push(tabClient);
			const setup = createSetup(tabClient);
			const host = createBatchHost(setup);
			const provider = multiHarness.session.model!.provider;

			const reasoningPath = writePersistedSession({
				sessionId: "deferred-reasoning",
				provider,
				modelId: "reasoning-model",
				thinking: "high",
			});
			const plainPath = writePersistedSession({
				sessionId: "deferred-plain",
				provider,
				modelId: "plain-model",
				thinking: "off",
			});

			const reasoningTab = tabClient.manager.registerDeferredTab({
				id: "deferred-reasoning",
				sessionId: "deferred-reasoning",
				workdir,
				sessionPath: reasoningPath,
				title: "ReasoningTab",
			});
			const plainTab = tabClient.manager.registerDeferredTab({
				id: "deferred-plain",
				sessionId: "deferred-plain",
				workdir,
				sessionPath: plainPath,
				title: "PlainTab",
			});

			const snapshotFile = join(root, "snapshot.json");
			const inspectScript = join(workdir, "inspect.ts");
			writeFileSync(
				inspectScript,
				`import { writeFileSync } from "node:fs";
export default function (mixcode: { listTabs(): unknown[] }) {
	writeFileSync(${JSON.stringify(snapshotFile)}, JSON.stringify(mixcode.listTabs()));
	return [];
}
`,
			);
			await handleBatchCommand(host, "inspect.ts");
			expect(setup.events.filter((event) => event.startsWith("error:"))).toEqual([]);

			const snapshot = JSON.parse(readFileSync(snapshotFile, "utf-8")) as Array<{
				name: string;
				model: string;
				thinking: string;
			}>;
			expect(snapshot.find((item) => item.name === "ReasoningTab")).toMatchObject({
				model: `${provider}/reasoning-model`,
				thinking: "high",
			});
			expect(snapshot.find((item) => item.name === "PlainTab")).toMatchObject({
				model: `${provider}/plain-model`,
				thinking: "off",
			});
			// Inspecting listTabs must not materialize either deferred tab.
			expect(reasoningTab.runtime).toBeUndefined();
			expect(plainTab.runtime).toBeUndefined();

			// Setting an unsupported thinking level on a deferred non-reasoning tab (without an explicit
			// model) must fail validation before touching or materializing the tab.
			const invalidScript = join(workdir, "invalid-thinking.ts");
			writeFileSync(
				invalidScript,
				`export default function (mixcode: { openTab(opts: Record<string, unknown>): void }) {
	mixcode.openTab({ name: "PlainTab", thinking: "high" });
}
`,
			);
			await expect(runStartupBatch(host, "invalid-thinking.ts", [])).rejects.toThrow(
				/Invalid thinking level 'high' for tab 'PlainTab'/,
			);
			expect(plainTab.runtime).toBeUndefined();
			expect(setup.events).not.toContain("ensureTabLoaded:PlainTab");
		} finally {
			multiHarness.cleanup();
		}
	});

	it("loads deferred tabs through ensureTabLoaded and clears loading for config-only, clear, and local commands", async () => {
		const setup = createSetup(await client());
		const manager = setup.client.manager;
		const host = createBatchHost(setup);
		const model = manager.getActive().runtime!.session.model!;

		const configPath = writePersistedSession({
			sessionId: "deferred-config",
			provider: model.provider,
			modelId: model.id,
		});
		const clearPath = writePersistedSession({
			sessionId: "deferred-clear",
			provider: model.provider,
			modelId: model.id,
			messageText: "old message to clear",
		});
		const localCmdPath = writePersistedSession({
			sessionId: "deferred-local",
			provider: model.provider,
			modelId: model.id,
		});

		const configTab = manager.registerDeferredTab({
			id: "deferred-config",
			sessionId: "deferred-config",
			workdir,
			sessionPath: configPath,
			title: "ConfigOnly",
		});
		const clearTab = manager.registerDeferredTab({
			id: "deferred-clear",
			sessionId: "deferred-clear",
			workdir,
			sessionPath: clearPath,
			title: "ClearOnly",
		});
		const localCmdTab = manager.registerDeferredTab({
			id: "deferred-local",
			sessionId: "deferred-local",
			workdir,
			sessionPath: localCmdPath,
			title: "LocalCmd",
		});

		const script = join(workdir, "deferred-ops.ts");
		writeFileSync(
			script,
			`export default function (mixcode: { openTab(opts: Record<string, unknown>): void }) {
	mixcode.openTab({ name: "ConfigOnly", contextLimit: 32000 });
	mixcode.openTab({ name: "ClearOnly", mode: "clear" });
	mixcode.openTab({ name: "LocalCmd", prompt: "/color red" });
}
`,
		);
		await handleBatchCommand(host, "deferred-ops.ts");

		expect(setup.events.filter((event) => event.startsWith("error:"))).toEqual([]);
		expect(setup.events).toContain("ensureTabLoaded:ConfigOnly");
		expect(setup.events).toContain("ensureTabLoaded:ClearOnly");
		expect(setup.events).toContain("ensureTabLoaded:LocalCmd");

		for (const tab of [configTab, clearTab, localCmdTab]) {
			expect(tab.runtime).toBeDefined();
			expect(tab.loading).toBe(false);
			expect(tab.loadingPhase).toBeUndefined();
			expect(setup.bound.has(tab.runtime!.session)).toBe(true);
		}
		expect(configTab.contextLimit?.window).toBe(32000);
		expect(clearTab.runtime!.session.messages).toEqual([]);
		expect(localCmdTab.color).toBe("red");
	});
});

describe("batch /load-extension per-tab isolation", () => {
	it("loads different local extensions per batch tab without leaking across tabs or cache", async () => {
		const agentDir = join(root, "agent-isolated");
		mkdirSync(agentDir, { recursive: true });
		const extA = join(workdir, "ext-a.ts");
		const spacedDir = join(workdir, "dir with space");
		mkdirSync(spacedDir, { recursive: true });
		const extB = join(spacedDir, "ext-b.ts");

		writeFileSync(
			extA,
			`export default function (pi: any) {
	pi.on("session_start", (_event: any, ctx: any) => {
		ctx.ui.setWidget("ext-a", ["start-a"]);
	});
	pi.registerCommand("cmd-a", {
		handler: async (args: string, ctx: any) => {
			ctx.ui.setWidget("ext-a", ["cmd-a:" + args]);
		},
	});
}
`,
		);
		writeFileSync(
			extB,
			`export default function (pi: any) {
	pi.on("session_start", (_event: any, ctx: any) => {
		ctx.ui.setWidget("ext-b", ["start-b"]);
	});
	pi.registerCommand("cmd-b", {
		handler: async (args: string, ctx: any) => {
			ctx.ui.setWidget("ext-b", ["cmd-b:" + args]);
		},
	});
}
`,
		);

		const discoveryCache = new ResourceDiscoveryCache();
		const factory: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const settingsManager = SettingsManager.inMemory();
			const resourceLoader = new CachedResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				discoveryCache,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await resourceLoader.reload();
			const services = {
				cwd,
				agentDir,
				modelRuntime: harness.session.modelRuntime,
				settingsManager,
				resourceLoader,
				diagnostics: [],
			};
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: harness.getModel(),
					noTools: "all",
				})),
				services,
				diagnostics: [],
			};
		};

		const initialRuntime = await createAgentSessionRuntime(factory, {
			cwd: workdir,
			agentDir,
			sessionManager: SessionManager.create(workdir, sessionDir),
		});
		const manager = new TabManager({
			initialRuntime,
			initialTitle: "Agent-01",
			createRuntime: factory,
			agentDir,
			onTabsChanged: () => {},
			configureRuntime: () => {},
		});

		try {
			const bound = new Set<AgentSession>();
			const widgetLogs = new Map<string, string[]>();
			const errors: string[] = [];
			const bindTab = async (tab: AgentTab): Promise<void> => {
				if (!tab.runtime || bound.has(tab.runtime.session)) return;
				const rows: string[] = [];
				widgetLogs.set(tab.id, rows);
				await tab.runtime.session.bindExtensions({
					uiContext: {
						setWidget: (_key: string, content: string[] | undefined) => {
							if (Array.isArray(content)) rows.push(...content);
						},
						notify: () => {},
						setStatus: () => {},
					} as unknown as ExtensionUIContext,
					mode: "tui",
				});
				bound.add(tab.runtime.session);
				manager.markLoaded(tab.id);
			};

			const extensionLoader = new TabExtensionLoader({
				findTabById: (id) => manager.get(id),
				isMountedTab: (id) => manager.getActive().id === id,
				ensureSessionBound: bindTab,
				getMountedEditorText: () => "",
				setMountedEditorText: () => {},
				resetTabExtensionUi: () => {},
				onMountedTabReloaded: () => {},
				onBackgroundTabReloaded: () => {},
				showTabToast: () => {},
				onSnapshotChanged: () => {},
				requestRender: () => {},
			});

			const host: BatchCommandHost = {
				tabManager: manager,
				homeActive: false,
				homeWorkdir: workdir,
				followUpStates: new Map(),
				boundSessions: bound,
				compactionClaimed: false,
				ensureTabLoaded: async (tab) => Boolean(tab.runtime),
				bindTabExtensions: bindTab,
				loadExtensions: (tab, paths, options) => extensionLoader.load(tab, paths, options),
				showTab: async (tab) => {
					manager.activate(tab.id);
				},
				resyncTabTranscript: () => {},
				withTabConsole: (_tab, run) => run(),
				requestRender: () => {},
				showError: (message) => {
					errors.push(message);
				},
				showStatus: () => {},
			};

			const script = join(workdir, "per-tab-ext.ts");
			writeFileSync(
				script,
				`export default function (mixcode: { openTab(opts: Record<string, unknown>): void }) {
	mixcode.openTab({
		name: "TabA",
		prompts: ["/load-extension ./ext-a.ts", "/cmd-a from-a"],
	});
	mixcode.openTab({
		name: "TabB",
		prompts: ['/load-extension "./dir with space/ext-b.ts"', "/cmd-b from-b"],
	});
	mixcode.openTab({
		name: "TabC",
	});
}
`,
			);

			await handleBatchCommand(host, "per-tab-ext.ts");
			const tabA = manager.list().find((tab) => tab.title === "TabA")!;
			const tabB = manager.list().find((tab) => tab.title === "TabB")!;
			const tabC = manager.list().find((tab) => tab.title === "TabC")!;
			await followUpStateFor(host, tabA.id).followUpDrain;
			await followUpStateFor(host, tabB.id).followUpDrain;

			expect(errors).toEqual([]);
			const loadedA = tabA.runtime!.session.resourceLoader.getExtensions().extensions.map((ext) => ext.resolvedPath);
			const loadedB = tabB.runtime!.session.resourceLoader.getExtensions().extensions.map((ext) => ext.resolvedPath);
			const loadedC = tabC.runtime!.session.resourceLoader.getExtensions().extensions.map((ext) => ext.resolvedPath);
			expect(loadedA).toContain(extA);
			expect(loadedA).not.toContain(extB);
			expect(loadedB).toContain(extB);
			expect(loadedB).not.toContain(extA);
			expect(loadedC).not.toContain(extA);
			expect(loadedC).not.toContain(extB);

			expect(widgetLogs.get(tabA.id)).toEqual(["start-a", "cmd-a:from-a"]);
			expect(widgetLogs.get(tabB.id)).toEqual(["start-b", "cmd-b:from-b"]);

			await expect(runOwnerLocalCommand(host, tabC, "/load-extension")).rejects.toThrow(
				/Usage: \/load-extension <path\.\.\.>/,
			);
			await expect(runOwnerLocalCommand(host, tabC, "/load-extension ./missing.ts")).rejects.toThrow(
				/Extension path not found/,
			);
			const hostWithoutLoader: BatchCommandHost = { ...host, loadExtensions: undefined };
			await expect(runOwnerLocalCommand(hostWithoutLoader, tabC, "/load-extension ./ext-a.ts")).rejects.toThrow(
				/not supported by this host/,
			);
		} finally {
			await manager.dispose();
		}
	});
});
