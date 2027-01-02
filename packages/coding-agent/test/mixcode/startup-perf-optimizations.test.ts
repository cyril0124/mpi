/**
 * End-to-end tests for MixCode startup performance optimizations:
 * 1. Pre-loaded active tab (eliminating transient tab #0) + lazy on-demand
 *    materialization for background restored tabs.
 * 2. Skipping redundant `ModelRuntime.refresh()` on shared runtimes and
 *    reusing read-only `ResourceDiscoveryCache` snapshots across tabs.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { normalizeTspCapabilities, type TspNode } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { parseArgs } from "../../src/cli/args.ts";
import { AgentSessionRuntime, type CreateAgentSessionRuntimeFactory } from "../../src/core/agent-session-runtime.ts";
import { createAgentSessionServices } from "../../src/core/agent-session-services.ts";
import type { HomeSelectionState } from "../../src/core/mixcode/home/home-state.ts";
import * as tabState from "../../src/core/mixcode/multi-tab/mixcode-state.ts";
import {
	resolveStartupRestoreSession,
	type StartupRestoreContext,
} from "../../src/core/mixcode/multi-tab/startup-restore-plan.ts";
import { type AgentTab, tabSessionId, tabWorkdir } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import { CachedResourceLoader, ResourceDiscoveryCache } from "../../src/core/mixcode/resource-discovery-cache.ts";
import { moveToTrash } from "../../src/core/mixcode/session-trash.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { DefaultPackageManager } from "../../src/core/package-manager.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { dumpTabSurface } from "../../src/modes/interactive/mixcode/ctl/ctl-dump.ts";
import type { TabController } from "../../src/modes/interactive/mixcode/multi-tab/tab-controller.ts";
import type { InteractiveModeTspHost } from "../../src/modes/interactive/mixcode/tsp/interactive-host.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import * as syntaxHighlight from "../../src/utils/syntax-highlight.ts";
import * as toolsManager from "../../src/utils/tools-manager.ts";
import { createHarness, type Harness } from "../suite/harness.ts";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-startup-perf-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
	vi.spyOn(toolsManager, "ensureTool").mockResolvedValue(undefined);
	vi.spyOn(syntaxHighlight, "loadAllHighlightLanguages").mockResolvedValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

function saveConversationSession(
	sessionDir: string,
	workdir: string,
	recordedId: string,
	text: string,
	actualId = recordedId,
): string {
	mkdirSync(sessionDir, { recursive: true });
	const saved = SessionManager.inMemory(workdir, { id: actualId });
	saved.appendMessage({ role: "user", content: `USER:${text}`, timestamp: 1 });
	saved.appendMessage(fauxAssistantMessage(`ASSISTANT:${text}`));
	const file = join(sessionDir, `2026-01-01T00-00-00-000Z_${recordedId}.jsonl`);
	const entries = [saved.getHeader(), ...saved.getEntries()];
	writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

describe("shared ModelRuntime refresh skip and ResourceDiscoveryCache reuse", () => {
	test("skipModelRuntimeRefresh avoids repeated offline refresh on shared ModelRuntime unless extensions register providers", async () => {
		const agentDir = join(root, "agent");
		const workdir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(workdir, { recursive: true });

		const sharedRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		});
		const refreshSpy = vi.spyOn(sharedRuntime, "refresh");

		// Two tabs sharing the runtime with no extension provider registrations: 0 extra refreshes.
		await createAgentSessionServices({
			cwd: workdir,
			agentDir,
			modelRuntime: sharedRuntime,
			skipModelRuntimeRefresh: true,
			resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true },
		});
		await createAgentSessionServices({
			cwd: workdir,
			agentDir,
			modelRuntime: sharedRuntime,
			skipModelRuntimeRefresh: true,
			resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true },
		});
		expect(refreshSpy).not.toHaveBeenCalled();

		// When an extension registers a virtual model, refresh MUST run even with skipModelRuntimeRefresh.
		await createAgentSessionServices({
			cwd: workdir,
			agentDir,
			modelRuntime: sharedRuntime,
			skipModelRuntimeRefresh: true,
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				extensionFactories: [
					(pi) => {
						pi.registerVirtualModel({
							provider: "virtual-test",
							id: "router-1",
							name: "Router 1",
							route: () => {
								throw new Error("unused");
							},
						});
					},
				],
			},
		});
		expect(refreshSpy).toHaveBeenCalled();
	});

	test("ResourceDiscoveryCache avoids repeated disk scans for same cwd/trust and invalidates on reload or settings change", async () => {
		const agentDir = join(root, "agent");
		const workdir = join(root, "project");
		const otherWorkdir = join(root, "other-project");
		mkdirSync(join(agentDir, "prompts"), { recursive: true });
		mkdirSync(join(workdir, ".pi", "skills", "demo-skill"), { recursive: true });
		mkdirSync(otherWorkdir, { recursive: true });
		writeFileSync(join(agentDir, "prompts", "hello.md"), "Hello prompt\n");
		writeFileSync(
			join(workdir, ".pi", "skills", "demo-skill", "SKILL.md"),
			"---\nname: demo-skill\ndescription: Demo skill\n---\nInstructions\n",
		);
		writeFileSync(join(workdir, "AGENTS.md"), "# Project context\n");

		const cache = new ResourceDiscoveryCache();
		const resolveSpy = vi.spyOn(DefaultPackageManager.prototype, "resolve");

		const createLoader = (dir: string) =>
			new CachedResourceLoader({
				cwd: dir,
				agentDir,
				settingsManager: SettingsManager.create(dir, agentDir, { projectTrusted: true }),
				discoveryCache: cache,
				noExtensions: true,
				noThemes: true,
			});

		// First load scans disk once.
		const loader1 = createLoader(workdir);
		await loader1.reload();
		expect(resolveSpy).toHaveBeenCalledTimes(1);
		expect(loader1.getSkills().skills.map((s) => s.name)).toContain("demo-skill");
		expect(loader1.getPrompts().prompts.map((p) => p.name)).toContain("hello");
		expect(loader1.getAgentsFiles().agentsFiles.some((f) => f.path.endsWith("AGENTS.md"))).toBe(true);

		// Second and third loaders for the same cwd/trust hit the cache (0 additional packageManager.resolve calls).
		const loader2 = createLoader(workdir);
		await loader2.reload();
		const loader3 = createLoader(workdir);
		await loader3.reload();
		expect(resolveSpy).toHaveBeenCalledTimes(1);
		expect(loader2.getSkills().skills.map((s) => s.name)).toContain("demo-skill");
		expect(loader3.getPrompts().prompts.map((p) => p.name)).toContain("hello");

		// Mutating one loader via extendResources does not contaminate cached snapshots.
		const extraPrompt = join(root, "extra.md");
		writeFileSync(extraPrompt, "Extra prompt\n");
		loader2.extendResources({
			promptPaths: [{ path: extraPrompt, metadata: { source: "local", scope: "user", origin: "top-level" } }],
		});
		expect(loader2.getPrompts().prompts.map((p) => p.name)).toContain("extra");
		const loader4 = createLoader(workdir);
		await loader4.reload();
		expect(resolveSpy).toHaveBeenCalledTimes(1);
		expect(loader4.getPrompts().prompts.map((p) => p.name)).not.toContain("extra");

		// A different cwd misses the cache and scans once for itself.
		const otherLoader = createLoader(otherWorkdir);
		await otherLoader.reload();
		expect(resolveSpy).toHaveBeenCalledTimes(2);

		// Changing settings.json auto-misses the cache on a new loader.
		writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ prompts: ["-prompts/hello.md"] })}\n`);
		const loaderAfterSettings = createLoader(workdir);
		await loaderAfterSettings.reload();
		expect(resolveSpy).toHaveBeenCalledTimes(3);
		expect(loaderAfterSettings.getPrompts().prompts.map((p) => p.name)).not.toContain("hello");

		// Subsequent `/reload` (`this.loaded === true`) invalidates the cache and re-reads disk.
		writeFileSync(join(agentDir, "settings.json"), "{}\n");
		await loader1.reload();
		expect(resolveSpy).toHaveBeenCalledTimes(4);
		expect(loader1.getPrompts().prompts.map((p) => p.name)).toContain("hello");

		// Per-tab dynamic extensions (`addExtensionPaths`) must not leak into the shared cache for new tabs.
		const dynamicExt = join(root, "tab-local-ext.ts");
		const dynamicExtLink = join(root, "tab-local-ext-link.ts");
		writeFileSync(
			dynamicExt,
			'export default function(pi) { pi.registerCommand("tab-only", { handler: async () => {} }); }\n',
		);
		symlinkSync(dynamicExt, dynamicExtLink);
		const loaderWithDynamic = createLoader(workdir);
		await loaderWithDynamic.reload();
		expect(loaderWithDynamic.addExtensionPaths([dynamicExt, dynamicExtLink])).toEqual([dynamicExt]);
		await loaderWithDynamic.reload();
		expect(loaderWithDynamic.getExtensions().extensions.some((ext) => ext.commands.has("tab-only"))).toBe(true);

		const cleanNextTab = createLoader(workdir);
		await cleanNextTab.reload();
		expect(cleanNextTab.getExtensions().extensions.some((ext) => ext.commands.has("tab-only"))).toBe(false);

		// Removing via a symlink alias clears dynamic tracking so a subsequent reload repopulates the shared cache.
		loaderWithDynamic.removeExtensionPaths([dynamicExtLink]);
		await loaderWithDynamic.reload();
		expect(loaderWithDynamic.getExtensions().extensions.some((ext) => ext.commands.has("tab-only"))).toBe(false);
		const callsBeforeReuse = resolveSpy.mock.calls.length;
		const reusedAfterClear = createLoader(workdir);
		await reusedAfterClear.reload();
		expect(resolveSpy).toHaveBeenCalledTimes(callsBeforeReuse);
	});
});

describe("pre-loaded active tab and lazy deferred background tabs", () => {
	test("resolveStartupRestoreSession picks activeSessionId, skips trashed/missing-cwd tabs, and respects CLI flags", async () => {
		const workdir = join(root, "project");
		const otherWorkdir = join(root, "other-workdir");
		const sessionDir = join(root, "sessions");
		mkdirSync(workdir, { recursive: true });
		mkdirSync(otherWorkdir, { recursive: true });

		const trashedId = randomUUID();
		const missingCwdId = randomUUID();
		const activeId = randomUUID();
		const otherId = randomUUID();

		const trashedFile = saveConversationSession(sessionDir, workdir, trashedId, "deleted");
		moveToTrash(trashedFile, { sessionId: trashedId, title: "Deleted" });
		saveConversationSession(sessionDir, workdir, activeId, "active-turn");
		saveConversationSession(sessionDir, otherWorkdir, otherId, "other-turn");

		tabState.writeOpenTabs(workdir, [trashedId, missingCwdId, activeId, otherId], activeId);
		tabState.saveTabMeta(workdir, [
			{ sessionId: missingCwdId, title: "Gone", workdir: join(root, "does-not-exist"), unread: false },
			{ sessionId: activeId, title: "MainTab", color: "green", unread: true },
			{ sessionId: otherId, title: "OtherTab", workdir: otherWorkdir, unread: false },
		]);

		// Plain interactive launch boots directly into activeId.
		const picked = await resolveStartupRestoreSession({
			cwd: workdir,
			sessionDir,
			parsed: parseArgs([]),
			appMode: "interactive",
		});
		expect(picked).toBeDefined();
		expect(picked!.sessionManager.getSessionId()).toBe(activeId);
		expect(picked!.startupRestore).toEqual({
			workdir,
			recordedSessionId: activeId,
			title: "MainTab",
			titleLocked: undefined,
			color: "green",
			unread: true,
		});

		// Explicit session/mode flags or positional messages bypass startup pre-load.
		for (const cliArgs of [["--continue"], ["--no-session"], ["--session", activeId], ["hello prompt"]]) {
			const skipped = await resolveStartupRestoreSession({
				cwd: workdir,
				sessionDir,
				parsed: parseArgs(cliArgs),
				appMode: "interactive",
			});
			expect(skipped).toBeUndefined();
		}
		expect(
			await resolveStartupRestoreSession({
				cwd: workdir,
				sessionDir,
				parsed: parseArgs([]),
				appMode: "print",
			}),
		).toBeUndefined();
	});

	test("5-tab startup with pre-loaded active tab builds only 1 runtime, preserves order/metadata/previews, and materializes/deletes lazily", async () => {
		const workdir = join(root, "project");
		const otherWorkdir = join(root, "project-b");
		const sessionDir = join(root, "sessions");
		mkdirSync(workdir, { recursive: true });
		mkdirSync(otherWorkdir, { recursive: true });

		const ids = Array.from({ length: 5 }, () => randomUUID());
		const [id0, id1, id2, id3, id4] = ids as [string, string, string, string, string];
		const files = [
			saveConversationSession(sessionDir, workdir, id0, "alpha-history"),
			saveConversationSession(sessionDir, workdir, id1, "beta-history"),
			saveConversationSession(sessionDir, workdir, id2, "gamma-active-history"),
			saveConversationSession(sessionDir, otherWorkdir, id3, "delta-other-workdir"),
			saveConversationSession(sessionDir, workdir, id4, "epsilon-to-delete"),
		];

		tabState.writeOpenTabs(workdir, ids, id2);
		tabState.saveTabMeta(workdir, [
			{ sessionId: id0, title: "Alpha", color: "blue", unread: true },
			{ sessionId: id1, title: "Beta", unread: false },
			{ sessionId: id2, title: "Gamma", color: "green", unread: true },
			{ sessionId: id3, title: "Delta", workdir: otherWorkdir, unread: false },
			{ sessionId: id4, title: "Epsilon", unread: false },
		]);

		const preloaded = await resolveStartupRestoreSession({
			cwd: workdir,
			sessionDir,
			parsed: parseArgs([]),
			appMode: "interactive",
		});
		expect(preloaded?.startupRestore.recordedSessionId).toBe(id2);

		const createdIds: string[] = [];
		const harnesses: Harness[] = [];
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager }) => {
			createdIds.push(sessionManager.getSessionId());
			const harness = await createHarness({ sessionManager });
			harnesses.push(harness);
			return {
				session: harness.session,
				services: {
					cwd,
					agentDir: join(root, "agent"),
					modelRuntime: harness.session.modelRuntime,
					settingsManager: harness.settingsManager,
					resourceLoader: harness.session.resourceLoader,
					diagnostics: [],
				},
				extensionsResult: harness.session.resourceLoader.getExtensions(),
				diagnostics: [],
			};
		};

		const initial = await createRuntime({
			cwd: preloaded!.sessionManager.getCwd(),
			agentDir: join(root, "agent"),
			sessionManager: preloaded!.sessionManager,
		});
		const runtime = new AgentSessionRuntime(initial.session, initial.services, createRuntime);
		const terminal = new VirtualTerminal(110, 40);
		const mode = new InteractiveMode(runtime, {
			terminal,
			tuiMode: "regular",
			createRuntime,
			startupRestore: preloaded!.startupRestore satisfies StartupRestoreContext,
		});
		Reflect.set(mode, "registerSignalHandlers", () => {});

		const tabs = Reflect.get(mode, "tabs") as TabController;
		const manager = tabs.manager!;
		const activateTab = Reflect.get(mode, "activateTab").bind(mode) as (tab: AgentTab) => Promise<void>;
		const activateAgents = Reflect.get(mode, "activateAgents").bind(mode) as () => Promise<void>;

		try {
			await mode.init();

			// O(1) startup: ONLY the active tab (id2) was created; zero transient tab #0 and zero background runtimes.
			expect(createdIds).toEqual([id2]);
			expect(manager.list().map((t) => t.id)).toEqual(ids);
			expect(manager.list().map((t) => t.title)).toEqual(["Alpha", "Beta", "Gamma", "Delta", "Epsilon"]);
			expect(manager.getActive().id).toBe(id2);
			expect(manager.get(id2)?.runtime).toBeDefined();
			expect(manager.get(id2)?.unread).toBe(true);
			for (const deferredId of [id0, id1, id3, id4]) {
				expect(manager.get(deferredId)?.runtime).toBeUndefined();
				expect(manager.get(deferredId)?.loading).toBe(false);
			}
			expect(tabWorkdir(manager.get(id3)!)).toBe(otherWorkdir);

			const open = vi.spyOn(SessionManager, "open");
			const previewFiles = () => open.mock.calls.map(([path]) => path).filter((path) => files.includes(path));
			const ui = Reflect.get(mode, "ui") as { renderNow(): void };
			const selection = Reflect.get(mode, "homeSelection") as HomeSelectionState;
			await activateAgents();
			ui.renderNow();
			const agentsScreen = (await terminal.flushAndGetViewport()).map(stripAnsi).join("\n");
			expect(agentsScreen).toContain("Alpha");
			expect(agentsScreen).toContain("Delta");
			expect(agentsScreen).toContain("Gamma");
			expect(previewFiles()).toEqual([]);

			// When the filter hides Beta, both renderers fall back to the first visible row, Alpha.
			selection.selectedIndex = 1;
			selection.nonIdleOnly = true;
			const tsp = Reflect.get(mode, "tspHost") as InteractiveModeTspHost;
			const board = tsp.bridge.buildScreenDocument({
				cols: 38,
				rows: 32,
				capabilities: normalizeTspCapabilities({ r: "hello", v: 1, credits: 4, cols: 38 }),
				dark: true,
				hour12: false,
				reduceMotion: false,
				registerBlob: () => "unused",
			});
			function hasPrompt(nodes: readonly TspNode[]): boolean {
				return nodes.some((node) => node.p?.text === "USER:alpha-history" || hasPrompt(node.c ?? []));
			}
			expect(hasPrompt(board?.main ?? [])).toBe(true);
			ui.renderNow();
			expect((await terminal.flushAndGetViewport()).join("\n")).toContain("alpha-history");
			expect(previewFiles()).toEqual([files[0]]);
			selection.nonIdleOnly = false;
			ui.renderNow();
			expect((await terminal.flushAndGetViewport()).join("\n")).toContain("beta-history");
			expect(previewFiles()).toEqual([files[0], files[1]]);
			expect(createdIds).toEqual([id2]);

			// Offscreen dump (`mpi ctl dump`) reads a deferred tab's JSONL transcript without materializing it.
			const dumpLines = dumpTabSurface(
				{
					renderHome: () => [],
					findTabBySessionId: (sid) => manager.list().find((t) => tabSessionId(t) === sid),
					cachedTranscriptComponents: () => undefined,
				},
				id0,
				80,
			);
			expect(dumpLines.join("\n")).toContain("USER:alpha-history");
			expect(createdIds).toEqual([id2]);

			// Deleting a deferred tab moves its file to trash and removes it WITHOUT materializing its runtime.
			const deleteResult = await manager.deleteTab(id4);
			expect(deleteResult.ok).toBe(true);
			expect(deleteResult.removed).toBe(true);
			expect(existsSync(files[4]!)).toBe(false);
			expect(manager.get(id4)).toBeUndefined();
			expect(createdIds).toEqual([id2]);

			// Focusing the pre-loaded active tab from Home clears its persisted unread badge.
			await activateTab(manager.get(id2)!);
			expect(manager.get(id2)?.unread).toBe(false);
			expect(createdIds).toEqual([id2]);

			// Focusing deferred tab Alpha materializes ONLY Alpha on demand, clears its unread badge, and preserves title/color.
			await activateTab(manager.get(id0)!);
			expect(createdIds).toEqual([id2, id0]);
			expect(manager.get(id0)?.runtime).toBeDefined();
			expect(manager.get(id0)?.title).toBe("Alpha");
			expect(manager.get(id0)?.color).toBe("blue");
			expect(manager.get(id0)?.unread).toBe(false);
			expect(manager.get(id1)?.runtime).toBeUndefined();
			expect(manager.get(id3)?.runtime).toBeUndefined();
		} finally {
			mode.stop();
			await tabs.dispose(runtime);
			for (const harness of harnesses) harness.cleanup();
		}
	});
});
