/**
 * TspInteractiveBridge: single coordination entry point between `InteractiveMode`
 * and `TuiTspRenderer`.
 *
 * Owns TSP state, projection, keyboard interception for native pickers/prefs & Agents vim nav, event routing,
 * `editorContainer` selector projection, Home/Agents screen switching, Multi-Tab
 * scroll anchor reveal, and suspend/resume hooks behind a narrow host port.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	type Component,
	decodePrintableKey,
	type EditorComponent,
	getKeybindings,
	handleTspSettingsKey,
	isKeyRelease,
	isTspRenderer,
	isTspTerminalAdapter,
	type SettingItem,
	type TspEvent,
	type TspNode,
	type TspOverlaySnapshot,
	type TspPasteTarget,
	type TspRegionDocument,
	type TspRenderContext,
	type TspSurfaceProvider,
	type TUI,
	type TuiTspRenderer,
} from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import type { ReadonlyFooterDataProvider } from "../../../../core/footer-data-provider.ts";
import type { VimTabState, VimTranscriptController } from "../../../../core/mixcode/vim/vim-mode.ts";
import type { SessionInfo, SessionTreeNode } from "../../../../core/session-manager.ts";
import { detectSupportedImageMimeType } from "../../../../utils/mime.ts";
import type { BashExecutionComponent } from "../../components/bash-execution.ts";
import type { CommandPaletteEntry } from "../../components/mixcode/command-palette/command-palette.ts";
import type { HomeLauncherModel } from "../../components/mixcode/home/home-launcher-view.ts";
import type { HomeAction, HomeViewModel } from "../../components/mixcode/home/home-view.ts";
import type { InlineWidgetTabState } from "../../components/mixcode/inline-widgets/inline-widgets.ts";
import { MixcodePromptEditor } from "../../components/mixcode/input-dock/prompt-editor.ts";
import type { TabBarModel } from "../../components/mixcode/multi-tab/tab-bar.ts";
import type { TabJumpEntry } from "../../components/mixcode/multi-tab/tab-jump.ts";
import {
	type ActiveToolSnapshot,
	type ChatScrollTarget,
	type NestedToolEditSnapshot,
	resolveLogicalCellPx,
	resolveScrollMetrics,
	TspChatProjector,
	type VimPinPlacement,
} from "./chat-projector.ts";
import {
	collectFooterStatusSnapshot,
	type DockQueueItem,
	type TabPreviewReader,
	TspDockProjector,
} from "./dock-projector.ts";
import { TspHomeSurfaceProjector } from "./home-surface.ts";
import {
	type ActiveTspNativeOverlay,
	createTspCommandPalettePicker,
	createTspDraftEditorOverlay,
	createTspForkPicker,
	createTspModelPicker,
	createTspScopedModelsPicker,
	createTspSessionPicker,
	createTspSettingsPrefs,
	createTspStatusSheetOverlay,
	createTspTabJumpPicker,
	createTspTabLayoutPicker,
	createTspThinkingPicker,
	createTspTreePicker,
	createTspWorkdirPicker,
	type ForkMessageEntry,
	type ScopedModelsRefreshResult,
	type TspSessionLoader,
} from "./native-pickers.ts";
import { resolveWidgetDrawerLayout, TspOverlayProjector } from "./overlay-projector.ts";
import {
	buildDrawerInsetStylesheet,
	buildVimGapPinStylesheet,
	MPI_CLICK_STYLESHEET,
	MPI_CLICK_STYLESHEET_NAME,
	MPI_DRAFT_STYLESHEET,
	MPI_DRAFT_STYLESHEET_NAME,
	MPI_DRAWER_STYLESHEET_NAME,
	MPI_MOBILE_STYLESHEET,
	MPI_MOBILE_STYLESHEET_NAME,
	MPI_TSP_STYLESHEET,
	MPI_TSP_STYLESHEET_NAME,
	MPI_VIM_PIN_STYLESHEET_NAME,
} from "./style.ts";
import { formatTspNodeText } from "./text-dump.ts";

export interface TspBridgeHost {
	readonly getUi: () => TUI;
	readonly onPasteError?: (message: string) => void;
	readonly getSession: () => AgentSession;
	readonly getFooterData: () => ReadonlyFooterDataProvider;
	readonly getActiveTabId: () => string;
	readonly getTabBarModel: () => TabBarModel | undefined;
	readonly getTabPreview?: TabPreviewReader;
	readonly getEditor: () => EditorComponent;
	/** Non-editor components currently mounted inside `editorContainer` (slash-command selectors & dialogs). */
	readonly getEditorContainerChildren?: () => readonly Component[];
	/** Live `chatContainer` children so ad-hoc status/error/warning/command output and running bash are projected. */
	readonly getChatContainerChildren?: () => readonly Component[];
	/** Active tab's bash executions parked while the agent is streaming. */
	readonly getPendingBashComponents?: () => readonly BashExecutionComponent[];
	readonly getStreamingMessage: () => AssistantMessage | undefined;
	readonly getActiveTools?: () => ReadonlyMap<string, ActiveToolSnapshot> | undefined;
	/** Fallback snapshot for tools finished via `tool_execution_end` before `toolResult` persists. */
	readonly resolveFinishedTool?: (callId: string) => ActiveToolSnapshot | undefined;
	/** Retain custom extension renderer components across `tool_execution_end` → `toolResult` settle. */
	readonly resolveCustomToolComponent?: (callId: string) => Component | undefined;
	/** Captured nested edit/write calls made by a parent tool (e.g. `codemode`) in the live session. */
	readonly resolveNestedToolEdits?: (callId: string) => readonly NestedToolEditSnapshot[] | undefined;
	readonly getToolOutputExpanded: () => boolean;
	readonly getHideThinkingBlock: () => boolean;
	readonly getWorkingMessage: () => string | undefined;
	readonly getWorkingStartedAtMs?: () => number | undefined;
	readonly getPendingMessages: () => readonly DockQueueItem[];
	readonly getTabWidgets: () => readonly { readonly id: string; readonly component: Component }[];
	readonly isWidgetDrawerOpen: () => boolean;
	readonly getWidgetDrawerWidth?: () => number | undefined;
	readonly onResizeWidgetDrawer?: (widthCols: number | undefined) => void;
	readonly closeWidgetDrawer: () => void;
	readonly onToggleWidgetDrawer?: () => void;
	readonly getInlineWidgetState?: () => InlineWidgetTabState | undefined;
	readonly onToggleInlineWidget?: (key: string, collapsed: boolean) => void;
	readonly getToast?: () =>
		| { readonly type: "info" | "success" | "warning" | "error"; readonly message: string }
		| undefined;
	readonly getHomeLauncherModel?: () => HomeLauncherModel | undefined;
	readonly getHomeState: () => {
		readonly active: boolean;
		readonly mode: "launcher" | "agents";
		readonly version: string;
		readonly workdir: string;
		readonly viewModel?: HomeViewModel;
	};
	readonly onSelectTab: (tabId: string) => void;
	readonly onSetTabKeepAlive?: (tabId: string, enabled: boolean) => void;
	readonly onOpenTabJump?: (options?: { focusHidden?: boolean }) => void;
	readonly onSendPrompt: (text: string) => void;
	readonly onOpenModelPicker?: () => void;
	readonly onOpenThinkingPicker?: () => void;
	readonly onOpenWorkdirPicker?: () => void;
	readonly onStopTurn?: () => void;
	readonly onEditQueue?: () => void;
	readonly onOpenExternalEditor?: () => void;
	readonly onExitVimMode?: () => void;
	readonly onHomeSelectAgent: (index: number) => void;
	readonly onHomeAttachAgent: (index: number) => void;
	readonly onHomeMove?: (delta: number) => void;
	readonly onHomeJumpToEdge?: (edge: "start" | "end") => void;
	readonly onHomeToggleNonIdle?: () => void;
	readonly onHomeAction: (action: HomeAction) => void;
	readonly onHomeLauncherAction?: (action: "agents" | "resume" | "new-session") => void;
	readonly onHomePackageUpdates?: (packages: readonly string[]) => void;
	readonly onHomeCycleAgentColor?: (tabId: string) => void;
	readonly onCopyText?: (text: string, label: string) => void;
	readonly onDismissTopOverlay?: (target?: Component) => void;
	readonly onDismissActiveSelector?: () => void;
}

/** Estimated visual gap (in rows) between adjacent top-level blocks in Tern's `main`. */
const VIM_BLOCK_GAP_ROWS = 1;
/** Minimum work-fold gap height (in rows) that promotes into a steppable virtual `gap` segment. */
const VIM_GAP_SEGMENT_MIN_ROWS = 4;

type VimScrollSegment =
	| {
			readonly kind: "block";
			/** Reveal target when positioned at the start of this segment (`rowOffset === 0`). */
			readonly id: string;
			/** Every `ChatScrollTarget.id` merged into this segment (for prompt jumps & tab anchor restore). */
			readonly targetIds: readonly string[];
			/** Container node id that can host `mpi.vim.pin` for monotonic percentage scrolling inside the block. */
			readonly pinParentId?: string;
			readonly pinPlacement?: VimPinPlacement;
			readonly pinMinFraction: number;
			/** Extra visual rows of short Tern-rendered work-fold chrome directly above this segment. */
			readonly leadingGapRows: number;
			readonly approxLines: number;
	  }
	| {
			readonly kind: "gap";
			/** Synthetic stable segment id (never passed to `revealNode`). */
			readonly id: string;
			readonly targetIds: readonly string[];
			/** Top-level `main` container immediately after this work-fold gap hosting negative-`top` `mpi.vim.pin`. */
			readonly anchorParentId?: string;
			readonly anchorPlacement?: VimPinPlacement;
			/** Top-level `main` node id to insert a fallback zero-height anchor before (`undefined` = append at end). */
			readonly anchorBeforeId?: string;
			readonly leadingGapRows: 0;
			readonly approxLines: number;
			readonly gapPx: number;
	  };

interface VimScrollCursor {
	readonly segmentIndex: number;
	/** Anchor id for re-matching if sibling targets shift between frames. */
	readonly segmentId: string;
	/** Visual row offset within `segments[segmentIndex]` (`0 <= rowOffset < approxLines`). */
	readonly rowOffset: number;
	/** `0` when resting at `segment.id` top; `1..99` when positioned via `%` `mpi.vim.pin`. */
	readonly pinPct: number;
	/** Positive CSS pixel offset above `pinParentId` (rendered as `top: -Npx`) inside a work-fold gap. */
	readonly pinGapOffsetPx?: number;
	/** Top-level `main` node id to insert a transient zero-height anchor before (`undefined` = append at end). */
	readonly gapAnchorBeforeId?: string;
	readonly pinParentId?: string;
	readonly pinPlacement?: VimPinPlacement;
}

