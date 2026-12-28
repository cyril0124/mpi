/**
 * Native TSP `picker` and `prefs` overlays built from MixCode and core data sources.
 *
 * Per Tern's TSP spec, `picker` and `prefs` do not capture keys themselves;
 * every overlay implements `handleKey(data)` so Esc, arrows, Enter, Backspace,
 * shortcuts, page/scope switching, and live search typing work identically to
 * native Tern pickers and preferences sheets.
 */

import { basename } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	decodePrintableKey,
	fuzzyFilter,
	getKeybindings,
	isKeyRelease,
	Key,
	matchesKey,
	type SettingItem,
	type TspEvent,
	type TspNode,
	type TspRenderContext,
} from "@earendil-works/pi-tui";
import { HOME_TAB_ID } from "../../../../core/mixcode/home/home-state.ts";
import { isWorkingStatus } from "../../../../core/mixcode/multi-tab/types.ts";
import type { SessionInfo, SessionListProgress, SessionTreeNode } from "../../../../core/session-manager.ts";
import { shortenHomePath } from "../../../../utils/paths.ts";
import { formatCwdForFooter } from "../../components/footer.ts";
import type { CommandPaletteEntry } from "../../components/mixcode/command-palette/command-palette.ts";
import { homeDir } from "../../components/mixcode/home-dir.ts";
import type { MixcodePromptEditor } from "../../components/mixcode/input-dock/prompt-editor.ts";
import { formatActivityAge, type TabJumpEntry } from "../../components/mixcode/multi-tab/tab-jump.ts";
import {
	buildTabLayoutPickerView,
	completeDirectLayoutPathQuery,
	layoutRowIndexOfLabel,
	parentLayoutDir,
	readTabLayoutListing,
	type TabLayoutListing,
	type TabLayoutPickerRow,
	type TabLayoutPickerViewModel,
} from "../../components/mixcode/multi-tab/tab-layout-picker-model.ts";
import {
	buildWorkdirView,
	completeDirectPathQuery,
	parentWorkdir,
	readWorkdirListing,
	rowIndexOfLabel,
	type WorkdirListing,
	type WorkdirRow,
	type WorkdirViewModel,
} from "../../components/mixcode/workdir-picker/workdir-picker-model.ts";
import { getModelSearchPenalty, getModelSearchText } from "../../model-search.ts";
import type { TspFooterStatusSnapshot } from "./dock-projector.ts";
import { estimateTspViewportPx, TSP_MOBILE_MAX_PX } from "./overlay-projector.ts";
import { buildModelRowMark, buildProviderScopeMark, type TspProviderMark } from "./provider-icons.ts";
import { resolveSlashCommandIcon, resolveThinkingLevelIcon, resolveTreeEntryIcon } from "./ui-icons.ts";

export type TspNativeOverlayKind =
	| "command-palette"
	| "tab-jump"
	| "model-picker"
	| "thinking-picker"
	| "session-picker"
	| "tree-picker"
	| "settings-prefs"
	| "workdir-picker"
	| "tab-layout-picker"
	| "scoped-models-picker"
	| "fork-picker"
	| "draft-editor"
	| "status-sheet";

export const TSP_DRAFT_SHEET_ID = "mpi.draft.sheet";
export const TSP_DRAFT_EDITOR_ID = "mpi.draft.editor";
export const TSP_STATUS_SHEET_ID = "mpi.status.sheet";

export interface ActiveTspNativeOverlay {
	readonly kind: TspNativeOverlayKind;
	readonly nodeId: string;
	readonly focusId?: string;
	buildNode(context?: TspRenderContext): TspNode;
	handleEvent(event: TspEvent): boolean;
	handleKey(data: string): boolean;
	close(): void;
	/** Release background resources (e.g. AbortControllers) without triggering `onClose`. */
	dispose?(): void;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const PICKER_PAGE_STEP = 10;

function isControlCharCode(code: number): boolean {
	return code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
}

function sanitizePastedText(raw: string): string | undefined {
	const normalized = raw.replace(/\r\n|[\r\n\t]/g, " ");
	let out = "";
	for (let i = 0; i < normalized.length; i++) {
		const code = normalized.charCodeAt(i);
		if (isControlCharCode(code)) continue;
		out += normalized[i]!;
	}
	return out.length > 0 ? out : undefined;
}

/** Extract a printable character/string from raw terminal input (VT, Kitty CSI-u, or bracketed paste). */
function extractPrintableInput(data: string): string | undefined {
	if (data.includes(BRACKETED_PASTE_START) || data.includes(BRACKETED_PASTE_END)) {
		const inner = data.replaceAll(BRACKETED_PASTE_START, "").replaceAll(BRACKETED_PASTE_END, "");
		return sanitizePastedText(inner);
	}
	const kitty = decodePrintableKey(data);
	if (kitty !== undefined) {
		if (kitty.length === 0) return undefined;
		for (let i = 0; i < kitty.length; i++) {
			if (isControlCharCode(kitty.charCodeAt(i))) return undefined;
		}
		return kitty;
	}
	if (data.length === 0) return undefined;
	if (data.includes("\x1b")) return undefined;
	for (let i = 0; i < data.length; i++) {
		if (isControlCharCode(data.charCodeAt(i))) return undefined;
	}
	return data;
}

/** Decode a single-character hotkey from either plain VT or Kitty CSI-u input. */
function singleCharKey(data: string): string {
	return decodePrintableKey(data) ?? data;
}

/** Remove the last grapheme cluster from `text`. */
function dropLastChar(text: string): string {
	const segments = Array.from(GRAPHEME_SEGMENTER.segment(text), (s) => s.segment);
	segments.pop();
	return segments.join("");
}

/** Remove the previous word (and any trailing whitespace) from `text`. */
function dropLastWord(text: string): string {
	const trimmedEnd = text.replace(/\s+$/, "");
	if (trimmedEnd.length === 0) return "";
	return trimmedEnd.replace(/\S+$/, "");
}

interface PickerKeyBindingHost {
	getIds(): readonly string[];
	getSelectedId(): string;
	setSelectedId(id: string): void;
	getQuery?(): string;
	setQuery?(next: string): void;
	onActivate(id: string): void;
	onClose(): void;
	onExtraKey?: (data: string, selectedId: string) => boolean;
}

function handlePickerKey(data: string, host: PickerKeyBindingHost): boolean {
	if (isKeyRelease(data)) return true;

	if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
		host.onClose();
		return true;
	}

	const ids = host.getIds();
	const currentId = host.getSelectedId();

	if (host.onExtraKey?.(data, currentId)) {
		return true;
	}

	if (matchesKey(data, Key.up) || matchesKey(data, Key.ctrl("p")) || matchesKey(data, Key.ctrl("k"))) {
		if (ids.length > 0) {
			const idx = ids.indexOf(currentId);
			const nextIdx = idx <= 0 ? ids.length - 1 : idx - 1;
			host.setSelectedId(ids[nextIdx]!);
		}
		return true;
	}

	if (matchesKey(data, Key.down) || matchesKey(data, Key.ctrl("n")) || matchesKey(data, Key.ctrl("j"))) {
		if (ids.length > 0) {
			const idx = ids.indexOf(currentId);
			const nextIdx = idx < 0 || idx >= ids.length - 1 ? 0 : idx + 1;
			host.setSelectedId(ids[nextIdx]!);
		}
		return true;
	}

	if (matchesKey(data, Key.pageUp)) {
		if (ids.length > 0) {
			const idx = ids.indexOf(currentId);
			const base = idx < 0 ? 0 : idx;
			host.setSelectedId(ids[Math.max(0, base - PICKER_PAGE_STEP)]!);
		}
		return true;
	}

	if (matchesKey(data, Key.pageDown)) {
		if (ids.length > 0) {
			const idx = ids.indexOf(currentId);
			const base = idx < 0 ? 0 : idx;
			host.setSelectedId(ids[Math.min(ids.length - 1, base + PICKER_PAGE_STEP)]!);
		}
		return true;
	}

	if (matchesKey(data, Key.enter)) {
		if (ids.length > 0) {
			const target = ids.includes(currentId) ? currentId : ids[0]!;
			host.onActivate(target);
		}
		return true;
	}

	if (host.getQuery && host.setQuery) {
		if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\x08") {
			const q = host.getQuery();
			if (q.length > 0) host.setQuery(dropLastChar(q));
			return true;
		}

		if (matchesKey(data, Key.ctrl("w"))) {
			const q = host.getQuery();
			if (q.length > 0) host.setQuery(dropLastWord(q));
			return true;
		}

		if (matchesKey(data, Key.ctrl("u"))) {
			host.setQuery("");
			return true;
		}

		const printable = extractPrintableInput(data);
		if (printable) {
			host.setQuery(host.getQuery() + printable);
			return true;
		}
	} else {
		// Query-less pickers also support vim `j`/`k`/`q` (VT or Kitty CSI-u).
		const ch = singleCharKey(data);
		if (ch === "j") {
			if (ids.length > 0) {
				const idx = ids.indexOf(currentId);
				host.setSelectedId(ids[idx < 0 || idx >= ids.length - 1 ? 0 : idx + 1]!);
			}
			return true;
		}
		if (ch === "k") {
			if (ids.length > 0) {
				const idx = ids.indexOf(currentId);
				host.setSelectedId(ids[idx <= 0 ? ids.length - 1 : idx - 1]!);
			}
			return true;
		}
		if (ch === "q") {
			host.onClose();
			return true;
		}
	}

	// Consume unrecognized keys while modal picker is open so nothing leaks to the editor.
	return true;
}

const STANDARD_PICKER_ACTIONS = [
	{ id: "close", label: "Close", keys: ["esc"] },
	{ id: "select", label: "Select", keys: ["enter"], primary: true },
] as const;

export interface CommandPalettePickerOptions {
	readonly entries: readonly CommandPaletteEntry[];
	readonly onRun: (name: string) => void;
	readonly onClose: () => void;
}

