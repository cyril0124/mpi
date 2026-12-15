/**
 * Startup session selection and directory indexing for MixCode multi-tab restore.
 *
 * When `mpi` launches interactively with no explicit session flags, reading the
 * persisted layout before building the first `AgentSessionRuntime` lets the CLI
 * boot directly into the active restored tab instead of building and discarding
 * a transient startup session.
 */
import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import * as path from "node:path";
import type { Args } from "../../../cli/args.ts";
import { getDefaultSessionDir, getDefaultSessionDirPath, SessionManager } from "../../session-manager.ts";
import { listTrash } from "../session-trash.ts";
import { readOpenTabs, readTabMeta } from "./mixcode-state.ts";
import type { TabColorName } from "./types.ts";

/** Metadata passed from `main.ts` to `InteractiveMode` when startup pre-loaded a persisted tab. */
export interface StartupRestoreContext {
	/** The launch workdir whose `open_tabs.json` and `mixcode_state.json` own this layout. */
	readonly workdir: string;
	/** The session id recorded in `open_tabs.json` for the pre-loaded active tab. */
	readonly recordedSessionId: string;
	readonly title?: string;
	readonly titleLocked?: boolean;
	readonly color?: TabColorName;
	readonly unread: boolean;
}

/**
 * Per-directory index of `<timestamp>_<sessionId>.jsonl` files so restoring N
 * tabs scans each unique session directory once instead of N times.
 */
export class SessionDirIndex {
	private readonly dirs = new Map<string, { sortedNames: readonly string[]; byTailId: ReadonlyMap<string, string> }>();
	private readonly bucketsByRoot = new Map<string, readonly string[]>();

	/** A workdir change does not move the transcript. Only accept a unique, verified original. */
	resolveElsewhere(sessionId: string, agentDir?: string): string | undefined {
		const root = path.dirname(getDefaultSessionDirPath(process.cwd(), agentDir));
		if (!existsSync(root)) return undefined;
		let buckets = this.bucketsByRoot.get(root);
		if (!buckets) {
			buckets = readdirSync(root, { withFileTypes: true })
				.filter((item) => item.isDirectory() && item.name.startsWith("--") && item.name.endsWith("--"))
				.map((item) => path.join(root, item.name));
			this.bucketsByRoot.set(root, buckets);
		}
		let match: string | undefined;
		for (const dir of buckets) {
			const file = this.resolve(dir, sessionId);
			if (!file) continue;
			if (match) throw new Error(`Multiple session files for ${sessionId}; refusing to guess.`);
			const fd = openSync(file, "r");
			try {
				const buffer = Buffer.alloc(65536);
				const bytes = readSync(fd, buffer, 0, buffer.length, 0);
				const header = JSON.parse(buffer.toString("utf8", 0, bytes).split("\n", 1)[0]!);
				if (header?.type !== "session" || header.id !== sessionId) {
					throw new Error(`Session header does not match ${sessionId}: ${file}`);
				}
				match = file;
			} finally {
				closeSync(fd);
			}
		}
		return match;
	}

	resolve(sessionDir: string, sessionId: string): string | undefined {
		const trimmed = sessionId.trim();
		if (!trimmed) return undefined;
		let entry = this.dirs.get(sessionDir);
		if (!entry) {
			if (!existsSync(sessionDir)) {
				entry = { sortedNames: [], byTailId: new Map() };
			} else {
				const sortedNames = readdirSync(sessionDir).sort();
				const byTailId = new Map<string, string>();
				for (const name of sortedNames) {
					if (!name.endsWith(".jsonl")) continue;
					const underscore = name.lastIndexOf("_");
					if (underscore < 0) continue;
					const tailId = name.slice(underscore + 1, -".jsonl".length);
					if (tailId) byTailId.set(tailId, name);
				}
				entry = { sortedNames, byTailId };
			}
			this.dirs.set(sessionDir, entry);
		}
		if (!trimmed.includes("_")) {
			const hit = entry.byTailId.get(trimmed);
			return hit ? path.join(sessionDir, hit) : undefined;
		}
		const suffix = `_${trimmed}.jsonl`;
		for (let i = entry.sortedNames.length - 1; i >= 0; i--) {
			const name = entry.sortedNames[i]!;
			if (name.endsWith(suffix)) return path.join(sessionDir, name);
		}
		return undefined;
	}
}

