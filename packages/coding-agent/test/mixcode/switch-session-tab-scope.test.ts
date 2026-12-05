/**
 * `switchTabSession` routes extension `ctx.switchSession()` calls to the tab's own runtime.
 * Mounted tabs use the interactive foreground resume path; background tabs replace their own
 * runtime in place without touching the focused tab's runtime or status UI.
 */
import { describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/index.ts";
import { MissingSessionCwdError } from "../../src/core/session-cwd.ts";
import {
	type SwitchTabSessionHost,
	switchTabSession,
} from "../../src/modes/interactive/mixcode/multi-tab/tab-lifecycle.ts";

function createRuntime(
	impl: (
		sessionPath: string,
		options?: {
			withSession?: unknown;
			projectTrustContextFactory?: (cwd: string) => unknown;
		},
	) => Promise<{ cancelled: boolean }> = async () => ({ cancelled: false }),
) {
	const switchSession = vi.fn(impl);
	return {
		runtime: { switchSession } as unknown as AgentSessionRuntime,
		switchSession,
	};
}

function createHost(mounted: AgentSessionRuntime): {
	host: SwitchTabSessionHost;
	resumeForeground: ReturnType<typeof vi.fn>;
	handleFatalRuntimeError: ReturnType<typeof vi.fn>;
	uiSelect: ReturnType<typeof vi.fn>;
} {
	const resumeForeground = vi.fn(async () => ({ cancelled: false }));
	const handleFatalRuntimeError = vi.fn(async (prefix: string, error: unknown): Promise<never> => {
		throw new Error(`${prefix}: ${String(error)}`);
	});
	const uiSelect = vi.fn();
	const uiContext = {
		select: uiSelect,
		confirm: vi.fn(),
		input: vi.fn(),
		notify: vi.fn(),
	} as unknown as ExtensionUIContext;

	return {
		host: {
			isMounted: (runtime) => runtime === mounted,
			resumeForeground,
			uiContext,
			handleFatalRuntimeError,
		},
		resumeForeground,
		handleFatalRuntimeError,
		uiSelect,
	};
}

describe("switchTabSession", () => {
	it("delegates mounted tabs to the foreground resume path", async () => {
		const tabA = createRuntime();
		const { host, resumeForeground } = createHost(tabA.runtime);

		const result = await switchTabSession(host, tabA.runtime, "/tmp/tab-a.jsonl");

		expect(result).toEqual({ cancelled: false });
		expect(resumeForeground).toHaveBeenCalledWith("/tmp/tab-a.jsonl", undefined);
		expect(tabA.switchSession).not.toHaveBeenCalled();
	});

	it("replaces a background tab's own runtime with its tab-scoped UI context", async () => {
		const tabA = createRuntime();
		let capturedTrustContext: { cwd: string; ui: { select: unknown } } | undefined;
		const tabB = createRuntime(async (_path, options) => {
			capturedTrustContext = options?.projectTrustContextFactory?.("/tmp/work-b") as {
				cwd: string;
				ui: { select: unknown };
			};
			return { cancelled: false };
		});
		const { host, resumeForeground, uiSelect } = createHost(tabA.runtime);

		const result = await switchTabSession(host, tabB.runtime, "/tmp/tab-b.jsonl");

		expect(result).toEqual({ cancelled: false });
		expect(resumeForeground).not.toHaveBeenCalled();
		expect(tabA.switchSession).not.toHaveBeenCalled();
		expect(tabB.switchSession).toHaveBeenCalledTimes(1);
		expect(tabB.switchSession).toHaveBeenCalledWith("/tmp/tab-b.jsonl", expect.any(Object));
		expect(capturedTrustContext?.cwd).toBe("/tmp/work-b");
		expect(capturedTrustContext?.ui.select).toBe(uiSelect);
	});

	it("returns cancelled instead of prompting when a background tab's cwd is missing", async () => {
		const tabA = createRuntime();
		const tabB = createRuntime(async () => {
			throw new MissingSessionCwdError({
				sessionCwd: "/tmp/gone",
				fallbackCwd: "/tmp/fallback",
				sessionFile: "/tmp/tab-b.jsonl",
			});
		});
		const { host, handleFatalRuntimeError } = createHost(tabA.runtime);

		const result = await switchTabSession(host, tabB.runtime, "/tmp/tab-b.jsonl");

		expect(result).toEqual({ cancelled: true });
		expect(handleFatalRuntimeError).not.toHaveBeenCalled();
	});
});
