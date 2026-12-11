/**
 * Single-file tab layout snapshots for `/save-tabs` and `/load-tabs`.
 *
 * Unlike `open_tabs.json` and `mixcode_state.json`, which maintain the live
 * per-workdir state across peer instances, a saved layout file is a standalone,
 * versioned JSON snapshot that users can store under `<cwd>/.pi/` (by default)
 * or at any explicit filesystem path and restore later.
 */
import { type Dirent, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME } from "../../../config.ts";
import { resolvePath } from "../../../utils/paths.ts";
import { stripBom } from "../../../utils/text.ts";
import { atomicWrite } from "./mixcode-state.ts";
import { type AgentTab, type TabManager, tabSessionId, tabWorkdir } from "./tab-manager.ts";
import { isTabColorName, type TabColorName } from "./types.ts";

export const TAB_LAYOUT_FILE_VERSION = 1;
export const TAB_LAYOUT_FILE_EXTENSION = ".tabs.json";

/** True when a file name uses the `.tabs.json` suffix. */
export function isTabLayoutFileName(name: string): boolean {
	return name.toLowerCase().endsWith(TAB_LAYOUT_FILE_EXTENSION);
}

export interface SavedTabLayoutEntry {
	sessionId: string;
	workdir: string;
	title?: string;
	autoTitle?: boolean;
	titleLocked?: boolean;
	color?: TabColorName;
}

export interface SavedTabLayout {
	version: typeof TAB_LAYOUT_FILE_VERSION;
	savedAt: string;
	workdir: string;
	activeSessionId?: string;
	tabs: SavedTabLayoutEntry[];
}

export interface SavedTabLayoutSummary {
	/** File name inside the scanned directory, e.g. `dev.tabs.json`. */
	name: string;
	/** Absolute path to the layout file. */
	path: string;
	tabCount: number;
	savedAt: string;
}

export type TabLayoutReadResult =
	| { kind: "missing" }
	| { kind: "ok"; layout: SavedTabLayout }
	| { kind: "invalid"; error: string };

export type LayoutPathResolution = { kind: "ok"; path: string } | { kind: "invalid"; error: string };

/** Default directory for named tab layout files in a workspace: `<workdir>/.pi`. */
export function defaultTabLayoutsDir(workdir: string): string {
	return join(workdir, CONFIG_DIR_NAME);
}

/**
 * Make an empty persisted session resumable on disk by flushing its header file
 * before any layout snapshot publishes its session id.
 */
