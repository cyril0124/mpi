/**
 * TSP `dock` region projector (`mode: "inline", chat: true`).
 *
 * Uses Tern's native `omp-composer.css` / `omp-chat-reader.css` structure:
 * - `omp.composer.context` 1px top hairline meter + running comet when streaming/running
 * - `omp.editor.bash` + `omp.composer.mode` top-left bud + `lang: "bash"` for `!`/`!!` shell mode
 * - Clickable model/thinking pills (with `effort` glyph), usage counter, widgets toggle,
 *   and distinct Send/Stop IDs for Tern's cross-fade morph
 * - Top-pinned windowed Multi-Tab strip (`mpi.tabs`) with directional overflow buttons opening Tab Jump
 */

import * as os from "node:os";
import type { EditorComponent, TspEvent, TspNode, TspRenderContext } from "@earendil-works/pi-tui";
import { getKeybindings, projectTspComponent, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import type { ReadonlyFooterDataProvider } from "../../../../core/footer-data-provider.ts";
import { isWorkingStatus } from "../../../../core/mixcode/multi-tab/types.ts";
import { stripAnsi } from "../../../../utils/ansi.ts";
import { formatCwdForFooter, formatTokens } from "../../components/footer.ts";
import { formatKeyText, keyDisplayText } from "../../components/keybinding-hints.ts";
import { queuedTabPreview } from "../../components/mixcode/follow-up/queue-preview.ts";
import { singleLinePreview } from "../../components/mixcode/home/home-model.ts";
import type { InlineWidgetTabState } from "../../components/mixcode/inline-widgets/inline-widgets.ts";
import { MixcodePromptEditor } from "../../components/mixcode/input-dock/prompt-editor.ts";
import {
	keepsStaleTabVisible,
	MIN_TABS_BEFORE_STALE_HIDE,
	partitionInlineTabs,
	RECENT_CHIP_RANKS,
	resolveTabBarWindow,
	TAB_HIDE_AFTER_MS,
	type TabBarItem,
	type TabBarMeasureOptions,
	type TabBarModel,
} from "../../components/mixcode/multi-tab/tab-bar.ts";
import { TAB_STATUS_GLYPHS, tabStatusGlyph } from "../../components/mixcode/multi-tab/tab-glyphs.ts";
import { formatActivityAge } from "../../components/mixcode/multi-tab/tab-jump.ts";
import type { ZenStatusMarker } from "../../components/mixcode/multi-tab/zen-status.ts";
import { TAB_BAR_MAX_ROWS_SHARE } from "../interactive-helpers.ts";
import { namespaceTspNode } from "./chat-projector.ts";
import { estimateTspViewportPx, sanitizeTuiRows, TSP_MOBILE_MAX_PX } from "./overlay-projector.ts";
import { resolveComposerModelIcon } from "./provider-icons.ts";
import { resolveAutocompleteItemIcon } from "./ui-icons.ts";
import { type TspWidgetItem, TspWidgetProjector } from "./widget-projector.ts";

export const TSP_TABS_NODE_ID = "mpi.tabs";
export const TSP_EDITOR_NODE_ID = "mpi.composer.editor";
export const TSP_AUTOCOMPLETE_OVERLAY_ID = "mpi.composer.autocomplete";
export const TSP_AUTOCOMPLETE_CLOSE_BTN_ID = `${TSP_AUTOCOMPLETE_OVERLAY_ID}.close`;
export const TSP_MODEL_CHIP_ID = "mpi.composer.model";
export const TSP_EFFORT_CHIP_ID = "mpi.composer.effort";
export const TSP_EXPAND_BTN_ID = "mpi.composer.expand";
export const TSP_SEND_BTN_ID = "mpi.composer.send";
export const TSP_STOP_BTN_ID = "mpi.composer.stop";
export const TSP_FOOTER_MORE_BTN_ID = "mpi.ft.more";

export interface TspTabPreview {
	readonly workdir?: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly elapsed?: string;
	readonly context?: string;
	readonly recentUser?: string;
}

export type TabPreviewReader = (id: string) => TspTabPreview | undefined;

const TAB_CHIP_PREFIX = `${TSP_TABS_NODE_ID}.tab.`;

const SUMMARY_STATUSES = [
	{ kind: "error", name: "x-circle", tone: "error", label: "Error" },
	{ kind: "waiting", name: "clock", tone: "warning", label: "Waiting" },
	{ kind: "running", name: "play", tone: "pending", label: "Running" },
	{ kind: "loading", tone: "muted", label: "Loading" },
	{ kind: "done", name: "check", tone: "success", label: "Unread done" },
] as const;

type HiddenTabKind = (typeof SUMMARY_STATUSES)[number]["kind"];
type Edge = "left" | "right";

function hiddenTabKind(item: TabBarItem): HiddenTabKind | undefined {
	if (item.status === "loading") return "loading";
	if (item.status === "error") return "error";
	if (item.waiting) return "waiting";
	if (isWorkingStatus(item.status)) return "running";
	if (item.unread) return "done";
	return undefined;
}

function previewLine(role: "title" | "status" | "meta" | "user", text: string, tone?: string) {
	return { k: "text", p: { text, role: `mpi.tab.preview.${role}`, ...(tone ? { tone } : {}) } };
}

// Hovercards are unaddressable prop trees, not TspNodes in the document diff.
function hovercard(title: string, lines: ReturnType<typeof previewLine>[]) {
	return { k: "col", p: { role: "mpi.tab.preview", gap: "xs" }, c: [previewLine("title", title), ...lines] };
}

function tabHovercard(title: string, status: string, tone?: string, preview?: TspTabPreview, lastActivityAt?: number) {
	const lines = [previewLine("status", status, tone)];
	if (preview?.workdir) lines.push(previewLine("meta", preview.workdir));
	if (preview?.model) lines.push(previewLine("meta", `Model: ${preview.model}`));
	if (preview?.thinking) lines.push(previewLine("meta", `Thinking: ${preview.thinking}`));
	if (preview?.elapsed) lines.push(previewLine("meta", `Elapsed: ${preview.elapsed}`));
	else if (lastActivityAt !== undefined)
		lines.push(previewLine("meta", `Last active: ${formatActivityAge(lastActivityAt)}`));
	if (preview?.context) lines.push(previewLine("meta", `Context: ${preview.context}`));
	const recentUser = singleLinePreview(preview?.recentUser);
	if (recentUser) lines.push(previewLine("user", stripAnsi(truncateToWidth(recentUser, 180, "…"))));
	return hovercard(title, lines);
}

function tabJumpHint(label: string): string {
	const key = keyDisplayText("app.tab.jump");
	return key ? `${label} (${key})` : label;
}

function isStaleOmittedTab(tab: TabBarItem, totalTabs: number, now: number): boolean {
	return (
		totalTabs > MIN_TABS_BEFORE_STALE_HIDE &&
		!keepsStaleTabVisible(tab) &&
		tab.lastActivityAt !== undefined &&
		now - tab.lastActivityAt > TAB_HIDE_AFTER_MS
	);
}

function buildOverflowCauseLine(
	rightOffscreenCount: number,
	omittedTabs: readonly TabBarItem[],
	totalTabs: number,
	now: number,
): string | undefined {
	if (omittedTabs.length === 0) return undefined;
	let staleCount = 0;
	for (const tab of omittedTabs) {
		if (isStaleOmittedTab(tab, totalTabs, now)) staleCount++;
	}
	const overLimitCount = omittedTabs.length - staleCount;
	const parts: string[] = [];
	if (rightOffscreenCount > 0) parts.push(`${rightOffscreenCount} off-screen right`);
	if (staleCount > 0) parts.push(`${staleCount} inactive >7d`);
	if (overLimitCount > 0) parts.push(`${overLimitCount} over strip limit`);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function buildOverflowChip(
	hiddenItems: readonly TabBarItem[],
	totalTabs: number,
	side: Edge,
	iconLimit: number,
	options?: {
		readonly omittedTabs?: readonly TabBarItem[];
		readonly rightOffscreenCount?: number;
		readonly now?: number;
	},
): TspNode {
	const count = hiddenItems.length;
	const omittedTabs = side === "right" ? (options?.omittedTabs ?? []) : [];
	const hasOmitted = omittedTabs.length > 0;
	const counts = { loading: 0, error: 0, waiting: 0, running: 0, done: 0 };
	for (const item of hiddenItems) {
		const kind = hiddenTabKind(item);
		if (kind) counts[kind]++;
	}
	const id = side === "left" ? "mpi.tabs.more.left" : "mpi.tabs.more";
	const heading = hasOmitted ? `${count} hidden ${count === 1 ? "tab" : "tabs"}` : `${count} hidden on the ${side}`;
	const causeLine = hasOmitted
		? buildOverflowCauseLine(options?.rightOffscreenCount ?? 0, omittedTabs, totalTabs, options?.now ?? Date.now())
		: undefined;
	const jump = tabJumpHint(`Show all ${totalTabs} tabs`);
	const statuses = SUMMARY_STATUSES.filter(({ kind }) => counts[kind] > 0);
	const details = statuses.map(({ label, kind }) => `${label}: ${counts[kind]}`);
	const icons = statuses.slice(0, iconLimit).map((status, index) => ({
		id: `${id}.${status.kind}`,
		k: status.kind === "loading" ? "spinner" : "icon",
		p: {
			...(status.kind === "loading" ? { style: "dots" } : { name: status.name }),
			role: "mpi.tab.status",
			tone: status.tone,
			aria: details[index],
		},
	}));
	const text = side === "left" ? `‹ ${count}` : hasOmitted ? `⋯ ${count} hidden` : `${count} ›`;
	const label = {
		id: `${id}.t`,
		k: "text",
		p: { text, role: "mpi.tab.more.text", wrap: "none" },
	};
	return {
		id,
		k: "row",
		p: {
			role: "mpi.tab.more",
			title: [heading, ...details, ...(causeLine ? [causeLine] : []), jump].join(" · "),
			hovercard: hovercard(heading, [
				...statuses.map(({ tone }, index) => previewLine("status", details[index]!, tone)),
				...(causeLine ? [previewLine("meta", causeLine)] : []),
				previewLine("meta", jump),
			]),
			actions: { click: hasOmitted ? "open-tab-jump:hidden" : "open-tab-jump" },
		},
		c: side === "left" ? [label, ...icons] : [...icons, label],
	};
}

const COMPACT_DOCK_COLS = 80;
const MAX_STATUS_MARKERS = 5;
const AUTOCOMPLETE_WINDOW_SIZE = 12;
const TSP_TABBAR_MAX_ROWS_CAP = 2;

function approxTabSansPx(text: string, weight: "regular" | "medium" | "bold" = "regular"): number {
	let px = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		if (code > 0x2e7f) {
			px += 12.6;
		} else if (
			ch === "i" ||
			ch === "l" ||
			ch === "I" ||
			ch === "j" ||
			ch === "!" ||
			ch === "|" ||
			ch === "." ||
			ch === "," ||
			ch === ":" ||
			ch === ";" ||
			ch === "'" ||
			ch === "`" ||
			ch === " "
		) {
			px += 3.25;
		} else if (
			ch === "t" ||
			ch === "r" ||
			ch === "f" ||
			ch === "1" ||
			ch === "/" ||
			ch === "(" ||
			ch === ")" ||
			ch === "[" ||
			ch === "]"
		) {
			px += 4.3;
		} else if (ch === "-") {
			px += 5.25;
		} else if (ch === "W" || ch === "⋯") {
			px += 11.7;
		} else if (ch === "m" || ch === "w" || ch === "M" || ch === "@" || ch === "%") {
			px += 10.7;
		} else if ((code >= 65 && code <= 90) || (code >= 48 && code <= 57)) {
			px += 8.4;
		} else {
			px += 6.95;
		}
	}
	const mult = weight === "bold" ? 1.06 : weight === "medium" ? 1.025 : 1;
	return Math.ceil(px * mult);
}

const TSP_TAB_MEASURE = {
	gap: 4,
	edgeHintsOnly: true,
	pinnedHomeRail: true,
	chipWidth(item: TabBarItem, isActive: boolean) {
		const hasStatus = item.status !== "idle" || item.waiting || item.unread;
		const bold = isActive || tabStatusGlyph(item.status, item.unread, item.waiting) === TAB_STATUS_GLYPHS.done;
		const recent = !isActive && item.recentRank >= 0 && item.recentRank < RECENT_CHIP_RANKS;
		const weight = bold ? "bold" : recent ? "medium" : "regular";
		const iconCount = Number(Boolean(hasStatus)) + Number(item.keepAlive === true);
		return approxTabSansPx(item.title, weight) + (isActive ? 20 : 16) + iconCount * (13 + 6);
	},
	homeWidth(label: string, compact: boolean, active: boolean) {
		// Include the 12px rail padding + divider + gap allowance beyond `gap`.
		if (compact) return 26 + 12;
		return approxTabSansPx(label, active ? "bold" : "medium") + (active ? 20 : 16) + 12 + 6 + 12;
	},
	overflowWidth(count: number, icons: number) {
		// The window search needs monotone widths, including transitions like 19 → 20.
		return count > 0 ? 16 + 11 + Math.ceil(String(count).length * 8) + icons * (13 + 5) + this.gap : 0;
	},
	omittedOverflowWidth(count: number, icons: number) {
		// Monotone width for `⋯ N hidden` (+ optional status summary icons).
		return count > 0 ? 16 + 12 + 38 + Math.ceil(String(count).length * 8) + icons * (13 + 5) + this.gap : 0;
	},
};

const MIN_CLIPPED_ACTIVE_PX = 140;

const MAX_EDGE_ICONS = 2;

// Each edge grows by one icon at the first occurrence of each distinct status.
// Cache those thresholds so trying more windows never rescans the hidden tabs.
function edgeThresholds(tabs: readonly TabBarItem[], side: Edge, seededKinds?: ReadonlySet<HiddenTabKind>): number[] {
	const thresholds: number[] = [];
	const seen = new Set<HiddenTabKind>(seededKinds);
	if (seen.size >= MAX_EDGE_ICONS) return thresholds;
	for (let count = 1; count <= tabs.length; count++) {
		const kind = hiddenTabKind(tabs[side === "left" ? count - 1 : tabs.length - count]!);
		if (!kind || seen.has(kind)) continue;
		seen.add(kind);
		thresholds.push(count);
		if (seen.size >= MAX_EDGE_ICONS) break;
	}
	return thresholds;
}

function tabBarMeasure(
	model: TabBarModel,
	inlineTabs: readonly TabBarItem[],
	omittedTabs: readonly TabBarItem[],
): TabBarMeasureOptions {
	const thresholds: Partial<Record<Edge, number[]>> = {};
	const omittedKinds = new Set<HiddenTabKind>();
	for (const tab of omittedTabs) {
		const kind = hiddenTabKind(tab);
		if (!kind) continue;
		omittedKinds.add(kind);
		if (omittedKinds.size >= MAX_EDGE_ICONS) break;
	}
	const omittedCount = omittedTabs.length;
	return {
		...TSP_TAB_MEASURE,
		homeWidth: (label, compact) => TSP_TAB_MEASURE.homeWidth(label, compact, model.activeId === model.home?.id),
		overflowWidth(side, count) {
			if (side === "right" && omittedCount > 0) {
				thresholds.right ??= edgeThresholds(inlineTabs, "right", omittedKinds);
				let icons = omittedKinds.size;
				for (const threshold of thresholds.right) {
					if (threshold <= count) icons++;
				}
				return TSP_TAB_MEASURE.omittedOverflowWidth(count + omittedCount, icons);
			}
			if (count <= 0) return 0;
			thresholds[side] ??= edgeThresholds(inlineTabs, side);
			let icons = 0;
			for (const threshold of thresholds[side]) {
				if (threshold <= count) icons++;
			}
			return TSP_TAB_MEASURE.overflowWidth(count, icons);
		},
	};
}

export interface DockProjectorInput {
	readonly session: AgentSession;
	readonly tabId?: string;
	readonly footerData: ReadonlyFooterDataProvider;
	readonly tabBarModel?: TabBarModel;
	readonly getTabPreview?: TabPreviewReader;
	readonly editor: EditorComponent;
	readonly workingMessage?: string;
	readonly workingStartedAtMs?: number;
	readonly pendingMessages?: readonly DockQueueItem[];
	readonly inlineWidgets?: readonly TspWidgetItem[];
	readonly inlineWidgetState?: InlineWidgetTabState;
	readonly hasWidgets?: boolean;
	readonly widgetCount?: number;
	readonly widgetDrawerOpen?: boolean;
	/** Effective dock width in cols after subtracting any open side-by-side widget drawer. */
	readonly availableDockCols?: number;
	readonly isBusy?: boolean;
	readonly composerFocused: boolean;
	readonly sendableOverride?: boolean;
	readonly context: TspRenderContext;
}

export interface DockProjectionResult {
	readonly dockNodes: readonly TspNode[];
	readonly tabBarNode?: TspNode;
	/** Number of visible rows in the top floating tab bar (0 when hidden). */
	readonly tabBarRows: number;
	readonly caretOverlay?: TspNode;
	readonly focusId: string | null;
}

export type TspAutocompleteSelectMode = "confirm" | "fill";

export interface DockEventHandlers {
	readonly onSelectTab: (tabId: string) => void;
	readonly onSetTabKeepAlive?: (tabId: string, enabled: boolean) => void;
	readonly onOpenTabJump?: (options?: { focusHidden?: boolean }) => void;
	readonly onSendPrompt: (text: string) => void;
	readonly onSelectAutocomplete?: (index: number, mode?: TspAutocompleteSelectMode) => void;
	readonly onDismissAutocomplete?: () => void;
	readonly onOpenModelPicker?: () => void;
	readonly onOpenThinkingPicker?: () => void;
	readonly onOpenWorkdirPicker?: () => void;
	readonly onStopTurn?: () => void;
	readonly onEditQueue?: () => void;
	readonly onToggleWidgetDrawer?: () => void;
	readonly onToggleWidgetCollapsed?: (key: string, collapsed: boolean) => void;
	readonly onOpenDraftEditor?: () => void;
	readonly onOpenStatusSheet?: () => void;
	readonly onExitVimMode?: () => void;
}

function buildTabStatusNode(tabNodeId: string, item: TabBarItem) {
	if (item.status === "loading") {
		return {
			id: `${tabNodeId}.sp`,
			k: "spinner",
			p: { style: "dots", role: "mpi.tab.status", tone: "muted", aria: "Loading" },
		};
	}
	if (item.status === "error") {
		return {
			id: `${tabNodeId}.st`,
			k: "icon",
			p: { name: "x-circle", role: "mpi.tab.status", tone: "error", aria: "Error" },
		};
	}
	if (item.waiting) {
		return {
			id: `${tabNodeId}.st`,
			k: "icon",
			p: { name: "clock", role: "mpi.tab.status", tone: "warning", aria: "Waiting" },
		};
	}
	if (isWorkingStatus(item.status)) {
		return {
			id: `${tabNodeId}.sp`,
			k: "spinner",
			p: {
				style: "orbit",
				role: "mpi.tab.status",
				tone: "pending",
				aria: item.status === "thinking" ? "Thinking" : "Running",
			},
		};
	}
	if (item.unread || item.status === "done") {
		return {
			id: `${tabNodeId}.st`,
			k: "icon",
			p: { name: "check", role: "mpi.tab.status", tone: "success", aria: "Completed" },
		};
	}
	return undefined;
}

function buildStatusMarkerNodes(prefix: string, markers: readonly ZenStatusMarker[]): TspNode[] {
	const shown = markers.slice(0, MAX_STATUS_MARKERS);
	const children: TspNode[] = [];
	for (let i = 0; i < shown.length; i++) {
		const marker = shown[i]!;
		const id = `${prefix}.m.${i}`;
		switch (marker) {
			case "working":
				children.push({
					id,
					k: "spinner",
					p: { style: "orbit", role: "mpi.tab.status", tone: "pending", aria: "Running" },
				});
				break;
			case "waiting":
				children.push({
					id,
					k: "icon",
					p: { name: "bell", role: "mpi.tab.status", tone: "warning", aria: "Waiting" },
				});
				break;
			case "error":
				children.push({
					id,
					k: "icon",
					p: { name: "x-circle", role: "mpi.tab.status", tone: "error", aria: "Error" },
				});
				break;
			case "done":
				children.push({
					id,
					k: "icon",
					p: { name: "check", role: "mpi.tab.status", tone: "success", aria: "Completed" },
				});
				break;
		}
	}
	const overflow = markers.length - shown.length;
	if (overflow > 0) {
		children.push({
			id: `${prefix}.more`,
			k: "text",
			p: { text: `+${overflow}`, role: "mpi.tab.more.text", wrap: "none" },
		});
	}
	return children;
}

function buildTabChipNode(tab: TabBarItem, activeId: string, preview: TspTabPreview | undefined): TspNode {
	const tabNodeId = `${TAB_CHIP_PREFIX}${tab.id}`;
	const isActive = activeId === tab.id;
	const isRecent = !isActive && tab.recentRank >= 0 && tab.recentRank < RECENT_CHIP_RANKS;
	const glyph = tabStatusGlyph(tab.status, tab.unread, tab.waiting === true);
	const completed = glyph === TAB_STATUS_GLYPHS.done;
	const statusNode = buildTabStatusNode(tabNodeId, tab);
	const children: TspNode[] = [];
	if (statusNode) children.push(statusNode);
	if (tab.keepAlive) {
		children.push({
			id: `${tabNodeId}.keep-alive`,
			k: "icon",
			p: { name: "pin", role: "mpi.tab.status", tone: "accent", aria: "Keep alive" },
		});
	}
	const titleRole = completed ? (tab.color ? "mpi.tab.title.bold" : "mpi.tab.title.done") : "mpi.tab.title";
	children.push({
		id: `${tabNodeId}.t`,
		k: "text",
		p: { text: tab.title, role: titleRole, wrap: "none" },
	});
	const statusTone =
		tab.status === "loading"
			? "muted"
			: tab.status === "error"
				? "error"
				: tab.waiting === true
					? "warning"
					: isWorkingStatus(tab.status)
						? "pending"
						: completed
							? "success"
							: undefined;
	const role = isActive ? "mpi.tab.active" : isRecent ? "mpi.tab.recent" : "mpi.tab";
	return {
		id: tabNodeId,
		k: "row",
		p: {
			role,
			actions: {
				click: `select-tab:${tab.id}`,
				menu: [{ id: "keep-alive", label: "Keep alive", checked: tab.keepAlive === true }],
			},
			...(statusTone ? { tone: statusTone } : {}),
			...(tab.color ? { mark: `tab-color-${tab.color}` } : {}),
			title: tab.title,
			hovercard: tabHovercard(
				tab.title,
				statusNode?.p.aria ?? "Idle",
				statusTone,
				preview,
				isWorkingStatus(tab.status) || tab.status === "loading" ? undefined : tab.lastActivityAt,
			),
		},
		c: children,
	};
}

export interface BuiltTabBar {
	readonly node?: TspNode;
	readonly rows: number;
}

export interface BuildTabBarOptions {
	/**
	 * True when mounted on Tern's `mode: "screen"` cover surface (`.tv-cover`),
	 * which already applies `inset: var(--tv-py) var(--tv-px)` around its `layer`.
	 */
	readonly screenSurface?: boolean;
}

/**
 * Reusable Multi-Tab strip pinned to the top of `layer`, shared by Chat (`inline`) and Home (`screen`).
 * Uses the same multi-row packing, Home abbreviation, contiguous windowing around the active tab,
 * and left/right overflow counts as the TUI `TabBar`.
 */
export function buildTabBar(
	tabBarModel: TabBarModel | undefined,
	context?: TspRenderContext,
	getTabPreview?: TabPreviewReader,
	options?: BuildTabBarOptions,
): BuiltTabBar {
	if (!tabBarModel) return { rows: 0 };
	let inner: TspNode | undefined;
	let rowCount = 0;

	if (tabBarModel.zen) {
		const zenNodes: TspNode[] = [
			{
				id: "mpi.tabs.zen",
				k: "row",
				p: {
					role: "mpi.tab.active",
					title: tabJumpHint("Show all tabs"),
					actions: { click: "open-tab-jump" },
				},
				c: [{ id: "mpi.tabs.zen.t", k: "text", p: { text: "ZEN", role: "mpi.tab.title", wrap: "none" } }],
			},
		];
		if (tabBarModel.zen.statusMarkers.length > 0) {
			zenNodes.push({
				id: "mpi.tabs.zen.bg",
				k: "row",
				p: {
					role: "mpi.tab.more",
					title: tabJumpHint("Background tabs"),
					actions: { click: "open-tab-jump" },
				},
				c: buildStatusMarkerNodes("mpi.tabs.zen.bg", tabBarModel.zen.statusMarkers),
			});
		}
		inner = {
			id: TSP_TABS_NODE_ID,
			k: "row",
			p: { role: "mpi.tabbar", gap: "none" },
			c: zenNodes,
		};
		rowCount = 1;
	} else if (tabBarModel.compact) {
		if (tabBarModel.compact.statusMarkers.length > 0) {
			inner = {
				id: TSP_TABS_NODE_ID,
				k: "row",
				p: { role: "mpi.tabbar", gap: "none" },
				c: [
					{
						id: "mpi.tabs.compact.bg",
						k: "row",
						p: {
							role: "mpi.tab.more",
							title: tabJumpHint("Background tabs"),
							actions: { click: "open-tab-jump" },
						},
						c: buildStatusMarkerNodes("mpi.tabs.compact.bg", tabBarModel.compact.statusMarkers),
					},
				],
			};
			rowCount = 1;
		}
	} else {
		const cell = context?.capabilities.cell;
		// Tern reports `cell` in physical pixels (scaled by both DPR and terminal font zoom), while the
		// TSP surface scales by `--sf-zoom = font/13`. Using `16.8 * (w/h)` cancels both DPR and font
		// zoom into unzoomed surface CSS px; `.tv`'s ~20px horizontal grid inset offsets most of the
		// tabbar's 28px horizontal padding, leaving a net ~14px inset.
		const effectiveCellW =
			cell && typeof cell.w === "number" && cell.w > 0 && typeof cell.h === "number" && cell.h > 0
				? Math.min(7.82, Math.max(5.5, 16.8 * (cell.w / cell.h)))
				: 7.82;
		const cols = context?.cols ?? 120;
		const availablePx = Math.max(1, Math.floor(cols * effectiveCellW) - 14);
		const defaultMaxRows = Math.max(1, Math.floor((context?.rows ?? 30) * TAB_BAR_MAX_ROWS_SHARE));
		const maxRows = Math.max(1, Math.min(tabBarModel.maxRows ?? defaultMaxRows, TSP_TABBAR_MAX_ROWS_CAP));
		const now = Date.now();
		const partition = partitionInlineTabs(tabBarModel, now);
		const { inlineTabs, omittedTabs } = partition;
		const totalTabs = tabBarModel.tabs.length;
		const measure = tabBarMeasure(tabBarModel, inlineTabs, omittedTabs);
		const layout = resolveTabBarWindow(tabBarModel, availablePx, maxRows, measure, partition);
		let { rows, hiddenLeft, hiddenRight, compactHome } = layout;
		let showHome = true;
		let showOmitted = omittedTabs.length > 0;
		let rightHintRow = Math.max(0, rows.length - 1);
		let useFullWidthClippedRows = false;
		let activeTitleClipped = false;
		if (layout.activeClipped) {
			const home = tabBarModel.home;
			const compactHomePx = home ? measure.homeWidth(home.label, true) + measure.gap : 0;
			let homePx = home ? measure.homeWidth(home.label, compactHome) + measure.gap : 0;
			const rightHintPx =
				omittedTabs.length > 0
					? TSP_TAB_MEASURE.omittedOverflowWidth(hiddenRight + omittedTabs.length, 0)
					: TSP_TAB_MEASURE.overflowWidth(hiddenRight, 0);
			const hintsPx = TSP_TAB_MEASURE.overflowWidth(hiddenLeft, 0) + rightHintPx;
			const activePx = measure.chipWidth(rows[0]![0]!, true);
			if (home?.id === tabBarModel.activeId) {
				rows = [[]];
				hiddenRight = inlineTabs.length;
			} else if (homePx + activePx + hintsPx > availablePx) {
				if (maxRows > 1 && (home || hintsPx > 0)) {
					// Give the mega-long active title the full width of row 2 instead of narrowing it behind the rail.
					rows = [[], ...rows];
					useFullWidthClippedRows = true;
					activeTitleClipped = activePx > availablePx;
				} else {
					if (home && !compactHome && compactHomePx + MIN_CLIPPED_ACTIVE_PX <= availablePx) {
						compactHome = true;
						homePx = compactHomePx;
					}
					if (homePx + hintsPx + MIN_CLIPPED_ACTIVE_PX <= availablePx) {
						showHome = home !== undefined;
						activeTitleClipped = activePx > availablePx - homePx - hintsPx;
					} else if (home && homePx + MIN_CLIPPED_ACTIVE_PX <= availablePx) {
						showHome = true;
						hiddenLeft = 0;
						hiddenRight = 0;
						showOmitted = false;
						activeTitleClipped = activePx > availablePx - homePx;
					} else {
						showHome = false;
						hiddenLeft = 0;
						hiddenRight = 0;
						showOmitted = false;
						activeTitleClipped = activePx > availablePx;
					}
				}
			}
			rightHintRow = 0;
		}

		let homeNode: TspNode | undefined;
		if (tabBarModel.home && showHome) {
			const homeId = tabBarModel.home.id;
			const isActive = tabBarModel.activeId === homeId;
			const iconOnly = compactHome && !isActive;
			const homeChildren: TspNode[] = [
				{
					id: `${TSP_TABS_NODE_ID}.home.ico`,
					k: "icon",
					p: {
						name: "pi-mark",
						role: "mpi.tab.home-icon",
						tone: "accent",
					},
				},
			];
			if (!iconOnly) {
				homeChildren.push({
					id: `${TSP_TABS_NODE_ID}.home.t`,
					k: "text",
					p: { text: tabBarModel.home.label, role: "mpi.tab.title", wrap: "none" },
				});
			}
			homeNode = {
				id: `${TSP_TABS_NODE_ID}.home`,
				k: "row",
				p: {
					role: isActive ? "mpi.tab.active" : "mpi.tab.home",
					...(iconOnly ? { mark: "icon-only" } : {}),
					actions: { click: `select-tab:${homeId}` },
					title: tabBarModel.home.label,
					hovercard: hovercard(tabBarModel.home.label, [previewLine("meta", `${totalTabs} tabs`)]),
				},
				c: homeChildren,
			};
		}

		const iconLimit = layout.activeClipped ? 0 : MAX_EDGE_ICONS;
		const effectiveOmitted = showOmitted ? omittedTabs : [];
		const hasRightChip = hiddenRight > 0 || effectiveOmitted.length > 0;
		const effectiveRows = rows.length > 0 ? rows : homeNode || hasRightChip ? [[]] : [];
		const useLeftRail = Boolean(homeNode) && effectiveRows.length > 1 && !useFullWidthClippedRows;
		const rowNodes = effectiveRows.map((items, index) => {
			const nodes: TspNode[] = [];
			if (index === 0 && homeNode && !useLeftRail) nodes.push(homeNode);
			if (index === 0 && hiddenLeft > 0) {
				nodes.push(buildOverflowChip(inlineTabs.slice(0, hiddenLeft), totalTabs, "left", iconLimit));
			}
			for (const tab of items) {
				nodes.push(buildTabChipNode(tab, tabBarModel.activeId, getTabPreview?.(tab.id)));
			}
			if (index === rightHintRow && hasRightChip) {
				const rightOffscreen = hiddenRight > 0 ? inlineTabs.slice(inlineTabs.length - hiddenRight) : [];
				const rightHiddenItems =
					effectiveOmitted.length > 0 ? [...rightOffscreen, ...effectiveOmitted] : rightOffscreen;
				nodes.push(
					buildOverflowChip(rightHiddenItems, totalTabs, "right", iconLimit, {
						omittedTabs: effectiveOmitted,
						rightOffscreenCount: hiddenRight,
						now,
					}),
				);
			}
			return nodes;
		});
		rowCount = rowNodes.length;
		const topChildren: TspNode[] =
			rowCount > 1
				? [
						...(useLeftRail && homeNode
							? [
									{
										id: `${TSP_TABS_NODE_ID}.rail`,
										k: "col" as const,
										p: { role: "mpi.tabbar.rail" },
										c: [homeNode],
									},
								]
							: []),
						{
							id: `${TSP_TABS_NODE_ID}.rows`,
							k: "col",
							p: { role: "mpi.tabbar.rows" },
							c: rowNodes.map((nodes, index) => ({
								id: `${TSP_TABS_NODE_ID}.row.${index}`,
								k: "row",
								p: { role: "mpi.tabbar.row" },
								c: nodes,
							})),
						},
					]
				: (rowNodes[0] ?? []);

		if (topChildren.length > 0) {
			inner = {
				id: TSP_TABS_NODE_ID,
				k: "row",
				p: {
					role: "mpi.tabbar",
					...(activeTitleClipped ? { mark: "clipped" } : {}),
				},
				c: topChildren,
			};
		}
	}

	if (!inner) return { rows: 0 };
	return {
		node: {
			id: "mpi.tabbar.wrap",
			k: "row",
			p: {
				role: "mpi.tabbar.wrap",
				...(options?.screenSurface ? { mark: "screen" } : {}),
			},
			c: [inner],
		},
		rows: rowCount,
	};
}

type Activity = "working" | "thinking" | "shell" | "compacting" | "retry";

const CONTEXT_BAR_ID = "mpi.composer.context.bar";
const tokenCount = new Intl.NumberFormat("en-US");
const CONTEXT_WARNING_PERCENT = 85;

function contextMeter(
	session: AgentSession,
	usage: NonNullable<ReturnType<AgentSession["getContextUsage"]>>,
	percent: number | undefined,
	trackPx: number,
) {
	const { tokens, contextWindow } = usage;
	const label = percent === undefined ? "?" : `${Math.round(percent)}%`;
	const used = tokens === null ? "?" : tokenCount.format(tokens);
	const total = formatTokens(contextWindow).toUpperCase();
	// Tern suppresses the separate total near the end of the track.
	const combined = percent !== undefined && percent >= CONTEXT_WARNING_PERCENT;
	let title = `Context: ${used} / ${tokenCount.format(contextWindow)} tokens · ${label}`;
	const marks = [];
	if (session.autoCompactionEnabled) {
		const threshold = Math.max(0, contextWindow - session.settingsManager.getCompactionReserveTokens(session.model));
		const at = threshold / contextWindow;
		const detail = `Auto-compact above ${tokenCount.format(threshold)} tokens · ${Number((at * 100).toFixed(1))}%`;
		title += `\n${detail}`;
		// Keep the mark clear of the 32px usage label and the right-aligned capacity.
		const labelX = Math.max(16, Math.min(trackPx - 56, ((percent ?? 0) / 100) * trackPx));
		const endClearance = combined ? 88 : 42;
		if ((1 - at) * trackPx >= endClearance && Math.abs(at * trackPx - labelX) >= 25) {
			marks.push({ at, icon: "context.compaction", title: detail });
		}
	}
	return {
		...(combined ? { label: `${label} · ${total}`, mark: "combined" } : { label, total }),
		title,
		aria: title,
		actions: { click: "toggle-context" },
		...(marks.length ? { marks } : {}),
	};
}

export interface ComposerSectionInput {
	readonly meter?: ReturnType<typeof contextMeter>;
	readonly activity?: Activity;
	readonly editor: EditorComponent;
	readonly editorNodeId: string;
	readonly modelLabel?: string;
	readonly modelProvider?: string;
	readonly modelIcon?: string;
	readonly thinkingLevel?: string;
	readonly usageLabel?: string;
	readonly usagePercent?: number;
	readonly usageWarning?: boolean;
	readonly usageError?: boolean;
	readonly isStreaming?: boolean;
	readonly hasWidgets?: boolean;
	readonly widgetCount?: number;
	readonly widgetDrawerOpen?: boolean;
	readonly availableDockCols?: number;
	readonly composerFocused: boolean;
	readonly sendableOverride?: boolean;
	readonly placeholderFallback?: string;
	readonly context: TspRenderContext;
}

export interface ComposerSectionResult {
	readonly node: TspNode;
	/** Optional composer toolbar mounted directly below a custom extension editor. */
	readonly barNode?: TspNode;
	readonly caretOverlay?: TspNode;
	readonly focusId: string | null;
}

interface VimNavBarInput {
	readonly draftText: string;
	readonly usageLabel?: string;
	readonly usagePercent?: number;
	readonly usageWarning?: boolean;
	readonly usageError?: boolean;
	readonly isStreaming?: boolean;
}

const VIM_SHORTCUT_HINTS: readonly { readonly id: string; readonly key: string; readonly label: string }[] = [
	{ id: "scroll", key: "j/k", label: "scroll" },
	{ id: "page", key: "⌃u/d", label: "page" },
	{ id: "edge", key: "gg/G", label: "top/end" },
	{ id: "prompt", key: "→/⇧→", label: "prompts" },
];

/** Single-line flat Vim transcript navigation bar replacing the full composer in Vim mode. */
function buildVimNavBarNode(input: VimNavBarInput): TspNode {
	const { draftText, usageLabel, usagePercent, usageWarning, usageError, isStreaming } = input;
	const children: TspNode[] = [
		{
			id: "mpi.vim.badge",
			k: "text",
			p: {
				text: "VIM",
				role: "mpi.vim.badge",
				wrap: "none",
			},
		},
		{
			id: "mpi.vim.sep",
			k: "spacer",
			p: { role: "mpi.vim.sep", size: "xs" },
		},
		{
			id: "mpi.vim.hints",
			k: "row",
			p: { role: "mpi.vim.hints", gap: "md" },
			c: VIM_SHORTCUT_HINTS.map((hint) => ({
				id: `mpi.vim.hint.${hint.id}`,
				k: "row",
				p: { role: "mpi.vim.hint", gap: "sm" },
				c: [
					{
						id: `mpi.vim.hint.${hint.id}.k`,
						k: "text",
						p: { text: hint.key, role: "mpi.vim.kbd", wrap: "none" },
					},
					{
						id: `mpi.vim.hint.${hint.id}.l`,
						k: "text",
						p: { text: hint.label, role: "mpi.vim.label", wrap: "none" },
					},
				],
			})),
		},
	];

	const trimmedDraft = draftText.trim();
	if (trimmedDraft.length > 0) {
		const charCount = Array.from(trimmedDraft).length;
		children.push({
			id: "mpi.vim.draft",
			k: "text",
			p: {
				text: `Draft saved (${charCount})`,
				role: "mpi.vim.draft",
				wrap: "none",
				title: trimmedDraft.slice(0, 120),
			},
		});
	}

	const rightChildren: TspNode[] = [];
	if (usageLabel) {
		const ratio = usagePercent !== undefined ? Math.max(0, Math.min(1, usagePercent / 100)) : 0;
		const ringTone = usageError ? "error" : usageWarning ? "warning" : "accent";
		rightChildren.push({
			id: "mpi.vim.usage",
			k: "row",
			p: {
				role: "mpi.vim.usage",
				gap: "sm",
				title: `Context: ${usageLabel}`,
			},
			c: [
				{
					id: "mpi.vim.usage.t",
					k: "text",
					p: {
						text: usageLabel,
						tone: usageError ? "error" : usageWarning ? "warning" : "muted",
						wrap: "none",
					},
				},
				{
					id: "mpi.vim.context",
					k: "meter",
					p: {
						style: "ring",
						size: "md",
						value: ratio,
						thresholds: { warn: 0.85, bad: 0.95 },
						tone: ringTone,
						title: `Context: ${usageLabel}`,
					},
				},
			],
		});
	}

	if (isStreaming) {
		rightChildren.push({
			id: TSP_STOP_BTN_ID,
			k: "button",
			p: {
				role: "omp.composer.stop",
				text: "Stop",
				title: "Stop (Esc)",
				actions: { click: "stop-turn" },
			},
		});
	}

	rightChildren.push({
		id: "mpi.vim.exit",
		k: "row",
		p: {
			role: "mpi.vim.exit",
			gap: "xs",
			actions: { click: "exit-vim" },
			title: "Exit Vim mode (q)",
		},
		c: [
			{
				id: "mpi.vim.exit.k",
				k: "text",
				p: { text: "q", role: "mpi.vim.exit.key", wrap: "none" },
			},
			{
				id: "mpi.vim.exit.t",
				k: "text",
				p: { text: "Exit", role: "mpi.vim.exit.text", wrap: "none" },
			},
		],
	});

	children.push({
		id: "mpi.vim.right",
		k: "row",
		p: { role: "mpi.vim.right", gap: "md" },
		c: rightChildren,
	});

	return {
		id: "mpi.composer.vim",
		k: "row",
		p: {
			role: "mpi.vim.bar",
			gap: "md",
			...(isStreaming ? { tone: "pending" } : {}),
		},
		c: children,
	};
}

/** Build Tern's native `omp.editor` floating glass composer card with inner toolbar. */
export function buildComposerSection(input: ComposerSectionInput): ComposerSectionResult {
	const {
		editor,
		editorNodeId,
		modelLabel,
		modelProvider,
		modelIcon,
		thinkingLevel,
		usageLabel,
		usagePercent,
		usageWarning,
		usageError,
		isStreaming,
		hasWidgets,
		widgetCount,
		widgetDrawerOpen,
		availableDockCols,
		composerFocused,
		sendableOverride,
		placeholderFallback,
		context,
	} = input;

	const dockCols = availableDockCols ?? context.cols;
	const compact = dockCols < COMPACT_DOCK_COLS;
	const isPromptEditor = editor instanceof MixcodePromptEditor;
	const snap = isPromptEditor ? editor.getTspEditorSnapshot() : undefined;
	const draftText = snap ? snap.text : editor.getText();

	// Collapse the composer into a single-line flat Vim nav bar while in Vim mode.
	if (snap?.vimMode) {
		return {
			node: buildVimNavBarNode({
				draftText,
				usageLabel,
				usagePercent,
				usageWarning,
				usageError,
				isStreaming,
			}),
			focusId: null,
		};
	}

	const sendable = snap
		? snap.autocomplete
			? false
			: (sendableOverride ?? snap.sendable)
		: (sendableOverride ?? true);
	const barChildren: TspNode[] = [];

	if (modelLabel) {
		const modelTitle = modelProvider
			? `${modelProvider} / ${modelLabel} · Switch model (/model)`
			: compact
				? `${modelLabel} · Switch model (/model)`
				: "Switch model (/model)";
		barChildren.push({
			id: TSP_MODEL_CHIP_ID,
			k: "row",
			p: {
				role: "omp.composer.model",
				composerPart: "model",
				actions: { click: "open-model" },
				title: modelTitle,
			},
			c: [
				{ id: `${TSP_MODEL_CHIP_ID}.ic`, k: "icon", p: { name: modelIcon ?? "sparkles" } },
				{ id: `${TSP_MODEL_CHIP_ID}.t`, k: "text", p: { text: modelLabel } },
				{ id: `${TSP_MODEL_CHIP_ID}.ch`, k: "icon", p: { name: "chev" } },
			],
		});
	}

	if (thinkingLevel) {
		const effortChildren: TspNode[] = [];
		if (dockCols >= 55 && context.capabilities.kinds.has("effort")) {
			effortChildren.push({
				id: `${TSP_EFFORT_CHIP_ID}.g`,
				k: "effort",
				p: { level: thinkingLevel },
			});
		}
		effortChildren.push({ id: `${TSP_EFFORT_CHIP_ID}.t`, k: "text", p: { text: thinkingLevel } });
		barChildren.push({
			id: TSP_EFFORT_CHIP_ID,
			k: "row",
			p: {
				role: "omp.composer.effort",
				composerPart: "effort",
				actions: { click: "open-thinking" },
				title: "Change thinking level (/thinking)",
			},
			c: effortChildren,
		});
	}

	if (hasWidgets) {
		const count = widgetCount ?? 0;
		const label = count > 1 ? `Widgets (${count})` : "Widgets";
		barChildren.push({
			id: "mpi.composer.widgets",
			k: "button",
			p: {
				icon: "sidebar",
				...(compact ? { aria: label } : { text: label }),
				...(widgetDrawerOpen ? { mark: "active" } : {}),
				size: "sm",
				title: "Toggle widgets drawer (→)",
				actions: { click: "toggle-widgets" },
			},
		});
	}

	if (usageLabel && !(snap && input.meter)) {
		const percentage = usagePercent === undefined ? "?" : `${Math.round(usagePercent)}%`;
		const warning = usageError ? "Near limit" : usageWarning ? "High usage" : undefined;
		const title = warning ? `Context: ${usageLabel} · ${warning}` : `Context: ${usageLabel}`;
		barChildren.push({
			id: "mpi.composer.usage",
			k: "row",
			p: { role: "mpi.composer.usage", composerPart: "usage", title, aria: title },
			c: [{ id: "mpi.composer.usage.t", k: "text", p: { text: compact ? percentage : usageLabel, wrap: "none" } }],
		});
	}

	if (snap) {
		barChildren.push({
			id: TSP_EXPAND_BTN_ID,
			k: "button",
			p: {
				icon: "expand",
				size: "sm",
				variant: "quiet",
				aria: "Expand editor",
				title: "Expand editor",
				actions: { click: "open-draft-editor" },
			},
		});
	}

	if (isStreaming) {
		barChildren.push({
			id: TSP_STOP_BTN_ID,
			k: "button",
			p: {
				role: "omp.composer.stop",
				text: "Stop",
				title: "Stop (Esc)",
				actions: { click: "stop-turn" },
			},
		});
	} else {
		const canSend = sendable && draftText.trim().length > 0;
		const submitKey = getKeybindings().getKeys("tui.input.submit")[0];
		barChildren.push({
			id: TSP_SEND_BTN_ID,
			k: "row",
			p: {
				role: "omp.composer.send",
				title: submitKey ? `Send (${formatKeyText(submitKey, { capitalize: true })})` : "Send",
				...(canSend ? { actions: { click: "send-prompt" } } : { disabled: true }),
			},
			c: [
				...(submitKey ? [{ id: `${TSP_SEND_BTN_ID}.k`, k: "kbd", p: { keys: submitKey.split(/\+(?=.)/) } }] : []),
				{ id: `${TSP_SEND_BTN_ID}.ic`, k: "icon", p: { name: "arrow-up", role: "mpi.composer.send.ic" } },
			],
		});
	}

	const barNode: TspNode = {
		id: "mpi.composer.bar",
		k: "row",
		p: {
			role: "omp.composer.bar",
			composerPart: "bar",
			responsive: false,
			...(compact ? { mark: dockCols < 55 ? "narrow" : "compact" } : {}),
			hostChips: [],
		},
		c: barChildren,
	};

	if (!snap) {
		const cols = Math.max(20, Math.min(dockCols - 4, 88));
		const id = "mpi.composer.custom";
		const rendered = projectTspComponent(editor, context, cols, "display")?.renderTsp(context);
		if (rendered) {
			const nodes = Array.isArray(rendered) ? (rendered as readonly TspNode[]) : [rendered as TspNode];
			if (nodes.length > 0) {
				return {
					node: {
						id,
						k: "col",
						p: { composerPart: "composer" },
						c: nodes.map((child) => namespaceTspNode(child, `${id}.`)),
					},
					barNode,
					focusId: null,
				};
			}
		}
		const lines = sanitizeTuiRows(editor.render(cols));
		return {
			node: {
				id,
				k: "rows",
				p: { lines, cols, composerPart: "composer" },
			},
			barNode,
			focusId: null,
		};
	}

	const focusId = composerFocused ? editorNodeId : null;
	const lineChildren: TspNode[] = [];
	if (snap.shellMode) {
		lineChildren.push({
			id: "mpi.composer.mode",
			k: "row",
			p: {
				role: "omp.composer.mode",
				tone: snap.shellExcludeFromContext ? "muted" : "warning",
				title: "Exit Bash mode",
				aria: "Exit Bash mode",
				actions: { click: "exit-bash-mode" },
			},
			c: [
				{ id: "mpi.composer.mode.ic", k: "icon", p: { name: "terminal" } },
				{
					id: "mpi.composer.mode.t",
					k: "text",
					p: { text: snap.shellExcludeFromContext ? "Bash · no context" : "Bash" },
				},
				{ id: "mpi.composer.mode.x", k: "icon", p: { name: "x", role: "mpi.composer.mode.close" } },
			],
		});
	}

	const attachments = isPromptEditor ? editor.tspImages?.project(snap.text, context) : undefined;
	lineChildren.push({
		id: editorNodeId,
		k: "editor",
		p: {
			text: snap.text,
			cursor: snap.cursorOffset,
			...(attachments ? { decor: attachments.decor } : {}),
			placeholder:
				dockCols < 55 ? "Ask anything..." : placeholderFallback || stripAnsi(snap.placeholder) || "Ask anything...",
			sendable,
			markdown: !snap.shellMode,
			maxLines: 8,
			// Tern intercepts Ctrl+G (`edit_draft`) whenever an enabled `omp.editor` exists, even under a modal overlay.
			// Disabling the unfocused editor lets overlays such as `/prompt-history` and Draft Sheet receive Ctrl+G.
			...(!composerFocused ? { disabled: true } : {}),
			...(snap.shellMode ? { lang: "bash" } : {}),
		},
	});

	const composerChildren: TspNode[] = [];
	if (input.meter || (isStreaming && context.capabilities.kinds.has("meter"))) {
		const contextRatio = usagePercent !== undefined ? Math.max(0, Math.min(1, usagePercent / 100)) : undefined;
		composerChildren.push({
			id: CONTEXT_BAR_ID,
			k: "meter",
			p: {
				role: "omp.composer.context",
				style: "bar",
				...(contextRatio !== undefined ? { value: contextRatio } : {}),
				tone: usageError ? "error" : usageWarning ? "warning" : "accent",
				...(input.meter ?? { title: "Context usage" }),
			},
		});
	}
	if (attachments) composerChildren.push(attachments.row);
	composerChildren.push(
		{
			id: "mpi.composer.line",
			k: "row",
			p: { role: "omp.composer.line" },
			c: lineChildren,
		},
		barNode,
	);

	const node: TspNode = {
		id: "mpi.composer",
		k: "col",
		p: {
			role: snap.shellMode ? "omp.editor.bash" : "omp.editor",
			foldUnfocused: false,
			...(isStreaming ? { tone: "pending", mark: input.activity ?? "working" } : {}),
		},
		c: composerChildren,
	};

	let caretOverlay: TspNode | undefined;
	if (composerFocused && snap.autocomplete && snap.autocomplete.items.length > 0) {
		const isMobileViewport = estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
		const items = snap.autocomplete.items;
		const sel = Math.max(0, Math.min(snap.autocomplete.selectedIndex, items.length - 1));
		const start = Math.max(0, Math.min(sel - 5, items.length - AUTOCOMPLETE_WINDOW_SIZE));
		const visibleItems = items.slice(start, start + AUTOCOMPLETE_WINDOW_SIZE);
		const rawPrefix = snap.autocomplete.prefix.trim();
		const filterQuery = rawPrefix.replace(/^[@/$]+/, "").replace(/^["']/, "");
		const normalizeDesc = (raw: string | undefined): string | undefined => {
			if (!raw) return undefined;
			const clean = raw.replace(/\s+/g, " ").trim();
			return clean.length > 0 ? clean : undefined;
		};
		const hasDescriptions = items.some((item) => normalizeDesc(item.description) !== undefined);
		let labelColMark: string | undefined;
		if (hasDescriptions && !isMobileViewport) {
			let maxLabelChars = 0;
			for (const item of items) {
				if (item.label.length > maxLabelChars) maxLabelChars = item.label.length;
			}
			labelColMark =
				maxLabelChars <= 12
					? "col-xs"
					: maxLabelChars <= 16
						? "col-sm"
						: maxLabelChars <= 20
							? "col-md"
							: maxLabelChars <= 24
								? "col-lg"
								: "col-xl";
		}

		const overlayChildren: TspNode[] = [];
		if (isMobileViewport) {
			const headerKind = rawPrefix.startsWith("/")
				? "Commands"
				: rawPrefix.startsWith("@")
					? "Files"
					: rawPrefix.startsWith("$")
						? "Skills"
						: "Suggestions";
			overlayChildren.push({
				id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.mhead`,
				k: "row",
				p: { role: "mpi.ac.mhead", gap: "sm" },
				c: [
					{
						id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.mhead.t`,
						k: "text",
						p: { text: `${headerKind} · ${items.length}`, tone: "muted", wrap: "none" },
					},
					{ id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.mhead.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
					{
						id: TSP_AUTOCOMPLETE_CLOSE_BTN_ID,
						k: "button",
						p: {
							icon: "x",
							size: "sm",
							variant: "quiet",
							aria: "Dismiss suggestions",
							title: "Dismiss",
							actions: { click: "dismiss-autocomplete" },
						},
					},
				],
			});
		}

		overlayChildren.push({
			id: `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list`,
			k: "list",
			p: {
				selected: `ac.${sel}`,
				...(filterQuery ? { filter: filterQuery } : {}),
				...(labelColMark ? { mark: labelColMark } : {}),
				max: { lines: isMobileViewport ? 5 : 10 },
			},
			c: visibleItems.map((item, offset) => {
				const icon = resolveAutocompleteItemIcon(item, snap.text, snap.cursorOffset);
				const detail = normalizeDesc(item.description);
				return {
					id: `ac.${start + offset}`,
					k: "item",
					p: {
						label: item.label,
						...(icon ? { icon } : {}),
						...(detail ? { detail } : {}),
					},
				};
			}),
		});

		let footId: string | undefined;
		if (hasDescriptions && !isMobileViewport) {
			const selectedItem = items[sel]!;
			const selectedDesc = normalizeDesc(selectedItem.description);
			const selectedIcon = resolveAutocompleteItemIcon(selectedItem, snap.text, snap.cursorOffset);
			footId = `${TSP_AUTOCOMPLETE_OVERLAY_ID}.foot`;
			const footHeadChildren: TspNode[] = [];
			if (selectedIcon) {
				footHeadChildren.push({
					id: `${footId}.ic`,
					k: "icon",
					p: { name: selectedIcon, role: "mpi.ac.foot.icon" },
				});
			}
			footHeadChildren.push(
				{
					id: `${footId}.label`,
					k: "text",
					p: { text: selectedItem.label, role: "mpi.ac.foot.label", wrap: "none", truncate: "end" },
				},
				{
					id: `${footId}.meta`,
					k: "text",
					p: { text: `${sel + 1} / ${items.length} · ↑↓ · Tab / ⏎`, role: "mpi.ac.foot.meta", wrap: "none" },
				},
			);
			const footChildren: TspNode[] = [
				{
					id: `${footId}.head`,
					k: "row",
					p: { role: "mpi.ac.foot.head", gap: "sm" },
					c: footHeadChildren,
				},
			];
			if (selectedDesc) {
				footChildren.push({
					id: `${footId}.desc`,
					k: "text",
					p: { text: selectedDesc, role: "mpi.ac.foot.desc", wrap: "word" },
				});
			}
			overlayChildren.push({
				id: footId,
				k: "col",
				p: { role: "mpi.ac.foot", gap: "xs" },
				c: footChildren,
			});
		}

		caretOverlay = {
			id: TSP_AUTOCOMPLETE_OVERLAY_ID,
			k: "overlay",
			p: {
				role: "omp.autocomplete",
				anchor: { caret: editorNodeId },
				modal: false,
				...(isMobileViewport ? { mark: "mobile", actions: { outside: "dismiss-autocomplete" } } : {}),
				...(footId ? { foot: footId } : {}),
			},
			c: overlayChildren,
		};
	}

	return { node, caretOverlay, focusId };
}

export interface TspFooterExtensionStatus {
	readonly key: string;
	readonly sanitizedKey: string;
	readonly text: string;
}

export interface TspFooterStatusSnapshot {
	readonly cwd: string;
	readonly displayCwd: string;
	readonly compactCwd: string;
	readonly cwdShortened: boolean;
	readonly branch?: string;
	readonly extensions: readonly TspFooterExtensionStatus[];
	readonly modelLabel?: string;
}

export interface FooterStatusProjectionOptions {
	readonly mobile?: boolean;
	readonly viewportPx?: number;
}

const MOBILE_FOOTER_CHAR_PX = 6.8;
const MOBILE_FOOTER_ICON_CHROME_PX = 28;
const MOBILE_FOOTER_TEXT_CHROME_PX = 14;
const MOBILE_FOOTER_MORE_PILL_PX = 54;
const MOBILE_FOOTER_MIN_PREVIEW_PX = 76;

function formatCompactMobileCwd(displayCwd: string): { readonly compactCwd: string; readonly cwdShortened: boolean } {
	const trimmed = displayCwd.length > 1 ? displayCwd.replace(/[\\/]+$/, "") : displayCwd;
	if (trimmed === "~" || trimmed === "/" || trimmed.length === 0) {
		return { compactCwd: displayCwd, cwdShortened: false };
	}
	const parts = trimmed.split(/[\\/]+/).filter((part) => part.length > 0);
	const dirParts = parts[0] === "~" ? parts.slice(1) : parts;
	if (dirParts.length <= 1 || (dirParts.length === 2 && trimmed.length <= 14)) {
		return { compactCwd: trimmed, cwdShortened: false };
	}
	const leaf = dirParts[dirParts.length - 1]!;
	return { compactCwd: `…/${leaf}`, cwdShortened: true };
}

function estimateStatusTextPx(text: string): number {
	return Math.ceil(visibleWidth(text) * MOBILE_FOOTER_CHAR_PX);
}

/** Collect normalized footer status items shared by desktop status strips, mobile compact rows, and the Status Sheet. */
export function collectFooterStatusSnapshot(
	cwd: string,
	footerData: ReadonlyFooterDataProvider,
	modelLabel?: string,
): TspFooterStatusSnapshot {
	const displayCwd = formatCwdForFooter(cwd, os.homedir());
	const { compactCwd, cwdShortened } = formatCompactMobileCwd(displayCwd);
	const branch = footerData.getGitBranch() || undefined;

	const extensions: TspFooterExtensionStatus[] = [];
	const statuses = footerData.getExtensionStatuses();
	const seenStatusIds = new Set<string>();
	let extIdx = 0;
	for (const [key, value] of statuses) {
		const clean = stripAnsi(value).trim();
		if (!clean) continue;
		const sanitizedBase = key.replace(/[^a-zA-Z0-9._-]/g, "_") || String(extIdx);
		let sanitizedKey = sanitizedBase;
		let suffix = 1;
		while (seenStatusIds.has(sanitizedKey)) {
			sanitizedKey = `${sanitizedBase}_${suffix++}`;
		}
		seenStatusIds.add(sanitizedKey);
		extIdx += 1;
		extensions.push({ key, sanitizedKey, text: clean });
	}

	return {
		cwd,
		displayCwd,
		compactCwd,
		cwdShortened,
		...(branch ? { branch } : {}),
		extensions,
		...(modelLabel ? { modelLabel } : {}),
	};
}

function buildMobileFooterStatusNode(snapshot: TspFooterStatusSnapshot, viewportPx: number): TspNode {
	const rowPx = Math.max(240, viewportPx - 24);
	const maxCwdPx = Math.round(rowPx * 0.44);
	const maxGitPx = Math.round(rowPx * 0.34);

	const rawCwdPx = estimateStatusTextPx(snapshot.compactCwd) + MOBILE_FOOTER_ICON_CHROME_PX;
	const usedCwdPx = Math.min(rawCwdPx, maxCwdPx);

	const rawGitPx = snapshot.branch ? estimateStatusTextPx(snapshot.branch) + MOBILE_FOOTER_ICON_CHROME_PX : 0;
	const usedGitPx = snapshot.branch ? Math.min(rawGitPx, maxGitPx) : 0;
	const branchClipped = Boolean(snapshot.branch && rawGitPx > maxGitPx);

	const extras: Array<{ readonly id: string; readonly role: string; readonly text: string }> = [];
	if (snapshot.modelLabel) {
		extras.push({ id: "mpi.ft.model", role: "omp.status.model", text: snapshot.modelLabel });
	}
	for (const ext of snapshot.extensions) {
		extras.push({ id: `mpi.ft.ext.${ext.sanitizedKey}`, role: `mpi.status.${ext.key}`, text: ext.text });
	}

	const baseUsedPx = usedCwdPx + usedGitPx + (snapshot.branch ? 6 : 0);
	const totalExtrasPx =
		extras.reduce((sum, item) => sum + estimateStatusTextPx(item.text) + MOBILE_FOOTER_TEXT_CHROME_PX, 0) +
		extras.length * 6;
	const allExtrasFit = extras.length > 0 && baseUsedPx + totalExtrasPx <= rowPx;

	const showMorePill = extras.length > 0 ? !allExtrasFit : branchClipped;
	const hasStatusSheetAction = showMorePill || extras.length > 0 || snapshot.cwdShortened;

	const children: TspNode[] = [
		{
			id: "mpi.ft.cwd",
			k: "row",
			p: {
				role: "omp.status.path",
				align: "center",
				gap: "xs",
				title: `Change working directory: ${snapshot.displayCwd}`,
				aria: `Change working directory: ${snapshot.displayCwd}`,
				actions: { click: "open-workdir" },
			},
			c: [
				{ id: "mpi.ft.cwd.ic", k: "icon", p: { name: "folder", role: "mpi.status.ic" } },
				{
					id: "mpi.ft.cwd.t",
					k: "text",
					p: { spans: [{ t: snapshot.compactCwd, s: "path" }], truncate: "end" },
				},
			],
		},
	];

	if (snapshot.branch) {
		children.push({
			id: "mpi.ft.git",
			k: "row",
			p: {
				role: "omp.status.git",
				align: "center",
				gap: "xs",
				title: snapshot.branch,
				...(hasStatusSheetAction ? { actions: { click: "open-status-sheet" } } : {}),
			},
			c: [
				{ id: "mpi.ft.git.ic", k: "icon", p: { name: "branch", role: "mpi.status.ic" } },
				{ id: "mpi.ft.git.t", k: "text", p: { text: snapshot.branch, truncate: "end" } },
			],
		});
	}

	let hiddenExtraCount = 0;
	if (allExtrasFit) {
		for (const extra of extras) {
			children.push({
				id: extra.id,
				k: "row",
				p: {
					role: "mpi.status.preview",
					mark: "inline",
					align: "center",
					title: extra.text,
					actions: { click: "open-status-sheet" },
				},
				c: [{ id: `${extra.id}.t`, k: "text", p: { text: extra.text, truncate: "end" } }],
			});
		}
	} else if (extras.length > 0) {
		const remainingPx = rowPx - baseUsedPx - MOBILE_FOOTER_MORE_PILL_PX - 12;
		if (remainingPx >= MOBILE_FOOTER_MIN_PREVIEW_PX) {
			const preview = extras[0]!;
			children.push({
				id: preview.id,
				k: "row",
				p: {
					role: "mpi.status.preview",
					align: "center",
					title: preview.text,
					actions: { click: "open-status-sheet" },
				},
				c: [{ id: `${preview.id}.t`, k: "text", p: { text: preview.text, truncate: "end" } }],
			});
			hiddenExtraCount = extras.length - 1;
		} else {
			hiddenExtraCount = extras.length;
		}
	}

	if (showMorePill) {
		const label = hiddenExtraCount > 0 ? `+${hiddenExtraCount}` : "More";
		const aria =
			hiddenExtraCount > 0
				? `Show ${hiddenExtraCount} more status ${hiddenExtraCount === 1 ? "item" : "items"}`
				: "Show full status details";
		children.push({
			id: TSP_FOOTER_MORE_BTN_ID,
			k: "row",
			p: {
				role: "mpi.status.more",
				align: "center",
				gap: "xs",
				aria,
				title: aria,
				actions: { click: "open-status-sheet" },
			},
			c: [
				{ id: `${TSP_FOOTER_MORE_BTN_ID}.t`, k: "text", p: { text: label, wrap: "none" } },
				{ id: `${TSP_FOOTER_MORE_BTN_ID}.ic`, k: "icon", p: { name: "chev-up", role: "mpi.status.more.ic" } },
			],
		});
	}

	return {
		id: "mpi.footer",
		k: "row",
		p: { role: "omp.status", mark: "mobile", align: "center", gap: "xs", aria: "Status" },
		c: children,
	};
}

/** Quiet single-line footer under the composer (`omp.status`). */
export function buildFooterStatusNode(
	cwd: string,
	footerData: ReadonlyFooterDataProvider,
	modelLabel?: string,
	options?: FooterStatusProjectionOptions,
): TspNode {
	const snapshot = collectFooterStatusSnapshot(cwd, footerData, modelLabel);
	if (options?.mobile) {
		return buildMobileFooterStatusNode(snapshot, options.viewportPx ?? 390);
	}

	const segs: TspNode[] = [];
	segs.push({
		id: "mpi.ft.cwd",
		k: "seg",
		p: {
			icon: "folder",
			spans: [{ t: snapshot.displayCwd, s: "path" }],
			role: "omp.status.path",
			title: `Change working directory: ${snapshot.displayCwd}`,
			actions: { click: "open-workdir" },
			priority: 3,
			min: { w: "12ch" },
		},
	});

	if (snapshot.branch) {
		segs.push({
			id: "mpi.ft.git",
			k: "seg",
			p: { icon: "branch", text: snapshot.branch, role: "omp.status.git", priority: 2 },
		});
	}

	for (const ext of snapshot.extensions) {
		segs.push({
			id: `mpi.ft.ext.${ext.sanitizedKey}`,
			k: "seg",
			p: { text: ext.text, role: `mpi.status.${ext.key}`, priority: 1 },
		});
	}

	if (snapshot.modelLabel) {
		segs.push({
			id: "mpi.ft.model",
			k: "seg",
			p: {
				text: snapshot.modelLabel,
				side: "right",
				priority: 2,
				role: "omp.status.model",
			},
		});
	}

	return {
		id: "mpi.footer",
		k: "status",
		p: { role: "omp.status", transparent: true },
		c: segs,
	};
}

interface CachedContextUsage {
	readonly session: AgentSession;
	readonly sessionId: string;
	readonly leafId: string | null;
	readonly entryCount: number;
	readonly limitsModel: AgentSession["model"];
	readonly busy: boolean;
	readonly usage: ReturnType<AgentSession["getContextUsage"]>;
}

function sessionSupportsThinkingPill(session: AgentSession): boolean {
	if (typeof session.supportsThinking === "function") {
		if (session.supportsThinking()) return true;
		if (typeof session.getAvailableThinkingLevels === "function") {
			return session.getAvailableThinkingLevels().length > 1;
		}
		return false;
	}
	if (typeof session.getAvailableThinkingLevels === "function") {
		return session.getAvailableThinkingLevels().length > 1;
	}
	return Boolean(session.thinkingLevel && session.thinkingLevel !== "off");
}

const WORKING_HINT_PATTERN = /^(.*?)\s*\(([^()]+?)\s+to\s+(interrupt|cancel|stop|abort)\)\s*$/i;

function workingStatus(session: AgentSession, message: string) {
	const cleaned = stripAnsi(message).trim();
	const match = WORKING_HINT_PATTERN.exec(cleaned);
	const label = match?.[1]?.trim() ?? cleaned;
	let activity: Activity = "working";
	if (session.isRetrying || /^retrying\b/i.test(label)) activity = "retry";
	else if (session.isCompacting) activity = "compacting";
	else if (session.isBashRunning) activity = "shell";
	else if (/^thinking\b/i.test(label)) activity = "thinking";
	const key = match ? formatKeyText(match[2]!, { capitalize: true }) : cleaned ? keyDisplayText("app.interrupt") : "";
	const cancel = activity === "retry" || activity === "compacting" || /cancel|abort/i.test(match?.[3] ?? "");
	return { label, activity, key: key.replace(/\bEscape\b/g, "Esc"), cancel, hasHint: Boolean(match) };
}

const QUEUE_LABELS = {
	"follow-up": { text: "Follow-up", icon: "forward" },
	steer: { text: "Steer", icon: "bolt" },
	paused: { text: "Paused", icon: "clock" },
} as const;

export interface DockQueueItem {
	readonly kind: keyof typeof QUEUE_LABELS;
	readonly text: string;
}

function buildQueue(messages: readonly DockQueueItem[], collapsed: boolean, compact: boolean): TspNode {
	const edit: TspNode = {
		id: "mpi.dock.queue.edit",
		k: "row",
		p: { role: "omp.queue.edit", gap: "xs", title: "Edit queued messages", actions: { click: "edit-queue" } },
		c: [
			{ id: "mpi.dock.queue.edit.ic", k: "icon", p: { name: "pen" } },
			{ id: "mpi.dock.queue.edit.t", k: "text", p: { text: "Edit", wrap: "none" } },
		],
	};
	const children: TspNode[] = [];
	if (messages.length > 1) {
		const toggle: TspNode = {
			id: "mpi.dock.queue.toggle",
			k: "row",
			p: {
				role: "mpi.queue.toggle",
				gap: "xs",
				aria: collapsed ? `Show ${messages.length} queued messages` : "Collapse queued messages",
				title: collapsed ? messages[0]!.text : "Collapse queued messages",
				actions: { click: "toggle-queue" },
			},
			c: [
				{ id: "mpi.dock.queue.label", k: "text", p: { text: "Queue" } },
				{
					id: "mpi.dock.queue.count",
					k: "text",
					p: { role: "mpi.queue.count", text: `${messages.length} messages`, wrap: "none" },
				},
				{ id: "mpi.dock.queue.more", k: "text", p: { role: "mpi.queue.more", text: collapsed ? "▸" : "▾" } },
			],
		};
		const header = [toggle];
		if (collapsed && messages.some((item) => item.kind === "paused")) {
			header.push({
				id: "mpi.dock.queue.paused",
				k: "text",
				p: { text: "Paused", role: "mpi.queue.paused", wrap: "none" },
			});
		}
		header.push(edit);
		children.push({ id: "mpi.dock.queue.header", k: "row", p: { role: "mpi.queue.header", gap: "sm" }, c: header });
	}
	const count = collapsed && messages.length > 1 ? 0 : messages.length;
	for (let index = 0; index < count; index++) {
		const { kind, text } = messages[index]!;
		const label = QUEUE_LABELS[kind];
		const tab = queuedTabPreview(text);
		const preview = (tab?.body ?? text).replace(/[\r\n\t]+/g, " ");
		const id = `mpi.dock.queue.${index}`;
		const parts: TspNode[] = [];
		if (!compact) parts.push({ id: `${id}.ic`, k: "icon", p: { name: label.icon } });
		parts.push(
			{ id: `${id}.kind`, k: "text", p: { role: "mpi.queue.kind", text: label.text, mark: kind, wrap: "none" } },
			{
				id: `${id}.t`,
				k: "text",
				p: {
					role: "mpi.queue.preview",
					...(tab ? { spans: [{ t: tab.sender, s: "accent" }, { t: ` ${preview}` }] } : { text: preview }),
					title: text,
					wrap: "none",
					truncate: "end",
				},
			},
		);
		if (messages.length === 1) parts.push(edit);
		children.push({
			id,
			k: "row",
			p: {
				role: "omp.queue.item",
				gap: "sm",
				title: "Edit queued messages",
				actions: { click: "edit-queue" },
			},
			c: parts,
		});
	}
	return {
		id: "mpi.dock.queue",
		k: "col",
		p: { role: "omp.queue", chatPart: "queue", ...(compact ? { mark: "compact" } : {}) },
		c: children,
	};
}

export class TspDockProjector {
	private contextUsageCache: CachedContextUsage | undefined;
	private workingRunId = 0;
	private readonly widgetProjector = new TspWidgetProjector();
	private readonly queueCollapsedByTab = new Map<string, boolean>();
	private visibleQueue: { tabId: string; collapsed: boolean } | undefined;
	private lastViewportMobile = false;
	private visibleContext: { tabId: string; sessionId: string; open: boolean } | undefined;
	private activeWorkingRun:
		| {
				readonly session: AgentSession;
				readonly tabId: string | undefined;
				readonly startMs: number | undefined;
				readonly elapsed: TspNode;
		  }
		| undefined;

	clearTab(tabId: string): void {
		this.queueCollapsedByTab.delete(tabId);
		this.widgetProjector.clearTab(tabId);
		if (this.visibleQueue?.tabId === tabId) this.visibleQueue = undefined;
	}

	private getCachedContextUsage(session: AgentSession, busy: boolean): ReturnType<AgentSession["getContextUsage"]> {
		// Like the footer, track the persisted branch and routed limits, not streaming text deltas.
		const manager = session.sessionManager;
		const sessionId = manager.getSessionId();
		const leafId = manager.getLeafId();
		const entryCount = manager.getEntryCount();
		const limitsModel = session.routedModel?.model ?? session.model;
		const cached = this.contextUsageCache;
		if (
			cached &&
			cached.session === session &&
			cached.sessionId === sessionId &&
			cached.leafId === leafId &&
			cached.entryCount === entryCount &&
			cached.limitsModel === limitsModel &&
			cached.busy === busy
		) {
			return cached.usage;
		}
		const usage = session.getContextUsage();
		this.contextUsageCache = { session, sessionId, leafId, entryCount, limitsModel, busy, usage };
		return usage;
	}

	private elapsedNode(input: DockProjectorInput): TspNode {
		const { session, workingStartedAtMs } = input;
		const tabId = input.tabId ?? input.tabBarModel?.activeId;
		const startMs =
			workingStartedAtMs !== undefined && Number.isFinite(workingStartedAtMs) && workingStartedAtMs > 0
				? workingStartedAtMs
				: undefined;
		const run = this.activeWorkingRun;
		if (run && run.session === session && run.tabId === tabId && run.startMs === startMs) return run.elapsed;

		// Tern advances age locally. A new ID restarts its clock even when both runs start at zero.
		const age = startMs === undefined ? 0 : Math.max(0, Date.now() - startMs);
		const elapsed: TspNode = {
			id: `mpi.dock.working.elapsed.${++this.workingRunId}`,
			k: "elapsed",
			p: { age, format: "short" },
		};
		this.activeWorkingRun = { session, tabId, startMs, elapsed };
		return elapsed;
	}

	project(input: DockProjectorInput): DockProjectionResult {
		const {
			session,
			footerData,
			tabBarModel,
			editor,
			workingMessage,
			pendingMessages,
			inlineWidgets,
			inlineWidgetState,
			hasWidgets,
			widgetCount,
			widgetDrawerOpen,
			availableDockCols,
			isBusy,
			composerFocused,
			sendableOverride,
			context,
		} = input;

		const dockNodes: TspNode[] = [];
		const tabId = input.tabId ?? tabBarModel?.activeId ?? session.sessionManager.getSessionId();
		const compact = (availableDockCols ?? context.cols) < COMPACT_DOCK_COLS;
		const busy =
			isBusy ?? Boolean(session.isStreaming || session.isBashRunning || session.isCompacting || session.isRetrying);
		const status = workingStatus(session, workingMessage ?? "");

		this.visibleQueue = undefined;
		if (!pendingMessages || pendingMessages.length < 2) this.queueCollapsedByTab.delete(tabId);
		if (pendingMessages?.length) {
			const collapsed = this.queueCollapsedByTab.get(tabId) ?? (compact || pendingMessages.length > 2);
			if (pendingMessages.length > 1) this.visibleQueue = { tabId, collapsed };
			dockNodes.push(buildQueue(pendingMessages, collapsed, compact));
		}

		if (inlineWidgets && inlineWidgets.length > 0) {
			const widgetsNode = this.widgetProjector.projectDock({
				tabId,
				widgets: inlineWidgets,
				inlineState: inlineWidgetState,
				availableDockCols,
				context,
			});
			if (widgetsNode) {
				dockNodes.push(widgetsNode);
			}
		}

		if (workingMessage) {
			const { label, activity, cancel, key } = status;
			if (label.length > 0) {
				const isRetrying = activity === "retry";
				const indicator: TspNode = isRetrying
					? { id: "mpi.dock.working.spin", k: "icon", p: { name: "clock", aria: "Retrying" } }
					: { id: "mpi.dock.working.spin", k: "spinner", p: { style: "starburst", tone: "accent", aria: label } };
				const useShimmer = !isRetrying && context.capabilities.kinds.has("shimmer");
				const workingChildren: TspNode[] = [
					indicator,
					{
						id: "mpi.dock.working.text",
						k: useShimmer ? "shimmer" : "text",
						p: useShimmer
							? { role: "omp.working.label", text: label, title: label }
							: { role: "omp.working.label", text: label, title: label, wrap: "none" },
					},
				];
				if (context.capabilities.kinds.has("elapsed")) {
					workingChildren.push(
						{
							id: "mpi.dock.working.sep",
							k: "text",
							p: { role: "omp.working.sep", text: "·", wrap: "none" },
						},
						this.elapsedNode(input),
					);
				}

				const activityChildren: TspNode[] = [
					{
						id: "mpi.dock.working",
						k: "row",
						p: {
							role: isRetrying ? "omp.hint.retry" : "omp.working",
							aria: label,
							chatPart: "working",
							gap: "sm",
						},
						c: workingChildren,
					},
				];
				if (status.hasHint || busy) {
					const action = cancel ? "Cancel" : "Stop";
					const hint: TspNode[] = [];
					if (key) hint.push({ id: "mpi.dock.working.hint.kbd", k: "kbd", p: { keys: [key] } });
					hint.push({
						id: "mpi.dock.working.hint.t",
						k: "text",
						p: { text: action, wrap: "none" },
					});
					activityChildren.push({
						id: "mpi.dock.working.hint",
						k: "row",
						p: {
							role: "mpi.working.hint",
							gap: "xs",
							title: key ? `${action} (${key})` : action,
							actions: { click: "stop-turn" },
						},
						c: hint,
					});
				}
				dockNodes.push({
					id: "mpi.dock.activity",
					k: "row",
					p: { role: "omp.hud.activity", mark: activity, gap: "sm" },
					c: activityChildren,
				});
			} else {
				this.activeWorkingRun = undefined;
			}
		} else {
			this.activeWorkingRun = undefined;
		}

		const model = session.model?.provider === "unknown" ? undefined : session.model;
		const shortModel = model?.id;
		const showThinking = model && sessionSupportsThinkingPill(session);
		const thinking = session.thinkingLevel;
		const usage = this.getCachedContextUsage(session, busy);
		const rawPercent =
			usage && usage.tokens !== null && usage.contextWindow > 0
				? typeof usage.percent === "number"
					? usage.percent
					: (usage.tokens / usage.contextWindow) * 100
				: undefined;
		const usageLabel =
			usage && usage.contextWindow > 0
				? usage.tokens !== null
					? `${formatTokens(usage.tokens)} / ${formatTokens(usage.contextWindow)} · ${Math.round(rawPercent!)}%`
					: `? / ${formatTokens(usage.contextWindow)}`
				: undefined;

		const tabBar = buildTabBar(tabBarModel, context, (id) => {
			const preview = input.getTabPreview?.(id);
			if (id !== tabId) return preview;
			return {
				...preview,
				workdir: preview?.workdir ?? session.sessionManager.getCwd(),
				model: preview?.model ?? shortModel,
				thinking: preview?.thinking ?? (model ? thinking : undefined),
				context: usageLabel ?? preview?.context,
			};
		});
		const viewportPx = estimateTspViewportPx(context);
		const trackPx = Math.min(
			680,
			viewportPx * Math.min(1, (availableDockCols ?? context.cols) / Math.max(1, context.cols)) - 56,
		);
		const meter =
			usage && usage.contextWindow > 0 && context.capabilities.kinds.has("meter")
				? contextMeter(session, usage, rawPercent, trackPx)
				: undefined;
		const composerResult = buildComposerSection({
			meter,
			editor,
			editorNodeId: TSP_EDITOR_NODE_ID,
			modelLabel: shortModel ?? "Choose model",
			modelProvider: model?.provider,
			modelIcon: resolveComposerModelIcon(model),
			thinkingLevel: showThinking ? thinking || "off" : undefined,
			usageLabel,
			usagePercent: rawPercent,
			usageWarning: rawPercent !== undefined && rawPercent >= CONTEXT_WARNING_PERCENT,
			usageError: rawPercent !== undefined && rawPercent >= 95,
			isStreaming: busy,
			activity: status.activity,
			hasWidgets,
			widgetCount,
			widgetDrawerOpen,
			availableDockCols,
			composerFocused,
			sendableOverride,
			context,
		});
		const sessionId = session.sessionManager.getSessionId();
		if (!meter || composerResult.node.id !== "mpi.composer") {
			this.visibleContext = undefined;
		} else if (this.visibleContext?.tabId !== tabId || this.visibleContext.sessionId !== sessionId) {
			this.visibleContext = { tabId, sessionId, open: false };
		}
		if (this.visibleContext?.open && meter) {
			dockNodes.push({
				id: "mpi.dock.context.details",
				k: "row",
				p: { role: "mpi.context.details", gap: "sm", align: "center" },
				c: [
					{ id: "mpi.context.counts", k: "text", p: { text: meter.title, wrap: "word" } },
					{
						id: "mpi.context.close",
						k: "button",
						p: { text: "Close", variant: "quiet", actions: { click: "toggle-context" } },
					},
				],
			});
		}
		dockNodes.push(composerResult.node);
		if (composerResult.barNode) {
			dockNodes.push(composerResult.barNode);
		}

		this.lastViewportMobile = viewportPx <= TSP_MOBILE_MAX_PX;
		dockNodes.push(
			buildFooterStatusNode(
				session.sessionManager.getCwd(),
				footerData,
				composerResult.node.id === "mpi.composer.vim" && model ? `${model.provider}/${model.id}` : undefined,
				{ mobile: this.lastViewportMobile, viewportPx },
			),
		);

		return {
			dockNodes,
			tabBarNode: tabBar.node,
			tabBarRows: tabBar.rows,
			caretOverlay: composerResult.caretOverlay,
			focusId: composerResult.focusId,
		};
	}

	handleEvent(
		event: TspEvent,
		editor: EditorComponent,
		handlers: DockEventHandlers,
		editorNodeId = TSP_EDITOR_NODE_ID,
		mobileViewport = this.lastViewportMobile,
	): boolean {
		if (
			this.widgetProjector.handleEvent(event, {
				onToggleWidgetCollapsed: handlers.onToggleWidgetCollapsed,
			})
		) {
			return true;
		}
		if (event.ev === "select" && event.id === TSP_TABS_NODE_ID && typeof event.item === "string") {
			handlers.onSelectTab(event.item);
			return true;
		}
		if (event.ev === "action") {
			if (
				event.act === "keep-alive" &&
				event.id?.startsWith(TAB_CHIP_PREFIX) &&
				typeof event.checked === "boolean"
			) {
				const tabId = event.id.slice(TAB_CHIP_PREFIX.length);
				if (tabId) handlers.onSetTabKeepAlive?.(tabId, event.checked);
				return true;
			}
			if (typeof event.act === "string" && event.act.startsWith("select-tab:")) {
				handlers.onSelectTab(event.act.slice("select-tab:".length));
				return true;
			}
			if (event.act === "open-tab-jump") {
				handlers.onOpenTabJump?.();
				return true;
			}
			if (event.act === "open-tab-jump:hidden") {
				handlers.onOpenTabJump?.({ focusHidden: true });
				return true;
			}
			if (event.act === "open-workdir" && (event.id === "mpi.ft.cwd" || event.id?.endsWith(".welcome.tip"))) {
				handlers.onOpenWorkdirPicker?.();
				return true;
			}
			if (event.act === "open-model") {
				handlers.onOpenModelPicker?.();
				return true;
			}
			if (
				event.act === "toggle-context" &&
				this.visibleContext &&
				(event.id === CONTEXT_BAR_ID || event.id === "mpi.context.close")
			) {
				this.visibleContext.open = event.id === CONTEXT_BAR_ID && !this.visibleContext.open;
				return true;
			}
			if (event.act === "open-thinking") {
				handlers.onOpenThinkingPicker?.();
				return true;
			}
			if (event.act === "stop-turn") {
				handlers.onStopTurn?.();
				return true;
			}
			if (event.act === "edit-queue") {
				handlers.onEditQueue?.();
				return true;
			}
			if (event.act === "toggle-queue" && event.id === "mpi.dock.queue.toggle" && this.visibleQueue) {
				const { tabId, collapsed } = this.visibleQueue;
				this.queueCollapsedByTab.set(tabId, !collapsed);
				return true;
			}
			if (event.act === "toggle-widgets") {
				handlers.onToggleWidgetDrawer?.();
				return true;
			}
			if (event.act === "open-draft-editor") {
				handlers.onOpenDraftEditor?.();
				return true;
			}
			if (event.act === "open-status-sheet") {
				handlers.onOpenStatusSheet?.();
				return true;
			}
			if (event.act === "dismiss-autocomplete") {
				if (handlers.onDismissAutocomplete) {
					handlers.onDismissAutocomplete();
				} else if (editor instanceof MixcodePromptEditor) {
					editor.dismissTspAutocomplete();
				}
				return true;
			}
			if (event.act === "exit-vim") {
				handlers.onExitVimMode?.();
				return true;
			}
			if (event.act === "exit-bash-mode" && editor instanceof MixcodePromptEditor) {
				editor.exitTspShellMode();
				return true;
			}
			if (event.act === "remove-image" && typeof event.id === "string" && editor instanceof MixcodePromptEditor) {
				editor.tspImages?.remove(event.id);
				return true;
			}
			if (event.act === "send-prompt") {
				if (editor instanceof MixcodePromptEditor) {
					const snap = editor.getTspEditorSnapshot();
					if (!snap.sendable || snap.vimMode || snap.autocomplete) return true;
				}
				const text = editor.getText();
				if (text.trim().length > 0) handlers.onSendPrompt(text);
				return true;
			}
		}
		if (
			(event.ev === "select" || event.ev === "activate") &&
			event.id === `${TSP_AUTOCOMPLETE_OVERLAY_ID}.list` &&
			typeof event.item === "string"
		) {
			const match = /^ac\.(\d+)$/.exec(event.item);
			if (match) {
				// On phone caret strips, row taps emit `activate` (Enter) and fill-arrow taps emit `select` (Tab).
				const mode: TspAutocompleteSelectMode = event.ev === "select" && mobileViewport ? "fill" : "confirm";
				handlers.onSelectAutocomplete?.(Number.parseInt(match[1]!, 10), mode);
				return true;
			}
		}
		if (event.id === editorNodeId && editor instanceof MixcodePromptEditor) {
			if (
				event.ev === "edit" &&
				typeof event.from === "number" &&
				typeof event.to === "number" &&
				typeof event.text === "string"
			) {
				const cursor = typeof event.cursor === "number" ? event.cursor : undefined;
				const expectedLen = typeof event.len === "number" ? event.len : undefined;
				editor.handleTspEdit(event.from, event.to, event.text, cursor, expectedLen);
				return true;
			}
			if (event.ev === "undo") {
				editor.handleTspUndo();
				return true;
			}
			if (event.ev === "send" && typeof event.text === "string") {
				const snap = editor.getTspEditorSnapshot();
				if (!snap.sendable || snap.vimMode || snap.autocomplete) return true;
				handlers.onSendPrompt(event.text);
				return true;
			}
		}
		return false;
	}
}