export function createTspCommandPalettePicker(options: CommandPalettePickerOptions): ActiveTspNativeOverlay {
	let query = "";
	let selectedId = options.entries[0] ? `cmd.${options.entries[0].name}` : "";
	let cacheKey: string | undefined;
	let cachedView:
		| {
				readonly rows: readonly CommandPaletteEntry[];
				readonly ids: readonly string[];
				readonly items: readonly Record<string, unknown>[];
		  }
		| undefined;

	const getView = () => {
		if (cachedView && cacheKey === query) return cachedView;
		const rows = query
			? fuzzyFilter([...options.entries], query, (e) => `${e.name} ${e.description ?? ""}`)
			: options.entries;
		const ids = rows.map((e) => `cmd.${e.name}`);
		const items = rows.map((entry) => ({
			id: `cmd.${entry.name}`,
			label: `/${entry.name}`,
			icon: resolveSlashCommandIcon(entry.name),
			...(entry.description ? { detail: entry.description } : {}),
		}));
		cacheKey = query;
		cachedView = { rows, ids, items };
		return cachedView;
	};
	const ensureSelection = (ids: readonly string[]) => {
		if (!ids.includes(selectedId)) {
			selectedId = ids[0] ?? "";
		}
	};
	const activate = (id: string) => {
		const name = id.replace(/^cmd\./, "");
		options.onClose();
		options.onRun(name);
	};

	let mobileViewport = false;
	return {
		kind: "command-palette",
		nodeId: "mpi.picker.commands",
		buildNode(context) {
			if (context) mobileViewport = estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
			const view = getView();
			ensureSelection(view.ids);
			return {
				id: "mpi.picker.commands",
				k: "picker",
				p: {
					size: "md",
					density: "snug",
					icon: "terminal",
					title: "Commands",
					subtitle: `${view.rows.length} available`,
					placeholder: "Type a command...",
					query,
					cursor: query.length,
					selected: selectedId || undefined,
					empty: "No matching commands",
					actions: STANDARD_PICKER_ACTIONS,
					items: view.items,
				},
			};
		},
		handleEvent(event) {
			if (event.id !== "mpi.picker.commands") return false;
			if (event.ev === "change" && typeof event.value === "string") {
				query = event.value;
				ensureSelection(getView().ids);
				return true;
			}
			if (event.ev === "select" && typeof event.item === "string") {
				if (mobileViewport || event.item === selectedId) {
					activate(event.item);
				} else {
					selectedId = event.item;
				}
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				activate(event.item);
				return true;
			}
			if (event.ev === "action") {
				if (event.act === "select") {
					ensureSelection(getView().ids);
					if (selectedId) activate(selectedId);
					return true;
				}
				if (event.act === "clear") {
					query = "";
					ensureSelection(getView().ids);
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					options.onClose();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			const view = getView();
			ensureSelection(view.ids);
			return handlePickerKey(data, {
				getIds: () => view.ids,
				getSelectedId: () => selectedId,
				setSelectedId: (id) => {
					selectedId = id;
				},
				getQuery: () => query,
				setQuery: (next) => {
					query = next;
					ensureSelection(getView().ids);
				},
				onActivate: activate,
				onClose: options.onClose,
			});
		},
		close: options.onClose,
	};
}

export interface TabJumpPickerOptions {
	readonly entries: readonly TabJumpEntry[];
	readonly activeId: string;
	readonly initialSelectedId?: string;
	readonly onActivate: (tabId: string) => void;
	readonly onClose: () => void;
}

function describeTabJumpStatus(entry: TabJumpEntry): {
	readonly badgeText?: string;
	readonly icon?: string;
	readonly tone: "accent" | "error" | "warning" | "pending" | "success" | "muted" | "neutral";
} {
	if (entry.id === HOME_TAB_ID) {
		return { icon: "pi-mark", tone: "accent" };
	}
	if (entry.status === "loading") {
		return { icon: "clock", badgeText: "loading", tone: "muted" };
	}
	if (entry.status === "error") {
		return { icon: "x-circle", badgeText: "error", tone: "error" };
	}
	if (entry.waiting === true) {
		return { icon: "bell", badgeText: "waiting", tone: "warning" };
	}
	if (isWorkingStatus(entry.status)) {
		return { icon: "activity", badgeText: entry.status, tone: "pending" };
	}
	if (entry.unread || entry.status === "done") {
		return { icon: "check", badgeText: "done", tone: "success" };
	}
	return { icon: "message", badgeText: "idle", tone: "neutral" };
}

const TAB_JUMP_COLUMNS = [
	{ id: "age", head: "Active", format: "time", priority: 2 },
	{ id: "tabId", head: "ID", format: "dim", priority: 1 },
] as const;

function formatTabJumpId(entry: TabJumpEntry): string {
	if (entry.id === HOME_TAB_ID) return "";
	return entry.id.length <= 8 ? entry.id : entry.id.slice(0, 8);
}

type TabJumpOrderEntry = string | { readonly group: string; readonly label: string; readonly count: number };

export function createTspTabJumpPicker(options: TabJumpPickerOptions): ActiveTspNativeOverlay {
	let query = "";
	let nonIdleOnly = false;
	let selectedId = options.initialSelectedId ?? options.activeId;
	const currentIds = [options.activeId] as const;
	let cachedQuery: string | undefined;
	let cachedNonIdle: boolean | undefined;
	let cachedView:
		| {
				readonly rows: readonly TabJumpEntry[];
				readonly ids: readonly string[];
				readonly items: readonly Record<string, unknown>[];
				readonly order?: readonly TabJumpOrderEntry[];
				readonly hiddenCount: number;
				readonly actions: readonly Record<string, unknown>[];
		  }
		| undefined;

	const getView = () => {
		if (cachedView && cachedQuery === query && cachedNonIdle === nonIdleOnly) return cachedView;
		const base = nonIdleOnly
			? options.entries.filter(
					(e) =>
						e.unread ||
						e.waiting === true ||
						e.status === "error" ||
						e.status === "done" ||
						isWorkingStatus(e.status),
				)
			: options.entries;
		let rows: TabJumpEntry[];
		let order: TabJumpOrderEntry[];
		let hiddenCount: number;
		if (query) {
			rows = fuzzyFilter([...base], query, (e) => {
				const desc = describeTabJumpStatus(e);
				return `${e.title} ${desc.badgeText ?? "home"}${e.color ? ` ${e.color}` : ""}${e.hidden === true ? " hidden" : ""}`;
			});
			hiddenCount = rows.filter((row) => row.hidden === true).length;
			// Emit flat id list rather than omitting `order` (null patch leaves Tern's previous group order active).
			order = rows.map((r) => r.id);
		} else {
			const inlineRows: TabJumpEntry[] = [];
			const hiddenRows: TabJumpEntry[] = [];
			for (const entry of base) {
				if (entry.hidden === true) hiddenRows.push(entry);
				else inlineRows.push(entry);
			}
			hiddenRows.sort((left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0));
			rows = [...inlineRows, ...hiddenRows];
			hiddenCount = hiddenRows.length;
			order =
				hiddenRows.length > 0
					? [
							...(inlineRows.length > 0
								? [
										{ group: "inline", label: "Tab bar", count: inlineRows.length },
										...inlineRows.map((r) => r.id),
									]
								: []),
							{ group: "hidden", label: "Hidden", count: hiddenRows.length },
							...hiddenRows.map((r) => r.id),
						]
					: rows.map((r) => r.id);
		}
		const ids = rows.map((r) => r.id);
		const items = rows.map((entry) => {
			const desc = describeTabJumpStatus(entry);
			const badges: { readonly text: string; readonly tone?: string; readonly title?: string }[] = [];
			if (desc.badgeText) badges.push({ text: desc.badgeText, tone: desc.tone });
			if (entry.color) badges.push({ text: entry.color, title: `Tab color: ${entry.color}` });
			if (entry.hidden === true) badges.push({ text: "hidden", tone: "muted" });
			const age = entry.id === HOME_TAB_ID ? "-" : formatActivityAge(entry.lastActivityAt);
			const tabId = formatTabJumpId(entry);
			const rowTone = entry.hidden === true && desc.tone === "neutral" ? "muted" : desc.tone;
			return {
				id: entry.id,
				label: entry.title,
				...(desc.icon ? { icon: desc.icon } : {}),
				...(badges.length > 0 ? { badges } : {}),
				facts: {
					age,
					...(tabId ? { tabId } : {}),
				},
				tone: rowTone,
			};
		});
		const actions = [
			{ id: "close", label: "Close", keys: ["esc"] },
			{
				id: "toggle-non-idle",
				label: "Active only",
				keys: ["ctrl+f"],
				on: nonIdleOnly,
				end: true,
			},
			{ id: "select", label: "Switch", keys: ["enter"], primary: true },
		];
		cachedQuery = query;
		cachedNonIdle = nonIdleOnly;
		cachedView = { rows, ids, items, order, hiddenCount, actions };
		return cachedView;
	};
	const ensureSelection = (ids: readonly string[]) => {
		if (!ids.includes(selectedId)) {
			selectedId = ids[0] ?? "";
		}
	};
	const reselectForQuery = (ids: readonly string[]) => {
		if (query.length > 0) {
			selectedId = ids[0] ?? "";
			return;
		}
		ensureSelection(ids);
	};
	const activate = (id: string) => {
		options.onClose();
		options.onActivate(id);
	};

	const activeTabCount = options.entries.filter(
		(e) => e.unread || e.waiting === true || e.status === "error" || e.status === "done" || isWorkingStatus(e.status),
	).length;
	const tabScopes = [
		{ id: "all", label: "All", count: options.entries.length },
		{ id: "active", label: "Active", count: activeTabCount },
	];
	let mobileViewport = false;
	return {
		kind: "tab-jump",
		nodeId: "mpi.picker.tabs",
		buildNode(context) {
			if (context) mobileViewport = estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
			const view = getView();
			ensureSelection(view.ids);
			const hiddenSuffix = view.hiddenCount > 0 ? ` · ${view.hiddenCount} hidden` : "";
			const subtitle = nonIdleOnly
				? `Active only · ${view.rows.length} of ${options.entries.length}${hiddenSuffix}`
				: query.length > 0
					? `${view.rows.length}/${options.entries.length} tabs${hiddenSuffix}`
					: `${options.entries.length} tabs${hiddenSuffix}`;
			return {
				id: "mpi.picker.tabs",
				k: "picker",
				p: {
					size: "md",
					density: "snug",
					icon: "layers",
					title: "Switch Tab",
					subtitle,
					placeholder: "Filter tabs...",
					query,
					cursor: query.length,
					selected: selectedId || undefined,
					current: currentIds,
					scopes: tabScopes,
					scope: nonIdleOnly ? "active" : "all",
					columns: TAB_JUMP_COLUMNS,
					...(view.order ? { order: view.order } : {}),
					empty: nonIdleOnly ? "No active (non-idle) tabs" : "No matching tabs",
					actions: view.actions,
					items: view.items,
				},
			};
		},
		handleEvent(event) {
			if (event.id !== "mpi.picker.tabs") return false;
			if (event.ev === "change" && typeof event.value === "string") {
				query = event.value;
				reselectForQuery(getView().ids);
				return true;
			}
			if (event.ev === "select" && typeof event.item === "string") {
				if (mobileViewport || event.item === selectedId) {
					activate(event.item);
				} else {
					selectedId = event.item;
				}
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				activate(event.item);
				return true;
			}
			if (event.ev === "action") {
				if (event.act === "scope" && (event.value === "all" || event.value === "active")) {
					nonIdleOnly = event.value === "active";
					reselectForQuery(getView().ids);
					return true;
				}
				if (event.act === "toggle-non-idle") {
					nonIdleOnly = !nonIdleOnly;
					reselectForQuery(getView().ids);
					return true;
				}
				if (event.act === "select") {
					ensureSelection(getView().ids);
					if (selectedId) activate(selectedId);
					return true;
				}
				if (event.act === "clear") {
					query = "";
					ensureSelection(getView().ids);
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					options.onClose();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			const view = getView();
			ensureSelection(view.ids);
			return handlePickerKey(data, {
				getIds: () => view.ids,
				getSelectedId: () => selectedId,
				setSelectedId: (id) => {
					selectedId = id;
				},
				getQuery: () => query,
				setQuery: (next) => {
					query = next;
					reselectForQuery(getView().ids);
				},
				onActivate: activate,
				onClose: options.onClose,
				onExtraKey: (keyData, current) => {
					if (matchesKey(keyData, Key.ctrl("f"))) {
						nonIdleOnly = !nonIdleOnly;
						reselectForQuery(getView().ids);
						return true;
					}
					if (matchesKey(keyData, Key.tab)) {
						if (view.ids.length > 0) {
							const idx = view.ids.indexOf(current);
							selectedId = view.ids[idx < 0 || idx >= view.ids.length - 1 ? 0 : idx + 1]!;
						}
						return true;
					}
					if (matchesKey(keyData, Key.shift("tab"))) {
						if (view.ids.length > 0) {
							const idx = view.ids.indexOf(current);
							selectedId = view.ids[idx <= 0 ? view.ids.length - 1 : idx - 1]!;
						}
						return true;
					}
					return false;
				},
			});
		},
		close: options.onClose,
	};
}

export interface ModelPickerOptions {
	readonly models: readonly Model<Api>[];
	readonly currentModel?: Model<Api>;
	readonly defaultModel?: { readonly provider: string; readonly id: string };
	readonly scopedModels?: readonly Model<Api>[];
	readonly refreshModels?: () => Promise<readonly Model<Api>[]>;
	readonly onUpdated?: () => void;
	readonly requestRender?: () => void;
	readonly initialQuery?: string;
	readonly onSelect: (model: Model<Api>, persist: boolean) => void;
	readonly onClose: () => void;
}

function sortPickerModels(
	models: readonly Model<Api>[],
	currentModel?: Model<Api>,
	defaultModel?: { readonly provider: string; readonly id: string },
): Model<Api>[] {
	const isCurrent = (m: Model<Api>) =>
		currentModel !== undefined && m.provider === currentModel.provider && m.id === currentModel.id;
	const isDefault = (m: Model<Api>) =>
		defaultModel !== undefined && m.provider === defaultModel.provider && m.id === defaultModel.id;
	return [...models].sort((a, b) => {
		const aCur = isCurrent(a);
		const bCur = isCurrent(b);
		if (aCur !== bCur) return aCur ? -1 : 1;
		const aDef = isDefault(a);
		const bDef = isDefault(b);
		if (aDef !== bDef) return aDef ? -1 : 1;
		return a.provider.localeCompare(b.provider);
	});
}

export function createTspModelPicker(options: ModelPickerOptions): ActiveTspNativeOverlay {
	const modelKey = (m: Model<Api>) => `${m.provider}/${m.id}`;
	const currentKey = options.currentModel ? modelKey(options.currentModel) : undefined;
	let allModels: Model<Api>[] = sortPickerModels(options.models, options.currentModel, options.defaultModel);
	let scopedModels: Model<Api>[] =
		options.scopedModels && options.scopedModels.length > 0
			? sortPickerModels(options.scopedModels, options.currentModel, options.defaultModel)
			: [];
	let query = options.initialQuery ?? "";
	let activeScope: string = scopedModels.length > 0 ? "scoped" : "all";
	let closed = false;
	let refreshing = false;

	const dispose = () => {
		closed = true;
	};

	const closePicker = () => {
		if (closed) return;
		dispose();
		options.onClose();
	};

	const MAX_MODEL_PICKER_ITEMS = 120;
	const MODEL_PICKER_COLUMNS = [
		{ id: "ctx", head: "Context", format: "dim", priority: 2 },
		{ id: "out", head: "Max Out", format: "dim", priority: 1 },
	] as const;
	const MODEL_PICKER_ACTIONS = [
		{ id: "close", label: "Close", keys: ["esc"] },
		{ id: "set-default", label: "Set default", keys: ["ctrl+s"], end: true },
		{ id: "select", label: "Use model", keys: ["enter"], primary: true },
	] as const;
	const currentKeys = currentKey ? ([currentKey] as const) : undefined;

	let cachedScopeSource:
		| {
				readonly allModels: readonly Model<Api>[];
				readonly scopedModels: readonly Model<Api>[];
				readonly scopes:
					| readonly {
							readonly id: string;
							readonly label: string;
							readonly group?: string;
							readonly icon?: string;
							readonly mark?: TspProviderMark;
							readonly count: number;
					  }[]
					| undefined;
				readonly providerScopeIds: readonly string[];
		  }
		| undefined;

	const getScopeInfo = () => {
		if (
			cachedScopeSource &&
			cachedScopeSource.allModels === allModels &&
			cachedScopeSource.scopedModels === scopedModels
		) {
			return cachedScopeSource;
		}
		const byProvider = new Map<string, Model<Api>[]>();
		for (const m of allModels) {
			let list = byProvider.get(m.provider);
			if (!list) {
				list = [];
				byProvider.set(m.provider, list);
			}
			list.push(m);
		}
		const providerNames = [...byProvider.keys()].sort((a, b) => a.localeCompare(b));
		const providerScopes =
			providerNames.length > 1
				? providerNames.map((p) => {
						const providerModels = byProvider.get(p) ?? [];
						return {
							id: p,
							label: p,
							group: "Providers",
							mark: buildProviderScopeMark(p, providerModels),
							count: providerModels.length,
						};
					})
				: [];
		const hasScoped = scopedModels.length > 0;
		const scopes = hasScoped
			? [
					{ id: "scoped", label: "Scoped", icon: "pin", count: scopedModels.length },
					{ id: "all", label: "All", icon: "list", count: allModels.length },
					...providerScopes,
				]
			: providerNames.length > 1
				? [{ id: "all", label: "All", icon: "list", count: allModels.length }, ...providerScopes]
				: undefined;
		const providerScopeIds = providerNames.length > 1 ? ["all", ...providerNames] : [];
		cachedScopeSource = { allModels, scopedModels, scopes, providerScopeIds };
		return cachedScopeSource;
	};

	let cachedView:
		| {
				readonly allModels: readonly Model<Api>[];
				readonly scopedModels: readonly Model<Api>[];
				readonly scope: string;
				readonly query: string;
				readonly rows: readonly Model<Api>[];
				readonly rowByKey: ReadonlyMap<string, Model<Api>>;
				readonly ids: readonly string[];
				readonly items: readonly Record<string, unknown>[];
				readonly totalMatched: number;
				readonly truncated: boolean;
		  }
		| undefined;

	const getView = () => {
		if (
			cachedView &&
			cachedView.allModels === allModels &&
			cachedView.scopedModels === scopedModels &&
			cachedView.scope === activeScope &&
			cachedView.query === query
		) {
			return cachedView;
		}
		const base =
			activeScope === "scoped" && scopedModels.length > 0
				? scopedModels
				: activeScope !== "all"
					? allModels.filter((m) => m.provider === activeScope)
					: allModels;
		const matched = query ? fuzzyFilter([...base], query, (m) => `${m.provider}/${m.id} ${m.name ?? ""}`) : base;
		const truncated = matched.length > MAX_MODEL_PICKER_ITEMS;
		let rows: readonly Model<Api>[];
		if (!truncated) {
			rows = matched;
		} else {
			const sliced = matched.slice(0, MAX_MODEL_PICKER_ITEMS);
			if (currentKey && !sliced.some((m) => modelKey(m) === currentKey)) {
				const currentEntry = matched.find((m) => modelKey(m) === currentKey);
				if (currentEntry) sliced[sliced.length - 1] = currentEntry;
			}
			rows = sliced;
		}
		const ids: string[] = [];
		const rowByKey = new Map<string, Model<Api>>();
		const items = rows.map((m) => {
			const id = modelKey(m);
			ids.push(id);
			rowByKey.set(id, m);
			return {
				id,
				label: m.id,
				detail: m.provider,
				mark: buildModelRowMark(m),
				facts: {
					...(m.contextWindow ? { ctx: `${Math.round(m.contextWindow / 1000)}k` } : {}),
					...(m.maxTokens ? { out: `${Math.round(m.maxTokens / 1000)}k` } : {}),
				},
				...(m.reasoning ? { badges: [{ text: "reasoning", tone: "accent" }] } : {}),
			};
		});
		cachedView = {
			allModels,
			scopedModels,
			scope: activeScope,
			query,
			rows,
			rowByKey,
			ids,
			items,
			totalMatched: matched.length,
			truncated,
		};
		return cachedView;
	};

	let selectedId = currentKey ?? getView().ids[0] ?? "";
	const ensureSelection = (view: ReturnType<typeof getView>) => {
		if (!view.rowByKey.has(selectedId)) {
			selectedId = view.ids[0] ?? "";
		}
	};
	ensureSelection(getView());

	const choose = (id: string, persist: boolean) => {
		const chosen =
			(activeScope === "scoped" ? scopedModels.find((m) => modelKey(m) === id) : undefined) ??
			allModels.find((m) => modelKey(m) === id) ??
			scopedModels.find((m) => modelKey(m) === id);
		closePicker();
		if (chosen) options.onSelect(chosen, persist);
	};

	if (options.refreshModels) {
		refreshing = true;
		void options
			.refreshModels()
			.then((fresh) => {
				if (closed) return;
				refreshing = false;
				allModels = sortPickerModels(fresh, options.currentModel, options.defaultModel);
				if (scopedModels.length > 0) {
					const byKey = new Map(allModels.map((m) => [modelKey(m), m]));
					scopedModels = sortPickerModels(
						scopedModels.map((m) => byKey.get(modelKey(m)) ?? m),
						options.currentModel,
						options.defaultModel,
					);
				}
				const validScopeIds = new Set(getScopeInfo().scopes?.map((s) => s.id) ?? ["all"]);
				if (!validScopeIds.has(activeScope)) {
					activeScope = scopedModels.length > 0 ? "scoped" : "all";
				}
				ensureSelection(getView());
				options.onUpdated?.();
				options.requestRender?.();
			})
			.catch(() => {
				if (closed) return;
				refreshing = false;
				options.onUpdated?.();
				options.requestRender?.();
			});
	}

	return {
		kind: "model-picker",
		nodeId: "mpi.picker.models",
		buildNode() {
			const view = getView();
			ensureSelection(view);
			const selectedModel = view.rowByKey.get(selectedId);
			const selectedMark = selectedModel ? buildModelRowMark(selectedModel) : undefined;
			const previewChildren: TspNode[] = selectedModel
				? [
						{
							id: "mpi.picker.models.pv.head",
							k: "row",
							p: { gap: "sm", align: "center" },
							c: [
								{
									id: "mpi.picker.models.pv.av",
									k: "avatar",
									p: {
										text: selectedMark!.text,
										seed: selectedMark!.seed,
										...(selectedMark!.icon ? { icon: selectedMark!.icon } : {}),
										size: "sm",
										title: selectedModel.provider,
									},
								},
								{
									id: "mpi.picker.models.pv.title",
									k: "text",
									p: { role: "omp.picker.title", text: selectedModel.name || selectedModel.id },
								},
							],
						},
						{
							id: "mpi.picker.models.pv",
							k: "kv",
							p: {
								items: [
									{ k: "Provider", v: selectedModel.provider },
									{ k: "Model ID", v: selectedModel.id },
									...(selectedModel.name && selectedModel.name !== selectedModel.id
										? [{ k: "Name", v: selectedModel.name }]
										: []),
									...(selectedModel.contextWindow
										? [{ k: "Context", v: `${Math.round(selectedModel.contextWindow / 1000)}k tokens` }]
										: []),
									...(selectedModel.maxTokens
										? [{ k: "Max output", v: `${Math.round(selectedModel.maxTokens / 1000)}k tokens` }]
										: []),
									{ k: "Reasoning", v: selectedModel.reasoning ? "Supported" : "No" },
									...(selectedModel.input.length > 0
										? [{ k: "Inputs", v: selectedModel.input.join(", ") }]
										: []),
								],
							},
						},
					]
				: [];

			const { scopes } = getScopeInfo();
			const baseSubtitle = view.truncated
				? `Showing ${view.rows.length} of ${view.totalMatched} — type to filter`
				: currentKey
					? `Current: ${currentKey}`
					: `${allModels.length} models`;
			const subtitle = refreshing ? `${baseSubtitle} · refreshing…` : baseSubtitle;

			return {
				id: "mpi.picker.models",
				k: "picker",
				p: {
					size: "lg",
					density: "snug",
					preview: "side",
					icon: "sparkles",
					title: "Select Model",
					subtitle,
					total: view.totalMatched,
					placeholder: "Search provider/model...",
					query,
					cursor: query.length,
					selected: selectedId || undefined,
					...(currentKeys ? { current: currentKeys } : {}),
					...(scopes ? { scopes, scope: activeScope } : {}),
					columns: MODEL_PICKER_COLUMNS,
					empty: "No matching models",
					actions: MODEL_PICKER_ACTIONS,
					items: view.items,
				},
				...(previewChildren.length > 0 ? { c: previewChildren } : {}),
			};
		},
		handleEvent(event) {
			if (event.id !== "mpi.picker.models") return false;
			if (event.ev === "change" && typeof event.value === "string") {
				query = event.value;
				ensureSelection(getView());
				return true;
			}
			if (event.ev === "select" && typeof event.item === "string") {
				if (event.item === selectedId) {
					choose(event.item, false);
				} else {
					selectedId = event.item;
				}
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				choose(event.item, false);
				return true;
			}
			if (event.ev === "action") {
				if (event.act === "scope" && typeof event.value === "string") {
					const defaultScope = scopedModels.length > 0 ? "scoped" : "all";
					activeScope = activeScope === event.value && event.value !== defaultScope ? defaultScope : event.value;
					ensureSelection(getView());
					return true;
				}
				if (event.act === "select") {
					ensureSelection(getView());
					if (selectedId) choose(selectedId, false);
					return true;
				}
				if (event.act === "set-default") {
					ensureSelection(getView());
					if (selectedId) choose(selectedId, true);
					return true;
				}
				if (event.act === "clear") {
					query = "";
					activeScope = scopedModels.length > 0 ? "scoped" : "all";
					ensureSelection(getView());
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					closePicker();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			const view = getView();
			ensureSelection(view);
			const { providerScopeIds } = getScopeInfo();
			return handlePickerKey(data, {
				getIds: () => view.ids,
				getSelectedId: () => selectedId,
				setSelectedId: (id) => {
					selectedId = id;
				},
				getQuery: () => query,
				setQuery: (next) => {
					query = next;
					ensureSelection(getView());
				},
				onActivate: (id) => choose(id, false),
				onClose: closePicker,
				onExtraKey: (keyData, current) => {
					if (matchesKey(keyData, Key.ctrl("s")) && current) {
						choose(current, true);
						return true;
					}
					const cycleScopes =
						scopedModels.length > 0
							? ["scoped", "all", ...providerScopeIds.filter((id) => id !== "all")]
							: providerScopeIds;
					if (cycleScopes.length > 1 && matchesKey(keyData, Key.tab)) {
						const idx = cycleScopes.indexOf(activeScope);
						activeScope = cycleScopes[(idx + 1) % cycleScopes.length]!;
						ensureSelection(getView());
						return true;
					}
					if (cycleScopes.length > 1 && matchesKey(keyData, Key.shift("tab"))) {
						const idx = cycleScopes.indexOf(activeScope);
						activeScope = cycleScopes[(idx - 1 + cycleScopes.length) % cycleScopes.length]!;
						ensureSelection(getView());
						return true;
					}
					return false;
				},
			});
		},
		close: closePicker,
		dispose,
	};
}

const THINKING_DESCRIPTIONS: Readonly<Record<ThinkingLevel, string>> = {
	off: "No reasoning",
	minimal: "Very brief reasoning",
	low: "Light reasoning",
	medium: "Balanced reasoning",
	high: "Deep reasoning",
	xhigh: "Maximum reasoning depth",
	max: "Maximum reasoning",
};

export interface ThinkingPickerOptions<TLevel extends ThinkingLevel = ThinkingLevel> {
	readonly levels: readonly TLevel[];
	readonly currentLevel: TLevel;
	readonly defaultLevel?: TLevel;
	readonly onSelect: (level: TLevel, persist: boolean) => void;
	readonly onClose: () => void;
}

export function createTspThinkingPicker<TLevel extends ThinkingLevel = ThinkingLevel>(
	options: ThinkingPickerOptions<TLevel>,
): ActiveTspNativeOverlay {
	let selectedId: string = options.currentLevel;

	const ensureSelection = (rows: readonly TLevel[]) => {
		if (!rows.some((l) => l === selectedId)) {
			selectedId = rows[0] ?? "";
		}
	};
	const choose = (id: string, persist: boolean) => {
		const level = options.levels.find((l) => l === id);
		options.onClose();
		if (level) options.onSelect(level, persist);
	};

	let mobileViewport = false;
	return {
		kind: "thinking-picker",
		nodeId: "mpi.picker.thinking",
		buildNode(context) {
			if (context) mobileViewport = estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
			const rows = options.levels;
			ensureSelection(rows);
			return {
				id: "mpi.picker.thinking",
				k: "picker",
				p: {
					anchor: "composer",
					size: "md",
					density: "snug",
					preview: "none",
					icon: "brain",
					title: "Thinking Level",
					selected: selectedId || undefined,
					current: [options.currentLevel],
					empty: "No levels available",
					actions: [
						{ id: "close", label: "Close", keys: ["esc"] },
						{ id: "set-default", label: "Set default", keys: ["ctrl+s"], end: true },
						{ id: "select", label: "Apply", keys: ["enter"], primary: true },
					],
					items: rows.map((lvl) => {
						const badge = resolveThinkingLevelIcon(lvl);
						return {
							id: lvl,
							label: lvl,
							icon: badge.icon,
							...(badge.tone ? { tone: badge.tone } : {}),
							detail: THINKING_DESCRIPTIONS[lvl] ?? "",
							...(options.defaultLevel === lvl ? { badges: [{ text: "default", tone: "accent" }] } : {}),
						};
					}),
				},
			};
		},
		handleEvent(event) {
			if (event.id !== "mpi.picker.thinking") return false;
			if (event.ev === "select" && typeof event.item === "string") {
				if (mobileViewport || event.item === selectedId) {
					choose(event.item, false);
				} else {
					selectedId = event.item;
				}
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				choose(event.item, false);
				return true;
			}
			if (event.ev === "action") {
				if (event.act === "select") {
					ensureSelection(options.levels);
					if (selectedId) choose(selectedId, false);
					return true;
				}
				if (event.act === "set-default") {
					ensureSelection(options.levels);
					if (selectedId) choose(selectedId, true);
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					options.onClose();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			const rows = options.levels;
			ensureSelection(rows);
			return handlePickerKey(data, {
				getIds: () => rows,
				getSelectedId: () => selectedId,
				setSelectedId: (id) => {
					selectedId = id;
				},
				onActivate: (id) => choose(id, false),
				onClose: options.onClose,
				onExtraKey: (keyData, current) => {
					if (matchesKey(keyData, Key.ctrl("s")) && current) {
						choose(current, true);
						return true;
					}
					return false;
				},
			});
		},
		close: options.onClose,
	};
}

export type TspSessionLoader = (
	onProgress?: SessionListProgress,
	signal?: AbortSignal,
) => Promise<readonly SessionInfo[]>;

export interface SessionPickerOptions {
	readonly sessions: readonly SessionInfo[];
	readonly currentSessionPath?: string;
	readonly loadCurrentSessions?: TspSessionLoader;
	readonly loadAllSessions?: TspSessionLoader;
	readonly onUpdated?: () => void;
	readonly requestRender?: () => void;
	readonly onSelect: (sessionPath: string) => void;
	readonly onClose: () => void;
	readonly nodeId?: string;
	readonly title?: string;
	readonly icon?: string;
	readonly emptyText?: string;
	readonly loadingText?: string;
	readonly primaryActionLabel?: string;
	readonly subtitleNoun?: string;
}

const MAX_SESSION_PICKER_ITEMS = 80;
const SESSION_PROGRESS_RENDER_THROTTLE_MS = 80;

type SessionPickerScope = "current" | "all";

interface SessionScopeState {
	sessions: readonly SessionInfo[] | undefined;
	loading: boolean;
	progress: { readonly loaded: number; readonly total: number } | undefined;
	error: string | undefined;
	controller: AbortController | undefined;
	lastProgressRenderAt: number;
}

function compactPath(cwd: string): string {
	return shortenHomePath(cwd, homeDir());
}

export function createTspSessionPicker(options: SessionPickerOptions): ActiveTspNativeOverlay {
	let query = "";
	let scope: SessionPickerScope = "current";
	let closed = false;
	let selectionTouched = false;
	let selectedPath =
		!options.loadCurrentSessions && options.currentSessionPath
			? options.currentSessionPath
			: (options.sessions[0]?.path ?? "");

	const scopesState: Record<SessionPickerScope, SessionScopeState> = {
		current: {
			sessions: options.loadCurrentSessions && options.sessions.length === 0 ? undefined : options.sessions,
			loading: false,
			progress: undefined,
			error: undefined,
			controller: undefined,
			lastProgressRenderAt: 0,
		},
		all: {
			sessions: undefined,
			loading: false,
			progress: undefined,
			error: undefined,
			controller: undefined,
			lastProgressRenderAt: 0,
		},
	};

	const notifyUpdated = () => {
		options.onUpdated?.();
		options.requestRender?.();
	};

	const dispose = () => {
		if (closed) return;
		closed = true;
		scopesState.current.controller?.abort();
		scopesState.current.controller = undefined;
		scopesState.all.controller?.abort();
		scopesState.all.controller = undefined;
	};

	const closePicker = () => {
		if (closed) return;
		dispose();
		options.onClose();
	};

	const activeSessions = () => scopesState[scope].sessions ?? [];

	const SESSION_PICKER_COLUMNS = [{ id: "msgs", head: "Msgs", format: "num", priority: 1 }] as const;
	const currentSessionPaths = options.currentSessionPath ? ([options.currentSessionPath] as const) : undefined;
	let cachedView:
		| {
				readonly source: readonly SessionInfo[];
				readonly query: string;
				readonly rows: readonly SessionInfo[];
				readonly rowByPath: ReadonlyMap<string, SessionInfo>;
				readonly ids: readonly string[];
				readonly items: readonly Record<string, unknown>[];
				readonly totalMatched: number;
				readonly truncated: boolean;
		  }
		| undefined;

	const getView = () => {
		const source = activeSessions();
		if (cachedView && cachedView.source === source && cachedView.query === query) return cachedView;
		const matched = query
			? fuzzyFilter([...source], query, (s) => `${s.name ?? ""} ${s.firstMessage ?? ""} ${s.cwd ?? ""}`)
			: source;
		const truncated = matched.length > MAX_SESSION_PICKER_ITEMS;
		let rows: readonly SessionInfo[];
		if (!truncated) {
			rows = matched;
		} else {
			const sliced = matched.slice(0, MAX_SESSION_PICKER_ITEMS);
			if (options.currentSessionPath && !sliced.some((s) => s.path === options.currentSessionPath)) {
				const currentEntry = matched.find((s) => s.path === options.currentSessionPath);
				if (currentEntry) sliced[sliced.length - 1] = currentEntry;
			}
			rows = sliced;
		}
		const ids: string[] = [];
		const rowByPath = new Map<string, SessionInfo>();
		const items = rows.map((s) => {
			ids.push(s.path);
			rowByPath.set(s.path, s);
			return {
				id: s.path,
				label: (s.name || s.firstMessage?.replace(/\s+/g, " ").trim().slice(0, 72) || s.id).slice(0, 72),
				detail: compactPath(s.cwd),
				icon: s.path === options.currentSessionPath ? "clock" : "message",
				facts: { msgs: String(s.messageCount) },
			};
		});
		cachedView = { source, query, rows, rowByPath, ids, items, totalMatched: matched.length, truncated };
		return cachedView;
	};

	const ensureSelection = (view: ReturnType<typeof getView>) => {
		if (!selectionTouched) {
			if (
				!options.loadCurrentSessions &&
				query.length === 0 &&
				options.currentSessionPath &&
				view.rowByPath.has(options.currentSessionPath)
			) {
				selectedPath = options.currentSessionPath;
			} else {
				selectedPath = view.ids[0] ?? "";
			}
			return;
		}
		if (!view.rowByPath.has(selectedPath)) {
			selectedPath = view.ids[0] ?? "";
		}
	};

	const startScopeLoad = (targetScope: SessionPickerScope) => {
		const loader = targetScope === "current" ? options.loadCurrentSessions : options.loadAllSessions;
		const st = scopesState[targetScope];
		if (closed || !loader || st.controller !== undefined) return;
		const controller = new AbortController();
		st.controller = controller;
		st.loading = true;
		st.error = undefined;
		st.progress = undefined;
		st.lastProgressRenderAt = 0;

		const onProgress: SessionListProgress = (loaded, total, partialSessions) => {
			if (closed || st.controller !== controller) return;
			st.progress = { loaded, total };
			const hasPartial = partialSessions !== undefined;
			if (hasPartial) {
				st.sessions = partialSessions;
				if (scope === targetScope) {
					ensureSelection(getView());
				}
			}
			if (scope !== targetScope) return;
			const now = Date.now();
			if (
				hasPartial ||
				st.lastProgressRenderAt === 0 ||
				now - st.lastProgressRenderAt >= SESSION_PROGRESS_RENDER_THROTTLE_MS
			) {
				st.lastProgressRenderAt = now;
				notifyUpdated();
			}
		};

		void loader(onProgress, controller.signal)
			.then((loaded) => {
				if (closed || st.controller !== controller) return;
				st.controller = undefined;
				st.loading = false;
				st.progress = undefined;
				st.sessions = loaded;
				if (scope === targetScope) {
					ensureSelection(getView());
				}
				notifyUpdated();
			})
			.catch((error: unknown) => {
				if (closed || st.controller !== controller || controller.signal.aborted) return;
				st.controller = undefined;
				st.loading = false;
				st.progress = undefined;
				st.error = error instanceof Error ? error.message : String(error);
				notifyUpdated();
			});
	};

	if (options.loadCurrentSessions) {
		startScopeLoad("current");
	}

	const switchScope = (nextScope: SessionPickerScope) => {
		if (!options.loadAllSessions || scope === nextScope) return;
		scope = nextScope;
		selectionTouched = false;
		const st = scopesState[scope];
		if (st.sessions === undefined && !st.loading) {
			startScopeLoad(scope);
		}
		ensureSelection(getView());
	};

	const activate = (sessionPath: string) => {
		closePicker();
		options.onSelect(sessionPath);
	};

	const nodeId = options.nodeId ?? "mpi.picker.sessions";
	const title = options.title ?? "Resume Session";
	const icon = options.icon ?? "history";
	const emptyText = options.emptyText ?? "No sessions found";
	const loadingText = options.loadingText ?? "Loading sessions…";
	const subtitleNoun = options.subtitleNoun ?? "saved";
	const actions = options.primaryActionLabel
		? [
				{ id: "close", label: "Close", keys: ["esc"] },
				{ id: "select", label: options.primaryActionLabel, keys: ["enter"], primary: true },
			]
		: STANDARD_PICKER_ACTIONS;

	return {
		kind: "session-picker",
		nodeId,
		buildNode() {
			const active = scopesState[scope];
			const source = activeSessions();
			const view = getView();
			ensureSelection(view);
			const selectedSession = view.rowByPath.get(selectedPath);
			const previewChildren: TspNode[] = selectedSession
				? [
						{
							id: `${nodeId}.pv`,
							k: "kv",
							p: {
								items: [
									{ k: "ID", v: selectedSession.id.slice(0, 12) },
									{ k: "Workspace", v: compactPath(selectedSession.cwd) },
									{ k: "Messages", v: String(selectedSession.messageCount) },
									...(selectedSession.firstMessage
										? [
												{
													k: "First prompt",
													v: selectedSession.firstMessage.replace(/\s+/g, " ").trim().slice(0, 180),
												},
											]
										: []),
								],
							},
						},
					]
				: [];

			const currentState = scopesState.current;
			const allState = scopesState.all;
			const scopes = options.loadAllSessions
				? [
						{
							id: "current",
							label: currentState.loading ? "Current Folder (loading…)" : "Current Folder",
							icon: "folder",
							...(currentState.sessions !== undefined ? { count: currentState.sessions.length } : {}),
						},
						{
							id: "all",
							label: allState.loading ? "All (loading…)" : "All",
							icon: "globe",
							...(allState.sessions !== undefined ? { count: allState.sessions.length } : {}),
						},
					]
				: undefined;

			// Show Tern's native skeleton rows only before the first partial batch lands.
			const isSkeletonLoading = active.loading && source.length === 0;
			const isErrorCard = !active.loading && active.error !== undefined && source.length === 0;
			const pickerState: "ready" | "loading" | "error" = isSkeletonLoading
				? "loading"
				: isErrorCard
					? "error"
					: "ready";
			const progressText =
				active.progress && active.progress.total > 0
					? `${active.progress.loaded}/${active.progress.total}`
					: undefined;

			const subtitle = active.loading
				? progressText
					? `Loading ${progressText}…`
					: scope === "all"
						? "Loading all sessions…"
						: loadingText
				: active.error !== undefined
					? scope === "all"
						? "Failed to load all sessions"
						: "Failed to load sessions"
					: view.truncated
						? `Showing ${view.rows.length} of ${view.totalMatched} — type to filter`
						: `${view.totalMatched} ${subtitleNoun}`;

			return {
				id: nodeId,
				k: "picker",
				p: {
					role: "omp.picker.sessions",
					size: "lg",
					density: "snug",
					preview: "side",
					icon,
					title,
					subtitle,
					state: pickerState,
					...(isErrorCard ? { message: `Failed to load sessions: ${active.error}` } : {}),
					total: view.totalMatched,
					placeholder: "Search sessions...",
					query,
					cursor: query.length,
					selected: selectedPath || undefined,
					...(currentSessionPaths ? { current: currentSessionPaths } : {}),
					...(scopes ? { scopes, scope } : {}),
					columns: SESSION_PICKER_COLUMNS,
					empty: active.loading ? loadingText : emptyText,
					actions,
					items: view.items,
				},
				...(previewChildren.length > 0 ? { c: previewChildren } : {}),
			};
		},
		handleEvent(event) {
			if (event.id !== nodeId) return false;
			if (event.ev === "change" && typeof event.value === "string") {
				query = event.value;
				selectionTouched = false;
				ensureSelection(getView());
				return true;
			}
			if (event.ev === "select" && typeof event.item === "string") {
				if (event.item === selectedPath) {
					activate(event.item);
				} else {
					selectedPath = event.item;
					selectionTouched = true;
				}
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				activate(event.item);
				return true;
			}
			if (event.ev === "action") {
				if (event.act === "scope" && (event.value === "current" || event.value === "all")) {
					switchScope(event.value);
					return true;
				}
				if (event.act === "select") {
					ensureSelection(getView());
					if (selectedPath) activate(selectedPath);
					return true;
				}
				if (event.act === "clear") {
					query = "";
					selectionTouched = false;
					ensureSelection(getView());
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					closePicker();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			const view = getView();
			ensureSelection(view);
			return handlePickerKey(data, {
				getIds: () => view.ids,
				getSelectedId: () => selectedPath,
				setSelectedId: (id) => {
					selectedPath = id;
					selectionTouched = true;
				},
				getQuery: () => query,
				setQuery: (next) => {
					query = next;
					selectionTouched = false;
					ensureSelection(getView());
				},
				onActivate: activate,
				onClose: closePicker,
				onExtraKey: (keyData) => {
					if (options.loadAllSessions && (matchesKey(keyData, Key.tab) || matchesKey(keyData, Key.shift("tab")))) {
						switchScope(scope === "current" ? "all" : "current");
						return true;
					}
					return false;
				},
			});
		},
		close: closePicker,
		dispose,
	};
}

export interface TreePickerOptions {
	readonly roots: readonly SessionTreeNode[];
	readonly currentLeafId: string | null;
	readonly initialSelectedId?: string;
	readonly onSelect: (entryId: string) => void;
	readonly onClose: () => void;
}

const TREE_FILTER_MODES = ["default", "user", "labeled", "all"] as const;
type TreeFilterMode = (typeof TREE_FILTER_MODES)[number];

const TREE_METADATA_ENTRY_TYPES = new Set([
	"label",
	"context_edit",
	"custom",
	"model_change",
	"thinking_level_change",
	"session_info",
]);

interface FlattenedTreeRow {
	readonly id: string;
	readonly parentId: string | null;
	readonly entryType: string;
	readonly messageRole?: string;
	readonly isHiddenAssistantToolOnly: boolean;
	readonly labelTag?: string;
	readonly label: string;
	readonly detail: string;
	readonly fullText: string;
	readonly role: string;
}

function extractTreeTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: "text"; text: string } =>
			Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"),
		)
		.map((b) => b.text)
		.join("\n");
}

function flattenTree(nodes: readonly SessionTreeNode[]): FlattenedTreeRow[] {
	const out: FlattenedTreeRow[] = [];
	const stack = [...nodes].reverse();
	while (stack.length > 0) {
		const node = stack.pop()!;
		const entry = node.entry;
		let preview: string = entry.type;
		let fullText = "";
		let role: string = entry.type;
		let messageRole: string | undefined;
		let isHiddenAssistantToolOnly = false;
		if (entry.type === "message") {
			const msg = entry.message as unknown as {
				role: string;
				content?: unknown;
				command?: string;
				output?: string;
				stopReason?: string;
			};
			role = msg.role;
			messageRole = msg.role;
			const raw =
				typeof msg.command === "string"
					? `$ ${msg.command}${msg.output ? `\n\n${msg.output.slice(0, 600)}` : ""}`
					: extractTreeTextContent(msg.content);
			fullText = raw.slice(0, 1200);
			preview = `${role}: ${raw.replace(/\s+/g, " ").slice(0, 72)}`;
			if (msg.role === "assistant") {
				const hasText = raw.trim().length > 0;
				const isErrorOrAborted = Boolean(
					msg.stopReason && msg.stopReason !== "stop" && msg.stopReason !== "toolUse",
				);
				isHiddenAssistantToolOnly = !hasText && !isErrorOrAborted;
			}
		} else if (entry.type === "custom_message") {
			role = entry.customType;
			const raw = extractTreeTextContent(entry.content);
			fullText = raw.slice(0, 1200);
			preview = `${entry.customType}: ${raw.replace(/\s+/g, " ").slice(0, 72)}`;
		} else if (entry.type === "compaction") {
			preview = `compaction (${entry.tokensBefore ?? 0} tokens)`;
			fullText = entry.summary?.slice(0, 1200) ?? preview;
		} else if (entry.type === "branch_summary") {
			preview = `branch: ${entry.summary.slice(0, 72)}`;
			fullText = entry.summary.slice(0, 1200);
		}
		out.push({
			id: entry.id,
			parentId: entry.parentId ?? null,
			entryType: entry.type,
			messageRole,
			isHiddenAssistantToolOnly,
			labelTag: node.label,
			label: preview,
			detail: entry.id.slice(0, 8),
			fullText,
			role,
		});
		for (let i = node.children.length - 1; i >= 0; i--) {
			stack.push(node.children[i]!);
		}
	}
	return out;
}

function rowMatchesTreeFilter(row: FlattenedTreeRow, mode: TreeFilterMode, currentLeafId: string | null): boolean {
	if (row.entryType === "usage") return false;
	const isCurrentLeaf = row.id === currentLeafId;
	if (row.isHiddenAssistantToolOnly && !isCurrentLeaf) return false;
	switch (mode) {
		case "user":
			return row.entryType === "message" && row.messageRole === "user";
		case "labeled":
			return row.labelTag !== undefined;
		case "all":
			return true;
		case "default":
			return (
				!TREE_METADATA_ENTRY_TYPES.has(row.entryType) &&
				!(row.entryType === "message" && row.messageRole === "toolResult")
			);
	}
}

interface TreeSegment {
	readonly depth: number;
	readonly open?: boolean;
}

function layoutTreeRows(
	rows: readonly FlattenedTreeRow[],
	rowById: ReadonlyMap<string, FlattenedTreeRow>,
	collapsed: ReadonlySet<string>,
) {
	// Filtering and truncation can hide intermediate parents.
	const parents = new Map<string, string | null>();
	const childCounts = new Map<string, number>();
	const firstChild = new Map<string, string>();
	for (const row of rows) {
		let parent = row.parentId;
		while (parent !== null && !parents.has(parent)) parent = rowById.get(parent)?.parentId ?? null;
		parents.set(row.id, parent);
		if (parent !== null) {
			if (!firstChild.has(parent)) firstChild.set(parent, row.id);
			childCounts.set(parent, (childCounts.get(parent) ?? 0) + 1);
		}
	}

	// A linear conversation stays at one depth until it forks.
	const segments = new Map<string, TreeSegment>();
	for (const [id, parent] of parents) {
		const ancestor = parent === null ? undefined : segments.get(parent);
		if (parent !== null && (!ancestor || ancestor.open === false)) continue;
		const startsBranch = parent !== null && (childCounts.get(parent) ?? 0) > 1;
		const depth = (ancestor?.depth ?? 0) + (startsBranch ? 1 : 0);
		const foldable = (parent === null || startsBranch) && childCounts.has(id);
		segments.set(id, { depth, ...(foldable ? { open: !collapsed.has(id) } : {}) });
	}
	function jump(id: string, direction: "up" | "down"): string {
		let current = id;
		while (true) {
			if (direction === "up") {
				const parent = parents.get(current);
				if (!parent || (current !== id && (childCounts.get(parent) ?? 0) > 1)) return current;
				current = parent;
			} else {
				const child = firstChild.get(current);
				if (!child || !segments.has(child)) return current;
				if ((childCounts.get(current) ?? 0) > 1) return child;
				current = child;
			}
		}
	}
	return { segments, jump };
}

export function createTspTreePicker(options: TreePickerOptions): ActiveTspNativeOverlay {
	const MAX_TREE_PICKER_ITEMS = 200;
	const allRows = flattenTree(options.roots);
	const rowById = new Map(allRows.map((r) => [r.id, r]));
	const currentLeafIds = options.currentLeafId ? ([options.currentLeafId] as const) : undefined;
	const currentPath = new Set<string>();
	for (let id = options.currentLeafId; id !== null; id = rowById.get(id)?.parentId ?? null) {
		currentPath.add(id);
	}
	const collapsed = new Set<string>();
	let filterMode: TreeFilterMode = "default";
	let query = "";

	const rowsByMode: Record<TreeFilterMode, readonly FlattenedTreeRow[]> = {
		default: allRows.filter((r) => rowMatchesTreeFilter(r, "default", options.currentLeafId)),
		user: allRows.filter((r) => rowMatchesTreeFilter(r, "user", options.currentLeafId)),
		labeled: allRows.filter((r) => rowMatchesTreeFilter(r, "labeled", options.currentLeafId)),
		all: allRows.filter((r) => rowMatchesTreeFilter(r, "all", options.currentLeafId)),
	};
	const allCount = rowsByMode.all.length;
	const scopes = [
		{ id: "default", label: "Default", icon: "git-branch", count: rowsByMode.default.length },
		{ id: "user", label: "User", icon: "user", count: rowsByMode.user.length },
		{ id: "labeled", label: "Labeled", icon: "tag", count: rowsByMode.labeled.length },
		{ id: "all", label: "All", icon: "list", count: allCount },
	] as const;

	let cachedView:
		| {
				readonly mode: TreeFilterMode;
				readonly query: string;
				readonly rows: readonly FlattenedTreeRow[];
				readonly rowById: ReadonlyMap<string, FlattenedTreeRow>;
				readonly segments: ReadonlyMap<string, TreeSegment>;
				readonly jump?: (id: string, direction: "up" | "down") => string;
				readonly ids: readonly string[];
				readonly items: readonly Record<string, unknown>[];
				readonly totalMatched: number;
				readonly truncated: boolean;
		  }
		| undefined;

	const getView = () => {
		if (cachedView && cachedView.mode === filterMode && cachedView.query === query) return cachedView;
		const base = rowsByMode[filterMode];
		const matched = query ? fuzzyFilter([...base], query, (r) => `${r.labelTag ?? ""} ${r.label}`) : base;
		const truncated = matched.length > MAX_TREE_PICKER_ITEMS;
		let rows: readonly FlattenedTreeRow[];
		if (!truncated) {
			rows = matched;
		} else {
			// Recent tree entries live at the tail; keep the newest window and retain the active leaf.
			const sliced = matched.slice(-MAX_TREE_PICKER_ITEMS);
			if (options.currentLeafId && !sliced.some((r) => r.id === options.currentLeafId)) {
				const leafEntry = matched.find((r) => r.id === options.currentLeafId);
				if (leafEntry) sliced[0] = leafEntry;
			}
			rows = sliced;
		}
		// Fuzzy results are relevance ordered, not a subtree. Search must also reach folded entries.
		const layout = query ? undefined : layoutTreeRows(rows, rowById, collapsed);
		const segments = layout?.segments ?? new Map<string, TreeSegment>();
		if (!query && collapsed.size) rows = rows.filter((row) => segments.has(row.id));
		const ids: string[] = [];
		const visibleById = new Map<string, FlattenedTreeRow>();
		const items = rows.map((r) => {
			ids.push(r.id);
			visibleById.set(r.id, r);
			const visual = resolveTreeEntryIcon(r.entryType, r.messageRole);
			return {
				id: r.id,
				label: r.label,
				...segments.get(r.id),
				...(currentPath.has(r.id) ? { dot: "accent" } : {}),
				detail: r.detail,
				icon: visual.icon,
				...(visual.tone ? { tone: visual.tone } : {}),
				...(r.labelTag ? { badges: [{ text: r.labelTag, tone: "accent" }] } : {}),
			};
		});
		cachedView = {
			mode: filterMode,
			query,
			rows,
			rowById: visibleById,
			segments,
			jump: layout?.jump,
			ids,
			items,
			totalMatched: matched.length,
			truncated,
		};
		return cachedView;
	};

	const findNearestVisibleId = (targetId: string | null, view: ReturnType<typeof getView>): string => {
		if (view.rows.length === 0) return "";
		let cur = targetId;
		while (cur !== null) {
			if (view.rowById.has(cur)) return cur;
			cur = rowById.get(cur)?.parentId ?? null;
		}
		return view.ids[view.ids.length - 1]!;
	};

	let selectedId = findNearestVisibleId(options.initialSelectedId ?? options.currentLeafId, getView());
	const ensureSelection = (view: ReturnType<typeof getView>) => {
		if (!view.rowById.has(selectedId)) {
			selectedId = findNearestVisibleId(selectedId || options.currentLeafId, view);
		}
	};

	const setFilterMode = (nextMode: TreeFilterMode) => {
		filterMode = nextMode;
		ensureSelection(getView());
	};

	const setBranchOpen = (open: boolean) => {
		const segment = getView().segments.get(selectedId);
		if (segment?.open === undefined || segment.open === open) return;
		if (open) collapsed.delete(selectedId);
		else collapsed.add(selectedId);
		cachedView = undefined;
	};

	const activate = (entryId: string) => {
		if (!getView().rowById.has(entryId)) return;
		options.onClose();
		options.onSelect(entryId);
	};

	return {
		kind: "tree-picker",
		nodeId: "mpi.picker.tree",
		buildNode() {
			const view = getView();
			ensureSelection(view);
			const selectedRow = view.rowById.get(selectedId);
			const open = view.segments.get(selectedId)?.open;
			let actions: readonly { id: string; label: string }[] = STANDARD_PICKER_ACTIONS;
			if (open !== undefined) {
				const toggle = open ? { id: "collapse", label: "Collapse" } : { id: "expand", label: "Expand" };
				actions = [toggle, ...STANDARD_PICKER_ACTIONS];
			}
			const previewChildren: TspNode[] = selectedRow
				? [
						{
							id: "mpi.picker.tree.pv",
							k: "md",
							p: {
								text: `**${selectedRow.role}** (\`${selectedRow.detail}\`)${selectedRow.labelTag ? ` · \`${selectedRow.labelTag}\`` : ""}\n\n${selectedRow.fullText || "(no text content)"}`,
							},
						},
					]
				: [];
			return {
				id: "mpi.picker.tree",
				k: "picker",
				p: {
					size: "lg",
					layout: "tree",
					tap: "select",
					density: "snug",
					preview: "side",
					icon: "git-branch",
					title: "Session Tree",
					subtitle: view.truncated
						? `Showing latest ${view.rows.length} of ${view.totalMatched} — type to filter`
						: `${view.rows.length} of ${allCount} entries`,
					total: view.totalMatched,
					placeholder: "Filter entries...",
					query,
					cursor: query.length,
					selected: selectedId || undefined,
					...(currentLeafIds ? { current: currentLeafIds } : {}),
					scopes,
					scope: filterMode,
					empty: "No matching entries",
					actions,
					items: view.items,
				},
				...(previewChildren.length > 0 ? { c: previewChildren } : {}),
			};
		},
		handleEvent(event) {
			if (event.id !== "mpi.picker.tree") return false;
			if (event.ev === "change" && typeof event.value === "string") {
				query = event.value;
				ensureSelection(getView());
				return true;
			}
			if (event.ev === "select" && typeof event.item === "string") {
				if (getView().rowById.has(event.item)) selectedId = event.item;
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				activate(event.item);
				return true;
			}
			if (event.ev === "action") {
				if (
					event.act === "scope" &&
					typeof event.value === "string" &&
					(TREE_FILTER_MODES as readonly string[]).includes(event.value)
				) {
					const next = event.value as TreeFilterMode;
					setFilterMode(filterMode === next && next !== "default" ? "default" : next);
					return true;
				}
				if (event.act === "collapse" || event.act === "expand") {
					setBranchOpen(event.act === "expand");
					return true;
				}
				if (event.act === "select") {
					ensureSelection(getView());
					if (selectedId) activate(selectedId);
					return true;
				}
				if (event.act === "clear") {
					query = "";
					setFilterMode("default");
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					options.onClose();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			const view = getView();
			ensureSelection(view);
			return handlePickerKey(data, {
				getIds: () => view.ids,
				getSelectedId: () => selectedId,
				setSelectedId: (id) => {
					selectedId = id;
				},
				getQuery: () => query,
				setQuery: (next) => {
					query = next;
					ensureSelection(getView());
				},
				onActivate: activate,
				onClose: options.onClose,
				onExtraKey: (keyData) => {
					const kb = getKeybindings();
					if (view.jump && kb.matches(keyData, "app.tree.foldOrUp")) {
						if (view.segments.get(selectedId)?.open === true) setBranchOpen(false);
						else selectedId = view.jump(selectedId, "up");
						return true;
					}
					if (view.jump && kb.matches(keyData, "app.tree.unfoldOrDown")) {
						if (view.segments.get(selectedId)?.open === false) setBranchOpen(true);
						else selectedId = view.jump(selectedId, "down");
						return true;
					}
					if (kb.matches(keyData, "tui.editor.cursorLeft")) {
						setBranchOpen(false);
						return true;
					}
					if (kb.matches(keyData, "tui.editor.cursorRight")) {
						setBranchOpen(true);
						return true;
					}
					if (matchesKey(keyData, Key.tab) || matchesKey(keyData, Key.ctrl("o"))) {
						const idx = TREE_FILTER_MODES.indexOf(filterMode);
						setFilterMode(TREE_FILTER_MODES[(idx + 1) % TREE_FILTER_MODES.length]!);
						return true;
					}
					if (matchesKey(keyData, Key.shift("tab")) || matchesKey(keyData, Key.shiftCtrl("o"))) {
						const idx = TREE_FILTER_MODES.indexOf(filterMode);
						setFilterMode(TREE_FILTER_MODES[(idx - 1 + TREE_FILTER_MODES.length) % TREE_FILTER_MODES.length]!);
						return true;
					}
					if (matchesKey(keyData, Key.ctrl("d"))) {
						setFilterMode("default");
						return true;
					}
					if (matchesKey(keyData, Key.ctrl("l"))) {
						setFilterMode(filterMode === "labeled" ? "default" : "labeled");
						return true;
					}
					if (matchesKey(keyData, Key.ctrl("a"))) {
						setFilterMode(filterMode === "all" ? "default" : "all");
						return true;
					}
					if (query.length === 0 && matchesKey(keyData, Key.ctrl("u"))) {
						setFilterMode(filterMode === "user" ? "default" : "user");
						return true;
					}
					return false;
				},
			});
		},
		close: options.onClose,
	};
}

export interface SettingsPrefsOptions {
	readonly items: readonly SettingItem[];
	readonly onChange: (id: string, value: string) => void;
	readonly onOpenSubmenu?: (item: SettingItem, currentValue: string, onDone: (selectedValue?: string) => void) => void;
	readonly onClose: () => void;
}

const SETTINGS_PAGE_DEFS: ReadonlyArray<{ readonly id: string; readonly label: string; readonly icon: string }> = [
	{ id: "general", label: "General", icon: "sliders" },
	{ id: "model", label: "Model & Thinking", icon: "sparkles" },
	{ id: "display", label: "Display & Input", icon: "monitor" },
	{ id: "session", label: "Sessions", icon: "history" },
	{ id: "mixcode", label: "MixCode", icon: "layers" },
];

function classifySettingPage(item: SettingItem): string {
	if (item.section === "MixCode") return "mixcode";
	const id = item.id;
	if (
		id.includes("model") ||
		id.includes("thinking") ||
		id.includes("transport") ||
		id.includes("cache-warming") ||
		id.includes("http-idle")
	) {
		return "model";
	}
	if (
		id.includes("theme") ||
		id.includes("image") ||
		id.includes("padding") ||
		id.includes("cursor") ||
		id.includes("autocomplete") ||
		id.includes("mermaid") ||
		id.includes("tui-mode") ||
		id.includes("fullscreen") ||
		id.includes("clear-on-shrink") ||
		id.includes("terminal-progress")
	) {
		return "display";
	}
	if (
		id.includes("compact") ||
		id.includes("tree") ||
		id.includes("share") ||
		id.includes("steering") ||
		id.includes("follow-up")
	) {
		return "session";
	}
	return "general";
}

export function createTspSettingsPrefs(options: SettingsPrefsOptions): ActiveTspNativeOverlay {
	const currentValues = new Map<string, string>();
	const initialValues = new Map<string, string>();
	for (const item of options.items) {
		currentValues.set(item.id, item.currentValue);
		initialValues.set(item.id, item.currentValue);
	}

	const pageByItem = new Map<string, string>();
	const populatedPageIds = new Set<string>();
	for (const item of options.items) {
		const pageId = classifySettingPage(item);
		pageByItem.set(item.id, pageId);
		populatedPageIds.add(pageId);
	}
	const pages = SETTINGS_PAGE_DEFS.filter((p) => populatedPageIds.has(p.id));
	let activePageId = pages[0]?.id ?? "general";

	let query = "";
	let searchFocused = false;
	let focusedRowId: string | undefined = options.items[0]?.id;
	let editingRowId: string | undefined;
	let editingDraft = "";

	const visibleItems = () => {
		const q = query.trim();
		if (q) {
			return fuzzyFilter(
				[...options.items],
				q,
				(item) => `${item.label} ${item.description ?? ""} ${item.section ?? ""}`,
			);
		}
		if (pages.length <= 1) return [...options.items];
		return options.items.filter((item) => pageByItem.get(item.id) === activePageId);
	};

	const ensureFocus = (items: readonly SettingItem[]) => {
		if (!items.some((item) => item.id === focusedRowId)) {
			focusedRowId = items[0]?.id;
		}
	};

	const openSubmenu = (item: SettingItem): boolean => {
		if (!item.submenu || !options.onOpenSubmenu) return false;
		const current = currentValues.get(item.id) ?? item.currentValue;
		editingRowId = undefined;
		options.onOpenSubmenu(item, current, (selectedValue?: string) => {
			if (selectedValue !== undefined) {
				currentValues.set(item.id, selectedValue);
				options.onChange(item.id, selectedValue);
			}
		});
		return true;
	};

	const cycleSetting = (item: SettingItem, delta: 1 | -1) => {
		if (item.id === "tui-mode") return;
		const current = currentValues.get(item.id) ?? item.currentValue;
		if (item.values && item.values.length > 0) {
			const idx = item.values.indexOf(current);
			const nextIdx = (idx === -1 ? 0 : idx + delta + item.values.length) % item.values.length;
			const nextVal = item.values[nextIdx]!;
			currentValues.set(item.id, nextVal);
			options.onChange(item.id, nextVal);
		} else if (!item.submenu) {
			editingRowId = item.id;
			editingDraft = current;
		}
	};

	return {
		kind: "settings-prefs",
		nodeId: "mpi.prefs.settings",
		buildNode() {
			const items = visibleItems();
			ensureFocus(items);

			const grouped = new Map<string, SettingItem[]>();
			for (const item of items) {
				const pageDef = SETTINGS_PAGE_DEFS.find((p) => p.id === pageByItem.get(item.id));
				const secTitle = query.trim()
					? (pageDef?.label ?? item.section ?? "Pi")
					: (pageDef?.label ?? item.section ?? "Settings");
				const list = grouped.get(secTitle) ?? [];
				list.push(item);
				grouped.set(secTitle, list);
			}

			const pageEntries =
				pages.length > 1
					? pages.map((p) => {
							const changedCount = options.items.filter(
								(it) => pageByItem.get(it.id) === p.id && currentValues.get(it.id) !== initialValues.get(it.id),
							).length;
							return {
								id: p.id,
								label: p.label,
								icon: p.icon,
								...(changedCount > 0 ? { changed: changedCount } : {}),
							};
						})
					: undefined;

			return {
				id: "mpi.prefs.settings",
				k: "prefs",
				p: {
					title: "Settings",
					query,
					...(searchFocused ? { cursor: query.length } : {}),
					...(pageEntries ? { pages: pageEntries, page: activePageId } : {}),
					...(focusedRowId ? { focus: focusedRowId } : {}),
					...(editingRowId
						? { editing: { row: editingRowId, draft: editingDraft, cursor: editingDraft.length } }
						: {}),
					sections: Array.from(grouped.entries()).map(([title, secItems]) => ({
						id: `sec.${title}`,
						title,
						rows: secItems.map((item) => {
							const current = currentValues.get(item.id) ?? item.currentValue;
							const changed = current !== initialValues.get(item.id);
							const values = item.values;
							const hasValues = Boolean(values && values.length > 0);
							const hasSubmenu = typeof item.submenu === "function";
							const isSubmenuOnly = !hasValues && hasSubmenu;
							const isBooleanSwitch =
								values && values.length === 2 && values.includes("true") && values.includes("false");
							const optionValues = values ? (values.includes(current) ? values : [current, ...values]) : [];
							const control = isBooleanSwitch
								? { k: "switch", on: current === "true" }
								: hasValues
									? {
											k: "choice",
											value: current,
											options: optionValues.map((v) => ({ value: v, label: v })),
										}
									: isSubmenuOnly
										? {
												k: "action",
												label: options.onOpenSubmenu
													? current
														? `${current} ›`
														: "Configure ›"
													: current || "Configure",
											}
										: { k: "text", value: current };
							const disabledReason =
								item.id === "tui-mode"
									? "Managed by Tern TSP"
									: isSubmenuOnly && !options.onOpenSubmenu
										? "Submenu unavailable"
										: undefined;
							return {
								id: item.id,
								label: item.label,
								...(item.description ? { hint: item.description } : {}),
								...(changed ? { changed: true } : {}),
								...(disabledReason ? { disabled: disabledReason } : {}),
								control,
							};
						}),
					})),
				},
			};
		},
		handleEvent(event) {
			if (event.id !== "mpi.prefs.settings") return false;
			if (event.ev === "focus") {
				if (typeof event.item === "string" && event.item.length > 0) {
					focusedRowId = event.item.split("=")[0];
					searchFocused = false;
				} else {
					searchFocused = true;
				}
				return true;
			}
			if (event.ev === "select" && typeof event.item === "string") {
				focusedRowId = event.item.split("=")[0];
				searchFocused = false;
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				const rowId = event.item.split("=")[0]!;
				if (rowId === "tui-mode") return true;
				focusedRowId = rowId;
				searchFocused = false;
				const item = options.items.find((i) => i.id === rowId);
				if (!item) return true;
				const hasValues = Boolean(item.values && item.values.length > 0);
				const hasSubmenu = typeof item.submenu === "function";
				if (!hasValues && hasSubmenu) {
					openSubmenu(item);
					return true;
				}
				if (hasValues && hasSubmenu && options.onOpenSubmenu) {
					openSubmenu(item);
					return true;
				}
				if (hasValues) {
					editingRowId = undefined;
					cycleSetting(item, 1);
					return true;
				}
				// True text control (`!item.values?.length && !item.submenu`).
				if (editingRowId === rowId) {
					editingRowId = undefined;
				} else {
					editingRowId = rowId;
					editingDraft = currentValues.get(rowId) ?? "";
				}
				return true;
			}
			if (event.ev === "change") {
				if (event.item === undefined && typeof event.value === "string") {
					query = event.value;
					editingRowId = undefined;
					ensureFocus(visibleItems());
					return true;
				}
				if (typeof event.item === "string" && event.value !== undefined) {
					const rowId = event.item.split("=")[0]!;
					if (rowId === "tui-mode") return true;
					const item = options.items.find((i) => i.id === rowId);
					if (!item || (!item.values?.length && typeof item.submenu === "function")) return true;
					const nextVal = event.value === null ? (initialValues.get(rowId) ?? "") : String(event.value);
					currentValues.set(rowId, nextVal);
					editingRowId = undefined;
					options.onChange(rowId, nextVal);
					return true;
				}
			}
			if (event.ev === "action") {
				if (event.act === "page" && typeof event.value === "string") {
					activePageId = event.value;
					editingRowId = undefined;
					query = "";
					searchFocused = false;
					ensureFocus(visibleItems());
					return true;
				}
				if (event.act === "clear") {
					query = "";
					searchFocused = false;
					editingRowId = undefined;
					ensureFocus(visibleItems());
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					if (typeof event.value === "string" && editingRowId === event.value) {
						editingRowId = undefined;
						return true;
					}
					options.onClose();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			if (isKeyRelease(data)) return true;

			if (matchesKey(data, Key.ctrl("c"))) {
				options.onClose();
				return true;
			}

			if (matchesKey(data, Key.escape)) {
				if (editingRowId) {
					editingRowId = undefined;
					return true;
				}
				if (searchFocused) {
					if (query.length > 0) {
						query = "";
						ensureFocus(visibleItems());
					} else {
						searchFocused = false;
					}
					return true;
				}
				options.onClose();
				return true;
			}

			const items = visibleItems();
			ensureFocus(items);

			if (editingRowId) {
				const editingItem = options.items.find((i) => i.id === editingRowId);
				const isTextControl = Boolean(editingItem && !editingItem.values?.length && !editingItem.submenu);
				if (isTextControl) {
					if (matchesKey(data, Key.enter)) {
						currentValues.set(editingRowId, editingDraft);
						options.onChange(editingRowId, editingDraft);
						editingRowId = undefined;
						return true;
					}
					if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\x08") {
						if (editingDraft.length > 0) editingDraft = dropLastChar(editingDraft);
						return true;
					}
					if (matchesKey(data, Key.ctrl("w"))) {
						if (editingDraft.length > 0) editingDraft = dropLastWord(editingDraft);
						return true;
					}
					if (matchesKey(data, Key.ctrl("u"))) {
						editingDraft = "";
						return true;
					}
					const printable = extractPrintableInput(data);
					if (printable) {
						editingDraft += printable;
						return true;
					}
					return true;
				}
				editingRowId = undefined;
			}

			if (searchFocused) {
				if (matchesKey(data, Key.enter) || matchesKey(data, Key.down)) {
					searchFocused = false;
					return true;
				}
				if (matchesKey(data, Key.backspace) || data === "\x7f" || data === "\x08") {
					if (query.length > 0) {
						query = dropLastChar(query);
						ensureFocus(visibleItems());
					}
					return true;
				}
				if (matchesKey(data, Key.ctrl("w"))) {
					if (query.length > 0) {
						query = dropLastWord(query);
						ensureFocus(visibleItems());
					}
					return true;
				}
				if (matchesKey(data, Key.ctrl("u"))) {
					query = "";
					ensureFocus(visibleItems());
					return true;
				}
				const printable = extractPrintableInput(data);
				if (printable) {
					query += printable;
					ensureFocus(visibleItems());
					return true;
				}
				return true;
			}

			const ch = singleCharKey(data);

			if (ch === "/") {
				searchFocused = true;
				return true;
			}
			if (ch === "q") {
				options.onClose();
				return true;
			}

			if (pages.length > 1 && (matchesKey(data, Key.tab) || ch === "]")) {
				const idx = pages.findIndex((p) => p.id === activePageId);
				activePageId = pages[(idx + 1) % pages.length]!.id;
				editingRowId = undefined;
				query = "";
				searchFocused = false;
				ensureFocus(visibleItems());
				return true;
			}
			if (pages.length > 1 && (matchesKey(data, Key.shift("tab")) || ch === "[")) {
				const idx = pages.findIndex((p) => p.id === activePageId);
				activePageId = pages[(idx - 1 + pages.length) % pages.length]!.id;
				editingRowId = undefined;
				query = "";
				searchFocused = false;
				ensureFocus(visibleItems());
				return true;
			}

			if (matchesKey(data, Key.up) || ch === "k" || matchesKey(data, Key.ctrl("p"))) {
				if (items.length > 0) {
					const idx = items.findIndex((i) => i.id === focusedRowId);
					const nextIdx = idx <= 0 ? items.length - 1 : idx - 1;
					focusedRowId = items[nextIdx]!.id;
				}
				return true;
			}

			if (matchesKey(data, Key.down) || ch === "j" || matchesKey(data, Key.ctrl("n"))) {
				if (items.length > 0) {
					const idx = items.findIndex((i) => i.id === focusedRowId);
					const nextIdx = idx < 0 || idx >= items.length - 1 ? 0 : idx + 1;
					focusedRowId = items[nextIdx]!.id;
				}
				return true;
			}

			if (matchesKey(data, Key.pageUp)) {
				if (items.length > 0) {
					const idx = items.findIndex((i) => i.id === focusedRowId);
					const base = idx < 0 ? 0 : idx;
					focusedRowId = items[Math.max(0, base - PICKER_PAGE_STEP)]!.id;
				}
				return true;
			}

			if (matchesKey(data, Key.pageDown)) {
				if (items.length > 0) {
					const idx = items.findIndex((i) => i.id === focusedRowId);
					const base = idx < 0 ? 0 : idx;
					focusedRowId = items[Math.min(items.length - 1, base + PICKER_PAGE_STEP)]!.id;
				}
				return true;
			}

			const focusedItem = items.find((i) => i.id === focusedRowId);
			if (focusedItem) {
				if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) {
					if (focusedItem.submenu && (!focusedItem.values?.length || options.onOpenSubmenu)) {
						openSubmenu(focusedItem);
					} else {
						cycleSetting(focusedItem, 1);
					}
					return true;
				}
				if (matchesKey(data, Key.right) || ch === "l") {
					if (focusedItem.values && focusedItem.values.length > 0) {
						cycleSetting(focusedItem, 1);
					} else if (focusedItem.submenu) {
						openSubmenu(focusedItem);
					} else {
						cycleSetting(focusedItem, 1);
					}
					return true;
				}
				if (matchesKey(data, Key.left) || ch === "h") {
					if (focusedItem.values && focusedItem.values.length > 0) {
						cycleSetting(focusedItem, -1);
					}
					return true;
				}
			}

			return true;
		},
		close: options.onClose,
	};
}

// ---------------------------------------------------------------------------
// Workdir Picker (`/workdir`, clicking cwd pill on Chat or Home)
// ---------------------------------------------------------------------------

export interface WorkdirPickerTspOptions {
	readonly startDir: string;
	readonly readListing?: (dir: string, includeHidden: boolean) => WorkdirListing;
	readonly onChoose: (dir: string) => void;
	readonly onClose: () => void;
}

function workdirRowId(row: WorkdirRow): string {
	switch (row.kind) {
		case "current":
			return `current:${row.value}`;
		case "dir":
			return `dir:${row.value}`;
		case "custom":
			return `custom:${row.value}`;
		case "error":
			return `error:${row.value}`;
	}
}

export function createTspWorkdirPicker(options: WorkdirPickerTspOptions): ActiveTspNativeOverlay {
	const readListingFn = options.readListing ?? readWorkdirListing;
	let browsingDir = options.startDir;
	let query = "";
	let showHidden = false;
	let selectedId = "";
	let listingCache: { dir: string; includeHidden: boolean; listing: WorkdirListing } | undefined;
	let viewCache:
		| {
				readonly browsingDir: string;
				readonly showHidden: boolean;
				readonly query: string;
				readonly view: WorkdirViewModel;
				readonly ids: readonly string[];
				readonly rowById: ReadonlyMap<string, WorkdirRow>;
				readonly items: readonly Record<string, unknown>[];
		  }
		| undefined;

	const readCachedListing = (dir: string, includeHidden: boolean): WorkdirListing => {
		if (listingCache && listingCache.dir === dir && listingCache.includeHidden === includeHidden) {
			return listingCache.listing;
		}
		const listing = readListingFn(dir, includeHidden);
		listingCache = { dir, includeHidden, listing };
		return listing;
	};

	const getView = () => {
		if (
			viewCache &&
			viewCache.browsingDir === browsingDir &&
			viewCache.showHidden === showHidden &&
			viewCache.query === query
		) {
			return viewCache;
		}
		const view = buildWorkdirView(browsingDir, query, showHidden, readCachedListing);
		const ids: string[] = [];
		const rowById = new Map<string, WorkdirRow>();
		const items = view.rows.map((row): Record<string, unknown> => {
			const id = workdirRowId(row);
			ids.push(id);
			rowById.set(id, row);
			if (row.kind === "current") {
				return {
					id,
					label: row.label,
					detail: row.detail,
					icon: "check",
					tone: "accent",
					badges: [{ text: "current", tone: "accent" }],
				};
			}
			if (row.kind === "dir") {
				return {
					id,
					label: row.label,
					icon: "folder",
					tone: "neutral",
				};
			}
			if (row.kind === "custom") {
				return {
					id,
					label: row.label,
					detail: row.exists ? formatCwdForFooter(row.value, homeDir()) : "Directory does not exist",
					icon: row.exists ? "folder-open" : "warn",
					tone: row.exists ? "success" : "error",
					...(row.exists ? {} : { disabled: "Directory does not exist" }),
				};
			}
			return {
				id,
				label: row.error,
				icon: "x-circle",
				tone: "error",
				disabled: true,
			};
		});
		viewCache = { browsingDir, showHidden, query, view, ids, rowById, items };
		return viewCache;
	};

	const ensureSelection = (v: ReturnType<typeof getView>) => {
		if (!v.rowById.has(selectedId)) {
			selectedId = v.ids[0] ?? "";
		}
	};

	const goToParent = () => {
		const parent = parentWorkdir(browsingDir);
		if (parent === undefined) return;
		const leaving = basename(browsingDir);
		browsingDir = parent;
		query = "";
		const v = getView();
		const targetIndex = rowIndexOfLabel(v.view.rows, `${leaving}/`);
		selectedId = v.ids[targetIndex] ?? v.ids[0] ?? "";
	};

	const enterOrComplete = () => {
		const v = getView();
		ensureSelection(v);
		const selectedIndex = Math.max(0, v.ids.indexOf(selectedId));
		if (v.view.directPath) {
			const completed = completeDirectPathQuery(browsingDir, query, v.view.rows, selectedIndex);
			if (completed !== undefined && completed !== query) {
				query = completed;
				selectedId = "";
				ensureSelection(getView());
				return;
			}
		}
		const row = v.rowById.get(selectedId);
		if (!row || row.kind !== "dir") return;
		browsingDir = row.value;
		query = "";
		selectedId = "";
		ensureSelection(getView());
	};

	const chooseId = (id: string) => {
		const row = getView().rowById.get(id);
		if (!row) return;
		switch (row.kind) {
			case "current":
			case "dir":
				options.onClose();
				options.onChoose(row.value);
				return;
			case "custom":
				if (row.exists) {
					options.onClose();
					options.onChoose(row.value);
				}
				return;
			case "error":
				return;
		}
	};

	const nodeId = "mpi.picker.workdir";
	let mobileViewport = false;
	ensureSelection(getView());

	return {
		kind: "workdir-picker",
		nodeId,
		buildNode(context) {
			if (context) mobileViewport = estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
			const v = getView();
			ensureSelection(v);
			const dirCountLabel = `${v.view.dirCount} ${v.view.dirCount === 1 ? "dir" : "dirs"}`;
			const pathDisplay = formatCwdForFooter(v.view.headerDir, homeDir());
			let statusSuffix = "";
			switch (v.view.pathStatus.kind) {
				case "ok":
					statusSuffix = ` · ✓ ${formatCwdForFooter(v.view.pathStatus.resolved, homeDir())}`;
					break;
				case "partial":
					statusSuffix = ` · ${v.view.pathStatus.matchCount} ${v.view.pathStatus.matchCount === 1 ? "match" : "matches"}`;
					break;
				case "missing":
					statusSuffix = " · not found";
					break;
				case "none":
					break;
			}
			const subtitle = `${pathDisplay} · ${dirCountLabel}${statusSuffix}`;
			const groupLabel = `${pathDisplay}${statusSuffix}`;
			const selectedRow = v.rowById.get(selectedId);
			const canEnter = Boolean(v.view.directPath || selectedRow?.kind === "dir");
			const parentDir = parentWorkdir(browsingDir);
			const canParent = parentDir !== undefined;
			const canChoose =
				selectedRow !== undefined &&
				(selectedRow.kind === "current" ||
					selectedRow.kind === "dir" ||
					(selectedRow.kind === "custom" && selectedRow.exists));
			const showParentRow = mobileViewport && canParent && query.trim().length === 0;
			const parentItem = showParentRow
				? {
						id: "parent",
						label: "..",
						detail: formatCwdForFooter(parentDir, homeDir()),
						icon: "arrow-up",
					}
				: undefined;
			const insertAfterCurrent = v.ids[0]?.startsWith("current:") === true;
			const items = parentItem
				? insertAfterCurrent
					? [v.items[0]!, parentItem, ...v.items.slice(1)]
					: [parentItem, ...v.items]
				: v.items;
			const orderIds = parentItem
				? insertAfterCurrent
					? [v.ids[0]!, "parent", ...v.ids.slice(1)]
					: ["parent", ...v.ids]
				: v.ids;
			const order =
				orderIds.length > 0
					? [{ group: "cwd", label: groupLabel, count: v.view.dirCount }, ...orderIds]
					: undefined;

			return {
				id: nodeId,
				k: "picker",
				p: {
					size: "md",
					density: "snug",
					preview: "none",
					icon: "folder",
					title: "Change Workdir",
					subtitle,
					placeholder: "Filter or path (~/, /…)",
					query,
					cursor: query.length,
					selected: selectedId || undefined,
					...(order ? { order } : {}),
					empty: query.trim() ? "No matching directories" : "No subdirectories",
					actions: [
						{ id: "close", label: "Close", keys: ["esc"] },
						{ id: "parent", label: "Parent", keys: ["left"], disabled: !canParent },
						{ id: "enter-dir", label: "Open dir", keys: ["tab"], disabled: !canEnter },
						{ id: "toggle-hidden", label: "Hidden", keys: ["ctrl+h"], on: showHidden, end: true },
						{ id: "select", label: "Use directory", keys: ["enter"], primary: true, disabled: !canChoose },
					],
					items,
				},
			};
		},
		handleEvent(event) {
			if (event.id !== nodeId) return false;
			if (event.ev === "change" && typeof event.value === "string") {
				query = event.value;
				selectedId = "";
				ensureSelection(getView());
				return true;
			}
			if (event.ev === "select" && typeof event.item === "string") {
				if (event.item === "parent") {
					goToParent();
					return true;
				}
				const row = getView().rowById.get(event.item);
				if (mobileViewport) {
					if (row?.kind === "dir") {
						selectedId = event.item;
						enterOrComplete();
						return true;
					}
					if (row?.kind === "current" || (row?.kind === "custom" && row.exists)) {
						chooseId(event.item);
						return true;
					}
				}
				if (event.item === selectedId) {
					if (row?.kind === "dir") enterOrComplete();
					else chooseId(event.item);
					return true;
				}
				selectedId = event.item;
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				if (event.item === "parent") {
					goToParent();
					return true;
				}
				chooseId(event.item);
				return true;
			}
			if (event.ev === "action") {
				if (event.act === "parent") {
					goToParent();
					return true;
				}
				if (event.act === "enter-dir") {
					enterOrComplete();
					return true;
				}
				if (event.act === "toggle-hidden") {
					showHidden = !showHidden;
					ensureSelection(getView());
					return true;
				}
				if (event.act === "select") {
					ensureSelection(getView());
					if (selectedId) chooseId(selectedId);
					return true;
				}
				if (event.act === "clear") {
					query = "";
					selectedId = "";
					ensureSelection(getView());
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					options.onClose();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			const v = getView();
			ensureSelection(v);
			const kb = getKeybindings();
			return handlePickerKey(data, {
				getIds: () => v.ids,
				getSelectedId: () => selectedId,
				setSelectedId: (id) => {
					selectedId = id;
				},
				getQuery: () => query,
				setQuery: (next) => {
					query = next;
					selectedId = "";
					ensureSelection(getView());
				},
				onActivate: chooseId,
				onClose: options.onClose,
				onExtraKey: (keyData) => {
					if (kb.matches(keyData, "app.workdir.toggleHidden")) {
						showHidden = !showHidden;
						ensureSelection(getView());
						return true;
					}
					const inputEmpty = query.length === 0;
					if (
						kb.matches(keyData, "app.workdir.parent") &&
						(inputEmpty || !kb.matches(keyData, "tui.editor.cursorLeft"))
					) {
						goToParent();
						return true;
					}
					if (inputEmpty && kb.matches(keyData, "tui.editor.deleteCharBackward")) {
						goToParent();
						return true;
					}
					if (
						kb.matches(keyData, "app.workdir.enterDir") &&
						(inputEmpty || !kb.matches(keyData, "tui.editor.cursorRight"))
					) {
						enterOrComplete();
						return true;
					}
					return false;
				},
			});
		},
		close: options.onClose,
	};
}

export interface TabLayoutPickerTspOptions {
	readonly startDir: string;
	readonly onChoose: (filePath: string) => void;
	readonly onClose: () => void;
	readonly onCancel?: () => void;
	/** Optional directory reader override for deterministic tests. */
	readonly readListing?: (dir: string, includeHidden: boolean) => TabLayoutListing;
}

function tabLayoutRowId(row: TabLayoutPickerRow): string {
	return `${row.kind}:${row.value}`;
}

export function createTspTabLayoutPicker(options: TabLayoutPickerTspOptions): ActiveTspNativeOverlay {
	const readListingFn = options.readListing ?? readTabLayoutListing;
	let browsingDir = options.startDir;
	let query = "";
	let showHidden = false;
	let selectedId = "";
	let closed = false;
	let listingCache: { dir: string; includeHidden: boolean; listing: TabLayoutListing } | undefined;
	let viewCache:
		| {
				readonly browsingDir: string;
				readonly showHidden: boolean;
				readonly query: string;
				readonly view: TabLayoutPickerViewModel;
				readonly ids: readonly string[];
				readonly rowById: ReadonlyMap<string, TabLayoutPickerRow>;
				readonly items: readonly Record<string, unknown>[];
		  }
		| undefined;

	const cancelAndClose = () => {
		if (closed) return;
		closed = true;
		options.onClose();
		options.onCancel?.();
	};

	const readCachedListing = (dir: string, includeHidden: boolean): TabLayoutListing => {
		if (listingCache && listingCache.dir === dir && listingCache.includeHidden === includeHidden) {
			return listingCache.listing;
		}
		const listing = readListingFn(dir, includeHidden);
		listingCache = { dir, includeHidden, listing };
		return listing;
	};

	const getView = () => {
		if (
			viewCache &&
			viewCache.browsingDir === browsingDir &&
			viewCache.showHidden === showHidden &&
			viewCache.query === query
		) {
			return viewCache;
		}
		const view = buildTabLayoutPickerView(browsingDir, query, showHidden, readCachedListing);
		const ids: string[] = [];
		const rowById = new Map<string, TabLayoutPickerRow>();
		const items = view.rows.map((row): Record<string, unknown> => {
			const id = tabLayoutRowId(row);
			ids.push(id);
			rowById.set(id, row);
			if (row.kind === "layout") {
				return {
					id,
					label: row.label,
					detail: row.detail,
					icon: "file-code",
					tone: "accent",
				};
			}
			if (row.kind === "dir") {
				return {
					id,
					label: row.label,
					icon: "folder",
					tone: "neutral",
				};
			}
			if (row.kind === "custom") {
				const ok = row.status === "ok";
				return {
					id,
					label: row.label,
					detail: ok
						? (row.detail ?? formatCwdForFooter(row.value, homeDir()))
						: row.status === "invalid"
							? "Invalid layout file"
							: "File not found",
					icon: ok ? "file-code" : "warn",
					tone: ok ? "success" : "error",
					...(ok ? {} : { disabled: row.status === "invalid" ? "Invalid layout file" : "File not found" }),
				};
			}
			return {
				id,
				label: row.error,
				icon: "x-circle",
				tone: "error",
				disabled: true,
			};
		});
		viewCache = { browsingDir, showHidden, query, view, ids, rowById, items };
		return viewCache;
	};

	const ensureSelection = (v: ReturnType<typeof getView>) => {
		if (!v.rowById.has(selectedId)) {
			selectedId = v.ids[0] ?? "";
		}
	};

	const goToParent = () => {
		const parent = parentLayoutDir(browsingDir);
		if (parent === undefined) return;
		const leaving = basename(browsingDir);
		browsingDir = parent;
		query = "";
		const v = getView();
		const targetIndex = layoutRowIndexOfLabel(v.view.rows, `${leaving}/`);
		selectedId = v.ids[targetIndex] ?? v.ids[0] ?? "";
	};

	const enterOrComplete = () => {
		const v = getView();
		ensureSelection(v);
		const selectedIndex = Math.max(0, v.ids.indexOf(selectedId));
		if (v.view.directPath) {
			const completed = completeDirectLayoutPathQuery(browsingDir, query, v.view.rows, selectedIndex);
			if (completed !== undefined && completed !== query) {
				query = completed;
				selectedId = "";
				ensureSelection(getView());
				return;
			}
		}
		const row = v.rowById.get(selectedId);
		if (!row || row.kind !== "dir") return;
		browsingDir = row.value;
		query = "";
		selectedId = "";
		ensureSelection(getView());
	};

	const chooseId = (id: string) => {
		const row = getView().rowById.get(id);
		if (!row) return;
		switch (row.kind) {
			case "layout":
				closed = true;
				options.onClose();
				options.onChoose(row.value);
				return;
			case "dir":
				browsingDir = row.value;
				query = "";
				selectedId = "";
				ensureSelection(getView());
				return;
			case "custom":
				if (row.status === "ok") {
					closed = true;
					options.onClose();
					options.onChoose(row.value);
				}
				return;
			case "error":
				return;
		}
	};

	const nodeId = "mpi.picker.tab-layout";
	let mobileViewport = false;
	ensureSelection(getView());

	return {
		kind: "tab-layout-picker",
		nodeId,
		buildNode(context) {
			if (context) mobileViewport = estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
			const v = getView();
			ensureSelection(v);
			const layoutLabel = `${v.view.layoutCount} ${v.view.layoutCount === 1 ? "layout" : "layouts"}`;
			const pathDisplay = formatCwdForFooter(v.view.headerDir, homeDir());
			let statusSuffix = "";
			switch (v.view.pathStatus.kind) {
				case "ok":
					statusSuffix = " · ✓ valid layout";
					break;
				case "partial":
					statusSuffix = ` · ${v.view.pathStatus.matchCount} ${v.view.pathStatus.matchCount === 1 ? "match" : "matches"}`;
					break;
				case "invalid":
					statusSuffix = " · invalid layout";
					break;
				case "missing":
					statusSuffix = " · not found";
					break;
				case "none":
					break;
			}
			const subtitle = `${pathDisplay} · ${layoutLabel}${statusSuffix}`;
			const groupLabel = `${pathDisplay}${statusSuffix}`;
			const selectedRow = v.rowById.get(selectedId);
			const canEnter = Boolean(v.view.directPath || selectedRow?.kind === "dir");
			const parentDir = parentLayoutDir(browsingDir);
			const canParent = parentDir !== undefined;
			const isDirSelected = selectedRow?.kind === "dir";
			const canChoose =
				selectedRow !== undefined &&
				(selectedRow.kind === "layout" ||
					selectedRow.kind === "dir" ||
					(selectedRow.kind === "custom" && selectedRow.status === "ok"));
			const showParentRow = mobileViewport && canParent && query.trim().length === 0;
			const parentItem = showParentRow
				? {
						id: "parent",
						label: "..",
						detail: formatCwdForFooter(parentDir, homeDir()),
						icon: "arrow-up",
					}
				: undefined;
			const items = parentItem ? [parentItem, ...v.items] : v.items;
			const orderIds = parentItem ? ["parent", ...v.ids] : v.ids;
			const order =
				orderIds.length > 0
					? [{ group: "cwd", label: groupLabel, count: v.view.layoutCount }, ...orderIds]
					: undefined;

			return {
				id: nodeId,
				k: "picker",
				p: {
					size: "md",
					density: "snug",
					preview: "none",
					icon: "folder-open",
					title: "Load Tabs Layout",
					subtitle,
					placeholder: "Filter or path (~/, /…)",
					query,
					cursor: query.length,
					selected: selectedId || undefined,
					...(order ? { order } : {}),
					empty: query.trim() ? "No matching layouts" : "No saved layouts here",
					actions: [
						{ id: "close", label: "Close", keys: ["esc"] },
						{ id: "parent", label: "Parent", keys: ["left"], disabled: !canParent },
						{ id: "enter-dir", label: "Open dir", keys: ["tab"], disabled: !canEnter },
						{ id: "toggle-hidden", label: "Hidden", keys: ["ctrl+h"], on: showHidden, end: true },
						{
							id: "select",
							label: isDirSelected ? "Open dir" : "Load layout",
							keys: ["enter"],
							primary: true,
							disabled: !canChoose,
						},
					],
					items,
				},
			};
		},
		handleEvent(event) {
			if (event.id !== nodeId) return false;
			if (event.ev === "change" && typeof event.value === "string") {
				query = event.value;
				selectedId = "";
				ensureSelection(getView());
				return true;
			}
			if (event.ev === "select" && typeof event.item === "string") {
				if (event.item === "parent") {
					goToParent();
					return true;
				}
				const row = getView().rowById.get(event.item);
				if (mobileViewport) {
					if (row?.kind === "dir") {
						selectedId = event.item;
						enterOrComplete();
						return true;
					}
					if (row?.kind === "layout" || (row?.kind === "custom" && row.status === "ok")) {
						chooseId(event.item);
						return true;
					}
				}
				if (event.item === selectedId) {
					if (row?.kind === "dir") enterOrComplete();
					else chooseId(event.item);
					return true;
				}
				selectedId = event.item;
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				if (event.item === "parent") {
					goToParent();
					return true;
				}
				chooseId(event.item);
				return true;
			}
			if (event.ev === "action") {
				if (event.act === "parent") {
					goToParent();
					return true;
				}
				if (event.act === "enter-dir") {
					enterOrComplete();
					return true;
				}
				if (event.act === "toggle-hidden") {
					showHidden = !showHidden;
					ensureSelection(getView());
					return true;
				}
				if (event.act === "select") {
					ensureSelection(getView());
					if (selectedId) chooseId(selectedId);
					return true;
				}
				if (event.act === "clear") {
					query = "";
					selectedId = "";
					ensureSelection(getView());
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					cancelAndClose();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			const v = getView();
			ensureSelection(v);
			const kb = getKeybindings();
			return handlePickerKey(data, {
				getIds: () => v.ids,
				getSelectedId: () => selectedId,
				setSelectedId: (id) => {
					selectedId = id;
				},
				getQuery: () => query,
				setQuery: (next) => {
					query = next;
					selectedId = "";
					ensureSelection(getView());
				},
				onActivate: chooseId,
				onClose: cancelAndClose,
				onExtraKey: (keyData) => {
					if (kb.matches(keyData, "app.workdir.toggleHidden")) {
						showHidden = !showHidden;
						ensureSelection(getView());
						return true;
					}
					const inputEmpty = query.length === 0;
					if (
						kb.matches(keyData, "app.workdir.parent") &&
						(inputEmpty || !kb.matches(keyData, "tui.editor.cursorLeft"))
					) {
						goToParent();
						return true;
					}
					if (inputEmpty && kb.matches(keyData, "tui.editor.deleteCharBackward")) {
						goToParent();
						return true;
					}
					if (
						kb.matches(keyData, "app.workdir.enterDir") &&
						(inputEmpty || !kb.matches(keyData, "tui.editor.cursorRight"))
					) {
						enterOrComplete();
						return true;
					}
					return false;
				},
			});
		},
		close: cancelAndClose,
		dispose() {
			if (closed) return;
			closed = true;
			options.onCancel?.();
		},
	};
}

// ---------------------------------------------------------------------------
// Scoped Models Picker (`/scoped-models`, Ctrl+P model cycle configuration)
// ---------------------------------------------------------------------------

type ScopedEnabledIds = string[] | null;

function isScopedModelEnabled(enabledIds: ScopedEnabledIds, id: string): boolean {
	return enabledIds === null || enabledIds.includes(id);
}

function normalizeScopedEnabled(result: string[], allIds: readonly string[]): ScopedEnabledIds {
	return result.length === allIds.length && result.every((id) => allIds.includes(id)) ? null : result;
}

function toggleScopedModel(enabledIds: ScopedEnabledIds, allIds: readonly string[], id: string): ScopedEnabledIds {
	if (enabledIds === null) return allIds.filter((modelId) => modelId !== id);
	const index = enabledIds.indexOf(id);
	if (index >= 0) return [...enabledIds.slice(0, index), ...enabledIds.slice(index + 1)];
	return normalizeScopedEnabled([...enabledIds, id], allIds);
}

function enableAllScopedModels(
	enabledIds: ScopedEnabledIds,
	allIds: readonly string[],
	targetIds?: readonly string[],
): ScopedEnabledIds {
	if (enabledIds === null) return null;
	const targets = targetIds ?? allIds;
	const result = [...enabledIds];
	for (const id of targets) {
		if (!result.includes(id)) result.push(id);
	}
	return normalizeScopedEnabled(result, allIds);
}

function clearAllScopedModels(
	enabledIds: ScopedEnabledIds,
	allIds: readonly string[],
	targetIds?: readonly string[],
): ScopedEnabledIds {
	if (enabledIds === null) {
		return targetIds ? allIds.filter((id) => !targetIds.includes(id)) : [];
	}
	const targets = new Set(targetIds ?? enabledIds);
	return enabledIds.filter((id) => !targets.has(id));
}

function moveScopedModel(enabledIds: ScopedEnabledIds, id: string, delta: number): ScopedEnabledIds {
	if (enabledIds === null) return null;
	const list = [...enabledIds];
	const index = list.indexOf(id);
	if (index < 0) return list;
	const nextIndex = index + delta;
	if (nextIndex < 0 || nextIndex >= list.length) return list;
	[list[index], list[nextIndex]] = [list[nextIndex]!, list[index]!];
	return list;
}

export interface ScopedModelsRefreshResult {
	readonly models: readonly Model<Api>[];
	readonly enabledModelIds?: readonly string[] | null;
	readonly status?: string;
}

export interface ScopedModelsPickerOptions {
	readonly allModels: readonly Model<Api>[];
	readonly enabledModelIds: readonly string[] | null;
	readonly refreshStatus?: string;
	readonly refreshModels?: (signal: AbortSignal) => Promise<ScopedModelsRefreshResult>;
	readonly onChange: (enabledModelIds: string[] | null) => void;
	readonly onPersist: (enabledModelIds: string[] | null) => void;
	readonly onUpdated?: () => void;
	readonly onClose: () => void;
}

const MAX_SCOPED_MODELS_ITEMS = 150;
const SCOPED_MODELS_COLUMNS = [
	{ id: "ctx", head: "Context", format: "dim", priority: 2 },
	{ id: "out", head: "Max Out", format: "dim", priority: 1 },
] as const;

export function createTspScopedModelsPicker(options: ScopedModelsPickerOptions): ActiveTspNativeOverlay {
	const modelKey = (m: Model<Api>) => `${m.provider}/${m.id}`;
	let allModels: readonly Model<Api>[] = [...options.allModels];
	let allIds: string[] = allModels.map(modelKey);
	let modelsById = new Map<string, Model<Api>>(allModels.map((m) => [modelKey(m), m]));
	let enabledIds: ScopedEnabledIds = options.enabledModelIds === null ? null : [...options.enabledModelIds];
	let query = "";
	let activeScope = "all";
	let isDirty = false;
	let selectionChanged = false;
	let refreshStatus = options.refreshStatus;
	let closed = false;
	let refreshController: AbortController | undefined;

	const rebuildModelIndex = (models: readonly Model<Api>[]) => {
		allModels = [...models];
		allIds = allModels.map(modelKey);
		modelsById = new Map(allModels.map((m) => [modelKey(m), m]));
	};

	const notifyChange = () => {
		options.onChange(enabledIds === null ? null : [...enabledIds]);
	};

	const dispose = () => {
		if (closed) return;
		closed = true;
		refreshController?.abort();
		refreshController = undefined;
	};

	const closePicker = () => {
		if (closed) return;
		dispose();
		options.onClose();
	};

	const getSortedIds = (): string[] => {
		if (enabledIds === null) return allIds;
		const enabledSet = new Set(enabledIds);
		return [...enabledIds, ...allIds.filter((id) => !enabledSet.has(id))];
	};

	const getScopes = () => {
		const byProvider = new Map<string, Model<Api>[]>();
		for (const m of allModels) {
			let list = byProvider.get(m.provider);
			if (!list) {
				list = [];
				byProvider.set(m.provider, list);
			}
			list.push(m);
		}
		const providerNames = [...byProvider.keys()].sort((a, b) => a.localeCompare(b));
		const enabledCount = enabledIds === null ? allIds.length : enabledIds.length;
		const providerScopes =
			providerNames.length > 1
				? providerNames.map((provider) => {
						const providerModels = byProvider.get(provider) ?? [];
						return {
							id: provider,
							label: provider,
							group: "Providers",
							mark: buildProviderScopeMark(provider, providerModels),
							count: providerModels.length,
						};
					})
				: [];
		return [
			{ id: "all", label: "All", icon: "list", count: allIds.length },
			{ id: "enabled", label: "Enabled", icon: "list-checks", count: enabledCount },
			...providerScopes,
		];
	};

	interface ScopedRow {
		readonly fullId: string;
		readonly model: Model<Api> | undefined;
		readonly enabled: boolean;
		readonly orderIndex: number;
	}

	const getView = () => {
		const sorted = getSortedIds();
		const scopedRows: ScopedRow[] = [];
		for (const fullId of sorted) {
			const model = modelsById.get(fullId);
			const enabled = isScopedModelEnabled(enabledIds, fullId);
			if (activeScope === "enabled" && !enabled) continue;
			if (activeScope !== "all" && activeScope !== "enabled" && model?.provider !== activeScope) continue;
			const orderIndex = enabledIds !== null && enabled ? enabledIds.indexOf(fullId) : -1;
			scopedRows.push({ fullId, model, enabled, orderIndex });
		}

		const matched = query
			? fuzzyFilter(
					scopedRows,
					query,
					(row) => (row.model ? getModelSearchText(row.model) : row.fullId),
					(row) => (row.model ? getModelSearchPenalty(row.model) : 0),
				)
			: scopedRows;
		const truncated = matched.length > MAX_SCOPED_MODELS_ITEMS;
		const matchedIds = matched.map((r) => r.fullId);
		const rows = truncated ? matched.slice(0, MAX_SCOPED_MODELS_ITEMS) : matched;
		const ids = rows.map((r) => r.fullId);
		const rowById = new Map(rows.map((r) => [r.fullId, r]));
		const currentIds = rows.filter((r) => r.enabled).map((r) => r.fullId);
		const items = rows.map((row) => {
			const m = row.model;
			const badges: { readonly text: string; readonly tone: string }[] = [];
			if (row.enabled && row.orderIndex >= 0) {
				badges.push({ text: `#${row.orderIndex + 1}`, tone: "accent" });
			} else if (!row.enabled) {
				badges.push({ text: "off", tone: "muted" });
			}
			if (m?.reasoning) {
				badges.push({ text: "reasoning", tone: row.enabled ? "neutral" : "muted" });
			}
			if (!m) {
				badges.push({ text: "unavailable", tone: "warning" });
			}
			return {
				id: row.fullId,
				label: m ? m.id : row.fullId,
				detail: m ? m.provider : "Unmatched pattern",
				...(m ? { mark: buildModelRowMark(m) } : { icon: "warn" }),
				...(badges.length > 0 ? { badges } : {}),
				facts: {
					...(m?.contextWindow ? { ctx: `${Math.round(m.contextWindow / 1000)}k` } : {}),
					...(m?.maxTokens ? { out: `${Math.round(m.maxTokens / 1000)}k` } : {}),
				},
				tone: row.enabled ? "neutral" : "muted",
			};
		});
		return { rows, ids, matchedIds, rowById, currentIds, items, totalMatched: matched.length, truncated };
	};

	let selectedId = getView().ids[0] ?? "";
	const ensureSelection = (v: ReturnType<typeof getView>) => {
		if (!v.rowById.has(selectedId)) {
			selectedId = v.ids[0] ?? "";
		}
	};

	if (options.refreshModels) {
		refreshController = new AbortController();
		const controller = refreshController;
		void options
			.refreshModels(controller.signal)
			.then((res) => {
				if (closed || controller.signal.aborted) return;
				rebuildModelIndex(res.models);
				if (!selectionChanged && res.enabledModelIds !== undefined) {
					enabledIds = res.enabledModelIds === null ? null : [...res.enabledModelIds];
				}
				refreshStatus = res.status;
				ensureSelection(getView());
				options.onUpdated?.();
			})
			.catch((error: unknown) => {
				if (closed || controller.signal.aborted) return;
				refreshStatus = `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`;
				options.onUpdated?.();
			});
	}

	const toggleSelected = (id: string) => {
		if (!id) return;
		enabledIds = toggleScopedModel(enabledIds, allIds, id);
		selectionChanged = true;
		isDirty = true;
		notifyChange();
	};

	const reorderSelected = (delta: -1 | 1) => {
		if (enabledIds === null || !selectedId || !isScopedModelEnabled(enabledIds, selectedId)) return;
		const currentIndex = enabledIds.indexOf(selectedId);
		const nextIndex = currentIndex + delta;
		if (nextIndex < 0 || nextIndex >= enabledIds.length) return;
		enabledIds = moveScopedModel(enabledIds, selectedId, delta);
		selectionChanged = true;
		isDirty = true;
		notifyChange();
	};

	const enableVisibleOrAll = () => {
		const v = getView();
		const targets = query || activeScope !== "all" ? v.matchedIds : undefined;
		enabledIds = enableAllScopedModels(enabledIds, allIds, targets);
		selectionChanged = true;
		isDirty = true;
		notifyChange();
	};

	const clearVisibleOrAll = () => {
		const v = getView();
		const targets = query || activeScope !== "all" ? v.matchedIds : undefined;
		enabledIds = clearAllScopedModels(enabledIds, allIds, targets);
		selectionChanged = true;
		isDirty = true;
		notifyChange();
	};

	const toggleProviderOfSelected = () => {
		const row = getView().rowById.get(selectedId);
		if (!row?.model) return;
		const provider = row.model.provider;
		const providerIds = allIds.filter((id) => modelsById.get(id)?.provider === provider);
		const allOn = providerIds.every((id) => isScopedModelEnabled(enabledIds, id));
		enabledIds = allOn
			? clearAllScopedModels(enabledIds, allIds, providerIds)
			: enableAllScopedModels(enabledIds, allIds, providerIds);
		selectionChanged = true;
		isDirty = true;
		notifyChange();
	};

	const saveSelection = () => {
		options.onPersist(enabledIds === null ? null : [...enabledIds]);
		isDirty = false;
	};

	const nodeId = "mpi.picker.scoped-models";

	let mobileViewport = false;
	return {
		kind: "scoped-models-picker",
		nodeId,
		buildNode(context) {
			if (context) mobileViewport = estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
			const v = getView();
			ensureSelection(v);
			const scopes = getScopes();
			const enabledCount = enabledIds === null ? allIds.length : enabledIds.length;
			const countText =
				enabledIds === null ? `All ${allIds.length} enabled` : `${enabledCount}/${allIds.length} enabled`;
			const truncatedText = v.truncated ? ` · Showing ${v.rows.length} of ${v.totalMatched}` : "";
			const dirtyText = isDirty ? " · unsaved" : "";
			const refreshText = refreshStatus ? ` · ${refreshStatus}` : "";
			const subtitle = `${countText}${truncatedText}${dirtyText}${refreshText}`;

			const selectedRow = v.rowById.get(selectedId);
			const canReorderUp = Boolean(enabledIds !== null && selectedRow?.enabled && selectedRow.orderIndex > 0);
			const canReorderDown = Boolean(
				enabledIds !== null &&
					selectedRow?.enabled &&
					selectedRow.orderIndex >= 0 &&
					selectedRow.orderIndex < enabledIds.length - 1,
			);

			const previewChildren: TspNode[] = selectedRow
				? [
						{
							id: `${nodeId}.pv`,
							k: "kv",
							p: {
								items: [
									{
										k: "Status",
										v: selectedRow.enabled
											? selectedRow.orderIndex >= 0
												? `Enabled (#${selectedRow.orderIndex + 1} in Ctrl+P cycle)`
												: "Enabled (all models active)"
											: "Disabled",
									},
									...(selectedRow.model
										? [
												{ k: "Provider", v: selectedRow.model.provider },
												{ k: "Model ID", v: selectedRow.model.id },
												...(selectedRow.model.name ? [{ k: "Name", v: selectedRow.model.name }] : []),
												...(selectedRow.model.contextWindow
													? [{ k: "Context", v: `${Math.round(selectedRow.model.contextWindow / 1000)}k` }]
													: []),
												...(selectedRow.model.maxTokens
													? [{ k: "Max output", v: `${Math.round(selectedRow.model.maxTokens / 1000)}k` }]
													: []),
												{ k: "Reasoning", v: selectedRow.model.reasoning ? "Yes" : "No" },
											]
										: [{ k: "Pattern", v: `${selectedRow.fullId} (unavailable)` }]),
								],
							},
						},
					]
				: [];

			return {
				id: nodeId,
				k: "picker",
				p: {
					size: "lg",
					density: "snug",
					preview: "side",
					icon: "sliders",
					title: "Model Configuration",
					subtitle,
					total: v.totalMatched,
					placeholder: "Filter models to toggle…",
					query,
					cursor: query.length,
					selected: selectedId || undefined,
					current: v.currentIds,
					scopes,
					scope: activeScope,
					columns: SCOPED_MODELS_COLUMNS,
					empty: "No matching models",
					actions: [
						{ id: "close", label: "Close", keys: ["esc"] },
						{ id: "enable-all", label: "Enable all", keys: ["ctrl+a"] },
						{ id: "clear-all", label: "Clear", keys: ["ctrl+x"] },
						...(canReorderUp || canReorderDown
							? [
									{ id: "move-up", label: "Up", keys: ["alt+up"], disabled: !canReorderUp },
									{ id: "move-down", label: "Down", keys: ["alt+down"], disabled: !canReorderDown },
								]
							: []),
						{ id: "toggle", label: selectedRow?.enabled ? "Disable" : "Enable", keys: ["enter"], end: true },
						{ id: "save", label: isDirty ? "Save *" : "Save", keys: ["ctrl+s"], primary: true },
					],
					items: v.items,
				},
				...(previewChildren.length > 0 ? { c: previewChildren } : {}),
			};
		},
		handleEvent(event) {
			if (event.id !== nodeId) return false;
			if (event.ev === "change" && typeof event.value === "string") {
				query = event.value;
				selectedId = "";
				ensureSelection(getView());
				return true;
			}
			if (event.ev === "select" && typeof event.item === "string") {
				if (mobileViewport || event.item === selectedId) {
					selectedId = event.item;
					toggleSelected(event.item);
				} else {
					selectedId = event.item;
				}
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				selectedId = event.item;
				toggleSelected(event.item);
				return true;
			}
			if (event.ev === "action") {
				if (event.act === "scope" && typeof event.value === "string") {
					activeScope = event.value;
					selectedId = "";
					ensureSelection(getView());
					return true;
				}
				if (event.act === "toggle") {
					ensureSelection(getView());
					if (selectedId) toggleSelected(selectedId);
					return true;
				}
				if (event.act === "enable-all") {
					enableVisibleOrAll();
					return true;
				}
				if (event.act === "clear-all") {
					clearVisibleOrAll();
					return true;
				}
				if (event.act === "move-up") {
					reorderSelected(-1);
					return true;
				}
				if (event.act === "move-down") {
					reorderSelected(1);
					return true;
				}
				if (event.act === "save") {
					saveSelection();
					return true;
				}
				if (event.act === "clear") {
					query = "";
					selectedId = "";
					ensureSelection(getView());
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					closePicker();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			if (isKeyRelease(data)) return true;
			if (matchesKey(data, Key.ctrl("c"))) {
				if (query.length > 0) {
					query = "";
					selectedId = "";
					ensureSelection(getView());
				} else {
					closePicker();
				}
				return true;
			}
			const kb = getKeybindings();
			const v = getView();
			ensureSelection(v);
			return handlePickerKey(data, {
				getIds: () => v.ids,
				getSelectedId: () => selectedId,
				setSelectedId: (id) => {
					selectedId = id;
				},
				getQuery: () => query,
				setQuery: (next) => {
					query = next;
					selectedId = "";
					ensureSelection(getView());
				},
				onActivate: (id) => toggleSelected(id),
				onClose: closePicker,
				onExtraKey: (keyData) => {
					if (kb.matches(keyData, "app.models.reorderUp")) {
						reorderSelected(-1);
						return true;
					}
					if (kb.matches(keyData, "app.models.reorderDown")) {
						reorderSelected(1);
						return true;
					}
					if (kb.matches(keyData, "app.models.enableAll")) {
						enableVisibleOrAll();
						return true;
					}
					if (kb.matches(keyData, "app.models.clearAll")) {
						clearVisibleOrAll();
						return true;
					}
					if (kb.matches(keyData, "app.models.toggleProvider")) {
						toggleProviderOfSelected();
						return true;
					}
					if (kb.matches(keyData, "app.models.save")) {
						saveSelection();
						return true;
					}
					return false;
				},
			});
		},
		close: closePicker,
		dispose,
	};
}

// ---------------------------------------------------------------------------
// Fork from User Message Picker (`/fork`)
// ---------------------------------------------------------------------------

export interface ForkMessageEntry {
	readonly id: string;
	readonly text: string;
}

export interface ForkPickerOptions {
	readonly messages: readonly ForkMessageEntry[];
	readonly initialSelectedId?: string;
	readonly onSelect: (entryId: string) => void;
	readonly onClose: () => void;
}

const FORK_PICKER_COLUMNS = [{ id: "num", head: "#", format: "dim", priority: 1 }] as const;
const FORK_PREVIEW_MAX_CHARS = 3000;

export function createTspForkPicker(options: ForkPickerOptions): ActiveTspNativeOverlay {
	const indexedMessages = options.messages.map((m, idx) => ({
		id: m.id,
		text: m.text,
		number: idx + 1,
		singleLine: m.text.replace(/\s+/g, " ").trim() || "(empty message)",
	}));
	let query = "";
	let selectedId =
		options.initialSelectedId && indexedMessages.some((m) => m.id === options.initialSelectedId)
			? options.initialSelectedId
			: (indexedMessages[indexedMessages.length - 1]?.id ?? "");

	const getView = () => {
		const matched = query
			? fuzzyFilter(indexedMessages, query, (m) => `${m.number} ${m.singleLine}`)
			: indexedMessages;
		const ids = matched.map((m) => m.id);
		const rowById = new Map(matched.map((m) => [m.id, m]));
		const items = matched.map((m) => ({
			id: m.id,
			label: m.singleLine.length > 84 ? `${m.singleLine.slice(0, 81)}…` : m.singleLine,
			icon: "message",
			facts: { num: `#${m.number}` },
		}));
		return { rows: matched, ids, rowById, items };
	};

	const ensureSelection = (v: ReturnType<typeof getView>) => {
		if (!v.rowById.has(selectedId)) {
			selectedId = v.ids[v.ids.length - 1] ?? "";
		}
	};

	const activate = (entryId: string) => {
		options.onClose();
		options.onSelect(entryId);
	};

	const nodeId = "mpi.picker.fork";

	return {
		kind: "fork-picker",
		nodeId,
		buildNode() {
			const v = getView();
			ensureSelection(v);
			const selected = v.rowById.get(selectedId);
			const fullText = selected?.text ?? "";
			const previewText =
				fullText.length > FORK_PREVIEW_MAX_CHARS
					? `${fullText.slice(0, FORK_PREVIEW_MAX_CHARS)}…`
					: fullText || "(empty message)";
			const lineCount = fullText ? fullText.split(/\r?\n/).length : 0;

			const previewChildren: TspNode[] = selected
				? [
						{
							id: `${nodeId}.pv`,
							k: "col",
							p: { role: "mpi.fork.preview", gap: "sm" },
							c: [
								{
									id: `${nodeId}.pv.kv`,
									k: "kv",
									p: {
										items: [
											{ k: "Message", v: `#${selected.number} of ${indexedMessages.length}` },
											{ k: "Entry", v: selected.id.slice(0, 12) },
											{ k: "Lines", v: String(lineCount) },
										],
									},
								},
								{
									id: `${nodeId}.pv.msg`,
									k: "text",
									p: {
										text: previewText,
										role: "mpi.fork.preview.msg",
									},
								},
							],
						},
					]
				: [];

			const subtitle =
				query.length > 0
					? `${v.rows.length}/${indexedMessages.length} user messages`
					: `Copy active path up to message · ${indexedMessages.length} messages`;

			return {
				id: nodeId,
				k: "picker",
				p: {
					size: "lg",
					density: "snug",
					preview: "side",
					icon: "branch",
					title: "Fork from Message",
					subtitle,
					placeholder: "Filter user messages…",
					query,
					cursor: query.length,
					selected: selectedId || undefined,
					columns: FORK_PICKER_COLUMNS,
					empty: "No matching messages",
					actions: [
						{ id: "close", label: "Close", keys: ["esc"] },
						{ id: "select", label: "Fork", keys: ["enter"], primary: true, disabled: !selected },
					],
					items: v.items,
				},
				...(previewChildren.length > 0 ? { c: previewChildren } : {}),
			};
		},
		handleEvent(event) {
			if (event.id !== nodeId) return false;
			if (event.ev === "change" && typeof event.value === "string") {
				query = event.value;
				ensureSelection(getView());
				return true;
			}
			if (event.ev === "select" && typeof event.item === "string") {
				if (event.item === selectedId) {
					activate(event.item);
				} else {
					selectedId = event.item;
				}
				return true;
			}
			if (event.ev === "activate" && typeof event.item === "string") {
				activate(event.item);
				return true;
			}
			if (event.ev === "action") {
				if (event.act === "select") {
					ensureSelection(getView());
					if (selectedId) activate(selectedId);
					return true;
				}
				if (event.act === "clear") {
					query = "";
					ensureSelection(getView());
					return true;
				}
				if (event.act === "close" || event.act === "cancel") {
					options.onClose();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			const v = getView();
			ensureSelection(v);
			return handlePickerKey(data, {
				getIds: () => v.ids,
				getSelectedId: () => selectedId,
				setSelectedId: (id) => {
					selectedId = id;
				},
				getQuery: () => query,
				setQuery: (next) => {
					query = next;
					ensureSelection(getView());
				},
				onActivate: activate,
				onClose: options.onClose,
			});
		},
		close: options.onClose,
	};
}

export function createTspDraftEditorOverlay(options: {
	readonly editor: MixcodePromptEditor;
	readonly onSend: (text: string) => void;
	readonly onOpenExternalEditor?: () => void;
	readonly onClose: () => void;
}): ActiveTspNativeOverlay {
	const { editor } = options;
	const nodeId = TSP_DRAFT_SHEET_ID;
	const editorId = TSP_DRAFT_EDITOR_ID;
	const closeId = `${nodeId}.close`;
	const footId = `${nodeId}.foot`;
	let inBracketedPaste = false;

	editor.dismissTspAutocomplete();

	const trySend = (): boolean => {
		const snap = editor.getTspEditorSnapshot();
		if (!snap.sendable || snap.text.trim().length === 0) return false;
		const text = snap.text;
		options.onClose();
		options.onSend(text);
		return true;
	};

	return {
		kind: "draft-editor",
		nodeId,
		focusId: editorId,
		buildNode(context) {
			const snap = editor.getTspEditorSnapshot();
			const lineCount = snap.text.length === 0 ? 0 : snap.text.split("\n").length;
			const meta = lineCount > 1 ? `${lineCount} lines` : undefined;
			const attachments = context ? editor.tspImages?.project(snap.text, context) : undefined;
			const canSend = snap.sendable && snap.text.trim().length > 0;
			const bodyChildren: TspNode[] = [];
			if (attachments) bodyChildren.push(attachments.row);
			bodyChildren.push({
				id: editorId,
				k: "editor",
				p: {
					text: snap.text,
					cursor: snap.cursorOffset,
					...(attachments ? { decor: attachments.decor } : {}),
					placeholder: "Write your message…",
					markdown: !snap.shellMode,
					...(snap.shellMode ? { lang: "bash" } : {}),
					role: "mpi.draft.editor",
				},
			});

			const footChildren: TspNode[] = [
				{
					id: `${nodeId}.hint`,
					k: "text",
					p: { text: "Enter: newline", tone: "dim", role: "mpi.draft.hint", wrap: "none" },
				},
				{ id: `${nodeId}.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
			];
			if (options.onOpenExternalEditor) {
				footChildren.push({
					id: `${nodeId}.ext`,
					k: "button",
					p: {
						icon: "open",
						size: "sm",
						variant: "quiet",
						aria: "External editor",
						title: "Open in $EDITOR (Ctrl+G)",
						actions: { click: "draft-external" },
					},
				});
			}
			footChildren.push({
				id: `${nodeId}.send`,
				k: "button",
				p: {
					text: "Send",
					icon: "arrow-up",
					variant: "primary",
					...(canSend ? { actions: { click: "draft-send" } } : { disabled: true }),
				},
			});

			return {
				id: nodeId,
				k: "overlay",
				p: {
					anchor: "center",
					size: "full",
					modal: true,
					icon: "expand",
					head: snap.shellMode ? "Bash draft" : "Draft",
					...(meta ? { meta } : {}),
					end: closeId,
					foot: footId,
					role: "mpi.draft.sheet",
					actions: { outside: "draft-close" },
				},
				c: [
					{
						id: closeId,
						k: "button",
						p: {
							icon: "shrink",
							text: "Done",
							size: "sm",
							variant: "quiet",
							aria: "Collapse editor",
							title: "Back to composer (Esc)",
							actions: { click: "draft-close" },
						},
					},
					...bodyChildren,
					{
						id: footId,
						k: "row",
						p: { align: "center", gap: "sm", role: "mpi.draft.foot", composerPart: "bar" },
						c: footChildren,
					},
				],
			};
		},
		handleEvent(event) {
			if (event.id === editorId) {
				if (
					event.ev === "edit" &&
					typeof event.from === "number" &&
					typeof event.to === "number" &&
					typeof event.text === "string"
				) {
					const cursor = typeof event.cursor === "number" ? event.cursor : undefined;
					const expectedLen = typeof event.len === "number" ? event.len : undefined;
					editor.handleTspEdit(event.from, event.to, event.text, cursor, expectedLen);
					editor.dismissTspAutocomplete();
					return true;
				}
				if (event.ev === "undo") {
					editor.handleTspUndo();
					editor.dismissTspAutocomplete();
					return true;
				}
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "draft-close" || (event.id === nodeId && event.act === "close")) {
					options.onClose();
					return true;
				}
				if (event.act === "draft-send") {
					trySend();
					return true;
				}
				if (event.act === "draft-external" && options.onOpenExternalEditor) {
					options.onClose();
					options.onOpenExternalEditor();
					return true;
				}
				if (event.act === "remove-image" && typeof event.id === "string") {
					editor.tspImages?.remove(event.id);
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			if (isKeyRelease(data)) return true;
			const kb = getKeybindings();
			const startIdx = data.lastIndexOf(BRACKETED_PASTE_START);
			const endIdx = data.lastIndexOf(BRACKETED_PASTE_END);
			const pasting = inBracketedPaste || startIdx !== -1;
			if (startIdx !== -1 || endIdx !== -1) {
				inBracketedPaste = startIdx > endIdx;
			}
			if (!pasting) {
				if (kb.matches(data, "tui.select.cancel")) {
					options.onClose();
					return true;
				}
				if (kb.matches(data, "tui.input.submit") || kb.matches(data, "tui.input.newLine")) {
					editor.handleTspDraftNewline();
					return true;
				}
				if (kb.matches(data, "app.editor.external") && options.onOpenExternalEditor) {
					options.onClose();
					options.onOpenExternalEditor();
					return true;
				}
				if (kb.matches(data, "tui.input.tab")) {
					const offset = editor.getTspCursorOffset();
					editor.handleTspEdit(offset, offset, "  ", offset + 2);
					editor.dismissTspAutocomplete();
					return true;
				}
			}
			editor.handleTspDraftInput(data);
			return true;
		},
		close: options.onClose,
	};
}

export interface TspStatusSheetOptions {
	readonly getSnapshot: () => TspFooterStatusSnapshot;
	readonly onOpenWorkdirPicker?: () => void;
	readonly onClose: () => void;
}

/** Mobile bottom sheet displaying full workspace path, branch, model, and all extension statuses without truncation. */
export function createTspStatusSheetOverlay(options: TspStatusSheetOptions): ActiveTspNativeOverlay {
	const nodeId = TSP_STATUS_SHEET_ID;
	const closeId = `${nodeId}.close`;

	return {
		kind: "status-sheet",
		nodeId,
		buildNode() {
			const snapshot = options.getSnapshot();
			const workspaceRows: TspNode[] = [];

			const cwdRowChildren: TspNode[] = [
				{ id: `${nodeId}.cwd.ic`, k: "icon", p: { name: "folder", role: "mpi.status.sheet.ic" } },
				{
					id: `${nodeId}.cwd.col`,
					k: "col",
					p: { role: "mpi.status.sheet.col", gap: "xs" },
					c: [
						{ id: `${nodeId}.cwd.lbl`, k: "text", p: { text: "Directory", role: "mpi.status.sheet.label" } },
						{
							id: `${nodeId}.cwd.val`,
							k: "text",
							p: {
								spans: [{ t: snapshot.displayCwd, s: "path" }],
								wrap: "word",
								role: "mpi.status.sheet.value",
							},
						},
					],
				},
			];
			if (options.onOpenWorkdirPicker) {
				cwdRowChildren.push({
					id: `${nodeId}.workdir`,
					k: "button",
					p: {
						text: "Switch",
						size: "sm",
						variant: "quiet",
						role: "mpi.status.sheet.switch",
						aria: "Change working directory",
						actions: { click: "status-open-workdir" },
					},
				});
			}
			workspaceRows.push({
				id: `${nodeId}.cwd`,
				k: "row",
				p: { role: "mpi.status.sheet.row", align: "start", gap: "sm" },
				c: cwdRowChildren,
			});

			if (snapshot.branch) {
				workspaceRows.push({
					id: `${nodeId}.git`,
					k: "row",
					p: { role: "mpi.status.sheet.row", align: "start", gap: "sm" },
					c: [
						{ id: `${nodeId}.git.ic`, k: "icon", p: { name: "branch", role: "mpi.status.sheet.ic" } },
						{
							id: `${nodeId}.git.col`,
							k: "col",
							p: { role: "mpi.status.sheet.col", gap: "xs" },
							c: [
								{
									id: `${nodeId}.git.lbl`,
									k: "text",
									p: { text: "Git branch", role: "mpi.status.sheet.label" },
								},
								{
									id: `${nodeId}.git.val`,
									k: "text",
									p: { text: snapshot.branch, wrap: "word", role: "mpi.status.sheet.value" },
								},
							],
						},
					],
				});
			}

			if (snapshot.modelLabel) {
				workspaceRows.push({
					id: `${nodeId}.model`,
					k: "row",
					p: { role: "mpi.status.sheet.row", align: "start", gap: "sm" },
					c: [
						{ id: `${nodeId}.model.ic`, k: "icon", p: { name: "sparkle", role: "mpi.status.sheet.ic" } },
						{
							id: `${nodeId}.model.col`,
							k: "col",
							p: { role: "mpi.status.sheet.col", gap: "xs" },
							c: [
								{ id: `${nodeId}.model.lbl`, k: "text", p: { text: "Model", role: "mpi.status.sheet.label" } },
								{
									id: `${nodeId}.model.val`,
									k: "text",
									p: { text: snapshot.modelLabel, wrap: "word", role: "mpi.status.sheet.value" },
								},
							],
						},
					],
				});
			}

			const bodyChildren: TspNode[] = [
				{
					id: `${nodeId}.workspace`,
					k: "col",
					p: { role: "mpi.status.sheet.card", gap: "none" },
					c: workspaceRows,
				},
			];

			if (snapshot.extensions.length > 0) {
				const extRows: TspNode[] = snapshot.extensions.map((ext) => ({
					id: `${nodeId}.ext.${ext.sanitizedKey}`,
					k: "col",
					p: { role: "mpi.status.sheet.ext-row", gap: "xs" },
					c: [
						{
							id: `${nodeId}.ext.${ext.sanitizedKey}.lbl`,
							k: "text",
							p: { text: ext.key, role: "mpi.status.sheet.label" },
						},
						{
							id: `${nodeId}.ext.${ext.sanitizedKey}.val`,
							k: "text",
							p: { text: ext.text, wrap: "word", role: "mpi.status.sheet.ext-value" },
						},
					],
				}));
				bodyChildren.push({
					id: `${nodeId}.extensions`,
					k: "col",
					p: { role: "mpi.status.sheet.card", gap: "none" },
					c: extRows,
				});
			}

			const itemCount = 1 + (snapshot.branch ? 1 : 0) + (snapshot.modelLabel ? 1 : 0) + snapshot.extensions.length;

			return {
				id: nodeId,
				k: "overlay",
				p: {
					side: "bottom",
					variant: "edge",
					size: "md",
					modal: true,
					icon: "info",
					head: "Status",
					meta: `${itemCount} ${itemCount === 1 ? "item" : "items"}`,
					end: closeId,
					role: "mpi.status.sheet",
					actions: { outside: "status-close" },
				},
				c: [
					{
						id: closeId,
						k: "button",
						p: {
							icon: "x",
							text: "Done",
							size: "sm",
							variant: "quiet",
							aria: "Close status",
							actions: { click: "status-close" },
						},
					},
					...bodyChildren,
				],
			};
		},
		handleEvent(event) {
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "status-close" || (event.id === nodeId && event.act === "close")) {
					options.onClose();
					return true;
				}
				if (event.act === "status-open-workdir" && options.onOpenWorkdirPicker) {
					options.onClose();
					options.onOpenWorkdirPicker();
					return true;
				}
			}
			return false;
		},
		handleKey(data) {
			if (isKeyRelease(data)) return true;
			const kb = getKeybindings();
			if (kb.matches(data, "tui.select.cancel")) {
				options.onClose();
				return true;
			}
			return true;
		},
		close: options.onClose,
	};
}