function buildVimScrollSegments(
	targets: readonly ChatScrollTarget[],
	trailingGapRows = 0,
	trailingGapPx = 0,
	linePx = 18,
): { readonly segments: VimScrollSegment[]; readonly unsegmentedTrailingGapRows: number } {
	const segments: VimScrollSegment[] = [];
	for (const target of targets) {
		const lines = Math.max(1, target.approxLines);
		const prev = segments[segments.length - 1];
		const rawLeadingGapRows = target.leadingGapRows ?? 0;
		const promoteLeadingGap = rawLeadingGapRows > VIM_GAP_SEGMENT_MIN_ROWS;
		if (promoteLeadingGap) {
			const gapPx = Math.max(
				Math.round(rawLeadingGapRows * linePx),
				Math.round(target.leadingGapPx ?? rawLeadingGapRows * linePx),
			);
			segments.push({
				kind: "gap",
				id: `gap:before:${target.id}`,
				targetIds: [],
				anchorParentId: target.pinParentId,
				anchorPlacement: target.pinPlacement,
				anchorBeforeId: target.pinParentId ?? target.id,
				leadingGapRows: 0,
				approxLines: rawLeadingGapRows,
				gapPx,
			});
		}
		// Merge adjacent sibling targets inside the same container (e.g. chunked `md` nodes inside one
		// `omp.assistant` reply) into one continuous `[0%, 100%)` coordinate space so sub-block `%` pins
		// never jump backwards at chunk boundaries.
		if (
			!promoteLeadingGap &&
			prev &&
			prev.kind === "block" &&
			target.pinParentId !== undefined &&
			prev.pinParentId === target.pinParentId
		) {
			segments[segments.length - 1] = {
				kind: "block",
				id: prev.id,
				targetIds: [...prev.targetIds, target.id],
				pinParentId: prev.pinParentId,
				pinPlacement: prev.pinPlacement,
				pinMinFraction: prev.pinMinFraction,
				leadingGapRows: prev.leadingGapRows,
				approxLines: prev.approxLines + lines,
			};
			continue;
		}
		segments.push({
			kind: "block",
			id: target.id,
			targetIds: [target.id],
			pinParentId: target.pinParentId,
			pinPlacement: target.pinPlacement,
			pinMinFraction: target.pinMinFraction ?? 0,
			leadingGapRows: promoteLeadingGap ? 0 : rawLeadingGapRows,
			approxLines: lines,
		});
	}
	let unsegmentedTrailingGapRows = trailingGapRows;
	if (trailingGapRows > VIM_GAP_SEGMENT_MIN_ROWS) {
		const gapPx = Math.max(
			Math.round(trailingGapRows * linePx),
			Math.round(trailingGapPx > 0 ? trailingGapPx : trailingGapRows * linePx),
		);
		segments.push({
			kind: "gap",
			id: "gap:tail",
			targetIds: [],
			leadingGapRows: 0,
			approxLines: trailingGapRows,
			gapPx,
		});
		unsegmentedTrailingGapRows = 0;
	}
	return { segments, unsegmentedTrailingGapRows };
}

function segmentStartRows(
	segments: readonly VimScrollSegment[],
	trailingGapRows = 0,
): {
	readonly starts: number[];
	readonly totalRows: number;
} {
	const starts: number[] = [];
	let acc = 0;
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i]!;
		if (i > 0) acc += Math.max(VIM_BLOCK_GAP_ROWS, seg.leadingGapRows);
		else if (seg.leadingGapRows > 0) acc += seg.leadingGapRows;
		starts.push(acc);
		acc += Math.max(1, seg.approxLines);
	}
	if (trailingGapRows > 0) acc += trailingGapRows;
	return { starts, totalRows: acc };
}

function computePinPct(segment: Extract<VimScrollSegment, { kind: "block" }>, rowOffset: number): number {
	const span = Math.max(1, segment.approxLines);
	if (!segment.pinParentId || span <= 4 || rowOffset < 1.5) return 0;
	const rawFrac = Math.min(0.99, Math.max(0, rowOffset / span));
	const mapped = segment.pinMinFraction + rawFrac * (1 - segment.pinMinFraction);
	return Math.max(1, Math.min(99, Math.round(mapped * 100)));
}

function rowOffsetForPinPct(segment: Extract<VimScrollSegment, { kind: "block" }>, pinPct: number): number {
	if (pinPct <= 0) return 0;
	const span = Math.max(1, segment.approxLines);
	const frac = pinPct / 100;
	const range = Math.max(0.05, 1 - segment.pinMinFraction);
	const rawFrac = Math.max(0, Math.min(0.99, (frac - segment.pinMinFraction) / range));
	return rawFrac * span;
}

function computeGapPinOffsetPx(segment: Extract<VimScrollSegment, { kind: "gap" }>, rowOffset: number): number {
	const span = Math.max(1, segment.approxLines);
	const remainingFrac = Math.max(0, Math.min(1, 1 - rowOffset / span));
	return Math.max(1, Math.round(remainingFrac * segment.gapPx));
}

function rowOffsetForGapPinPx(segment: Extract<VimScrollSegment, { kind: "gap" }>, pinGapOffsetPx: number): number {
	const span = Math.max(1, segment.approxLines);
	const frac = Math.max(0, Math.min(1, 1 - pinGapOffsetPx / Math.max(1, segment.gapPx)));
	return Math.max(0, Math.min(span - 0.01, frac * span));
}

function makeGapCursor(
	segIdx: number,
	seg: Extract<VimScrollSegment, { kind: "gap" }>,
	rowOffset: number,
	pinGapOffsetPx = computeGapPinOffsetPx(seg, rowOffset),
): VimScrollCursor {
	return {
		segmentIndex: segIdx,
		segmentId: seg.id,
		rowOffset,
		pinPct: 0,
		pinGapOffsetPx,
		...(seg.anchorParentId
			? { pinParentId: seg.anchorParentId, pinPlacement: seg.anchorPlacement ?? ("start" as const) }
			: {}),
		...(seg.anchorBeforeId ? { gapAnchorBeforeId: seg.anchorBeforeId } : {}),
	};
}

function resolveDocRowToCursor(
	segments: readonly VimScrollSegment[],
	starts: readonly number[],
	docRow: number,
): VimScrollCursor {
	const last = segments.length - 1;
	let segIdx = last;
	for (let i = 0; i < segments.length; i++) {
		const segEnd = i + 1 < segments.length ? starts[i + 1]! : Number.POSITIVE_INFINITY;
		if (docRow < segEnd) {
			segIdx = i;
			break;
		}
	}
	const seg = segments[segIdx]!;
	const span = Math.max(1, seg.approxLines);
	const rawOffset = Math.max(0, Math.min(span - 0.01, docRow - starts[segIdx]!));
	if (seg.kind === "gap") {
		return makeGapCursor(segIdx, seg, rawOffset);
	}
	const pinPct = computePinPct(seg, rawOffset);
	return {
		segmentIndex: segIdx,
		segmentId: seg.id,
		rowOffset: pinPct > 0 ? rawOffset : 0,
		pinPct,
		...(pinPct > 0 ? { pinParentId: seg.pinParentId, pinPlacement: seg.pinPlacement } : {}),
	};
}

function estimateDockHeightPx(dockNodes: readonly TspNode[]): number {
	let px = 0;
	for (const node of dockNodes) {
		const role = typeof node.p?.role === "string" ? node.p.role : "";
		if (role === "mpi.vim.bar") {
			px += 52;
		} else if (role === "omp.status") {
			px += node.p?.mark === "mobile" ? 30 : 22;
		} else if (role === "omp.composer.bar") {
			px += 30;
		} else if (role === "omp.queue") {
			const children = node.c ?? [];
			const rows = Math.max(1, children.length);
			px += Math.min(180, 26 + rows * 22);
		} else if (role === "omp.hud.activity") {
			px += 28;
		} else if (role === "omp.editor" || role === "omp.editor.bash") {
			const children = node.c ?? [];
			let editorPx = 12;
			for (const child of children) {
				const childRole = typeof child.p?.role === "string" ? child.p.role : "";
				if (childRole === "omp.composer.context") {
					editorPx += 4;
				} else if (childRole === "omp.user.images" || childRole === "omp.composer.attachments") {
					editorPx += 56;
				} else if (childRole === "omp.composer.bar") {
					editorPx += 28;
				} else if (childRole === "omp.composer.line") {
					const editorChild = child.c?.find((item) => item.k === "editor");
					const text = typeof editorChild?.p?.text === "string" ? editorChild.p.text : "";
					const lineCount = Math.max(1, Math.min(8, text.split("\n").length));
					editorPx += 20 + lineCount * 20;
				} else {
					editorPx += 24;
				}
			}
			px += Math.max(48, editorPx);
		} else if (role === "mpi.dock.widgets") {
			const children = node.c ?? [];
			if (children.length === 1 && children[0]!.p?.role === "mpi.widget.summary") {
				px += 44;
			} else {
				let widgetPx = 10;
				for (const card of children) {
					const bodyLines = card.c?.length ?? 0;
					widgetPx += card.p?.collapsed ? 40 : Math.min(220, 42 + bodyLines * 20);
				}
				px += Math.min(300, widgetPx);
			}
		} else {
			px += 30;
		}
	}
	return Math.max(56, px);
}

function estimateVimViewportRows(context: TspRenderContext, tabBarRows: number, dockNodes: readonly TspNode[]): number {
	const metrics = resolveScrollMetrics(context);
	const { cellH } = resolveLogicalCellPx(context.capabilities.cell);
	const panePx = Math.max(240, context.rows * cellH);
	// `context.rows` already excludes Tern's outer window titlebar; only deduct the in-pane top clearance + dock.
	const topChromePx = tabBarRows > 0 ? tabBarRows * 30 + 10 : 24;
	const dockPx = estimateDockHeightPx(dockNodes);
	const contentViewportPx = Math.max(120, panePx - topChromePx - dockPx);
	return Math.max(6, Math.round(contentViewportPx / metrics.linePx));
}

function injectVimScrollPin(
	mainNodes: readonly TspNode[],
	parentId: string,
	placement: VimPinPlacement,
	pinId: string,
	pinMark: string,
): { readonly nodes: readonly TspNode[]; readonly injected: boolean } {
	const idx = mainNodes.findIndex((node) => node.id === parentId);
	if (idx === -1) return { nodes: mainNodes, injected: false };
	const parent = mainNodes[idx]!;
	const existing = parent.c ?? [];
	const pinNode: TspNode = {
		id: pinId,
		k: "el",
		p: { tag: "div", role: "mpi.vim.pin", mark: pinMark },
	};
	let nextChildren: readonly TspNode[];
	if (placement === "end") {
		nextChildren = [...existing, pinNode];
	} else if (placement === "before-first-answer") {
		const insertAt = existing.findIndex((child) => child.p?.chatPart !== "thought");
		if (insertAt <= 0) {
			nextChildren = insertAt === 0 ? [pinNode, ...existing] : [...existing, pinNode];
		} else {
			nextChildren = [...existing.slice(0, insertAt), pinNode, ...existing.slice(insertAt)];
		}
	} else {
		nextChildren = [pinNode, ...existing];
	}
	const nextNodes = mainNodes.slice();
	nextNodes[idx] = { ...parent, c: nextChildren };
	return { nodes: nextNodes, injected: true };
}