/** Group trashed session original directories by session id for restore filtering. */
export async function buildTrashedDirsBySessionId(): Promise<Map<string, Set<string>>> {
	const trashedDirsBySessionId = new Map<string, Set<string>>();
	for (const entry of await listTrash()) {
		const dirs = trashedDirsBySessionId.get(entry.sessionId) ?? new Set<string>();
		dirs.add(path.dirname(entry.originalPath));
		trashedDirsBySessionId.set(entry.sessionId, dirs);
	}
	return trashedDirsBySessionId;
}

/** True when this session id was deleted from one of the directories the restore reads. */
export function isTrashedSessionInDirs(trashedDirs: ReadonlySet<string> | undefined, dirs: readonly string[]): boolean {
	return trashedDirs !== undefined && dirs.some((dir) => trashedDirs.has(dir));
}

export interface ResolveStartupRestoreOptions {
	readonly cwd: string;
	readonly sessionDir: string | undefined;
	readonly parsed: Args;
	readonly appMode: string;
}

/**
 * Pick and open the active persisted tab directly during plain interactive CLI
 * startup, eliminating the throwaway startup tab #0. Returns `undefined` when
 * CLI flags request a specific session/mode or no restorable persisted tab is
 * available, so callers fall back to `createSessionManager`.
 */
export async function resolveStartupRestoreSession(
	options: ResolveStartupRestoreOptions,
): Promise<{ sessionManager: SessionManager; startupRestore: StartupRestoreContext } | undefined> {
	const { cwd, sessionDir, parsed, appMode } = options;
	if (appMode !== "interactive") return undefined;
	if (
		parsed.noSession ||
		parsed.help ||
		parsed.listModels !== undefined ||
		parsed.fork ||
		parsed.session ||
		parsed.resume ||
		parsed.continue ||
		parsed.sessionId !== undefined ||
		parsed.batchScript !== undefined ||
		parsed.name !== undefined ||
		parsed.messages.length > 0 ||
		parsed.fileArgs.length > 0
	) {
		return undefined;
	}

	const stored = readOpenTabs(cwd);
	if (stored.kind !== "ok" || stored.snapshot.sessionIds.length === 0) return undefined;

	const meta = readTabMeta(cwd);
	const trashedDirsBySessionId = await buildTrashedDirsBySessionId();
	const effectiveSessionDir = sessionDir ?? getDefaultSessionDir(cwd);
	const nonTrashedIds = stored.snapshot.sessionIds.filter((id) => {
		const workdir = meta.get(id)?.workdir ?? cwd;
		return !isTrashedSessionInDirs(trashedDirsBySessionId.get(id), [
			effectiveSessionDir,
			getDefaultSessionDirPath(workdir),
		]);
	});
	if (nonTrashedIds.length === 0) return undefined;

	const activeId = stored.snapshot.activeSessionId;
	const candidates =
		activeId && nonTrashedIds.includes(activeId)
			? [activeId, ...nonTrashedIds.filter((id) => id !== activeId)]
			: nonTrashedIds;

	const dirIndex = new SessionDirIndex();
	for (const recordedSessionId of candidates) {
		const tabMeta = meta.get(recordedSessionId);
		const workdir = tabMeta?.workdir ?? cwd;
		if (!existsSync(workdir)) continue;
		try {
			const sessionPath =
				dirIndex.resolve(effectiveSessionDir, recordedSessionId) ??
				dirIndex.resolve(getDefaultSessionDir(workdir), recordedSessionId) ??
				dirIndex.resolveElsewhere(recordedSessionId);
			const sessionManager = sessionPath
				? SessionManager.open(sessionPath, sessionDir, tabMeta?.workdir)
				: SessionManager.create(workdir, sessionDir, { id: recordedSessionId });
			if (!existsSync(sessionManager.getCwd())) continue;
			return {
				sessionManager,
				startupRestore: {
					workdir: cwd,
					recordedSessionId,
					title: tabMeta?.title,
					titleLocked: tabMeta?.titleLocked,
					color: tabMeta?.color,
					unread: tabMeta?.unread ?? false,
				},
			};
		} catch {
			// Skip unreadable candidates; try the next recorded tab before falling back.
		}
	}
	return undefined;
}
