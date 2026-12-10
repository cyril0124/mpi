import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import type { ProjectTrustContext } from "../../src/core/extensions/index.ts";
import type { SessionManager } from "../../src/core/session-manager.ts";
import {
	WorkdirController,
	type WorkdirControllerHost,
} from "../../src/modes/interactive/mixcode/workdir/workdir-controller.ts";

function createDeferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("WorkdirController", () => {
	const tempDirs: string[] = [];

	function makeDir(prefix: string): string {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	function createHost(overrides: {
		cwd: string;
		isStreaming?: boolean;
		isCompacting?: boolean;
		switchSession?: () => Promise<{ cancelled: boolean }>;
	}) {
		const showOverlay = vi.fn(() => ({ hide: vi.fn() }) as unknown as OverlayHandle);
		const requestRender = vi.fn();
		const notifyToast = vi.fn();
		const showError = vi.fn();
		const showStatus = vi.fn();
		const runtime = {
			switchSession: vi.fn(overrides.switchSession ?? (async () => ({ cancelled: false }))),
			services: { agentDir: overrides.cwd },
		} as unknown as AgentSessionRuntime;
		const host: WorkdirControllerHost = {
			ui: {
				hasCapturingOverlay: () => false,
				showOverlay,
				requestRender,
				terminal: { rows: 30, columns: 100 },
			} as unknown as TUI,
			session: {
				isStreaming: overrides.isStreaming ?? false,
				isCompacting: overrides.isCompacting ?? false,
			} as unknown as AgentSession,
			sessionManager: {
				getCwd: () => overrides.cwd,
				getSessionFile: () => join(overrides.cwd, "missing-session.jsonl"),
				getHeader: () => null,
				getBranch: () => [],
			} as unknown as SessionManager,
			runtimeHost: runtime,
			programResume: undefined,
			pendingResumeWorkdirs: new WeakMap(),
			createProjectTrustContext: () => ({}) as ProjectTrustContext,
			notifyToast,
			showError,
			showStatus,
		};
		return { host, runtime, showOverlay, requestRender, notifyToast, showError, showStatus };
	}

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("blocks opening the active-tab picker while streaming or compacting, but allows Home picker", () => {
		const dir = makeDir("pi-workdir-ctl-");
		const streaming = createHost({ cwd: dir, isStreaming: true });
		const ctl = new WorkdirController(streaming.host);

		ctl.openPicker();
		expect(streaming.showOverlay).not.toHaveBeenCalled();
		expect(streaming.showError).toHaveBeenCalledWith("Cannot change workdir while the agent is streaming");

		// Home's pre-launch picker supplies its own onChoose and does not touch the active tab.
		ctl.openPicker({ startDir: dir, onChoose: () => {} });
		expect(streaming.showOverlay).toHaveBeenCalledTimes(1);

		const compacting = createHost({ cwd: dir, isCompacting: true });
		new WorkdirController(compacting.host).openPicker();
		expect(compacting.showOverlay).not.toHaveBeenCalled();
		expect(compacting.showError).toHaveBeenCalledWith("Cannot change workdir while compaction is running");
	});

	it("exposes switchingWorkdir immediately and renders while switchSession is in flight, then notifies on success", async () => {
		const root = makeDir("pi-workdir-ctl-");
		const target = join(root, "next");
		mkdirSync(target);
		const pending = createDeferred<{ cancelled: boolean }>();
		const { host, runtime, requestRender, notifyToast } = createHost({
			cwd: root,
			switchSession: () => pending.promise,
		});
		const ctl = new WorkdirController(host);

		const switchPromise = ctl.handleCommand(target);
		// Optimistic dock state is published synchronously before switchSession settles.
		expect(ctl.switchingWorkdir(runtime)).toBe(target);
		expect(requestRender).toHaveBeenCalledTimes(1);

		pending.resolve({ cancelled: false });
		await switchPromise;

		expect(ctl.switchingWorkdir(runtime)).toBeUndefined();
		expect(requestRender).toHaveBeenCalledTimes(2);
		expect(notifyToast).toHaveBeenCalledWith("info", expect.stringContaining("Workdir:"));
	});

	it("clears switchingWorkdir without a success toast when switchSession cancels or throws", async () => {
		const root = makeDir("pi-workdir-ctl-");
		const target = join(root, "next");
		mkdirSync(target);

		const cancelled = createHost({ cwd: root, switchSession: async () => ({ cancelled: true }) });
		const cancelCtl = new WorkdirController(cancelled.host);
		await cancelCtl.handleCommand(target);
		expect(cancelCtl.switchingWorkdir(cancelled.runtime)).toBeUndefined();
		expect(cancelled.showStatus).toHaveBeenCalledWith("Workdir change cancelled");
		expect(cancelled.notifyToast).not.toHaveBeenCalled();

		const failed = createHost({
			cwd: root,
			switchSession: async () => {
				throw new Error("boom");
			},
		});
		const failCtl = new WorkdirController(failed.host);
		await failCtl.handleCommand(target);
		expect(failCtl.switchingWorkdir(failed.runtime)).toBeUndefined();
		expect(failed.showError).toHaveBeenCalledWith("Failed to change workdir: boom");
		expect(failed.notifyToast).not.toHaveBeenCalled();
	});
});