function injectVimGapAnchorPin(
	mainNodes: readonly TspNode[],
	beforeId: string | undefined,
	anchorId: string,
	pinId: string,
	pinMark: string,
): { readonly nodes: readonly TspNode[]; readonly injected: boolean } {
	const anchorNode: TspNode = {
		id: anchorId,
		k: "el",
		p: { tag: "div", role: "mpi.vim.gap-anchor" },
		c: [{ id: pinId, k: "el", p: { tag: "div", role: "mpi.vim.pin", mark: pinMark } }],
	};
	const nextNodes = mainNodes.slice();
	if (beforeId) {
		const idx = mainNodes.findIndex((node) => node.id === beforeId);
		if (idx !== -1) {
			nextNodes.splice(idx, 0, anchorNode);
			return { nodes: nextNodes, injected: true };
		}
	}
	nextNodes.push(anchorNode);
	return { nodes: nextNodes, injected: true };
}

function findFallbackRevealId(
	segments: readonly VimScrollSegment[],
	cursor: VimScrollCursor | undefined,
): string | undefined {
	if (!cursor) return undefined;
	const matched = segments.find((seg) => seg.id === cursor.segmentId) ?? segments[cursor.segmentIndex];
	if (matched) {
		if (matched.kind === "block") return matched.id;
		if (matched.anchorParentId) return matched.anchorParentId;
		if (matched.anchorBeforeId) return matched.anchorBeforeId;
	}
	const firstBlock = segments.find((seg) => seg.kind === "block");
	return firstBlock?.id;
}

export class TspInteractiveBridge implements TspSurfaceProvider {
	private readonly host: TspBridgeHost;
	private readonly chatProjector = new TspChatProjector();
	private readonly dockProjector = new TspDockProjector();
	private readonly homeProjector = new TspHomeSurfaceProjector();
	private readonly overlayProjector = new TspOverlayProjector();

	private activeOverlay: ActiveTspNativeOverlay | undefined;
	private pausedOverlay: ActiveTspNativeOverlay | undefined;
	private boundRenderer: TuiTspRenderer | undefined;
	private unsubscribeInput: (() => void) | undefined;
	private readonly lastTailRevealNodeIdByTab = new Map<string, string>();
	private readonly lastTopClearanceNodeIdByTab = new Map<string, string>();
	private pendingTabRevealId: string | undefined;
	private pendingBottomSnapTabId: string | undefined;
	private activeBottomSentinel:
		| { readonly tabId: string; readonly surfaceId: string; readonly ackSeq: number }
		| undefined;
	private pendingPinReveal:
		| { readonly tabId: string; readonly pinId: string; readonly needsSettleFollowUp: boolean }
		| undefined;
	private activePinSettle:
		| {
				readonly tabId: string;
				readonly surfaceId: string;
				readonly ackSeq: number;
				readonly pinId: string;
				readonly parentId: string;
				readonly pinPct: number;
				readonly pinGapOffsetPx?: number;
		  }
		| undefined;
	private readonly lastScrollSegmentsByTab = new Map<string, readonly VimScrollSegment[]>();
	private readonly lastTrailingGapRowsByTab = new Map<string, number>();
	private readonly lastUserMessagesByTab = new Map<
		string,
		readonly { readonly id: string; readonly label: string }[]
	>();
	private readonly vimCursorByTab = new Map<string, VimScrollCursor>();
	private readonly vimViewportRowsByTab = new Map<string, number>();
	private readonly vimViewportSizeByTab = new Map<string, string>();
	private readonly vimHighlightByTab = new Map<string, string>();
	/** Fallback per-tab dragged drawer width (cols) when host does not supply WidgetPanelTabState. */
	private readonly drawerWidthByTab = new Map<string, number>();
	private lastAgentsSelectedRowId: string | undefined;
	/** Per-tab inline surface ids allocated when Tern supports `adopt`. */
	private readonly tabSurfaceIds = new Map<string, string>();
	private initialSurfaceMapped = false;
	private closedActiveSurfaceId: string | undefined;
	private lastClosedTabId: string | undefined;
	private nextTabSurfaceId = 1;

	constructor(host: TspBridgeHost) {
		this.host = host;
	}

	/** Resolve a stable inline surface id for `tabId` (reusing the initial surface for the first tab). */
	private resolveTabSurfaceId(tabId: string, ui: TuiTspRenderer): string {
		let surfaceId = this.tabSurfaceIds.get(tabId);
		if (surfaceId) return surfaceId;
		if (!this.initialSurfaceMapped) {
			this.initialSurfaceMapped = true;
			surfaceId = ui.getInlineSurfaceId();
		} else {
			surfaceId = `mpi-tab-${this.nextTabSurfaceId++}`;
		}
		this.tabSurfaceIds.set(tabId, surfaceId);
		return surfaceId;
	}

	/** Attach to `TuiTspRenderer` when active; no-op on non-TSP renderers. */
	attachIfActive(): boolean {
		const ui = this.host.getUi();
		if (!isTspRenderer(ui)) {
			this.unsubscribeInput?.();
			this.unsubscribeInput = undefined;
			this.boundRenderer = undefined;
			return false;
		}
		if (this.boundRenderer !== ui) {
			this.unsubscribeInput?.();
			this.boundRenderer = ui;
			ui.setSurfaceProvider(this);
			if (isTspTerminalAdapter(ui.terminal)) ui.terminal.setPasteTarget(() => this.capturePasteTarget(ui));
			this.unsubscribeInput = ui.addInputListener((data) => {
				if (this.activeOverlay) {
					this.activeOverlay.handleKey(data);
					this.boundRenderer?.requestRender(true);
					return { consume: true };
				}
				if (
					this.overlayProjector.hasModalWidgetDrawer() &&
					this.getActiveEditorSelectors().length === 0 &&
					!ui.hasCapturingOverlay()
				) {
					if (isKeyRelease(data)) return { consume: true };
					if (getKeybindings().matches(data, "tui.select.cancel")) {
						this.host.closeWidgetDrawer();
						this.boundRenderer?.requestRender(true);
					}
					return { consume: true };
				}
				if (isKeyRelease(data)) return undefined;
				const focused = ui.getFocusedComponent();
				if (handleTspSettingsKey(focused, data) || this.overlayProjector.handleFieldInput(focused, data)) {
					ui.requestRender(true);
					return { consume: true };
				}
				// Support vim `j`/`k`/`g`/`G` navigation on the Agents screen when no modal/selector is open.
				const home = this.host.getHomeState();
				if (
					home.active &&
					home.mode === "agents" &&
					this.getActiveEditorSelectors().length === 0 &&
					!ui.hasCapturingOverlay()
				) {
					const key = decodePrintableKey(data) ?? data;
					if (key === "j") {
						this.host.onHomeMove?.(1);
						return { consume: true };
					}
					if (key === "k") {
						this.host.onHomeMove?.(-1);
						return { consume: true };
					}
					if (key === "g") {
						this.host.onHomeJumpToEdge?.("start");
						return { consume: true };
					}
					if (key === "G") {
						this.host.onHomeJumpToEdge?.("end");
						return { consume: true };
					}
				}
				return undefined;
			});
		}
		return true;
	}

	private capturePasteTarget(ui: TuiTspRenderer): TspPasteTarget {
		const focus = ui.getFocusedComponent();
		const overlay = this.activeOverlay;
		const editor = this.host.getEditor();
		const draft = editor instanceof MixcodePromptEditor ? editor.tspImages : undefined;
		const isCurrent = () =>
			this.boundRenderer === ui &&
			!ui.isSuspended() &&
			ui.getFocusedComponent() === focus &&
			this.activeOverlay === overlay &&
			this.host.getEditor() === editor &&
			(!(editor instanceof MixcodePromptEditor) || editor.tspImages === draft);
		const error = (message: string) => this.host.onPasteError?.(message);
		const target: TspPasteTarget = {
			isCurrent,
			isCancel: (key) =>
				getKeybindings().matches(key, "app.interrupt") || getKeybindings().matches(key, "app.clear"),
			text: (text) => {
				// Do not let embedded terminal controls end a paste or inject extra keys.
				ui.injectInput(`\x1b[200~${text.replaceAll("\x1b", "")}\x1b[201~`);
			},
			error,
		};
		if (
			!(editor instanceof MixcodePromptEditor) ||
			!draft ||
			(overlay && overlay.kind !== "draft-editor") ||
			this.overlayProjector.hasModalWidgetDrawer() ||
			focus !== editor ||
			ui.hasCapturingOverlay() ||
			this.getActiveEditorSelectors().length
		)
			return target;
		const state = editor.getTspEditorSnapshot();
		if (state.shellMode || state.vimMode || editor.shouldBlockEditorInput?.()) return target;
		target.image = (bytes, mimeType) => {
			if (ui.hasCapturingOverlay() || editor.shouldBlockEditorInput?.() || this.getActiveEditorSelectors().length)
				return false;
			if (detectSupportedImageMimeType(bytes) !== mimeType) {
				error("Invalid or unsupported clipboard image.");
				return false;
			}
			if (!draft.insert([{ bytes, mimeType }])) {
				error("Image attachments exceed the draft limit.");
				return false;
			}
			ui.requestRender();
			return true;
		};
		return target;
	}

	get isActive(): boolean {
		return this.attachIfActive();
	}

	get hasActiveNativeOverlay(): boolean {
		return this.activeOverlay !== undefined;
	}

	/** Render the active native TSP overlay (picker, prefs, sheet) as plain text for `mpi ctl dump-screen`. */
	renderActiveNativeOverlayText(): string[] {
		if (!this.activeOverlay) return [];
		return formatTspNodeText(this.activeOverlay.buildNode());
	}

	getStylesheets(): readonly { readonly name: string; readonly css: string }[] {
		return [
			{ name: MPI_TSP_STYLESHEET_NAME, css: MPI_TSP_STYLESHEET },
			{ name: MPI_DRAFT_STYLESHEET_NAME, css: MPI_DRAFT_STYLESHEET },
			{ name: MPI_MOBILE_STYLESHEET_NAME, css: MPI_MOBILE_STYLESHEET },
			{ name: MPI_CLICK_STYLESHEET_NAME, css: MPI_CLICK_STYLESHEET },
		];
	}