export function ensureTabSessionPersisted(tab: AgentTab): void {
	if (!tab.runtime) return;
	const sessionManager = tab.runtime.session.sessionManager;
	const file = sessionManager.getSessionFile();
	if (!file || existsSync(file)) return;
	const header = sessionManager.getHeader();
	if (!header) throw new Error(`Session has no header: ${sessionManager.getSessionId()}`);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(
		file,
		`${[header, ...sessionManager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		{ flag: "wx" },
	);
	// Mark the manager's file as flushed so its next message appends instead of
	// trying to create the already-published file again with an exclusive write.
	sessionManager.setSessionFile(file);
}

/** True when all open tabs are backed by persisted sessions (not `--no-session`). */
export function canPersistTabLayout(manager: Pick<TabManager, "list">): boolean {
	const tabs = manager.list();
	if (tabs.length === 0) return false;
	return tabs.every((tab) => (tab.runtime ? tab.runtime.session.sessionManager.isPersisted() : Boolean(tab.deferred)));
}

/** Snapshot the live tab list into a standalone layout payload, flushing empty persisted sessions. */
export function buildTabLayoutSnapshot(
	manager: Pick<TabManager, "list" | "activeTab">,
	workdir: string,
): SavedTabLayout {
	if (!canPersistTabLayout(manager)) {
		throw new Error("Cannot save tab layout when session persistence is disabled (--no-session).");
	}
	const tabs = manager.list();
	for (const tab of tabs) {
		ensureTabSessionPersisted(tab);
	}
	const active = manager.activeTab();
	const activeSessionId = active ? tabSessionId(active) : undefined;
	return {
		version: TAB_LAYOUT_FILE_VERSION,
		savedAt: new Date().toISOString(),
		workdir,
		...(activeSessionId ? { activeSessionId } : {}),
		tabs: tabs.map((tab) => {
			const title = tab.title.trim();
			const isGeneratedAutoTitle = Boolean(tab.autoTitle) && /^Agent-\d+$/.test(title);
			return {
				sessionId: tabSessionId(tab),
				workdir: tabWorkdir(tab),
				...(title ? { title } : {}),
				...(isGeneratedAutoTitle ? { autoTitle: true } : {}),
				...(tab.titleLocked ? { titleLocked: true } : {}),
				...(tab.color ? { color: tab.color } : {}),
			};
		}),
	};
}

/** Strip matching surrounding single or double quotes from a CLI path argument. */
export function unquoteLayoutArgument(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length >= 2) {
		const first = trimmed[0];
		const last = trimmed[trimmed.length - 1];
		if ((first === '"' || first === "'") && last === first) {
			return trimmed.slice(1, -1).trim();
		}
	}
	return trimmed;
}

/** Validate a bare file name intended for `<workdir>/.pi/<name>.tabs.json`. */
export function validateLayoutFileName(
	rawName: string,
): { kind: "ok"; fileName: string } | { kind: "invalid"; error: string } {
	const trimmed = unquoteLayoutArgument(rawName);
	if (!trimmed) return { kind: "invalid", error: "File name cannot be empty." };
	if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
		return { kind: "invalid", error: "Enter a file name without path separators." };
	}
	if (trimmed === "." || trimmed === "..") {
		return { kind: "invalid", error: "Invalid file name." };
	}
	const lower = trimmed.toLowerCase();
	let fileName: string;
	if (lower.endsWith(TAB_LAYOUT_FILE_EXTENSION)) {
		fileName = trimmed;
	} else if (lower.endsWith(".json")) {
		fileName = `${trimmed.slice(0, -".json".length)}${TAB_LAYOUT_FILE_EXTENSION}`;
	} else {
		fileName = `${trimmed}${TAB_LAYOUT_FILE_EXTENSION}`;
	}
	if (fileName.length <= TAB_LAYOUT_FILE_EXTENSION.length) {
		return { kind: "invalid", error: "File name cannot be empty." };
	}
	return { kind: "ok", fileName };
}

function isExplicitPath(input: string): boolean {
	return input.includes("/") || input.includes("\\") || input.startsWith("~");
}

function isExistingDirectory(filePath: string): boolean {
	try {
		return statSync(filePath).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Resolve a save target: bare names go into `<workdir>/.pi/<name>.tabs.json`;
 * paths containing separators or starting with `~` resolve directly.
 */
export function resolveSaveLayoutPath(workdir: string, rawArg: string, homeDir?: string): LayoutPathResolution {
	const cleaned = unquoteLayoutArgument(rawArg);
	if (!cleaned) return { kind: "invalid", error: "File name cannot be empty." };
	if (isExplicitPath(cleaned)) {
		if (cleaned.endsWith("/") || cleaned.endsWith("\\")) {
			return { kind: "invalid", error: "Target path is a directory, not a file." };
		}
		const resolved = resolvePath(cleaned, workdir, { homeDir });
		if (isExistingDirectory(resolved)) {
			return { kind: "invalid", error: `Target path is a directory: ${resolved}` };
		}
		return { kind: "ok", path: resolved };
	}
	const validated = validateLayoutFileName(cleaned);
	if (validated.kind === "invalid") return validated;
	return { kind: "ok", path: join(defaultTabLayoutsDir(workdir), validated.fileName) };
}

/**
 * Resolve a load target: explicit paths resolve directly; bare names check
 * `<workdir>/.pi/<name>.tabs.json` (and `<workdir>/.pi/<name>`) first, then fall
 * back to `<workdir>/<name>` if that file exists.
 */
export function resolveLoadLayoutPath(workdir: string, rawArg: string, homeDir?: string): LayoutPathResolution {
	const cleaned = unquoteLayoutArgument(rawArg);
	if (!cleaned) return { kind: "invalid", error: "Layout path cannot be empty." };
	if (isExplicitPath(cleaned)) {
		return { kind: "ok", path: resolvePath(cleaned, workdir, { homeDir }) };
	}
	const validated = validateLayoutFileName(cleaned);
	if (validated.kind === "invalid") return validated;
	const defaultDir = defaultTabLayoutsDir(workdir);
	const tabsJsonInDefault = join(defaultDir, validated.fileName);
	if (existsSync(tabsJsonInDefault) && !isExistingDirectory(tabsJsonInDefault)) {
		return { kind: "ok", path: tabsJsonInDefault };
	}
	const exactInDefault = join(defaultDir, cleaned);
	if (existsSync(exactInDefault) && !isExistingDirectory(exactInDefault)) {
		return { kind: "ok", path: exactInDefault };
	}
	const inWorkdir = resolvePath(cleaned, workdir, { homeDir });
	if (existsSync(inWorkdir) && !isExistingDirectory(inWorkdir)) {
		return { kind: "ok", path: inWorkdir };
	}
	return { kind: "ok", path: tabsJsonInDefault };
}

/** Atomically write a tab layout snapshot to disk, creating parent directories if needed. */
export function writeTabLayoutFile(filePath: string, layout: SavedTabLayout): void {
	atomicWrite(filePath, `${JSON.stringify(layout, null, 2)}\n`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read and validate a tab layout file from disk. */
export function readTabLayoutFile(filePath: string): TabLayoutReadResult {
	if (!existsSync(filePath)) return { kind: "missing" };
	try {
		if (!statSync(filePath).isFile()) {
			return { kind: "invalid", error: `Not a file: ${filePath}` };
		}
	} catch (error) {
		return { kind: "invalid", error: `${filePath}: ${error instanceof Error ? error.message : String(error)}` };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(stripBom(readFileSync(filePath, "utf-8")));
	} catch (error) {
		return { kind: "invalid", error: `${filePath}: ${error instanceof Error ? error.message : String(error)}` };
	}

	if (!isPlainRecord(parsed)) {
		return { kind: "invalid", error: `Invalid tab layout file: ${filePath}` };
	}
	if (parsed.version !== TAB_LAYOUT_FILE_VERSION) {
		return { kind: "invalid", error: `Unsupported tab layout version in ${filePath}` };
	}
	if (typeof parsed.savedAt !== "string" || !parsed.savedAt.trim()) {
		return { kind: "invalid", error: `Missing savedAt in ${filePath}` };
	}
	if (typeof parsed.workdir !== "string" || !parsed.workdir.trim()) {
		return { kind: "invalid", error: `Missing workdir in ${filePath}` };
	}
	if (!Array.isArray(parsed.tabs) || parsed.tabs.length === 0) {
		return { kind: "invalid", error: `Tab layout has no tabs: ${filePath}` };
	}
	if (parsed.activeSessionId !== undefined && typeof parsed.activeSessionId !== "string") {
		return { kind: "invalid", error: `Invalid activeSessionId in ${filePath}` };
	}

	const seen = new Set<string>();
	const tabs: SavedTabLayoutEntry[] = [];
	for (const rawEntry of parsed.tabs) {
		if (!isPlainRecord(rawEntry)) {
			return { kind: "invalid", error: `Invalid tab entry in ${filePath}` };
		}
		if (typeof rawEntry.sessionId !== "string" || !rawEntry.sessionId.trim()) {
			return { kind: "invalid", error: `Tab entry missing sessionId in ${filePath}` };
		}
		if (typeof rawEntry.workdir !== "string" || !rawEntry.workdir.trim()) {
			return { kind: "invalid", error: `Tab entry missing workdir in ${filePath}` };
		}
		if (rawEntry.title !== undefined && typeof rawEntry.title !== "string") {
			return { kind: "invalid", error: `Tab entry has invalid title in ${filePath}` };
		}
		if (rawEntry.autoTitle !== undefined && typeof rawEntry.autoTitle !== "boolean") {
			return { kind: "invalid", error: `Tab entry has invalid autoTitle in ${filePath}` };
		}
		if (rawEntry.titleLocked !== undefined && typeof rawEntry.titleLocked !== "boolean") {
			return { kind: "invalid", error: `Tab entry has invalid titleLocked in ${filePath}` };
		}
		if (rawEntry.color !== undefined && !isTabColorName(rawEntry.color)) {
			return { kind: "invalid", error: `Tab entry has invalid color in ${filePath}` };
		}

		const sessionId = rawEntry.sessionId.trim();
		if (seen.has(sessionId)) continue;
		seen.add(sessionId);

		const title = rawEntry.title?.trim();
		tabs.push({
			sessionId,
			workdir: rawEntry.workdir.trim(),
			...(title ? { title } : {}),
			...(rawEntry.autoTitle ? { autoTitle: true } : {}),
			...(rawEntry.titleLocked ? { titleLocked: true } : {}),
			...(rawEntry.color ? { color: rawEntry.color } : {}),
		});
	}

	if (tabs.length === 0) {
		return { kind: "invalid", error: `Tab layout has no valid tabs: ${filePath}` };
	}

	const activeSessionId = parsed.activeSessionId?.trim();
	return {
		kind: "ok",
		layout: {
			version: TAB_LAYOUT_FILE_VERSION,
			savedAt: parsed.savedAt.trim(),
			workdir: parsed.workdir.trim(),
			...(activeSessionId ? { activeSessionId } : {}),
			tabs,
		},
	};
}

/**
 * Scan `dir` for valid saved tab layout files (`*.tabs.json`), ignoring
 * unrelated JSON files such as `.pi/settings.json` or `.pi/mcp.json`.
 * Sorted newest first.
 */
export function listSavedTabLayouts(dir: string): SavedTabLayoutSummary[] {
	if (!existsSync(dir)) return [];
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const results: Array<{ summary: SavedTabLayoutSummary; sortTime: number }> = [];
	for (const entry of entries) {
		if (!entry.isFile() || !isTabLayoutFileName(entry.name)) continue;
		const fullPath = join(dir, entry.name);
		const read = readTabLayoutFile(fullPath);
		if (read.kind !== "ok") continue;
		const parsedTime = Date.parse(read.layout.savedAt);
		let sortTime = Number.isNaN(parsedTime) ? 0 : parsedTime;
		if (sortTime === 0) {
			try {
				sortTime = statSync(fullPath).mtimeMs;
			} catch {
				sortTime = 0;
			}
		}
		results.push({
			summary: {
				name: entry.name,
				path: fullPath,
				tabCount: read.layout.tabs.length,
				savedAt: read.layout.savedAt,
			},
			sortTime,
		});
	}

	results.sort((a, b) => b.sortTime - a.sortTime || a.summary.name.localeCompare(b.summary.name));
	return results.map((item) => item.summary);
}
