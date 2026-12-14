import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { TabController } from "../../src/modes/interactive/mixcode/multi-tab/tab-controller.ts";

function setup() {
	const dispose = vi.fn(async () => {});
	const runtimeHost = {
		services: {},
		session: {
			sessionManager: { getSessionName: () => undefined, getCustomSessionDir: () => undefined },
			subscribe: () => () => {},
		},
		dispose,
	} as unknown as AgentSessionRuntime;
	const tabs = new TabController({
		runtimeHost,
		createRuntime: vi.fn(),
		initialTitle: "Agent-01",
		agentDir: "/tmp",
		workdir: "/tmp",
		sessionDir: "/tmp",
		onTabsChanged: vi.fn(),
		onLayoutChanged: vi.fn(),
		onTabClosed: vi.fn(),
		onTabSettled: vi.fn(),
		onBackgroundCompletion: vi.fn(),
		onCompactionEnd: vi.fn(),
		configureRuntime: vi.fn(),
		enqueueTabSwitch: vi.fn(),
		refreshActiveTab: vi.fn(),
		disposeTabUi: vi.fn(),
		onTabOpened: vi.fn(),
		onError: vi.fn(),
	});
	const metadata = Promise.withResolvers<void>();
	const flush = vi.spyOn(tabs.sharedLayout!, "flush").mockReturnValue(metadata.promise);
	const stopSync = vi.spyOn(tabs.sharedLayout!, "dispose");
	const mode = Object.assign(Object.create(InteractiveMode.prototype), {
		tabs,
		runtimeHost,
		persistExitLayout: vi.fn(),
		sharedLayoutErrorShown: new Set<string>(),
		recordCrash: vi.fn(),
	}) as {
		shutdown(options: { fromSignal: boolean }): Promise<void>;
		handleTerminalLost(error: Error): void;
	};
	vi.useFakeTimers();
	const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as typeof process.exit);
	return { mode, tabs, runtimeHost, dispose, flush, metadata, stopSync, exit };
}

describe("TabController shutdown", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test("terminal loss disposes the session and exits even if metadata cannot flush", async () => {
		const { mode, dispose, stopSync, exit } = setup();
		mode.handleTerminalLost(new Error("write EPIPE"));
		await vi.advanceTimersByTimeAsync(0);

		expect(stopSync).toHaveBeenCalledBefore(dispose);
		expect(dispose).toHaveBeenCalledOnce();
		expect(exit).toHaveBeenCalledExactlyOnceWith(129);
	});

	test("terminal loss during SIGHUP releases the metadata wait and preserves the session cleanup deadline", async () => {
		const { mode, dispose, flush, metadata, exit } = setup();
		dispose.mockReturnValue(new Promise(() => {}));
		void mode.shutdown({ fromSignal: true });
		expect(flush).toHaveBeenCalledOnce();
		mode.handleTerminalLost(new Error("read EIO"));
		await vi.advanceTimersByTimeAsync(0);
		expect(dispose).toHaveBeenCalledOnce();

		metadata.resolve();
		await vi.advanceTimersByTimeAsync(4999);
		expect(dispose).toHaveBeenCalledOnce();
		expect(exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(exit).toHaveBeenCalledExactlyOnceWith(129);
	});

	test("normal shutdown drains metadata before stopping sync and disposing the session", async () => {
		const { tabs, runtimeHost, flush, metadata, stopSync, dispose } = setup();
		const shutdown = tabs.dispose(runtimeHost);
		await vi.advanceTimersByTimeAsync(5000);
		expect(flush).toHaveBeenCalledOnce();
		expect(stopSync).not.toHaveBeenCalled();
		expect(dispose).not.toHaveBeenCalled();

		metadata.resolve();
		await shutdown;
		expect(stopSync).toHaveBeenCalledBefore(dispose);
		expect(dispose).toHaveBeenCalledOnce();
	});
});
