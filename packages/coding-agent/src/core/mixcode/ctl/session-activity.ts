import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getDefaultSessionDirPath } from "../../session-manager.ts";

/**
 * Resolve the last-activity time of one session from its transcript file.
 *
 * The transcript (`<sessionsDir>/<encoded-cwd>/<createdAt>_<sessionId>.jsonl`) is
 * an append-only log whose mtime advances when turns or tool calls are written.
 * Reads are cached per (sessions dir, sessionId) for the lifetime of one status run.
 */
export function createSessionActivityReader(
	agentDir: string,
): (sessionId: string, workdir: string) => Promise<Date | undefined> {
	const sessionsDirCache = new Map<string, Promise<string[]>>();
	const activityCache = new Map<string, Promise<Date | undefined>>();

	const listSessionsDir = (sessionsDir: string): Promise<string[]> => {
		const cached = sessionsDirCache.get(sessionsDir);
		if (cached) return cached;
		const listing = fs.readdir(sessionsDir).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
			throw error;
		});
		sessionsDirCache.set(sessionsDir, listing);
		return listing;
	};

	return (sessionId, workdir) => {
		const cacheKey = `${workdir}\0${sessionId}`;
		const cached = activityCache.get(cacheKey);
		if (cached) return cached;
		const lookup = (async (): Promise<Date | undefined> => {
			const sessionsDir = getDefaultSessionDirPath(workdir, agentDir);
			const suffix = `_${sessionId}.jsonl`;
			const matches = (await listSessionsDir(sessionsDir)).filter((name) => name.endsWith(suffix)).sort();
			const fileName = matches[matches.length - 1];
			if (!fileName) return undefined;
			try {
				return (await fs.stat(path.join(sessionsDir, fileName))).mtime;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
				throw error;
			}
		})();
		activityCache.set(cacheKey, lookup);
		return lookup;
	};
}