	/** Called by TabUiHandover when switching tabs so scroll position is restored safely on render. */
	onTabSwitched(outgoingTabId: string | undefined, incomingTabId: string): void {
		if (this.activeOverlay?.kind === "draft-editor") {
			this.disposeActiveOverlays();
		}
		if (outgoingTabId) {
			this.clearBottomSentinel(outgoingTabId);
			this.clearPinReveal(outgoingTabId);
			const cursor = this.vimCursorByTab.get(outgoingTabId);
			const outgoingSegments = this.lastScrollSegmentsByTab.get(outgoingTabId) ?? [];
			const vimTarget = cursor ? outgoingSegments[cursor.segmentIndex] : undefined;
			// Persist only explicit Vim positions; non-Vim tabs rely on Tern's native bottom-follow
			// instead of sending `reveal(..., "end")`, which Tern treats as `"nearest"` and which
			// exits bottom-follow mode on every switch.
			this.chatProjector.rememberTabAnchor(
				outgoingTabId,
				vimTarget && !vimTarget.id.includes(".stream") ? vimTarget.id : undefined,
			);
		}
		if (!this.attachIfActive() || !this.boundRenderer) return;
		if (this.boundRenderer.supportsInlineAdopt()) {
			if (outgoingTabId && !this.initialSurfaceMapped && outgoingTabId !== this.lastClosedTabId) {
				this.resolveTabSurfaceId(outgoingTabId, this.boundRenderer);
			}
			const nextSurfaceId = this.resolveTabSurfaceId(incomingTabId, this.boundRenderer);
			this.boundRenderer.switchInlineSurface(nextSurfaceId);
			if (this.closedActiveSurfaceId && this.closedActiveSurfaceId !== nextSurfaceId) {
				const closedSurfaceId = this.closedActiveSurfaceId;
				this.closedActiveSurfaceId = undefined;
				this.boundRenderer.disposeInlineSurface(closedSurfaceId);
			}
		}
		this.pendingTabRevealId = incomingTabId;
		this.boundRenderer.requestRender(true);
	}

	/** Clear all per-tab TSP state when a tab is closed. */
	onTabClosed(tabId: string): void {
		this.clearBottomSentinel(tabId);
		this.clearPinReveal(tabId);
		this.vimCursorByTab.delete(tabId);
		this.vimViewportRowsByTab.delete(tabId);
		this.vimViewportSizeByTab.delete(tabId);
		this.vimHighlightByTab.delete(tabId);
		this.drawerWidthByTab.delete(tabId);
		this.lastScrollSegmentsByTab.delete(tabId);
		this.lastTrailingGapRowsByTab.delete(tabId);
		this.lastTailRevealNodeIdByTab.delete(tabId);
		this.lastTopClearanceNodeIdByTab.delete(tabId);
		this.lastUserMessagesByTab.delete(tabId);
		if (this.pendingTabRevealId === tabId) {
			this.pendingTabRevealId = undefined;
		}
		const surfaceId = this.tabSurfaceIds.get(tabId);
		this.lastClosedTabId = tabId;
		if (surfaceId) {
			this.tabSurfaceIds.delete(tabId);
			if (this.boundRenderer?.getInlineSurfaceId() === surfaceId) {
				this.closedActiveSurfaceId = surfaceId;
			}
			this.boundRenderer?.disposeInlineSurface(surfaceId);
		}
		this.chatProjector.clearTab(tabId);
		this.dockProjector.clearTab(tabId);
	}

	/** Called by HomeController when entering/leaving MixCode Home or switching Launcher <-> Agents. */
	onHomeSurfaceChanged(active: boolean): void {
		if (this.activeOverlay?.kind === "draft-editor") {
			this.disposeActiveOverlays();
		}
		if (!this.attachIfActive() || !this.boundRenderer) return;
		this.lastAgentsSelectedRowId = undefined;
		if (active) {
			this.boundRenderer.openScreenSurface("MixCode Home", { chat: false, inline: false });
		} else {
			this.boundRenderer.closeScreenSurface();
		}
		this.boundRenderer.requestRender(true);
	}

	/** Called before suspending to shell (`Ctrl+Z`). */
	suspend(): boolean {
		if (!this.attachIfActive() || !this.boundRenderer) return false;
		if (this.boundRenderer.isSuspended()) return false;
		this.boundRenderer.suspendSurface();
		return true;
	}

	/** Suspend surfaces and drain Tern's suspend `ack` before spawning an external editor or suspending. */
	async suspendForExternalCommand(): Promise<boolean> {
		if (!this.attachIfActive() || !this.boundRenderer) return false;
		if (this.boundRenderer.isSuspended()) return false;
		await this.boundRenderer.suspendSurfaceAndDrain();
		return this.boundRenderer.isSuspended();
	}

	/**
	 * Drain Tern's suspend `ack` before sending `SIGTSTP` and restore the TSP
	 * surface on `SIGCONT`. Returns false when TSP is inactive.
	 */
	handleCtrlZ(callbacks?: {
		readonly isShuttingDown?: () => boolean;
		readonly onAfterResume?: () => void;
		readonly onError?: (message: string) => void;
	}): boolean {
		if (!this.attachIfActive() || !this.boundRenderer) return false;
		void this.suspendForExternalCommand()
			.then((didSuspend) => {
				if (!didSuspend || callbacks?.isShuttingDown?.() || !this.isActive) return;
				const suspendKeepAlive = setInterval(() => {}, 2 ** 30);
				const ignoreSigint = () => {};
				process.on("SIGINT", ignoreSigint);
				const onSigCont = () => {
					clearInterval(suspendKeepAlive);
					process.removeListener("SIGINT", ignoreSigint);
					this.resume();
					callbacks?.onAfterResume?.();
					this.host.getUi().requestRender(true);
				};
				process.once("SIGCONT", onSigCont);
				try {
					process.kill(0, "SIGTSTP");
				} catch (error) {
					clearInterval(suspendKeepAlive);
					process.removeListener("SIGINT", ignoreSigint);
					process.removeListener("SIGCONT", onSigCont);
					this.resume();
					callbacks?.onError?.(error instanceof Error ? error.message : String(error));
				}
			})
			.catch((error) => {
				callbacks?.onError?.(error instanceof Error ? error.message : String(error));
			});
		return true;
	}

	private clearBottomSentinel(tabId?: string): void {
		if (tabId === undefined || this.pendingBottomSnapTabId === tabId) {
			this.pendingBottomSnapTabId = undefined;
		}
		if (tabId === undefined || this.activeBottomSentinel?.tabId === tabId) {
			this.activeBottomSentinel = undefined;
		}
	}

	private clearPinReveal(tabId?: string): void {
		if (tabId === undefined || this.pendingPinReveal?.tabId === tabId) {
			this.pendingPinReveal = undefined;
		}
		if (tabId === undefined || this.activePinSettle?.tabId === tabId) {
			this.activePinSettle = undefined;
		}
	}

	/**
	 * Snap to the true transcript bottom via a transient 0px tail sentinel revealed at `"start"`.
	 * Revealing a zero-height tail node at `"start"` clamps Tern's scroll offset to 0 and re-engages
	 * native bottom-follow, so expanding the composer when leaving Vim keeps the latest lines uncovered.
	 */
	private requestBottomSnap(tabId: string): void {
		this.clearPinReveal(tabId);
		this.pendingBottomSnapTabId = tabId;
		this.boundRenderer?.requestRender(true);
	}

	onInlineFrameAck(surfaceId: string, seq: number): void {
		const sentinel = this.activeBottomSentinel;
		if (sentinel && sentinel.surfaceId === surfaceId && seq >= sentinel.ackSeq) {
			this.activeBottomSentinel = undefined;
			if (this.pendingBottomSnapTabId !== sentinel.tabId) {
				this.boundRenderer?.requestRender();
			}
		}
		// When entering a previously unmounted (virtualized) block with a non-zero `%` pin,
		// Tern's first reveal mounts the block at its top; a single post-ack reveal lands on the exact `%` pin.
		const pinSettle = this.activePinSettle;
		if (pinSettle && pinSettle.surfaceId === surfaceId && seq >= pinSettle.ackSeq) {
			this.activePinSettle = undefined;
			const editor = this.host.getEditor();
			const inVimMode = editor instanceof MixcodePromptEditor && editor.getTspEditorSnapshot().vimMode;
			const cursor = this.vimCursorByTab.get(pinSettle.tabId);
			const expectedParentId = cursor?.pinParentId ?? `t.${pinSettle.tabId}.vim.gap-anchor`;
			if (
				inVimMode &&
				cursor &&
				expectedParentId === pinSettle.parentId &&
				cursor.pinPct === pinSettle.pinPct &&
				cursor.pinGapOffsetPx === pinSettle.pinGapOffsetPx &&
				pinSettle.tabId === this.host.getActiveTabId()
			) {
				this.boundRenderer?.revealNode(pinSettle.pinId, "start");
			}
		}
	}

