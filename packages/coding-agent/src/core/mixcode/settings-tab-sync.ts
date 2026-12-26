/**
 * Keep a `/settings` change in step across every open tab.
 *
 * Each tab owns a `SettingsManager` loaded once when the tab is built, so a value
 * persisted through the tab that toggled it reaches that tab alone. The rows are
 * global, so the whole roster has to follow one edit.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../config.ts";
import type { AgentSession } from "../agent-session.ts";
import { FileSettingsStorage, type SettingsManager } from "../settings-manager.ts";
import type { AgentTab } from "./multi-tab/tab-manager.ts";

interface SettingsFileFingerprint {
	readonly globalSig: string;
	readonly projectSig: string;
}

const lastReloadedFingerprint = new WeakMap<SettingsManager, SettingsFileFingerprint>();

function fileStatSignature(filePath: string): string {
	const stat = statSync(filePath, { throwIfNoEntry: false });
	if (!stat) return "missing";
	return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
}

function currentSettingsFingerprint(
	settings: SettingsManager,
	session: AgentSession,
	agentDir?: string,
): SettingsFileFingerprint | undefined {
	// Skip fingerprinting for in-memory or custom SettingsStorage implementations (tests / SDK).
	const storage = (settings as unknown as { storage?: unknown }).storage;
	if (!(storage instanceof FileSettingsStorage)) return undefined;
	const paths = (settings as unknown as { settingsPaths?: { global?: string; project?: string } }).settingsPaths;
	const sm = session.sessionManager as { getCwd?: () => string } | undefined;
	const cwd = typeof sm?.getCwd === "function" ? sm.getCwd() : undefined;
	const globalPath =
		paths?.global ?? (agentDir ? join(agentDir, "settings.json") : join(getAgentDir(), "settings.json"));
	const projectPath = paths?.project ?? (cwd ? join(cwd, CONFIG_DIR_NAME, "settings.json") : undefined);
	if (!globalPath || !projectPath) return undefined;
	return {
		globalSig: fileStatSignature(globalPath),
		projectSig: fileStatSignature(projectPath),
	};
}

/**
 * Reload `session.settingsManager` only when its global or project `settings.json`
 * has changed on disk since the last reload (or when using non-file storage).
 *
 * Avoids synchronous `proper-lockfile` lock-dir create/rmdir on NFS on every tab switch
 * while still picking up any external or cross-tab edit immediately.
 */
export async function reloadSettingsIfChanged(session: AgentSession, agentDir?: string): Promise<void> {
	const settings = session.settingsManager;
	const next = currentSettingsFingerprint(settings, session, agentDir);
	const prev = lastReloadedFingerprint.get(settings);
	if (next && prev && prev.globalSig === next.globalSig && prev.projectSig === next.projectSig) {
		return;
	}
	await settings.reload();
	const after = currentSettingsFingerprint(settings, session, agentDir);
	if (after) {
		lastReloadedFingerprint.set(settings, after);
	}
}

/**
 * Re-read the settings file in every open tab and re-apply the values a session
 * copies out of its own manager, so a change made in one tab reaches the rest.
 *
 * The write is queued on the toggling tab, so its queue is flushed first: every
 * reload below then reads the value that was just persisted instead of racing it.
 * A reload keeps session overrides such as a tab's context limit.
 */
export async function reloadSettingsAcrossTabs(
	togglingSettings: SettingsManager,
	tabs: readonly AgentTab[],
): Promise<void> {
	await togglingSettings.flush();
	for (const tab of tabs) {
		if (!tab.runtime) continue;
		const session = tab.runtime.session;
		await session.settingsManager.reload();
		const fp = currentSettingsFingerprint(session.settingsManager, session, tab.runtime.services?.agentDir);
		if (fp) lastReloadedFingerprint.set(session.settingsManager, fp);
		applySessionCopiedSettings(session);
	}
}

/**
 * Re-apply the values an `AgentSession` copies out of its settings manager instead
 * of reading live: a reload moves the manager, not the copy. Every field here is a
 * global setting, so one value belongs to the whole roster. Assigning the agent
 * fields does not persist, and the warming reconcile reacts to the value the reload
 * already changed.
 */
export function applySessionCopiedSettings(session: AgentSession): void {
	const settings = session.settingsManager;
	session.agent.transport = settings.getTransport();
	session.agent.steeringMode = settings.getSteeringMode();
	session.agent.followUpMode = settings.getFollowUpMode();
	session.syncCacheWarmingMode();
}
