/**
 * Listing, filtering, path validation, and Tab-completion rules behind the
 * `/load-tabs` layout picker, kept separate from the component so the rules
 * stay testable without a terminal.
 */
import { type Dirent, readdirSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import {
	listSavedTabLayouts,
	readTabLayoutFile,
	type SavedTabLayoutSummary,
} from "../../../../../core/mixcode/multi-tab/tab-layout-file.ts";
import { resolvePath } from "../../../../../utils/paths.ts";
import { homeDir } from "../home-dir.ts";

/** Directory contents relevant to the layout picker: valid layout files and subdirs. */
export interface TabLayoutListing {
	layouts: SavedTabLayoutSummary[];
	dirs: string[];
	error?: string;
}

/** One picker row. `kind` decides how the row renders and what choosing it does. */
export type TabLayoutPickerRow =
	| {
			kind: "layout";
			/** Absolute path to the saved tab layout JSON file. */
			value: string;
			/** File name shown on the left. */
			label: string;
			/** Short summary shown on the right (tab count and saved date). */
			detail: string;
			/** Query fragment used to highlight fuzzy matches in `label`. */
			matchQuery: string;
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
			/** Validation outcome for a directly typed file path. */
			status: "ok" | "invalid" | "missing";
			/** Optional tab count/date when `status === "ok"`. */
			detail?: string;
	  }
	| {
			kind: "error";
			value: string;
			label: string;
			error: string;
	  };

/** Live validation state shown next to the input bar for direct path queries. */
export type LayoutDirectPathStatus =
	| { kind: "none" }
	| { kind: "ok"; resolved: string }
	| { kind: "partial"; resolved: string; matchCount: number }
	| { kind: "invalid"; resolved: string }
	| { kind: "missing"; resolved: string };

/** Derived state for one render frame of the layout picker. */
export interface TabLayoutPickerViewModel {
	headerDir: string;
	rows: TabLayoutPickerRow[];
	layoutCount: number;
	dirCount: number;
	pathStatus: LayoutDirectPathStatus;
	directPath: boolean;
}

interface ParsedDirectPath {
	resolved: string;
	parentDir: string | undefined;
	prefix: string;
	fragment: string;
}

function isExistingDirectory(dir: string): boolean {
	try {
		return statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

function isExistingFile(filePath: string): boolean {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

/** Compact summary string for a layout file row, e.g. `3 tabs · 2026-01-15`. */
export function formatLayoutDetail(tabCount: number, savedAt: string): string {
	const countText = `${tabCount} ${tabCount === 1 ? "tab" : "tabs"}`;
	const datePart = savedAt.slice(0, 10);
	return /^\d{4}-\d{2}-\d{2}$/.test(datePart) ? `${countText} · ${datePart}` : countText;
}

/** Read valid layout files and subdirectories in `browsingDir`. */
export function readTabLayoutListing(browsingDir: string, showHidden: boolean): TabLayoutListing {
	let entries: Dirent[];
	try {
		entries = readdirSync(browsingDir, { withFileTypes: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
		return { layouts: [], dirs: [], error: `unreadable: ${browsingDir} (${code})` };
	}
	const dirs = entries
		.filter((entry) => entry.isDirectory())
		.filter((entry) => showHidden || !entry.name.startsWith("."))
		.map((entry) => entry.name)
		.sort((a, b) => a.localeCompare(b));
	const layouts = listSavedTabLayouts(browsingDir);
	return { layouts, dirs };
}

function resolveLayoutInput(base: string, input: string): string {
	return resolvePath(input.trim(), base, { homeDir: homeDir() });
}

function isDirectPathQuery(query: string): boolean {
	return query.includes("/") || query.startsWith("~");
}

function parseDirectPath(browsingDir: string, needle: string): ParsedDirectPath {
	const resolved = resolveLayoutInput(browsingDir, needle);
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
			parentDir: resolveLayoutInput(browsingDir, rawParent),
			prefix: rawParent,
			fragment: needle.slice(lastSlash + 1),
		};
	}
	return { resolved, parentDir: undefined, prefix: "", fragment: "" };
}

function toLayoutRow(summary: SavedTabLayoutSummary, matchQuery: string): TabLayoutPickerRow {
	return {
		kind: "layout",
		value: summary.path,
		label: summary.name,
		detail: formatLayoutDetail(summary.tabCount, summary.savedAt),
		matchQuery,
	};
}

/** Build the header, rows, and live path status for one `(browsingDir, query, showHidden)` state. */
export function buildTabLayoutPickerView(
	browsingDir: string,
	query: string,
	showHidden: boolean,
	readListing: (dir: string, includeHidden: boolean) => TabLayoutListing = readTabLayoutListing,
): TabLayoutPickerViewModel {
	const needle = query.trim();
	if (needle && isDirectPathQuery(needle)) {
		return buildDirectPathView(browsingDir, needle, showHidden, readListing);
	}

	const includeHidden = showHidden || needle.startsWith(".");
	const listing = readListing(browsingDir, includeHidden);
	if (listing.error) {
		return {
			headerDir: browsingDir,
			rows: [{ kind: "error", value: browsingDir, label: browsingDir, error: listing.error }],
			layoutCount: 0,
			dirCount: 0,
			pathStatus: { kind: "none" },
			directPath: false,
		};
	}

	const matchedLayouts = needle ? fuzzyFilter(listing.layouts, needle, (item) => item.name) : listing.layouts;
	const matchedDirs = needle ? fuzzyFilter(listing.dirs, needle, (name) => name) : listing.dirs;

	const rows: TabLayoutPickerRow[] = [
		...matchedLayouts.map((summary) => toLayoutRow(summary, needle)),
		...matchedDirs.map(
			(name): TabLayoutPickerRow => ({
				kind: "dir",
				value: resolve(browsingDir, name),
				label: `${name}/`,
				matchQuery: needle,
			}),
		),
	];

	return {
		headerDir: browsingDir,
		rows,
		layoutCount: matchedLayouts.length,
		dirCount: matchedDirs.length,
		pathStatus: { kind: "none" },
		directPath: false,
	};
}

function buildDirectPathView(
	browsingDir: string,
	needle: string,
	showHidden: boolean,
	readListing: (dir: string, includeHidden: boolean) => TabLayoutListing,
): TabLayoutPickerViewModel {
	const parsed = parseDirectPath(browsingDir, needle);

	// Direct path pointing at an existing file: validate whether it is a tab layout JSON.
	if (isExistingFile(parsed.resolved)) {
		const read = readTabLayoutFile(parsed.resolved);
		const parentDir = dirname(parsed.resolved);
		if (read.kind === "ok") {
			return {
				headerDir: parentDir,
				rows: [
					{
						kind: "custom",
						value: parsed.resolved,
						label: basename(parsed.resolved),
						status: "ok",
						detail: formatLayoutDetail(read.layout.tabs.length, read.layout.savedAt),
					},
				],
				layoutCount: 1,
				dirCount: 0,
				pathStatus: { kind: "ok", resolved: parsed.resolved },
				directPath: true,
			};
		}
		return {
			headerDir: parentDir,
			rows: [{ kind: "custom", value: parsed.resolved, label: needle, status: "invalid" }],
			layoutCount: 0,
			dirCount: 0,
			pathStatus: { kind: "invalid", resolved: parsed.resolved },
			directPath: true,
		};
	}

	// Direct path pointing at an existing directory: list layouts & subdirs inside it.
	if (isExistingDirectory(parsed.resolved)) {
		const listing = readListing(parsed.resolved, showHidden);
		if (listing.error) {
			return {
				headerDir: parsed.resolved,
				rows: [{ kind: "error", value: parsed.resolved, label: parsed.resolved, error: listing.error }],
				layoutCount: 0,
				dirCount: 0,
				pathStatus: { kind: "invalid", resolved: parsed.resolved },
				directPath: true,
			};
		}
		const rows: TabLayoutPickerRow[] = [
			...listing.layouts.map((summary) => toLayoutRow(summary, "")),
			...listing.dirs.map(
				(name): TabLayoutPickerRow => ({
					kind: "dir",
					value: resolve(parsed.resolved, name),
					label: `${name}/`,
					matchQuery: "",
				}),
			),
		];
		return {
			headerDir: parsed.resolved,
			rows,
			layoutCount: listing.layouts.length,
			dirCount: listing.dirs.length,
			pathStatus: { kind: "partial", resolved: parsed.resolved, matchCount: rows.length },
			directPath: true,
		};
	}

	// Partial path inside an existing parent directory: match layout files and subdirs.
	const validParentDir =
		parsed.parentDir !== undefined && isExistingDirectory(parsed.parentDir) ? parsed.parentDir : undefined;
	const includeHidden = showHidden || parsed.fragment.startsWith(".");
	const parentListing =
		validParentDir !== undefined ? readListing(validParentDir, includeHidden) : { layouts: [], dirs: [] };
	const matchedLayouts = parsed.fragment
		? fuzzyFilter(parentListing.layouts, parsed.fragment, (item) => item.name)
		: parentListing.layouts;
	const matchedDirs = parsed.fragment
		? fuzzyFilter(parentListing.dirs, parsed.fragment, (name) => name)
		: parentListing.dirs;
	const rows: TabLayoutPickerRow[] =
		validParentDir === undefined
			? []
			: [
					...matchedLayouts.map((summary) => toLayoutRow(summary, parsed.fragment)),
					...matchedDirs.map(
						(name): TabLayoutPickerRow => ({
							kind: "dir",
							value: resolve(validParentDir, name),
							label: `${name}/`,
							matchQuery: parsed.fragment,
						}),
					),
				];

	const headerDir = validParentDir ?? browsingDir;
	if (rows.length > 0) {
		return {
			headerDir,
			rows,
			layoutCount: matchedLayouts.length,
			dirCount: matchedDirs.length,
			pathStatus: { kind: "partial", resolved: parsed.resolved, matchCount: rows.length },
			directPath: true,
		};
	}

	return {
		headerDir,
		rows: [{ kind: "custom", value: parsed.resolved, label: needle, status: "missing" }],
		layoutCount: 0,
		dirCount: 0,
		pathStatus: { kind: "missing", resolved: parsed.resolved },
		directPath: true,
	};
}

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
export function completeDirectLayoutPathQuery(
	browsingDir: string,
	query: string,
	rows: readonly TabLayoutPickerRow[],
	selectedIndex: number,
): string | undefined {
	const needle = query.trim();
	if (!needle || !isDirectPathQuery(needle)) return undefined;
	if (needle === "~") return "~/";

	const parsed = parseDirectPath(browsingDir, needle);
	if (parsed.parentDir === undefined) {
		return isExistingDirectory(parsed.resolved) ? `${needle}/` : undefined;
	}

	if (isExistingDirectory(parsed.resolved) && !needle.endsWith("/")) {
		return `${needle}/`;
	}

	const candidates = rows.flatMap((row) => (row.kind === "layout" || row.kind === "dir" ? [row.label] : []));
	if (parsed.fragment) {
		const lowerFragment = parsed.fragment.toLowerCase();
		const prefixMatches = candidates.filter((label) => label.toLowerCase().startsWith(lowerFragment));
		const [onlyMatch] = prefixMatches;
		if (prefixMatches.length === 1 && onlyMatch !== undefined) {
			return `${parsed.prefix}${onlyMatch}`;
		}
		if (prefixMatches.length > 1) {
			const shared = longestCommonPrefix(prefixMatches);
			if (shared.length > parsed.fragment.length) {
				return `${parsed.prefix}${shared}`;
			}
		}
	}

	const highlighted = rows[selectedIndex];
	if (highlighted?.kind === "dir" || highlighted?.kind === "layout") {
		return `${parsed.prefix}${highlighted.label}`;
	}
	return undefined;
}

/** Index of the row whose label is `label`, or 0 when no row carries it. */
export function layoutRowIndexOfLabel(rows: readonly TabLayoutPickerRow[], label: string): number {
	const index = rows.findIndex((row) => row.label === label);
	return index >= 0 ? index : 0;
}

/** The parent of a browsing directory, or undefined at the filesystem root. */
export function parentLayoutDir(browsingDir: string): string | undefined {
	const parent = dirname(browsingDir);
	return parent === browsingDir ? undefined : parent;
}
