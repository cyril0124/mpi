/**
 * Listing, filtering, path validation, and Tab-completion rules behind the
 * workdir picker. Kept apart from the component so the rules can be exercised
 * without a terminal.
 */
import { type Dirent, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { resolvePath } from "../../../../../utils/paths.ts";
import { formatCwdForFooter } from "../../footer.ts";
import { homeDir } from "../home-dir.ts";

/** What one directory read produced: names, or the reason it could not be read. */
export interface WorkdirListing {
	/** Subdirectory names, name-sorted; dot-directories only when they were asked for. */
	dirs: string[];
	/** Set when the directory could not be read; the picker then offers this one message. */
	error?: string;
}

/** One picker row. `kind` decides how the row renders and what choosing it does. */
export type WorkdirRow =
	| {
			kind: "current";
			/** Absolute path of the directory this row confirms. */
			value: string;
			/** Row label, e.g. `.  (Use current directory)`. */
			label: string;
			/** Home-collapsed path shown on the right. */
			detail: string;
	  }
	| {
			kind: "dir";
			/** Absolute path of this subdirectory. */
			value: string;
			/** Subdirectory name ending with `/`. */
			label: string;
			/** Query fragment used to highlight fuzzy matches in `label`. */
			matchQuery: string;
	  }
	| {
			kind: "custom";
			/** Resolved absolute path. */
			value: string;
			/** Raw typed path. */
			label: string;
			/** Whether `value` is an existing directory. */
			exists: boolean;
	  }
	| {
			kind: "error";
			/** Directory that could not be read. */
			value: string;
			label: string;
			error: string;
	  };

/** Live validation state shown next to the input bar for direct path queries. */
export type DirectPathStatus =
	| { kind: "none" }
	| { kind: "ok"; resolved: string }
	| { kind: "partial"; resolved: string; matchCount: number }
	| { kind: "missing"; resolved: string };

/** Derived state for one render frame of the workdir picker. */
export interface WorkdirViewModel {
	/** Directory shown in the top path bar. */
	headerDir: string;
	/** Rows rendered in the list window. */
	rows: WorkdirRow[];
	/** Count of subdirectory rows currently listed. */
	dirCount: number;
	/** Live validation status for a direct path query. */
	pathStatus: DirectPathStatus;
	/** True when the active query targets a direct path (`/` or `~`). */
	directPath: boolean;
}

interface ParsedDirectPath {
	resolved: string;
	parentDir: string | undefined;
	prefix: string;
	fragment: string;
}

/** True when `dir` exists on disk and is a directory. */
function isExistingDirectory(dir: string): boolean {
	try {
		return statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

/** Read one directory listing, hiding dot-directories unless `showHidden`. */
export function readWorkdirListing(browsingDir: string, showHidden: boolean): WorkdirListing {
	let entries: Dirent[];
	try {
		entries = readdirSync(browsingDir, { withFileTypes: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
		return { dirs: [], error: `unreadable: ${browsingDir} (${code})` };
	}
	const dirs = entries
		.filter((entry) => entry.isDirectory())
		.filter((entry) => showHidden || !entry.name.startsWith("."))
		.map((entry) => entry.name)
		.sort((a, b) => a.localeCompare(b));
	return { dirs };
}

/**
 * Resolve a workdir input: `~` expands to the home directory, an absolute path
 * stands on its own, and anything else resolves against `base`. Surrounding
 * whitespace is dropped.
 */
function resolveWorkdirInput(base: string, input: string): string {
	return resolvePath(input.trim(), base, { homeDir: homeDir() });
}

/**
 * A query holding a path separator, or starting with `~`, names a path directly
 * instead of filtering only the current browsing directory.
 */
function isDirectPathQuery(query: string): boolean {
	return query.includes("/") || query.startsWith("~");
}

function parseDirectPath(browsingDir: string, needle: string): ParsedDirectPath {
	const resolved = resolveWorkdirInput(browsingDir, needle);
	if (needle === "~" || needle.endsWith("/")) {
		return {
			resolved,
			parentDir: resolved,
			prefix: needle === "~" ? "~/" : needle,
			fragment: "",
		};
	}
	const lastSlash = needle.lastIndexOf("/");
	if (lastSlash >= 0) {
		const rawParent = needle.slice(0, lastSlash + 1);
		return {
			resolved,
			parentDir: resolveWorkdirInput(browsingDir, rawParent),
			prefix: rawParent,
			fragment: needle.slice(lastSlash + 1),
		};
	}
	return { resolved, parentDir: undefined, prefix: "", fragment: "" };
}

/** Build the header, rows, and live path status for one `(browsingDir, query, showHidden)` state. */
export function buildWorkdirView(
	browsingDir: string,
	query: string,
	showHidden: boolean,
	readListing: (dir: string, includeHidden: boolean) => WorkdirListing,
): WorkdirViewModel {
	const needle = query.trim();
	if (needle && isDirectPathQuery(needle)) {
		return buildDirectPathView(browsingDir, needle, showHidden, readListing);
	}

	// Typing a leading dot reveals dot-directories for this filter without toggling the setting.
	const includeHidden = showHidden || needle.startsWith(".");
	const listing = readListing(browsingDir, includeHidden);
	if (listing.error !== undefined) {
		return {
			headerDir: browsingDir,
			rows: [{ kind: "error", value: browsingDir, label: browsingDir, error: listing.error }],
			dirCount: 0,
			pathStatus: { kind: "none" },
			directPath: false,
		};
	}

	if (!needle) {
		const currentRow: WorkdirRow = {
			kind: "current",
			value: browsingDir,
			label: ".  (Use current directory)",
			detail: formatCwdForFooter(browsingDir, homeDir()),
		};
		const dirRows: WorkdirRow[] = listing.dirs.map((name) => ({
			kind: "dir",
			value: resolve(browsingDir, name),
			label: `${name}/`,
			matchQuery: "",
		}));
		return {
			headerDir: browsingDir,
			rows: [currentRow, ...dirRows],
			dirCount: dirRows.length,
			pathStatus: { kind: "none" },
			directPath: false,
		};
	}

	const matched = fuzzyFilter(listing.dirs, needle, (name) => name);
	const dirRows: WorkdirRow[] = matched.map((name) => ({
		kind: "dir",
		value: resolve(browsingDir, name),
		label: `${name}/`,
		matchQuery: needle,
	}));
	return {
		headerDir: browsingDir,
		rows: dirRows,
		dirCount: dirRows.length,
		pathStatus: { kind: "none" },
		directPath: false,
	};
}

function buildDirectPathView(
	browsingDir: string,
	needle: string,
	showHidden: boolean,
	readListing: (dir: string, includeHidden: boolean) => WorkdirListing,
): WorkdirViewModel {
	const parsed = parseDirectPath(browsingDir, needle);
	const exists = isExistingDirectory(parsed.resolved);
	const validParentDir =
		parsed.parentDir !== undefined && isExistingDirectory(parsed.parentDir) ? parsed.parentDir : undefined;
	const includeHidden = showHidden || parsed.fragment.startsWith(".");
	const parentListing = validParentDir !== undefined ? readListing(validParentDir, includeHidden) : { dirs: [] };
	const matchedNames = parsed.fragment
		? fuzzyFilter(parentListing.dirs, parsed.fragment, (name) => name)
		: parentListing.dirs;
	const dirRows: WorkdirRow[] =
		validParentDir === undefined
			? []
			: matchedNames.map((name) => ({
					kind: "dir",
					value: resolve(validParentDir, name),
					label: `${name}/`,
					matchQuery: parsed.fragment,
				}));

	const headerDir = validParentDir ?? browsingDir;

	if (exists) {
		const exactIndex = dirRows.findIndex((row) => row.value === parsed.resolved);
		const exact = exactIndex >= 0 ? dirRows[exactIndex] : undefined;
		if (exact) {
			// Put the exact match first so Enter applies the typed directory directly without a duplicate row.
			dirRows.splice(exactIndex, 1);
			return {
				headerDir,
				rows: [exact, ...dirRows],
				dirCount: dirRows.length + 1,
				pathStatus: { kind: "ok", resolved: parsed.resolved },
				directPath: true,
			};
		}
		const currentRow: WorkdirRow = {
			kind: "current",
			value: parsed.resolved,
			label: ".  (Use this directory)",
			detail: formatCwdForFooter(parsed.resolved, homeDir()),
		};
		return {
			headerDir,
			rows: [currentRow, ...dirRows],
			dirCount: dirRows.length,
			pathStatus: { kind: "ok", resolved: parsed.resolved },
			directPath: true,
		};
	}

	if (dirRows.length > 0) {
		return {
			headerDir,
			rows: dirRows,
			dirCount: dirRows.length,
			pathStatus: { kind: "partial", resolved: parsed.resolved, matchCount: dirRows.length },
			directPath: true,
		};
	}

	return {
		headerDir,
		rows: [{ kind: "custom", value: parsed.resolved, label: needle, exists: false }],
		dirCount: 0,
		pathStatus: { kind: "missing", resolved: parsed.resolved },
		directPath: true,
	};
}

/** Longest case-insensitive common prefix across non-empty names, preserving the first name's casing. */
function longestCommonPrefix(names: readonly string[]): string {
	const first = names[0];
	if (!first) return "";
	let length = first.length;
	for (let index = 1; index < names.length; index++) {
		const candidate = names[index]!;
		const limit = Math.min(length, candidate.length);
		let matched = 0;
		while (matched < limit && first.charAt(matched).toLowerCase() === candidate.charAt(matched).toLowerCase()) {
			matched++;
		}
		length = matched;
		if (length === 0) break;
	}
	return first.slice(0, length);
}

/**
 * Compute the next input string when Tab completes a direct-path query, or
 * undefined when nothing can be completed further.
 */
export function completeDirectPathQuery(
	browsingDir: string,
	query: string,
	rows: readonly WorkdirRow[],
	selectedIndex: number,
): string | undefined {
	const needle = query.trim();
	if (!needle || !isDirectPathQuery(needle)) return undefined;
	if (needle === "~") return "~/";

	const parsed = parseDirectPath(browsingDir, needle);
	if (parsed.parentDir === undefined) {
		return isExistingDirectory(parsed.resolved) ? `${needle}/` : undefined;
	}

	const dirNames = rows.filter((row) => row.kind === "dir").map((row) => row.label.slice(0, -1));
	if (parsed.fragment) {
		const lowerFragment = parsed.fragment.toLowerCase();
		const prefixMatches = dirNames.filter((name) => name.toLowerCase().startsWith(lowerFragment));
		const [onlyMatch] = prefixMatches;
		if (prefixMatches.length === 1 && onlyMatch !== undefined) {
			return `${parsed.prefix}${onlyMatch}/`;
		}
		if (prefixMatches.length > 1) {
			const shared = longestCommonPrefix(prefixMatches);
			if (shared.length > parsed.fragment.length) {
				return `${parsed.prefix}${shared}`;
			}
		}
	}

	const highlighted = rows[selectedIndex];
	if (highlighted?.kind === "dir") {
		return `${parsed.prefix}${highlighted.label}`;
	}
	if (isExistingDirectory(parsed.resolved) && !needle.endsWith("/")) {
		return `${needle}/`;
	}
	return undefined;
}

/** Index of the row whose label is `label`, or 0 when no row carries it. */
export function rowIndexOfLabel(rows: readonly WorkdirRow[], label: string): number {
	const index = rows.findIndex((row) => row.label === label);
	return index >= 0 ? index : 0;
}

/** The parent of a browsing directory, or undefined at the filesystem root. */
export function parentWorkdir(browsingDir: string): string | undefined {
	const parent = dirname(browsingDir);
	return parent === browsingDir ? undefined : parent;
}