	/** Build a VimTranscriptController backed by TSP `reveal` ops + transient `%` pins when TSP is active. */
	createVimController(
		getVimState: () => VimTabState,
		showUserMessagePreview: (labels: readonly string[], selectedIndex: number) => void,
	): VimTranscriptController | undefined {
		if (!this.attachIfActive() || !this.boundRenderer) return undefined;
		const renderer = this.boundRenderer;
		const tabKey = () => this.host.getActiveTabId();
		const segmentsForTab = (key = tabKey()) => this.lastScrollSegmentsByTab.get(key) ?? [];
		const revealPrompt = (key: string, nodeId: string) => {
			if (!this.lastTopClearanceNodeIdByTab.has(key)) {
				renderer.revealNode(nodeId, "start");
				return;
			}
			this.activePinSettle = undefined;
			this.pendingPinReveal = { tabId: key, pinId: `t.${key}.vim.pin`, needsSettleFollowUp: true };
			renderer.requestRender(true);
		};

		return {
			available: () => this.isActive,
			scrollLines: (lines: number) => {
				const key = tabKey();
				const segments = segmentsForTab(key);
				if (lines === 0) return;
				const tailRevealId = this.lastTailRevealNodeIdByTab.get(key);
				const topClearanceId = this.lastTopClearanceNodeIdByTab.get(key);
				if (segments.length === 0) {
					if (lines < 0 && tailRevealId) {
						this.requestBottomSnap(key);
					} else if (lines > 0 && topClearanceId) {
						this.clearBottomSentinel(key);
						this.clearPinReveal(key);
						renderer.revealNode(topClearanceId, "start");
					}
					return;
				}
				this.vimHighlightByTab.delete(key);
				const last = segments.length - 1;
				const { starts, totalRows } = segmentStartRows(segments, this.lastTrailingGapRowsByTab.get(key) ?? 0);
				const visibleRows = this.vimViewportRowsByTab.get(key) ?? 22;
				const bottomSnapRows = Math.max(4, visibleRows - 1);
				const maxTopRow = Math.max(0, totalRows - bottomSnapRows);

				const prevCursor = this.vimCursorByTab.get(key);
				let prevSegIdx: number | undefined;
				let currentDocRow: number;
				if (!prevCursor) {
					if (lines < 0) {
						this.requestBottomSnap(key);
						return;
					}
					// Resting at bottom: begin just above the estimated top edge of the current viewport so
					// the very first `k`/`Ctrl+u` visibly scrolls up even under small height-estimate variance.
					currentDocRow = Math.max(0, totalRows - visibleRows - 2);
				} else {
					const matchedIdx =
						segments[prevCursor.segmentIndex]?.id === prevCursor.segmentId
							? prevCursor.segmentIndex
							: segments.findIndex((seg) => seg.id === prevCursor.segmentId);
					prevSegIdx = matchedIdx !== -1 ? matchedIdx : Math.max(0, Math.min(last, prevCursor.segmentIndex));
					const seg = segments[prevSegIdx]!;
					const clampedOffset = Math.max(0, Math.min(Math.max(1, seg.approxLines) - 0.01, prevCursor.rowOffset));
					currentDocRow = starts[prevSegIdx]! + clampedOffset;
				}

				const nextDocRow = currentDocRow - lines;
				if (lines < 0 && nextDocRow >= maxTopRow) {
					this.vimCursorByTab.delete(key);
					this.requestBottomSnap(key);
					return;
				}
				if (lines > 0 && nextDocRow <= 0) {
					const firstSeg = segments[0]!;
					this.clearBottomSentinel(key);
					if (topClearanceId) {
						this.vimCursorByTab.set(
							key,
							firstSeg.kind === "gap"
								? makeGapCursor(0, firstSeg, 0, firstSeg.gapPx)
								: { segmentIndex: 0, segmentId: firstSeg.id, rowOffset: 0, pinPct: 0 },
						);
						this.clearPinReveal(key);
						renderer.revealNode(topClearanceId, "start");
					} else if (firstSeg.kind === "gap") {
						const topCursor = makeGapCursor(0, firstSeg, 0, firstSeg.gapPx);
						this.vimCursorByTab.set(key, topCursor);
						this.activePinSettle = undefined;
						this.pendingPinReveal = {
							tabId: key,
							pinId: `t.${key}.vim.pin`,
							needsSettleFollowUp: prevCursor?.pinParentId !== topCursor.pinParentId,
						};
						renderer.requestRender(true);
					} else {
						this.vimCursorByTab.set(key, {
							segmentIndex: 0,
							segmentId: firstSeg.id,
							rowOffset: 0,
							pinPct: 0,
						});
						this.clearPinReveal(key);
						renderer.revealNode(firstSeg.id, "start");
					}
					return;
				}

				// When stepping up out of a tall pinned block (or tall work-fold gap), land cleanly on its top edge
				// first instead of skipping both its top lines and any folded work head above it in one press.
				let nextCursor: VimScrollCursor;
				if (lines > 0 && prevCursor && prevSegIdx !== undefined && nextDocRow < starts[prevSegIdx]!) {
					const seg = segments[prevSegIdx]!;
					if (seg.kind === "block" && prevCursor.pinPct > 2) {
						nextCursor = { segmentIndex: prevSegIdx, segmentId: seg.id, rowOffset: 0, pinPct: 0 };
					} else if (seg.kind === "gap" && prevCursor.rowOffset > 2) {
						nextCursor = makeGapCursor(prevSegIdx, seg, 0, seg.gapPx);
					} else {
						nextCursor = resolveDocRowToCursor(segments, starts, Math.max(0, nextDocRow));
					}
				} else {
					nextCursor = resolveDocRowToCursor(segments, starts, Math.max(0, nextDocRow));
				}

				// Anti-stall guard: on very tall blocks/gaps where small line deltas quantize to the same pin stop,
				// or on short blocks without a pin, always advance by at least 1% / 1 line / 1 segment.
				if (
					prevCursor &&
					prevSegIdx !== undefined &&
					nextCursor.segmentIndex === prevSegIdx &&
					nextCursor.pinPct === prevCursor.pinPct &&
					nextCursor.pinGapOffsetPx === prevCursor.pinGapOffsetPx
				) {
					const seg = segments[prevSegIdx]!;
					if (seg.kind === "gap") {
						const prevPx = prevCursor.pinGapOffsetPx ?? computeGapPinOffsetPx(seg, prevCursor.rowOffset);
						const stepPx = Math.max(16, Math.round(seg.gapPx / Math.max(1, seg.approxLines)));
						if (lines > 0) {
							if (prevPx < seg.gapPx) {
								const nudgedPx = Math.min(seg.gapPx, prevPx + stepPx);
								nextCursor = makeGapCursor(prevSegIdx, seg, rowOffsetForGapPinPx(seg, nudgedPx), nudgedPx);
							} else if (prevSegIdx > 0) {
								const prevSeg = segments[prevSegIdx - 1]!;
								if (prevSeg.kind === "gap") {
									nextCursor = makeGapCursor(prevSegIdx - 1, prevSeg, Math.max(0, prevSeg.approxLines - 1), 1);
								} else {
									const pct = prevSeg.pinParentId && prevSeg.approxLines > 4 ? 95 : 0;
									nextCursor = {
										segmentIndex: prevSegIdx - 1,
										segmentId: prevSeg.id,
										rowOffset: pct > 0 ? rowOffsetForPinPct(prevSeg, pct) : 0,
										pinPct: pct,
										...(pct > 0
											? { pinParentId: prevSeg.pinParentId, pinPlacement: prevSeg.pinPlacement }
											: {}),
									};
								}
							}
						} else if (prevPx > 1) {
							const nudgedPx = Math.max(1, prevPx - stepPx);
							nextCursor = makeGapCursor(prevSegIdx, seg, rowOffsetForGapPinPx(seg, nudgedPx), nudgedPx);
						} else if (prevSegIdx < last) {
							const nextSeg = segments[prevSegIdx + 1]!;
							nextCursor =
								nextSeg.kind === "gap"
									? makeGapCursor(prevSegIdx + 1, nextSeg, 0, nextSeg.gapPx)
									: { segmentIndex: prevSegIdx + 1, segmentId: nextSeg.id, rowOffset: 0, pinPct: 0 };
						} else {
							this.vimCursorByTab.delete(key);
							this.requestBottomSnap(key);
							return;
						}
					} else if (seg.pinParentId && seg.approxLines > 4) {
						const minPinPct = Math.max(1, Math.ceil(seg.pinMinFraction * 100));
						if (lines > 0) {
							if (prevCursor.pinPct > minPinPct) {
								const nudgedPct = prevCursor.pinPct - 1;
								nextCursor = {
									segmentIndex: prevSegIdx,
									segmentId: seg.id,
									rowOffset: rowOffsetForPinPct(seg, nudgedPct),
									pinPct: nudgedPct,
									pinParentId: seg.pinParentId,
									pinPlacement: seg.pinPlacement,
								};
							} else if (prevCursor.pinPct > 0) {
								nextCursor = { segmentIndex: prevSegIdx, segmentId: seg.id, rowOffset: 0, pinPct: 0 };
							} else if (prevSegIdx > 0) {
								const prevSeg = segments[prevSegIdx - 1]!;
								if (prevSeg.kind === "gap") {
									const entryOffset = Math.max(0, prevSeg.approxLines - Math.min(3, prevSeg.approxLines));
									nextCursor = makeGapCursor(prevSegIdx - 1, prevSeg, entryOffset);
								} else {
									const pct = prevSeg.pinParentId && prevSeg.approxLines > 4 ? 95 : 0;
									nextCursor = {
										segmentIndex: prevSegIdx - 1,
										segmentId: prevSeg.id,
										rowOffset: pct > 0 ? rowOffsetForPinPct(prevSeg, pct) : 0,
										pinPct: pct,
										...(pct > 0
											? { pinParentId: prevSeg.pinParentId, pinPlacement: prevSeg.pinPlacement }
											: {}),
									};
								}
							}
						} else {
							const nudgedPct = prevCursor.pinPct === 0 ? Math.max(minPinPct, 1) : prevCursor.pinPct + 1;
							if (nudgedPct <= 99) {
								nextCursor = {
									segmentIndex: prevSegIdx,
									segmentId: seg.id,
									rowOffset: rowOffsetForPinPct(seg, nudgedPct),
									pinPct: nudgedPct,
									pinParentId: seg.pinParentId,
									pinPlacement: seg.pinPlacement,
								};
							} else if (prevSegIdx < last) {
								const nextSeg = segments[prevSegIdx + 1]!;
								nextCursor =
									nextSeg.kind === "gap"
										? makeGapCursor(prevSegIdx + 1, nextSeg, 0, nextSeg.gapPx)
										: { segmentIndex: prevSegIdx + 1, segmentId: nextSeg.id, rowOffset: 0, pinPct: 0 };
							} else {
								this.vimCursorByTab.delete(key);
								this.requestBottomSnap(key);
								return;
							}
						}
					} else {
						const steppedIdx = Math.max(0, Math.min(last, prevSegIdx + (lines > 0 ? -1 : 1)));
						if (lines < 0 && steppedIdx === last && prevSegIdx === last) {
							this.vimCursorByTab.delete(key);
							this.requestBottomSnap(key);
							return;
						}
						const steppedSeg = segments[steppedIdx]!;
						if (steppedSeg.kind === "gap") {
							const entryOffset =
								lines > 0 ? Math.max(0, steppedSeg.approxLines - Math.min(3, steppedSeg.approxLines)) : 0;
							nextCursor = makeGapCursor(steppedIdx, steppedSeg, entryOffset);
						} else {
							nextCursor = { segmentIndex: steppedIdx, segmentId: steppedSeg.id, rowOffset: 0, pinPct: 0 };
						}
					}
				}

				this.vimCursorByTab.set(key, nextCursor);
				this.clearBottomSentinel(key);

				if (
					(nextCursor.pinGapOffsetPx && nextCursor.pinGapOffsetPx > 0) ||
					(nextCursor.pinPct > 0 && nextCursor.pinParentId)
				) {
					const pinId = `t.${key}.vim.pin`;
					const switchedParent = prevCursor?.pinParentId !== nextCursor.pinParentId;
					this.activePinSettle = undefined;
					this.pendingPinReveal = {
						tabId: key,
						pinId,
						needsSettleFollowUp: switchedParent,
					};
					renderer.requestRender(true);
				} else {
					this.clearPinReveal(key);
					const targetSeg = segments[nextCursor.segmentIndex]!;
					const targetNodeId =
						nextCursor.segmentIndex === 0 && lines > 0 && topClearanceId
							? topClearanceId
							: targetSeg.kind === "block"
								? targetSeg.id
								: findFallbackRevealId(segments, nextCursor);
					if (targetNodeId) renderer.revealNode(targetNodeId, "start");
				}
			},
			scrollToOldest: () => {
				const key = tabKey();
				const segments = segmentsForTab(key);
				const topClearanceId = this.lastTopClearanceNodeIdByTab.get(key);
				const firstSeg = segments[0];
				if (!topClearanceId && !firstSeg) return;
				this.clearBottomSentinel(key);
				this.vimHighlightByTab.delete(key);
				if (topClearanceId) {
					this.clearPinReveal(key);
					if (firstSeg) {
						this.vimCursorByTab.set(
							key,
							firstSeg.kind === "gap"
								? makeGapCursor(0, firstSeg, 0, firstSeg.gapPx)
								: { segmentIndex: 0, segmentId: firstSeg.id, rowOffset: 0, pinPct: 0 },
						);
					}
					renderer.revealNode(topClearanceId, "start");
					return;
				}
				if (firstSeg!.kind === "gap") {
					const topCursor = makeGapCursor(0, firstSeg!, 0, firstSeg!.gapPx);
					this.vimCursorByTab.set(key, topCursor);
					this.activePinSettle = undefined;
					this.pendingPinReveal = { tabId: key, pinId: `t.${key}.vim.pin`, needsSettleFollowUp: true };
					renderer.requestRender(true);
					return;
				}
				this.clearPinReveal(key);
				this.vimCursorByTab.set(key, {
					segmentIndex: 0,
					segmentId: firstSeg!.id,
					rowOffset: 0,
					pinPct: 0,
				});
				renderer.revealNode(firstSeg!.id, "start");
			},
			scrollToNewest: () => {
				const key = tabKey();
				const segments = segmentsForTab(key);
				const target = this.lastTailRevealNodeIdByTab.get(key) ?? segments[segments.length - 1]?.id;
				if (!target) return;
				this.vimHighlightByTab.delete(key);
				this.vimCursorByTab.delete(key);
				this.requestBottomSnap(key);
			},
			toggleUserMessage: () => {
				const key = tabKey();
				const nodeId = this.vimHighlightByTab.get(key);
				if (nodeId && this.chatProjector.toggleUserMessage(key, nodeId)) {
					revealPrompt(key, nodeId);
				}
			},
			jumpUserMessage: (direction: -1 | 1) => {
				const key = tabKey();
				const prompts = this.lastUserMessagesByTab.get(key) ?? [];
				if (prompts.length === 0) return false;
				const state = getVimState();
				const current = state.userMessageIndex ?? prompts.length;
				const target =
					direction === 1
						? Math.min(current + 1, prompts.length)
						: Math.max(0, Math.min(current, prompts.length) - 1);
				state.userMessageIndex = target;
				const labels = prompts.map((p) => (p.label.length > 72 ? `${p.label.slice(0, 69)}...` : p.label));
				showUserMessagePreview(labels, target);
				if (target === current || target >= prompts.length) {
					if (target >= prompts.length) this.vimHighlightByTab.delete(key);
					return false;
				}
				this.clearBottomSentinel(key);
				this.clearPinReveal(key);
				const nodeId = prompts[target]!.id;
				this.vimHighlightByTab.set(key, nodeId);
				const segments = segmentsForTab();
				const targetIdx = segments.findIndex((seg) => seg.id === nodeId || seg.targetIds.includes(nodeId));
				if (targetIdx !== -1) {
					this.vimCursorByTab.set(key, {
						segmentIndex: targetIdx,
						segmentId: segments[targetIdx]!.id,
						rowOffset: 0,
						pinPct: 0,
					});
				}
				revealPrompt(key, nodeId);
				return true;
			},
		};
	}

