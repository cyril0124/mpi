import type { AgentTool } from "@earendil-works/pi-agent-core";

/** PID of the mpi host process that owns this agent; `mpi ctl` treats it as an implicit `--pid`. */
export const MIXCODE_PID_ENV = "MIXCODE_PID" as const;

export const MIXCODE_TAB_TITLE_ENV = "MIXCODE_TAB_TITLE" as const;
export const MIXCODE_FOCUSED_TAB_TITLE_ENV = "MIXCODE_FOCUSED_TAB_TITLE" as const;

export interface MixCodeTabEnvTitles {
	/** Title of the tab that owns the agent running bash (e.g. Agent-01). */
	tabTitle: string;
	/** UI-focused agent tab title; omit/empty when focus is Home or unknown. */
	focusedTabTitle?: string;
}

export type TabEnvProvider = () => MixCodeTabEnvTitles | undefined;

const providers = new WeakMap<object, TabEnvProvider>();

/** Register a per-session tab title provider for bash tool child env injection. */
export function registerTabEnvProvider(session: object, provider: TabEnvProvider): void {
	providers.set(session, provider);
}

/** Build the per-spawn env contribution; `undefined` means ensure-unset during the bracket. */
export function mixCodeSpawnEnvContribution(titles: MixCodeTabEnvTitles): Record<string, string | undefined> {
	return {
		[MIXCODE_TAB_TITLE_ENV]: titles.tabTitle.trim() || undefined,
		[MIXCODE_FOCUSED_TAB_TITLE_ENV]: titles.focusedTabTitle?.trim() || undefined,
	};
}

/**
 * Wrap the winning `"bash"` tool (built-in or extension override) so its synchronous
 * spawn prefix sees this session's `MIXCODE_TAB_TITLE` and `MIXCODE_FOCUSED_TAB_TITLE`,
 * restoring `process.env` immediately after `execute()` returns its Promise so
 * concurrent tabs never leak titles across `await`.
 */
export function applyBashTabEnv(session: object, toolRegistry: Map<string, AgentTool>): void {
	const bashTool = toolRegistry.get("bash");
	if (!bashTool) return;
	toolRegistry.set("bash", {
		...bashTool,
		execute(toolCallId, params, signal, onUpdate) {
			const titles = providers.get(session)?.();
			if (!titles) return bashTool.execute(toolCallId, params, signal, onUpdate);
			const contribution = mixCodeSpawnEnvContribution(titles);
			const saved = new Map<string, string | undefined>();
			for (const [key, value] of Object.entries(contribution)) {
				saved.set(key, process.env[key]);
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			try {
				return bashTool.execute(toolCallId, params, signal, onUpdate);
			} finally {
				for (const [key, value] of saved) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			}
		},
	});
}
