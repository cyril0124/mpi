/**
 * Shared per-workdir tab state, and the cross-agent lock that guards it.
 *
 * pi and mixcode-pi (`mpi`) read the same agent directory, so keeping the same
 * layout on disk lets tabs opened in one agent appear in the other:
 *
 *   <agentDir>/mixcode-pi/workdirs/<sha16(workdir)>/
 *     open_tabs.json     { version, sessionIds: string[], updatedAt }  (open set and order)
 *     mixcode_state.json { children, workdirs, tab_titles, tab_colors, tab_keep_alive, startup_workdir, unseen_done }
 *
 * `open_tabs.json` holds the authoritative shared order. Normal UI mutations
 * publish deltas under its lock. `mixcode_state.json` merges changed per-session
 * metadata under a separate lock.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	existsSync,
	fstatSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { link, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "../../../config.ts";
import { stripBom } from "../../../utils/text.ts";
import { isTabColorName, type TabColorName } from "./types.ts";

export const OPEN_TABS_VERSION = 1;

/** Root state dir shared with mixcode-pi. */
export function mixcodeRootStateDir(): string {
	return join(getAgentDir(), "mixcode-pi");
}

/** Match mixcode-pi's workdir normalization before hashing. */
function normalizeWorkdir(workdir: string): string {
	return workdir.trim().replace(/\/+$/, "");
}

/** `<root>/workdirs/<sha16>`, hashed the same way as mixcode-pi so both agents share a directory. */
export function scopedStateDir(workdir: string): string {
	const digest = createHash("sha256").update(normalizeWorkdir(workdir)).digest("hex").slice(0, 16);
	return join(mixcodeRootStateDir(), "workdirs", digest);
}

/** `open_tabs.json`: the open session ids and their order. */
export function openTabsFilePath(workdir: string): string {
	return join(scopedStateDir(workdir), "open_tabs.json");
}

/** `mixcode_state.json`: per-session metadata for this workdir. */
export function stateFilePath(workdir: string): string {
	return join(scopedStateDir(workdir), "mixcode_state.json");
}

function ensureDir(filePath: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
}

export function atomicWrite(filePath: string, contents: string): void {
	ensureDir(filePath);
	const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	writeFileSync(temp, contents, "utf-8");
	renameSync(temp, filePath);
}

/** Non-blocking equivalent of {@link atomicWrite} for background metadata flushes. */
export async function atomicWriteAsync(filePath: string, contents: string): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, contents, "utf-8");
		await rename(temp, filePath);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => {});
		throw error;
	}
}

// ---------------------------------------------------------------------------
// open_tabs.json
// ---------------------------------------------------------------------------

export interface OpenTabsSnapshot {
	version: typeof OPEN_TABS_VERSION;
	sessionIds: string[];
	updatedAt: string;
	/** Extra key pi writes for its own restore; readers that do not know it ignore it. */
	activeSessionId?: string;
}

export type OpenTabsReadResult =
	| { kind: "missing" }
	| { kind: "ok"; snapshot: OpenTabsSnapshot }
	| { kind: "invalid"; error: string };

