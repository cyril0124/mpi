import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { type AgentTab, TabManager } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import type { BashOperations } from "../../src/core/tools/bash.ts";
import { TabBar } from "../../src/modes/interactive/components/mixcode/multi-tab/tab-bar.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness } from "../suite/harness.ts";

function deferred<T = void>(): {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
} {
	let resolve: (value: T) => void = () => {};
	let reject: (error: unknown) => void = () => {};
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makeRuntime(harness: Harness): AgentSessionRuntime {
	return new AgentSessionRuntime(
		harness.session,
		{
			cwd: harness.tempDir,
			agentDir: harness.tempDir,
			modelRuntime: harness.session.modelRuntime,
			settingsManager: harness.settingsManager,
			resourceLoader: harness.session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("Session replacement is outside this test");
		},
	);
}

describe("tab working status during `!` bash execution", () => {
	it("shows working in the tab bar while executeBash runs and marks unread done when finished in background", async () => {
		initTheme("dark");
		const [harnessA, harnessB] = await Promise.all([createHarness(), createHarness()]);
		const runtimeA = makeRuntime(harnessA);
		const runtimeB = makeRuntime(harnessB);
		try {
			const backgroundCompletions = vi.fn();
			const layoutChanges = vi.fn();
			const manager = new TabManager({
				initialRuntime: runtimeA,
				initialTitle: "Agent-01",
				createRuntime: async () => ({
					session: runtimeB.session,
					services: runtimeB.services,
					extensionsResult: runtimeB.session.resourceLoader.getExtensions(),
					diagnostics: [],
				}),
				agentDir: harnessA.tempDir,
				onTabsChanged: () => {},
				onLayoutChanged: layoutChanges,
				onBackgroundCompletion: backgroundCompletions,
				configureRuntime: () => {},
			});
			const tabA = manager.getActive();
			manager.markLoaded(tabA.id);
			const tabB = await manager.createTab({ title: "Agent-02" });
			manager.markLoaded(tabB.id);
			manager.activate(tabA.id);

			const bar = new TabBar(
				() => ({
					tabs: manager.list().map((tab) => ({
						id: tab.id,
						title: tab.title,
						status: tab.status,
						unread: tab.unread,
						recentRank: -1,
					})),
					activeId: manager.getActive().id,
					rulePainter: (text) => text,
				}),
				() => {},
			);
			const plainBar = () => stripTerminalSequences(bar.render(80)[0]!);

			const gate = deferred<{ exitCode: number | null }>();
			const operations: BashOperations = {
				exec: async (_command, _cwd, { onData }) => {
					onData(Buffer.from("running...\n"));
					return gate.promise;
				},
			};

			const running = harnessA.session.executeBash("sleep 10", undefined, { operations });
			expect(tabA.status).toBe("running");
			expect(tabA.workingStartedAt).toBeDefined();
			expect(plainBar()).toContain("● Agent-01");

			manager.activate(tabB.id);
			expect(tabA.status).toBe("running");
			expect(plainBar()).toContain("● Agent-01");

			const layoutBeforeFinish = layoutChanges.mock.calls.length;
			gate.resolve({ exitCode: 0 });
			await running;

			expect(tabA.status).toBe("done");
			expect(tabA.unread).toBe(true);
			expect(backgroundCompletions).toHaveBeenCalledTimes(1);
			expect(layoutChanges.mock.calls.length).toBe(layoutBeforeFinish + 1);
			expect(plainBar()).toContain("✓ Agent-01");

			manager.activate(tabA.id);
			expect(tabA.status).toBe("idle");
			expect(tabA.unread).toBe(false);
			expect(plainBar()).toContain("- Agent-01");
		} finally {
			await runtimeA.dispose();
			await runtimeB.dispose();
			harnessA.cleanup();
			harnessB.cleanup();
		}
	});

	it("returns to idle without unread badge when executeBash finishes on the watched tab", async () => {
		const harness = await createHarness();
		const runtime = makeRuntime(harness);
		try {
			const backgroundCompletions = vi.fn();
			const manager = new TabManager({
				initialRuntime: runtime,
				initialTitle: "Agent-01",
				createRuntime: () => Promise.reject(new Error("not used")),
				agentDir: harness.tempDir,
				onTabsChanged: () => {},
				onBackgroundCompletion: backgroundCompletions,
				configureRuntime: () => {},
			});
			const tab = manager.getActive();
			manager.markLoaded(tab.id);

			const gate = deferred<{ exitCode: number | null }>();
			const running = harness.session.executeBash("false", undefined, {
				operations: { exec: () => gate.promise },
			});
			expect(tab.status).toBe("running");

			gate.resolve({ exitCode: 1 });
			await running;

			expect(tab.status).toBe("idle");
			expect(tab.unread).toBe(false);
			expect(backgroundCompletions).not.toHaveBeenCalled();
		} finally {
			await runtime.dispose();
			harness.cleanup();
		}
	});

	it("tracks extension-intercepted user_bash commands through InteractiveMode without sticking on failure", async () => {
		initTheme("dark");
		const gate = deferred<{ output: string; exitCode: number; cancelled: boolean; truncated: boolean }>();
		let failNext = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("user_bash", async () => {
						if (failNext) throw new Error("remote runner unavailable");
						return { result: await gate.promise };
					});
				},
			],
		});
		const runtime = makeRuntime(harness);
		const terminal = new VirtualTerminal(100, 30);
		const mode = new InteractiveMode(runtime, {
			terminal,
			tuiMode: "regular",
			createRuntime: () => Promise.reject(new Error("not used")),
		});
		try {
			const manager = Reflect.get(mode, "tabManager") as TabManager;
			const tab = manager.getActive() as AgentTab;
			manager.markLoaded(tab.id);
			const handleBash = Reflect.get(mode, "handleBashCommand").bind(mode) as (
				command: string,
				excludeFromContext?: boolean,
			) => Promise<void>;

			const run = handleBash("remote-build");
			expect(tab.status).toBe("running");

			gate.resolve({ output: "ok", exitCode: 0, cancelled: false, truncated: false });
			await run;
			expect(tab.status).toBe("idle");
			expect(tab.unread).toBe(false);

			failNext = true;
			await handleBash("remote-fail");
			expect(tab.status).toBe("idle");
		} finally {
			mode.stop();
			await runtime.dispose();
			harness.cleanup();
		}
	});
});