	/** Called when returning from suspend or external editor. */
	resume(): boolean {
		if (!this.attachIfActive() || !this.boundRenderer) return false;
		this.boundRenderer.resumeSurface();
		return true;
	}

	// -------------------------------------------------------------------------
	// Native picker & prefs entry points (1-line delegation from InteractiveMode)
	// -------------------------------------------------------------------------

	private disposeActiveOverlays(): void {
		const paused = this.pausedOverlay;
		this.pausedOverlay = undefined;
		paused?.dispose?.();
		const active = this.activeOverlay;
		this.activeOverlay = undefined;
		active?.dispose?.();
	}

	openCommandPalette(entries: readonly CommandPaletteEntry[], onRun: (name: string) => void): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspCommandPalettePicker({
			entries,
			onRun,
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	openTabJump(
		entries: readonly TabJumpEntry[],
		activeId: string,
		onActivate: (tabId: string) => void,
		initialSelectedId?: string,
	): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspTabJumpPicker({
			entries,
			activeId,
			initialSelectedId,
			onActivate,
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	openModelPicker(
		models: readonly Model<Api>[],
		currentModel: Model<Api> | undefined,
		initialQuery: string | undefined,
		onSelect: (model: Model<Api>, persist: boolean) => void,
		extra?: {
			readonly defaultModel?: { readonly provider: string; readonly id: string };
			readonly scopedModels?: readonly Model<Api>[];
			readonly refreshModels?: () => Promise<readonly Model<Api>[]>;
			readonly onUpdated?: () => void;
		},
	): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspModelPicker({
			models,
			currentModel,
			defaultModel: extra?.defaultModel,
			scopedModels: extra?.scopedModels,
			refreshModels: extra?.refreshModels,
			onUpdated: extra?.onUpdated,
			initialQuery,
			onSelect,
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	openThinkingPicker(
		levels: readonly ThinkingLevel[],
		currentLevel: ThinkingLevel,
		defaultLevel: ThinkingLevel | undefined,
		onSelect: (level: ThinkingLevel, persist: boolean) => void,
	): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspThinkingPicker({
			levels,
			currentLevel,
			defaultLevel,
			onSelect,
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	openSessionPicker(
		sessions: readonly SessionInfo[],
		currentSessionPath: string | undefined,
		onSelect: (sessionPath: string) => void,
		extra?: {
			readonly loadCurrentSessions?: TspSessionLoader;
			readonly loadAllSessions?: TspSessionLoader;
			readonly onUpdated?: () => void;
			readonly nodeId?: string;
			readonly title?: string;
			readonly icon?: string;
			readonly emptyText?: string;
			readonly loadingText?: string;
			readonly primaryActionLabel?: string;
			readonly subtitleNoun?: string;
		},
	): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspSessionPicker({
			sessions,
			currentSessionPath,
			loadCurrentSessions: extra?.loadCurrentSessions,
			loadAllSessions: extra?.loadAllSessions,
			onUpdated: extra?.onUpdated,
			requestRender: extra?.onUpdated ? undefined : () => this.boundRenderer?.requestRender(),
			onSelect,
			onClose: () => this.closeNativeOverlay(),
			nodeId: extra?.nodeId,
			title: extra?.title,
			icon: extra?.icon,
			emptyText: extra?.emptyText,
			loadingText: extra?.loadingText,
			primaryActionLabel: extra?.primaryActionLabel,
			subtitleNoun: extra?.subtitleNoun,
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	openWorkdirPicker(startDir: string, onChoose: (dir: string) => void): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspWorkdirPicker({
			startDir,
			onChoose,
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	openTabLayoutPicker(startDir: string, onChoose: (filePath: string) => void, onCancel?: () => void): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspTabLayoutPicker({
			startDir,
			onChoose,
			onCancel,
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	openScopedModelsPicker(options: {
		readonly allModels: readonly Model<Api>[];
		readonly enabledModelIds: readonly string[] | null;
		readonly refreshStatus?: string;
		readonly refreshModels?: (signal: AbortSignal) => Promise<ScopedModelsRefreshResult>;
		readonly onChange: (enabledModelIds: string[] | null) => void;
		readonly onPersist: (enabledModelIds: string[] | null) => void;
		readonly onUpdated?: () => void;
	}): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspScopedModelsPicker({
			...options,
			onUpdated: options.onUpdated ?? (() => this.boundRenderer?.requestRender()),
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	openForkPicker(
		messages: readonly ForkMessageEntry[],
		initialSelectedId: string | undefined,
		onSelect: (entryId: string) => void,
	): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspForkPicker({
			messages,
			initialSelectedId,
			onSelect,
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	openTreePicker(
		roots: readonly SessionTreeNode[],
		currentLeafId: string | null,
		initialSelectedId: string | undefined,
		onSelect: (entryId: string) => void,
	): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspTreePicker({
			roots,
			currentLeafId,
			initialSelectedId,
			onSelect,
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	openSettingsPrefs(
		items: readonly SettingItem[],
		onChange: (id: string, value: string) => void,
		onClose?: () => void,
		onOpenSubmenu?: (item: SettingItem, currentValue: string, onDone: (selectedValue?: string) => void) => void,
	): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		const wrappedOpenSubmenu = onOpenSubmenu
			? (item: SettingItem, currentValue: string, onSubmenuDone: (selectedValue?: string) => void) => {
					const prefsOverlay = this.activeOverlay;
					this.pausedOverlay = prefsOverlay;
					this.activeOverlay = undefined;
					this.boundRenderer?.requestRender();
					let finished = false;
					onOpenSubmenu(item, currentValue, (selectedValue?: string) => {
						if (finished) return;
						finished = true;
						onSubmenuDone(selectedValue);
						if (this.pausedOverlay === prefsOverlay && this.activeOverlay === undefined) {
							this.activeOverlay = prefsOverlay;
						}
						this.pausedOverlay = undefined;
						this.boundRenderer?.requestRender();
					});
				}
			: undefined;
		this.activeOverlay = createTspSettingsPrefs({
			items,
			onChange,
			onOpenSubmenu: wrappedOpenSubmenu,
			onClose: () => {
				this.closeNativeOverlay();
				onClose?.();
			},
		});
		this.boundRenderer?.requestRender();
		return true;
	}

	/** Drop any stashed native overlay (e.g. if a settings submenu was superseded externally). */
	cancelPausedNativeOverlay(): void {
		const paused = this.pausedOverlay;
		this.pausedOverlay = undefined;
		paused?.dispose?.();
	}

	openDraftEditor(): boolean {
		if (!this.attachIfActive()) return false;
		const editor = this.host.getEditor();
		if (!(editor instanceof MixcodePromptEditor)) return false;
		const snap = editor.getTspEditorSnapshot();
		if (snap.vimMode || editor.shouldBlockEditorInput?.()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspDraftEditorOverlay({
			editor,
			onSend: (text) => this.host.onSendPrompt(text),
			onOpenExternalEditor: this.host.onOpenExternalEditor,
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender(true);
		return true;
	}

	openStatusSheet(): boolean {
		if (!this.attachIfActive()) return false;
		this.disposeActiveOverlays();
		this.activeOverlay = createTspStatusSheetOverlay({
			getSnapshot: () => {
				const session = this.host.getSession();
				const editor = this.host.getEditor();
				const inVimMode = editor instanceof MixcodePromptEditor && editor.getTspEditorSnapshot().vimMode;
				const model = session.model;
				const modelLabel = inVimMode && model ? `${model.provider}/${model.id}` : undefined;
				return collectFooterStatusSnapshot(session.sessionManager.getCwd(), this.host.getFooterData(), modelLabel);
			},
			onOpenWorkdirPicker: this.host.onOpenWorkdirPicker,
			onClose: () => this.closeNativeOverlay(),
		});
		this.boundRenderer?.requestRender(true);
		return true;
	}

	closeNativeOverlay(): void {
		const hadActive = this.activeOverlay !== undefined;
		this.disposeActiveOverlays();
		if (hadActive) {
			this.boundRenderer?.requestRender();
		}
	}

	private getActiveEditorSelectors(): Component[] {
		const children = this.host.getEditorContainerChildren?.();
		if (!children || children.length === 0) return [];
		const editor = this.host.getEditor();
		return children.filter((c) => c !== editor);
	}

	// -------------------------------------------------------------------------
	// TspSurfaceProvider implementation
	// -------------------------------------------------------------------------

	buildInlineDocument(context: TspRenderContext, overlays: readonly TspOverlaySnapshot[]): TspRegionDocument {
		const tabId = this.host.getActiveTabId();
		if (this.boundRenderer?.supportsInlineAdopt() && !this.tabSurfaceIds.has(tabId)) {
			this.resolveTabSurfaceId(tabId, this.boundRenderer);
		}
		const home = this.host.getHomeState();
		const editor = this.host.getEditor();
		const inVimMode = editor instanceof MixcodePromptEditor && editor.getTspEditorSnapshot().vimMode;
		if (!inVimMode) {
			this.vimHighlightByTab.delete(tabId);
			this.vimCursorByTab.delete(tabId);
			this.clearPinReveal(tabId);
		}

		const tabBarModel = this.host.getTabBarModel();

		const activeSelectors = this.getActiveEditorSelectors();
		const drawerOpen = this.host.isWidgetDrawerOpen();
		const customDrawerWidthCols = this.host.getWidgetDrawerWidth
			? this.host.getWidgetDrawerWidth()
			: this.drawerWidthByTab.get(tabId);
		const drawerLayout = drawerOpen ? resolveWidgetDrawerLayout(context, customDrawerWidthCols) : undefined;
		const availableDockCols = drawerLayout?.splitReflow
			? Math.max(24, Math.floor(context.cols * drawerLayout.leftRatio))
			: undefined;
		const widgets = this.host.getTabWidgets();
		const visibleInlineWidgets = drawerOpen || inVimMode ? undefined : widgets;
		const composerFocused =
			!inVimMode &&
			!this.activeOverlay &&
			!drawerLayout?.fullSheet &&
			activeSelectors.length === 0 &&
			overlays.every((o) => o.options?.nonCapturing);

		const session = this.host.getSession();
		const dockResult = this.dockProjector.project({
			session,
			tabId,
			footerData: this.host.getFooterData(),
			tabBarModel,
			getTabPreview: this.host.getTabPreview,
			editor,
			workingMessage: this.host.getWorkingMessage(),
			workingStartedAtMs: this.host.getWorkingStartedAtMs?.(),
			pendingMessages: this.host.getPendingMessages(),
			inlineWidgets: visibleInlineWidgets && visibleInlineWidgets.length > 0 ? visibleInlineWidgets : undefined,
			inlineWidgetState: this.host.getInlineWidgetState?.(),
			hasWidgets: widgets.length > 0,
			widgetCount: widgets.length,
			widgetDrawerOpen: drawerOpen,
			availableDockCols,
			isBusy: Boolean(session.isStreaming || session.isBashRunning || session.isCompacting || session.isRetrying),
			composerFocused,
			context,
		});

		const highlightedPromptId = inVimMode ? this.vimHighlightByTab.get(tabId) : undefined;
		const chat = this.chatProjector.project({
			session,
			tabId,
			version: home.version,
			streamingMessage: this.host.getStreamingMessage(),
			activeTools: this.host.getActiveTools?.(),
			resolveFinishedTool: this.host.resolveFinishedTool,
			resolveCustomToolComponent: this.host.resolveCustomToolComponent,
			resolveNestedToolEdits: this.host.resolveNestedToolEdits,
			chatContainerChildren: this.host.getChatContainerChildren?.(),
			pendingBashComponents: this.host.getPendingBashComponents?.(),
			toolOutputExpanded: this.host.getToolOutputExpanded(),
			hideThinkingBlock: this.host.getHideThinkingBlock(),
			highlightedPromptId,
			hasTabBar: dockResult.tabBarRows > 0,
			tabBarRows: dockResult.tabBarRows,
			context,
		});
		const safeScrollTargets = chat.scrollTargets.filter((target) => !target.inWorkFold);
		const scrollMetrics = resolveScrollMetrics(context);
		const { segments: scrollSegments, unsegmentedTrailingGapRows } = buildVimScrollSegments(
			safeScrollTargets,
			chat.trailingGapRows ?? 0,
			chat.trailingGapPx ?? 0,
			scrollMetrics.linePx,
		);
		if (chat.tailRevealNodeId) this.lastTailRevealNodeIdByTab.set(tabId, chat.tailRevealNodeId);
		else this.lastTailRevealNodeIdByTab.delete(tabId);
		if (chat.topClearanceNodeId) this.lastTopClearanceNodeIdByTab.set(tabId, chat.topClearanceNodeId);
		else this.lastTopClearanceNodeIdByTab.delete(tabId);
		this.lastScrollSegmentsByTab.set(tabId, scrollSegments);
		this.lastTrailingGapRowsByTab.set(tabId, unsegmentedTrailingGapRows);
		this.lastUserMessagesByTab.set(tabId, chat.userMessages);
		const viewportSizeKey = `${context.cols}:${context.rows}`;
		const prevViewportSizeKey = this.vimViewportSizeByTab.get(tabId);
		this.vimViewportSizeByTab.set(tabId, viewportSizeKey);
		if (prevViewportSizeKey !== undefined && prevViewportSizeKey !== viewportSizeKey) {
			this.clearPinReveal(tabId);
			this.vimCursorByTab.delete(tabId);
		}
		this.vimViewportRowsByTab.set(
			tabId,
			estimateVimViewportRows(context, dockResult.tabBarRows, dockResult.dockNodes),
		);
		if (this.pendingTabRevealId === tabId) {
			this.pendingTabRevealId = undefined;
			const remembered = inVimMode ? this.chatProjector.getTabAnchor(tabId) : undefined;
			if (remembered && safeScrollTargets.some((target) => target.id === remembered)) {
				if (remembered === highlightedPromptId && dockResult.tabBarRows > 0) {
					this.pendingPinReveal = { tabId, pinId: `t.${tabId}.vim.pin`, needsSettleFollowUp: true };
				} else {
					this.boundRenderer?.revealNode(remembered, "start", false);
				}
			}
		}

		let mainNodes = chat.nodes;
		let settleIds = chat.settleIds;
		const isWelcomeOnly =
			mainNodes.some((node) => node.p?.role === "omp.welcome") &&
			mainNodes.every((node) => node.p?.role === "omp.welcome" || node.p?.role === "mpi.tabbar.clearance");

		// Mount the single transient scroll pin inside the active Vim target when scrolled inside a block or work-fold gap.
		let activeVimCursor = inVimMode ? this.vimCursorByTab.get(tabId) : undefined;
		const promptInset = dockResult.tabBarRows > 0 ? dockResult.tabBarRows * 30 + 16 : undefined;
		if (
			highlightedPromptId &&
			(activeVimCursor?.segmentId !== highlightedPromptId || activeVimCursor.pinGapOffsetPx !== promptInset)
		) {
			const segmentIndex = scrollSegments.findIndex((segment) => segment.id === highlightedPromptId);
			if (segmentIndex >= 0) {
				activeVimCursor = {
					segmentIndex,
					segmentId: highlightedPromptId,
					rowOffset: 0,
					pinPct: 0,
					pinParentId: highlightedPromptId,
					pinGapOffsetPx: promptInset,
				};
				this.vimCursorByTab.set(tabId, activeVimCursor);
				if (promptInset) this.pendingPinReveal = { tabId, pinId: `t.${tabId}.vim.pin`, needsSettleFollowUp: true };
			}
		}
		const wantsPinReveal = this.pendingPinReveal?.tabId === tabId ? this.pendingPinReveal : undefined;
		if (wantsPinReveal) this.pendingPinReveal = undefined;
		let vimPinStylesheet: { readonly name: string; readonly css: string } | undefined;
		if (
			inVimMode &&
			activeVimCursor &&
			activeVimCursor.pinGapOffsetPx &&
			activeVimCursor.pinGapOffsetPx > 0 &&
			!isWelcomeOnly
		) {
			const pinId = `t.${tabId}.vim.pin`;
			const gapOffsetPx = activeVimCursor.pinGapOffsetPx;
			const pinMark = `g${gapOffsetPx}`;
			let injected = false;
			let mountedParentId = activeVimCursor.pinParentId;
			if (activeVimCursor.pinParentId) {
				const res = injectVimScrollPin(
					mainNodes,
					activeVimCursor.pinParentId,
					activeVimCursor.pinPlacement ?? "start",
					pinId,
					pinMark,
				);
				mainNodes = res.nodes;
				injected = res.injected;
				if (injected && settleIds.includes(activeVimCursor.pinParentId)) {
					settleIds = settleIds.filter((id) => id !== activeVimCursor.pinParentId);
				}
			}
			if (!injected) {
				const anchorId = `t.${tabId}.vim.gap-anchor`;
				const res = injectVimGapAnchorPin(mainNodes, activeVimCursor.gapAnchorBeforeId, anchorId, pinId, pinMark);
				mainNodes = res.nodes;
				injected = res.injected;
				mountedParentId = anchorId;
			}
			if (injected) {
				vimPinStylesheet = {
					name: MPI_VIM_PIN_STYLESHEET_NAME,
					css: buildVimGapPinStylesheet(gapOffsetPx, pinMark),
				};
				if (wantsPinReveal && this.boundRenderer) {
					this.boundRenderer.revealNode(pinId, "start", false);
					if (wantsPinReveal.needsSettleFollowUp && mountedParentId) {
						this.activePinSettle = {
							tabId,
							surfaceId: this.boundRenderer.getInlineSurfaceId(),
							ackSeq: this.boundRenderer.getInlineSurfaceSeq() + 1,
							pinId,
							parentId: mountedParentId,
							pinPct: 0,
							pinGapOffsetPx: gapOffsetPx,
						};
					}
				}
			}
		} else if (
			inVimMode &&
			activeVimCursor &&
			activeVimCursor.pinPct > 0 &&
			activeVimCursor.pinParentId &&
			!isWelcomeOnly
		) {
			const pinId = `t.${tabId}.vim.pin`;
			const injected = injectVimScrollPin(
				mainNodes,
				activeVimCursor.pinParentId,
				activeVimCursor.pinPlacement ?? "start",
				pinId,
				`p${activeVimCursor.pinPct}`,
			);
			mainNodes = injected.nodes;
			if (injected.injected && settleIds.includes(activeVimCursor.pinParentId)) {
				settleIds = settleIds.filter((id) => id !== activeVimCursor.pinParentId);
			}
			if (wantsPinReveal && this.boundRenderer) {
				if (injected.injected) {
					this.boundRenderer.revealNode(pinId, "start", false);
					if (wantsPinReveal.needsSettleFollowUp) {
						this.activePinSettle = {
							tabId,
							surfaceId: this.boundRenderer.getInlineSurfaceId(),
							ackSeq: this.boundRenderer.getInlineSurfaceSeq() + 1,
							pinId,
							parentId: activeVimCursor.pinParentId,
							pinPct: activeVimCursor.pinPct,
						};
					}
				} else {
					const fallbackId = findFallbackRevealId(scrollSegments, activeVimCursor);
					if (fallbackId) this.boundRenderer.revealNode(fallbackId, "start", false);
				}
			}
		} else if (wantsPinReveal && this.boundRenderer) {
			const fallbackId = findFallbackRevealId(scrollSegments, activeVimCursor);
			if (fallbackId) this.boundRenderer.revealNode(fallbackId, "start", false);
		}

		const wantsSnap = this.pendingBottomSnapTabId === tabId;
		if (wantsSnap) this.pendingBottomSnapTabId = undefined;
		const keepActiveSentinel = this.activeBottomSentinel?.tabId === tabId;
		if ((wantsSnap || keepActiveSentinel) && mainNodes.length > 0 && !isWelcomeOnly) {
			const sentinelId = `t.${tabId}.tail.sentinel`;
			mainNodes = [...mainNodes, { id: sentinelId, k: "spacer", p: { size: "xs", role: "mpi.tail.sentinel" } }];
			if (wantsSnap && this.boundRenderer) {
				this.boundRenderer.revealNode(sentinelId, "start", false);
				this.activeBottomSentinel = {
					tabId,
					surfaceId: this.boundRenderer.getInlineSurfaceId(),
					ackSeq: this.boundRenderer.getInlineSurfaceSeq() + 1,
				};
			}
		} else if (keepActiveSentinel) {
			this.activeBottomSentinel = undefined;
		}

		const layer = this.overlayProjector.project({
			tabBarNode: dockResult.tabBarNode,
			widgetDrawer: {
				open: drawerOpen,
				widgets,
				tabBarRows: dockResult.tabBarRows,
				customWidthCols: customDrawerWidthCols,
			},
			caretOverlay: dockResult.caretOverlay,
			activeNativeOverlay: this.activeOverlay,
			activeSelectors,
			toast: this.host.getToast?.(),
			trackedOverlays: overlays,
			withOverlayRowInset: this.boundRenderer
				? (inset, fn) => this.boundRenderer!.withOverlayRowInset(inset, fn)
				: undefined,
			context,
		});

		const dynamicStylesheets: Array<{ readonly name: string; readonly css: string }> = [];
		if (drawerLayout?.splitReflow) {
			dynamicStylesheets.push({
				name: MPI_DRAWER_STYLESHEET_NAME,
				css: buildDrawerInsetStylesheet(drawerLayout.widthPct),
			});
		}
		if (vimPinStylesheet) {
			dynamicStylesheets.push(vimPinStylesheet);
		}

		return {
			main: mainNodes,
			dock: dockResult.dockNodes,
			layer,
			focusId: this.overlayProjector.getActiveFocusId() ?? dockResult.focusId,
			settleIds,
			...(dynamicStylesheets.length > 0 ? { stylesheets: dynamicStylesheets } : {}),
		};
	}

	buildScreenDocument(
		context: TspRenderContext,
		overlays: readonly TspOverlaySnapshot[] = [],
	): TspRegionDocument | undefined {
		const home = this.host.getHomeState();
		if (!home.active) return undefined;

		if (home.mode === "launcher") this.lastAgentsSelectedRowId = undefined;

		const activeSelectors = this.getActiveEditorSelectors();
		const composerFocused =
			!this.activeOverlay && activeSelectors.length === 0 && overlays.every((o) => o.options?.nonCapturing);

		const screen = this.homeProjector.build({
			mode: home.mode,
			version: home.version,
			workdir: home.workdir,
			launcher: home.mode === "launcher" ? this.host.getHomeLauncherModel?.() : undefined,
			tabBarModel: this.host.getTabBarModel(),
			getTabPreview: this.host.getTabPreview,
			viewModel: home.viewModel,
			editor: this.host.getEditor(),
			composerFocused,
			context,
		});

		if (
			this.boundRenderer &&
			home.mode === "agents" &&
			screen.selectedRowId &&
			screen.selectedRowId !== this.lastAgentsSelectedRowId
		) {
			this.lastAgentsSelectedRowId = screen.selectedRowId;
			this.boundRenderer.revealScreenNode(screen.selectedRowId, "nearest", false);
		}

		const layer = this.overlayProjector.project({
			tabBarNode: screen.tabBarNode,
			caretOverlay: screen.caretOverlay,
			activeNativeOverlay: this.activeOverlay,
			activeSelectors,
			toast: this.host.getToast?.(),
			trackedOverlays: overlays,
			withOverlayRowInset: this.boundRenderer
				? (inset, fn) => this.boundRenderer!.withOverlayRowInset(inset, fn)
				: undefined,
			context,
		});

		return {
			main: screen.main,
			dock: screen.dock,
			layer,
			focusId: this.overlayProjector.getActiveFocusId() ?? screen.focusId,
		};
	}

	handleTspEvent(event: TspEvent): void {
		const ui = this.boundRenderer;
		const home = this.host.getHomeState();
		const expectedSurface = ui ? (home.active ? ui.getScreenSurfaceId() : ui.getInlineSurfaceId()) : undefined;

		// Ignore events targeting an inactive surface (e.g. inline events while Home screen is active).
		if (ui && typeof event.sf === "string") {
			if (event.sf !== expectedSurface) {
				return;
			}
		}

		// 1. Overlays / native pickers / widget drawer / active selectors take priority when open.
		const handledOverlay = this.overlayProjector.handleEvent(event, this.activeOverlay, {
			onCloseWidgetDrawer: () => this.host.closeWidgetDrawer(),
			onResizeWidgetDrawer: (widthCols) => {
				if (this.host.onResizeWidgetDrawer) {
					this.host.onResizeWidgetDrawer(widthCols);
				} else {
					const activeTab = this.host.getActiveTabId();
					if (widthCols === undefined) this.drawerWidthByTab.delete(activeTab);
					else this.drawerWidthByTab.set(activeTab, widthCols);
				}
			},
			onDismissOverlay: (target?: Component) => this.host.onDismissTopOverlay?.(target),
			onDismissSelector: () => this.host.onDismissActiveSelector?.(),
			onInjectKey: (data) => (ui ?? this.host.getUi()).injectInput(data),
		});
		if (handledOverlay) {
			ui?.requestRender(true);
			return;
		}

		// Prevent clicks on background tabs, dock, or Home from bleeding through active modals.
		if (
			this.activeOverlay !== undefined ||
			this.overlayProjector.hasModalWidgetDrawer() ||
			(this.getActiveEditorSelectors().length > 0 && this.overlayProjector.hasBlockingModal()) ||
			this.host.getUi().hasCapturingOverlay()
		) {
			return;
		}

		// 2. Home screen surface events when Home is active; never fall through to chat dock/transcript.
		const editor = this.host.getEditor();
		if (home.active) {
			const handledHome = this.homeProjector.handleEvent(event, editor, {
				onSelectTab: (tabId) => this.host.onSelectTab(tabId),
				onSetTabKeepAlive: this.host.onSetTabKeepAlive,
				onOpenTabJump: (options) => this.host.onOpenTabJump?.(options),
				onSelectAgent: (idx) => this.host.onHomeSelectAgent(idx),
				onAttachAgent: (idx) => this.host.onHomeAttachAgent(idx),
				onJumpToEdge: (edge) => this.host.onHomeJumpToEdge?.(edge),
				onAction: (action) => this.host.onHomeAction(action),
				onLauncherAction: (action) => this.host.onHomeLauncherAction?.(action),
				onToggleNonIdle: () => this.host.onHomeToggleNonIdle?.(),
				onSubmitPrompt: (text) => this.host.onSendPrompt(text),
				onSelectAutocomplete: (index, mode = "confirm") => {
					if (!(editor instanceof MixcodePromptEditor)) return;
					if (mode === "fill") {
						editor.handleTspAutocompleteSelect(index, "fill");
						return;
					}
					// Route Home Launcher slash-command completions through `onSendPrompt` so
					// unsupported commands display the Home toast instead of being silently dropped.
					const outcome = editor.handleTspAutocompleteConfirm(index);
					if (outcome === "submit" && !editor.disableSubmit) {
						const text = editor.getText().trim();
						if (text.length > 0) this.host.onSendPrompt(text);
					}
				},
				onDismissAutocomplete: () => {
					if (editor instanceof MixcodePromptEditor) {
						editor.dismissTspAutocomplete();
					}
				},
				onOpenModelPicker: () => this.host.onOpenModelPicker?.(),
				onOpenThinkingPicker: () => this.host.onOpenThinkingPicker?.(),
				onOpenWorkdirPicker: this.host.onOpenWorkdirPicker,
				onOpenDraftEditor: () => {
					this.openDraftEditor();
				},
				onPackageUpdates: (packages) => this.host.onHomePackageUpdates?.(packages),
				onCycleAgentColor: (tabId) => this.host.onHomeCycleAgentColor?.(tabId),
				onCopyText: (text, label) => this.host.onCopyText?.(text, label),
			});
			if (handledHome) {
				ui?.requestRender(true);
			}
			return;
		}

		if (event.id && this.chatProjector.handleComponentEvent(this.host.getActiveTabId(), event)) {
			ui?.requestRender(true);
			return;
		}

		// 3. Dock events (tabs select, composer edit/undo/send, model/thinking chips, autocomplete select).
		const handledDock = this.dockProjector.handleEvent(event, editor, {
			onSelectTab: (tabId) => this.host.onSelectTab(tabId),
			onSetTabKeepAlive: this.host.onSetTabKeepAlive,
			onOpenTabJump: (options) => this.host.onOpenTabJump?.(options),
			onSendPrompt: (text) => this.host.onSendPrompt(text),
			onSelectAutocomplete: (index, mode = "confirm") => {
				if (editor instanceof MixcodePromptEditor) {
					editor.handleTspAutocompleteSelect(index, mode);
				}
			},
			onDismissAutocomplete: () => {
				if (editor instanceof MixcodePromptEditor) {
					editor.dismissTspAutocomplete();
				}
			},
			onOpenModelPicker: () => this.host.onOpenModelPicker?.(),
			onOpenThinkingPicker: () => this.host.onOpenThinkingPicker?.(),
			onOpenWorkdirPicker: this.host.onOpenWorkdirPicker,
			onStopTurn: () => this.host.onStopTurn?.(),
			onEditQueue: () => this.host.onEditQueue?.(),
			onToggleWidgetDrawer: () => this.host.onToggleWidgetDrawer?.(),
			onToggleWidgetCollapsed: (key, collapsed) => this.host.onToggleInlineWidget?.(key, collapsed),
			onOpenDraftEditor: () => {
				this.openDraftEditor();
			},
			onOpenStatusSheet: () => {
				this.openStatusSheet();
			},
			onExitVimMode: () => this.host.onExitVimMode?.(),
		});
		if (handledDock) {
			ui?.requestRender(true);
			return;
		}

		// 4. Transcript fold toggles (`tool`, `section`, `card`).
		if (event.ev === "toggle" && typeof event.id === "string") {
			const collapsed =
				typeof event.collapsed === "boolean"
					? event.collapsed
					: typeof event.open === "boolean"
						? !event.open
						: true;
			this.chatProjector.handleToggle(event.id, collapsed);
			ui?.requestRender(true);
			return;
		}
	}
}