function parseOpenTabsSnapshot(raw: string, filePath: string): OpenTabsReadResult {
	let parsed: Partial<OpenTabsSnapshot>;
	try {
		parsed = JSON.parse(stripBom(raw)) as Partial<OpenTabsSnapshot>;
	} catch (error) {
		return { kind: "invalid", error: `${filePath}: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (
		parsed.version !== OPEN_TABS_VERSION ||
		!Array.isArray(parsed.sessionIds) ||
		!parsed.sessionIds.every((id) => typeof id === "string") ||
		typeof parsed.updatedAt !== "string"
	) {
		return { kind: "invalid", error: `Invalid open tabs snapshot: ${filePath}` };
	}
	return {
		kind: "ok",
		snapshot: {
			version: OPEN_TABS_VERSION,
			sessionIds: [...new Set(parsed.sessionIds.filter((id) => id.trim()))],
			updatedAt: parsed.updatedAt,
			...(typeof parsed.activeSessionId === "string" && parsed.activeSessionId.trim()
				? { activeSessionId: parsed.activeSessionId }
				: {}),
		},
	};
}

/** Ordered open session ids, distinguishing "no file yet" from "file is unreadable". */
export function readOpenTabs(workdir: string): OpenTabsReadResult {
	const filePath = openTabsFilePath(workdir);
	if (!existsSync(filePath)) return { kind: "missing" };
	try {
		return parseOpenTabsSnapshot(readFileSync(filePath, "utf-8"), filePath);
	} catch (error) {
		return { kind: "invalid", error: `${filePath}: ${error instanceof Error ? error.message : String(error)}` };
	}
}

async function readOpenTabsAsync(workdir: string): Promise<OpenTabsReadResult> {
	const filePath = openTabsFilePath(workdir);
	try {
		return parseOpenTabsSnapshot(await readFile(filePath, "utf-8"), filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
		return { kind: "invalid", error: `${filePath}: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/**
 * Replace the whole open-tab set under the shared lock. Refuses to write over a
 * snapshot it cannot read, so a partial or foreign file cannot drop another
 * agent's list. Callers that change one tab at a time use `mutateOpenTabs`,
 * which keeps a peer's entries.
 */
export function writeOpenTabs(workdir: string, sessionIds: readonly string[], activeSessionId?: string): void {
	const filePath = openTabsFilePath(workdir);
	const snapshot: OpenTabsSnapshot = {
		version: OPEN_TABS_VERSION,
		sessionIds: [...new Set(sessionIds.filter((id) => id.trim()))],
		updatedAt: new Date().toISOString(),
		...(activeSessionId?.trim() ? { activeSessionId } : {}),
	};
	withStateLock(`${filePath}.lock`, () => {
		const existing = readOpenTabs(workdir);
		if (existing.kind === "invalid") throw new Error(existing.error);
		atomicWrite(filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
	});
}

/**
 * Locked read-modify-write on open_tabs.json. The mutator receives the current
 * ordered set and may add, remove, or reorder entries in-place. The result is
 * written back atomically. Returns the new ordered id list.
 *
 * Missing file: treated as empty set (first writer creates it). Invalid file:
 * throws rather than silently overwriting a potentially readable snapshot.
 */
export function mutateOpenTabs(
	workdir: string,
	mutator: (ids: Set<string>) => void,
	activeSessionId?: string,
): string[] {
	const filePath = openTabsFilePath(workdir);
	return withStateLock(`${filePath}.lock`, () => {
		const existing = readOpenTabs(workdir);
		if (existing.kind === "invalid") throw new Error(existing.error);
		const ids = new Set(existing.kind === "ok" ? existing.snapshot.sessionIds : []);
		mutator(ids);
		const sessionIds = [...ids];
		// A missing file with nothing to store stays missing: an empty snapshot would switch
		// readTabMeta off its `mixcode_state.json` children fallback and hide every tab.
		if (existing.kind === "missing" && sessionIds.length === 0) return sessionIds;
		const active = activeSessionId ?? (existing.kind === "ok" ? existing.snapshot.activeSessionId : undefined);
		const snapshot: OpenTabsSnapshot = {
			version: OPEN_TABS_VERSION,
			sessionIds,
			updatedAt: new Date().toISOString(),
			...(active && ids.has(active) ? { activeSessionId: active } : {}),
		};
		ensureDir(filePath);
		atomicWrite(filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
		return sessionIds;
	});
}

/**
 * Drop ids from the open-tab membership whatever the local tab set says. A caller
 * that deleted sessions uses this instead of the delta publish, whose removal list
 * comes from the last local snapshot and misses ids the snapshot never held.
 */
export function forgetOpenTabs(workdir: string, sessionIds: readonly string[]): void {
	const idsToForget = [...new Set(sessionIds.filter((id) => id.trim()))];
	if (idsToForget.length === 0) return;
	mutateOpenTabs(workdir, (ids) => {
		for (const id of idsToForget) ids.delete(id);
	});
}

function replaceSessionId(sessionIds: string[], from: string, to: string): boolean {
	if (from === to) return false;
	const fromIndex = sessionIds.indexOf(from);
	if (fromIndex < 0) return false;
	if (sessionIds.includes(to)) sessionIds.splice(fromIndex, 1);
	else sessionIds[fromIndex] = to;
	return true;
}

type AppliedSessionRename = {
	from: string;
	to: string;
	targetWasOpen: boolean;
};

function copyMissingSessionMeta(
	state: Record<string, unknown>,
	key: string,
	from: string,
	to: string,
	isValid: (value: unknown) => boolean,
): void {
	const stored = state[key];
	if (!stored || typeof stored !== "object" || Array.isArray(stored)) return;
	const values = stored as Record<string, unknown>;
	if (Object.hasOwn(values, to)) return;
	const value = values[from];
	if (isValid(value)) state[key] = { ...values, [to]: value };
}

/** Caller holds the metadata and membership locks. */
function updateRenamedTabMeta(stateFile: string, renames: readonly AppliedSessionRename[]): void {
	let state: Record<string, unknown> | undefined;
	if (existsSync(stateFile)) {
		try {
			const parsed: unknown = JSON.parse(stripBom(readFileSync(stateFile, "utf-8")));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				state = parsed as Record<string, unknown>;
			}
		} catch {
			// Keep malformed cosmetic state intact; membership can still be repaired.
		}
	}
	if (!state) return;

	const children = state.children;
	if (Array.isArray(children) && children.every((id) => typeof id === "string")) {
		for (const { from, to } of renames) replaceSessionId(children as string[], from, to);
	}

	for (const { from, to, targetWasOpen } of renames) {
		copyMissingSessionMeta(state, "tab_titles", from, to, (value) => typeof value === "string" && !!value.trim());
		copyMissingSessionMeta(state, "tab_colors", from, to, isTabColorName);
		copyMissingSessionMeta(state, "tab_keep_alive", from, to, (value) => value === true);
		copyMissingSessionMeta(state, "workdirs", from, to, (value) => typeof value === "string" && !!value);
		copyMissingSessionMeta(state, "tab_title_locked", from, to, (value) => typeof value === "boolean");

		const unseen = state.unseen_done;
		if (targetWasOpen || !Array.isArray(unseen)) continue;
		const sourceIsUnread = unseen.some((id) => String(id) === from);
		const targetIsUnread = unseen.some((id) => String(id) === to);
		if (sourceIsUnread && !targetIsUnread) unseen.push(to);
	}

	atomicWrite(stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * Replace an open tab's recorded id with its session header id. Persist metadata
 * before publishing membership, retaining aliases for readers of the previous set.
 */
export function replaceOpenTabSessionIds(workdir: string, renames: ReadonlyArray<{ from: string; to: string }>): void {
	const openTabsFile = openTabsFilePath(workdir);
	const stateFile = stateFilePath(workdir);
	const pendingRenames = renames.filter(({ from, to }) => from.trim() && to.trim() && from !== to);
	if (pendingRenames.length === 0) return;
	const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;

	// Match saveTabMeta's state-first access; hold both locks through publication.
	withStateLockUntil(
		`${stateFile}.lock`,
		() => {
			withStateLockUntil(
				`${openTabsFile}.lock`,
				() => {
					const openTabs = readOpenTabs(workdir);
					if (openTabs.kind === "invalid") throw new Error(openTabs.error);
					if (openTabs.kind === "missing") return;

					const sessionIds = [...openTabs.snapshot.sessionIds];
					let activeSessionId = openTabs.snapshot.activeSessionId;
					const appliedRenames: AppliedSessionRename[] = [];
					for (const { from, to } of pendingRenames) {
						const targetWasOpen = sessionIds.includes(to);
						if (!replaceSessionId(sessionIds, from, to)) continue;
						appliedRenames.push({ from, to, targetWasOpen });
						if (activeSessionId === from) activeSessionId = to;
					}
					if (appliedRenames.length === 0) return;

					// readOpenTabs validates known fields but does not return peer-owned keys.
					const storedMembership = asRecord(JSON.parse(stripBom(readFileSync(openTabsFile, "utf-8"))));
					updateRenamedTabMeta(stateFile, appliedRenames);

					const snapshot: OpenTabsSnapshot = {
						...storedMembership,
						version: OPEN_TABS_VERSION,
						sessionIds,
						updatedAt: new Date().toISOString(),
					};
					if (activeSessionId && sessionIds.includes(activeSessionId)) snapshot.activeSessionId = activeSessionId;
					else delete snapshot.activeSessionId;
					atomicWrite(openTabsFile, `${JSON.stringify(snapshot, null, 2)}\n`);
				},
				deadline,
			);
		},
		deadline,
	);
}

// ---------------------------------------------------------------------------
// mixcode_state.json
// ---------------------------------------------------------------------------

export interface MixcodeTabMeta {
	sessionId: string;
	title?: string;
	color?: TabColorName;
	keepAlive?: boolean;
	workdir?: string;
	titleLocked?: boolean;
	unread: boolean;
}

/**
 * The tolerant reader of `mixcode_state.json`: a missing, corrupt, or non-object
 * file reads as `{}` instead of failing. A bad file loses metadata, not the tab.
 * `readOpenTabs` guards data the user would notice losing, so it reports
 * corruption rather than reading as `{}`.
 */
function parseStateJson(raw: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(stripBom(raw)) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as Record<string, unknown>;
	} catch {
		return {};
	}
}

function readStateJson(workdir: string): Record<string, unknown> {
	const filePath = stateFilePath(workdir);
	if (!existsSync(filePath)) return {};
	try {
		return parseStateJson(readFileSync(filePath, "utf-8"));
	} catch {
		return {};
	}
}

async function readStateJsonAsync(workdir: string): Promise<Record<string, unknown>> {
	const filePath = stateFilePath(workdir);
	try {
		return parseStateJson(await readFile(filePath, "utf-8"));
	} catch {
		return {};
	}
}

/** `value` as a plain object, or `{}` for anything else (null, arrays, primitives). */
export function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Metadata for open tabs, keyed by session id. */
export function readTabMeta(workdir: string): Map<string, MixcodeTabMeta> {
	const state = readStateJson(workdir);
	const titles = asRecord(state.tab_titles);
	const colors = asRecord(state.tab_colors);
	const keepAlive = asRecord(state.tab_keep_alive);
	const titleLocks = asRecord(state.tab_title_locked);
	const workdirs = asRecord(state.workdirs);
	const unseen = new Set(Array.isArray(state.unseen_done) ? state.unseen_done.map(String) : []);
	// Membership comes from open_tabs.json (authoritative for which tabs are open);
	// `children` in mixcode_state.json is only a fallback for a state file written
	// before the open-tabs membership existed / when open_tabs.json is missing.
	const openTabs = readOpenTabs(workdir);
	const children =
		openTabs.kind === "ok"
			? openTabs.snapshot.sessionIds
			: Array.isArray(state.children)
				? state.children.map(String).filter((id) => id.trim())
				: [];
	const meta = new Map<string, MixcodeTabMeta>();
	for (const sessionId of children) {
		const title = typeof titles[sessionId] === "string" ? (titles[sessionId] as string).trim() : undefined;
		// Unknown names (removed or renamed palette entries) are dropped rather than
		// failing startup or reaching the renderer, which has no paint for them.
		const storedColor = colors[sessionId];
		const color = isTabColorName(storedColor) ? storedColor : undefined;
		const tabWorkdir = typeof workdirs[sessionId] === "string" ? (workdirs[sessionId] as string) : undefined;
		const titleLocked = titleLocks[sessionId] === true;
		meta.set(sessionId, {
			sessionId,
			...(title ? { title } : {}),
			...(color ? { color } : {}),
			...(keepAlive[sessionId] === true ? { keepAlive: true } : {}),
			...(tabWorkdir ? { workdir: tabWorkdir } : {}),
			...(titleLocked ? { titleLocked: true } : {}),
			unread: unseen.has(sessionId),
		});
	}
	return meta;
}

/**
 * A tab layout to persist: the workdir is always known there, the badge only
 * when the tab has one, and `autoTitle` reports whether `title` is a generated
 * `Agent-NN` rather than a name the user or the agent chose. Every other field
 * matches {@link MixcodeTabMeta}.
 */
export type TabLayoutEntry = Omit<MixcodeTabMeta, "workdir" | "unread"> & {
	workdir: string;
	unread?: boolean;
	autoTitle?: boolean;
	titleLocked?: boolean;
};

/** A metadata patch: omitted fields are preserved, explicit undefined clears a value. */
export type TabMetaUpdate = Pick<TabLayoutEntry, "sessionId"> & Partial<Omit<TabLayoutEntry, "sessionId">>;

function mergeTabMetaState(
	existing: Record<string, unknown>,
	shared: OpenTabsReadResult,
	workdir: string,
	tabs: readonly TabMetaUpdate[],
): Record<string, unknown> {
	if (shared.kind === "invalid") throw new Error(shared.error);
	const mergedTitles = { ...asRecord(existing.tab_titles) };
	const mergedColors = { ...asRecord(existing.tab_colors) };
	const mergedKeepAlive = { ...asRecord(existing.tab_keep_alive) };
	const mergedWorkdirs = { ...asRecord(existing.workdirs) };
	const mergedTitleLocks = { ...asRecord(existing.tab_title_locked) };
	for (const tab of tabs) {
		if ("title" in tab || "autoTitle" in tab) {
			if (tab.title?.trim() && !tab.autoTitle) mergedTitles[tab.sessionId] = tab.title.trim();
			else delete mergedTitles[tab.sessionId];
		}
		if ("titleLocked" in tab) {
			if (tab.titleLocked) mergedTitleLocks[tab.sessionId] = true;
			else delete mergedTitleLocks[tab.sessionId];
		}
		if ("color" in tab) {
			if (tab.color) mergedColors[tab.sessionId] = tab.color;
			else delete mergedColors[tab.sessionId];
		}
		if ("keepAlive" in tab) {
			if (tab.keepAlive === true) mergedKeepAlive[tab.sessionId] = true;
			else delete mergedKeepAlive[tab.sessionId];
		}
		if (tab.workdir !== undefined) mergedWorkdirs[tab.sessionId] = tab.workdir;
	}
	const unseen = new Set(Array.isArray(existing.unseen_done) ? existing.unseen_done.map(String) : []);
	for (const tab of tabs) {
		if (!("unread" in tab)) continue;
		if (tab.unread) unseen.add(tab.sessionId);
		else unseen.delete(tab.sessionId);
	}
	const children =
		shared.kind === "ok"
			? shared.snapshot.sessionIds
			: [
					...new Set([
						...(Array.isArray(existing.children) ? existing.children.map(String) : []),
						...tabs.map((tab) => tab.sessionId),
					]),
				];
	const childrenSet = new Set(children);
	return {
		...existing,
		children,
		workdirs: mergedWorkdirs,
		tab_titles: mergedTitles,
		tab_colors: mergedColors,
		tab_keep_alive: mergedKeepAlive,
		tab_title_locked: mergedTitleLocks,
		startup_workdir: normalizeWorkdir(workdir),
		unseen_done: [...unseen].filter((id) => childrenSet.has(id)),
	};
}

/**
 * Write tab metadata. A field absent from an entry keeps whatever another writer left, and
 * `open_tabs.json` is untouched, so a peer's membership survives.
 */
export function saveTabMeta(workdir: string, tabs: readonly TabMetaUpdate[]): void {
	const stateFile = stateFilePath(workdir);
	withStateLock(`${stateFile}.lock`, () => {
		const next = mergeTabMetaState(readStateJson(workdir), readOpenTabs(workdir), workdir, tabs);
		atomicWrite(stateFile, `${JSON.stringify(next, null, 2)}\n`);
	});
}

/**
 * Non-blocking equivalent of {@link saveTabMeta} using async file I/O and timer
 * backoff on lock contention so background tab completions never stall the TUI
 * event loop on network filesystems.
 */
export async function saveTabMetaAsync(workdir: string, tabs: readonly TabMetaUpdate[]): Promise<void> {
	const stateFile = stateFilePath(workdir);
	await withStateLockAsync(`${stateFile}.lock`, async () => {
		const [existing, shared] = await Promise.all([readStateJsonAsync(workdir), readOpenTabsAsync(workdir)]);
		const next = mergeTabMetaState(existing, shared, workdir, tabs);
		await atomicWriteAsync(stateFile, `${JSON.stringify(next, null, 2)}\n`);
	});
}

// ---------------------------------------------------------------------------
// Session id -> file resolution (open_tabs.json stores ids only)
// ---------------------------------------------------------------------------

/**
 * Find the newest `<timestamp>_<sessionId>.jsonl` in a session directory. The
 * timestamp prefix sorts lexically, so the last match is the current file.
 */
export function resolveSessionPath(sessionDir: string, sessionId: string): string | undefined {
	if (!sessionId.trim() || !existsSync(sessionDir)) return undefined;
	const suffix = `_${sessionId}.jsonl`;
	const matches = readdirSync(sessionDir)
		.filter((name) => name.endsWith(suffix))
		.sort();
	return matches.length > 0 ? join(sessionDir, matches[matches.length - 1]!) : undefined;
}

// ---------------------------------------------------------------------------
// Locking (pid lock shared with the other agent that reads these files)
// ---------------------------------------------------------------------------

function sleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readLockPid(lockPath: string): number | undefined {
	try {
		const parsed = JSON.parse(readFileSync(lockPath, "utf-8")) as { pid?: unknown };
		return typeof parsed.pid === "number" ? parsed.pid : undefined;
	} catch {
		return undefined;
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

type LockResult = "locked" | "busy" | "degraded";

type LockWait = {
	unreadable?: { file: BigIntStats; since: number };
};

function sameFile(file: BigIntStats, current: BigIntStats | undefined): boolean {
	return current !== undefined && file.dev === current.dev && file.ino === current.ino;
}

// Exclusive create exposes an empty lock. Measure locally because the filesystem clock can differ.
const LOCK_INIT_GRACE_MS = 500;

function isAbandoned(wait: LockWait, file: BigIntStats | undefined): boolean {
	if (!file) {
		wait.unreadable = undefined;
		return false;
	}
	const now = performance.now();
	if (!wait.unreadable || !sameFile(wait.unreadable.file, file)) {
		wait.unreadable = { file, since: now };
		return false;
	}
	return now - wait.unreadable.since >= LOCK_INIT_GRACE_MS;
}

function statLock(lockPath: string): BigIntStats | undefined {
	return statSync(lockPath, { bigint: true, throwIfNoEntry: false });
}

async function statLockAsync(lockPath: string): Promise<BigIntStats | undefined> {
	try {
		return await stat(lockPath, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function isStaleLock(lockPath: string, wait: LockWait): boolean {
	const holder = readLockPid(lockPath);
	if (holder === undefined) return isAbandoned(wait, statLock(lockPath));
	wait.unreadable = undefined;
	return !isProcessAlive(holder);
}

/**
 * Take a suspected-stale lock aside by rename, re-check it, and drop it only when
 * it is still stale. Renaming (not unlinking) keeps two reclaimers from deleting
 * each other's freshly published lock.
 */
function tryReclaimStaleLock(lockPath: string, wait: LockWait): boolean {
	const quarantine = `${lockPath}.reclaim.${process.pid}.${randomUUID()}`;
	try {
		renameSync(lockPath, quarantine);
	} catch {
		return false;
	}
	if (!isStaleLock(quarantine, wait)) {
		try {
			renameSync(quarantine, lockPath);
		} catch {
			try {
				linkSync(quarantine, lockPath);
				rmSync(quarantine, { force: true });
			} catch {
				// Path occupied; keep the quarantined record rather than destroy it.
			}
		}
		return false;
	}
	rmSync(quarantine, { force: true });
	return true;
}

function linkUnsupported(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP";
}

/**
 * Publish `payload` with exclusive create, the only atomic primitive left once
 * `link` is refused. Filesystems that refuse both report `degraded`, which lets
 * the caller proceed unlocked: a single write stays atomic there, so only
 * concurrent merges are lost.
 */
function acquireExclusive(lockPath: string, payload: string): LockResult {
	let fd: number;
	try {
		fd = openSync(lockPath, "wx");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return "busy";
		if (linkUnsupported(error)) return "degraded";
		throw error;
	}
	try {
		writeFileSync(fd, payload);
		const created = fstatSync(fd, { bigint: true });
		return sameFile(created, statLock(lockPath)) ? "locked" : "busy";
	} finally {
		closeSync(fd);
	}
}

/** Publish the lock through a temp file plus `link`, so the path is never seen empty. */
function tryAcquireLock(lockPath: string, payload: string, wait: LockWait): LockResult {
	const temp = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, payload, "utf-8");
		try {
			linkSync(temp, lockPath);
			return "locked";
		} catch (error) {
			if (linkUnsupported(error)) {
				const result = acquireExclusive(lockPath, payload);
				if (result !== "busy") return result;
			} else if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
			if (isStaleLock(lockPath, wait)) {
				tryReclaimStaleLock(lockPath, wait);
			}
			return "busy";
		}
	} finally {
		rmSync(temp, { force: true });
	}
}

/** Cap the wait so a live-but-stuck lock holder cannot freeze the TUI thread. */
const LOCK_WAIT_TIMEOUT_MS = 5_000;

/**
 * Exclusive lock on `<file>.lock`. A live holder is waited for; only a dead or
 * unreadable holder is reclaimed.
 */
export function withStateLock<T>(lockPath: string, fn: () => T): T {
	return withStateLockUntil(lockPath, fn);
}

/** Tail promises serializing same-process `withStateLockAsync` callers per lock path. */
const asyncLockTails = new Map<string, Promise<void>>();

/** Whether an async lock in this process currently holds or has queued `lockPath`. */
export function isStateLockHeldAsync(lockPath: string): boolean {
	return asyncLockTails.has(resolve(lockPath));
}

/** Wait until all in-process `withStateLockAsync` callers queued on `lockPath` have settled. */
export async function waitForStateLockAsync(lockPath: string): Promise<void> {
	const key = resolve(lockPath);
	while (true) {
		const tail = asyncLockTails.get(key);
		if (!tail) return;
		await tail;
	}
}

/** Share an existing wait deadline when acquiring another lock for the same operation. */
function withStateLockUntil<T>(lockPath: string, fn: () => T, sharedDeadline?: number): T {
	// Waiting synchronously via Atomics.wait while this same process holds the lock
	// asynchronously would freeze the single JS event loop until timeout because the
	// async holder could never resume to release it.
	if (isStateLockHeldAsync(lockPath)) {
		throw new Error(`State lock is already held by an in-process async operation: ${lockPath}`);
	}
	ensureDir(lockPath);
	const payload = `${JSON.stringify({ pid: process.pid })}\n`;
	const deadline = sharedDeadline ?? Date.now() + LOCK_WAIT_TIMEOUT_MS;
	const wait: LockWait = {};
	while (true) {
		const result = tryAcquireLock(lockPath, payload, wait);
		if (result === "degraded") return fn();
		if (result === "locked") break;
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for state lock: ${lockPath}`);
		sleepMs(20);
	}
	try {
		return fn();
	} finally {
		if (readLockPid(lockPath) === process.pid) {
			try {
				rmSync(lockPath, { force: true });
			} catch {
				// Already gone.
			}
		}
	}
}

async function readLockPidAsync(lockPath: string): Promise<number | undefined> {
	try {
		const parsed = JSON.parse(await readFile(lockPath, "utf-8")) as { pid?: unknown };
		return typeof parsed.pid === "number" ? parsed.pid : undefined;
	} catch {
		return undefined;
	}
}

async function isStaleLockAsync(lockPath: string, wait: LockWait): Promise<boolean> {
	const holder = await readLockPidAsync(lockPath);
	if (holder === undefined) return isAbandoned(wait, await statLockAsync(lockPath));
	wait.unreadable = undefined;
	return !isProcessAlive(holder);
}

async function tryReclaimStaleLockAsync(lockPath: string, wait: LockWait): Promise<boolean> {
	const quarantine = `${lockPath}.reclaim.${process.pid}.${randomUUID()}`;
	try {
		await rename(lockPath, quarantine);
	} catch {
		return false;
	}
	if (!(await isStaleLockAsync(quarantine, wait))) {
		try {
			await rename(quarantine, lockPath);
		} catch {
			try {
				await link(quarantine, lockPath);
				await rm(quarantine, { force: true });
			} catch {
				// Path occupied; keep the quarantined record rather than destroy it.
			}
		}
		return false;
	}
	await rm(quarantine, { force: true });
	return true;
}

async function acquireExclusiveAsync(lockPath: string, payload: string): Promise<LockResult> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(lockPath, "wx");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return "busy";
		if (linkUnsupported(error)) return "degraded";
		throw error;
	}
	try {
		await handle.writeFile(payload, "utf-8");
		const created = await handle.stat({ bigint: true });
		return sameFile(created, await statLockAsync(lockPath)) ? "locked" : "busy";
	} finally {
		await handle.close();
	}
}

async function tryAcquireLockAsync(lockPath: string, payload: string, wait: LockWait): Promise<LockResult> {
	const temp = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, payload, "utf-8");
		try {
			await link(temp, lockPath);
			return "locked";
		} catch (error) {
			if (linkUnsupported(error)) {
				const result = await acquireExclusiveAsync(lockPath, payload);
				if (result !== "busy") return result;
			} else if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
			if (await isStaleLockAsync(lockPath, wait)) {
				await tryReclaimStaleLockAsync(lockPath, wait);
			}
			return "busy";
		}
	} finally {
		await rm(temp, { force: true }).catch(() => {});
	}
}

/**
 * Non-blocking exclusive lock on `<file>.lock`, using timer backoff instead of
 * `Atomics.wait` so contention never freezes the main thread.
 */
export async function withStateLockAsync<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
	const key = resolve(lockPath);
	const previous = asyncLockTails.get(key) ?? Promise.resolve();
	let releaseQueue!: () => void;
	const queued = new Promise<void>((resolveQueue) => {
		releaseQueue = resolveQueue;
	});
	const tail = previous.then(() => queued);
	asyncLockTails.set(key, tail);

	await previous;
	let acquired = false;
	try {
		await mkdir(dirname(lockPath), { recursive: true });
		const payload = `${JSON.stringify({ pid: process.pid })}\n`;
		const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
		const wait: LockWait = {};
		while (true) {
			const result = await tryAcquireLockAsync(lockPath, payload, wait);
			if (result === "degraded") return await fn();
			if (result === "locked") break;
			if (Date.now() >= deadline) throw new Error(`Timed out waiting for state lock: ${lockPath}`);
			// Keep the retry timer ref'd (bounded by LOCK_WAIT_TIMEOUT_MS) so shutdown
			// flushes after TUI stop() cannot exit prematurely while waiting on a peer lock.
			await new Promise<void>((resolveTimer) => {
				setTimeout(resolveTimer, 20);
			});
		}
		acquired = true;
		return await fn();
	} finally {
		if (acquired && (await readLockPidAsync(lockPath)) === process.pid) {
			try {
				await rm(lockPath, { force: true });
			} catch {
				// Already gone.
			}
		}
		if (asyncLockTails.get(key) === tail) asyncLockTails.delete(key);
		releaseQueue();
	}
}
