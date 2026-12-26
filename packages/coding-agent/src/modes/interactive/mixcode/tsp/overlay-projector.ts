/**
 * TSP `layer` projector shared by both Chat (`inline`) and Home (`screen`):
 * - Top-pinned Multi-Tab bar
 * - WidgetPanel right-side non-modal drawer (`side: "right"`, `modal: false`)
 * - Native `toast` notifications
 * - Active native `picker` / `prefs` overlay
 * - Active `editorContainer` selector/dialog components (e.g. `/login`, `/logout`,
 *   `/scoped-models`, `/fork`, `ctx.ui.select/confirm/input/editor`) rendered in
 *   Tern's exact-column `rows` cell grid so borders, selection highlights, and
 *   double-width CJK glyphs align identically to TUI mode
 * - Caret-anchored autocomplete overlay
 * - Universal fallback for any `ui.showOverlay()` / `ctx.ui.custom()` extension component
 */

import type {
	Component,
	OverlayOptions,
	TspEvent,
	TspNode,
	TspOverlaySnapshot,
	TspRenderable,
	TspRenderContext,
} from "@earendil-works/pi-tui";
import { isTspRenderable } from "@earendil-works/pi-tui";
import { stripAnsi } from "../../../../utils/ansi.ts";
import { ToastCardComponent } from "../../components/mixcode/toast/toast-card.ts";
import {
	type ProjectedNativeDialog,
	projectNativeSelectorDialog,
	projectNativeTrackedOverlay,
} from "./dialog-projector.ts";
import type { ActiveTspNativeOverlay } from "./native-pickers.ts";
import {
	dispatchCustomWidgetTspEvent,
	dispatchTspWidgetRowClick,
	extractWidgetKey,
	projectWidgetDrawerNode,
	TSP_WIDGET_ROW_CLICK_ACTION,
	type TspWidgetRowHit,
} from "./widget-projector.ts";

export const TSP_WIDGET_DRAWER_ID = "mpi.widget.drawer";
export const TSP_WIDGET_DRAWER_SPLIT_ID = "mpi.widget.drawer.split";
const TSP_SELECTOR_OVERLAY_ID = "mpi.selector.overlay";

/** Minimum viewport width (px) for true side-by-side split reflow; narrower falls back to floating overlay. */
const TSP_WIDGET_DRAWER_SPLIT_REFLOW_MIN_PX = 960;
/** Viewport width (px) at or below which TSP activates compact phone adaptations (full sheets, mobile autocomplete). */
export const TSP_MOBILE_MAX_PX = 600;

/**
 * Estimate logical CSS viewport width in pixels from terminal columns and cell aspect ratio.
 * Tern reports `capabilities.cell` in physical pixels (scaled by DPR and font zoom), so deriving
 * cell width from the `w / h` ratio cancels both DPR and zoom into unzoomed surface CSS px.
 */
export function estimateTspViewportPx(context: TspRenderContext): number {
	const cell = context.capabilities.cell;
	const effectiveCellW =
		cell && typeof cell.w === "number" && cell.w > 0 && typeof cell.h === "number" && cell.h > 0
			? Math.min(8, Math.max(5.5, 16.8 * (cell.w / cell.h)))
			: 8;
	return Math.max(320, Math.round(context.cols * effectiveCellW));
}

export interface WidgetDrawerLayout {
	/** True on wide viewports where Chat & Composer reflow left with zero occlusion. */
	readonly splitReflow: boolean;
	/** True on phone-sized viewports (`<= 600px`) where the drawer becomes a full-width modal sheet. */
	readonly fullSheet: boolean;
	/** Right panel share in `(0, 1)` (4 decimal places, matching Tern `split` event precision). */
	readonly ratio: number;
	/** Left transparent pane share (`1 - ratio`). */
	readonly leftRatio: number;
	/** Minimum right panel share enforced by the `split` handle. */
	readonly minRatio: number;
	/** Maximum right panel share enforced by the `split` handle. */
	readonly maxRatio: number;
	/** Integer percent `20..65` used by `mpi.drawer.inset` CSS rules. */
	readonly widthPct: number;
	/** True when dragged narrow (`< 340px`), tightening indents & horizontal padding. */
	readonly compact: boolean;
	/** Conservative inner body width in monospace columns for elastic `ansi` & table measurement. */
	readonly bodyCols: number;
	/** True when the user dragged a custom width (enables header Reset control). */
	readonly isCustomWidth: boolean;
}

function roundRatio(value: number): number {
	return Math.round(value * 10000) / 10000;
}

/** Compute responsive B+ split-drawer geometry from viewport capabilities and optional dragged width. */
export function resolveWidgetDrawerLayout(context: TspRenderContext, customWidthCols?: number): WidgetDrawerLayout {
	const viewportPx = estimateTspViewportPx(context);
	const splitReflow = viewportPx >= TSP_WIDGET_DRAWER_SPLIT_REFLOW_MIN_PX;
	const fullSheet = viewportPx <= TSP_MOBILE_MAX_PX;

	const minRatio = roundRatio(Math.min(0.42, Math.max(0.2, 240 / viewportPx)));
	const maxRatio = splitReflow ? 0.58 : 0.72;
	const defaultRatio = roundRatio(Math.min(0.42, Math.max(0.28, 430 / viewportPx)));

	const isCustomWidth =
		!fullSheet && customWidthCols !== undefined && Number.isFinite(customWidthCols) && customWidthCols > 0;
	const rawRatio = isCustomWidth && context.cols > 0 ? customWidthCols / context.cols : defaultRatio;
	const ratio = roundRatio(Math.max(minRatio, Math.min(maxRatio, rawRatio)));
	const leftRatio = roundRatio(1 - ratio);
	const widthPct = Math.max(20, Math.min(65, Math.round(ratio * 100)));

	const panelPx = fullSheet ? viewportPx : viewportPx * ratio;
	const compact = !fullSheet && panelPx < 340;
	const bodyPaddingPx = fullSheet ? 48 : compact ? 20 : 28;
	const bodyCols = fullSheet
		? Math.max(24, Math.floor((panelPx - bodyPaddingPx) / 8))
		: Math.max(20, Math.floor((panelPx - bodyPaddingPx - 8) / 8));

	return {
		splitReflow,
		fullSheet,
		ratio,
		leftRatio,
		minRatio,
		maxRatio,
		widthPct,
		compact,
		bodyCols,
		isCustomWidth,
	};
}

/** Resolve a TUI `OverlayOptions` size value (columns/rows or percentage string) to an integer. */
function resolveOverlaySizeValue(value: number | `${number}%` | undefined, reference: number): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "number") return Math.floor(value);
	const match = /^(\d+(?:\.\d+)?)%$/.exec(value);
	if (match) return Math.floor((reference * Number.parseFloat(match[1]!)) / 100);
	return undefined;
}

/**
 * Compute exact terminal-column render width and matching Tern `overlay` sizing
 * for a generic TUI overlay component, honoring its `OverlayOptions`.
 *
 * Rendering TUI components through Tern's native `rows` (`.tv-mini` cell grid)
 * preserves exact column alignment, CJK double-width glyphs, box-drawing frames,
 * truecolor RGB backgrounds (diff +/- highlights, selected rows), and cursor markers.
 */
function resolveTuiOverlayGeometry(
	options: OverlayOptions | undefined,
	termCols: number,
): { readonly cols: number; readonly size: "md" | "lg" | "full"; readonly fullSheet: boolean } {
	const margin =
		typeof options?.margin === "number"
			? { left: options.margin, right: options.margin }
			: { left: options?.margin?.left ?? 0, right: options?.margin?.right ?? 0 };
	// Reserve ~4 cols for Tern's outer overlay margin + glass card inner padding so the cell grid never clips.
	const maxSafeCols = Math.max(24, termCols - Math.max(4, margin.left + margin.right + 4));
	const requested = resolveOverlaySizeValue(options?.width, termCols);
	const baseCols = requested ?? Math.min(84, maxSafeCols);
	const withMin = options?.minWidth !== undefined ? Math.max(baseCols, options.minWidth) : baseCols;
	const cols = Math.max(24, Math.min(withMin, maxSafeCols));

	const pctMatch = typeof options?.width === "string" ? /^(\d+(?:\.\d+)?)%$/.exec(options.width) : null;
	const widthPct = pctMatch ? Number.parseFloat(pctMatch[1]!) : undefined;
	const maxHeightMatch = typeof options?.maxHeight === "string" ? /^(\d+(?:\.\d+)?)%$/.exec(options.maxHeight) : null;
	const maxHeightPct = maxHeightMatch ? Number.parseFloat(maxHeightMatch[1]!) : undefined;

	const fullSheet =
		(widthPct !== undefined && widthPct >= 90) ||
		(maxHeightPct !== undefined && maxHeightPct >= 90) ||
		cols >= maxSafeCols - 2;
	const size: "md" | "lg" | "full" = fullSheet ? "full" : cols > 64 ? "lg" : "md";
	return { cols, size, fullSheet };
}

/**
 * Strip APC sequences (`\x1b_...\x07`, `\x1b_...\x1b\\`, `\x1b_...\x9c`) such as Pi cursor
 * markers before handing rendered TUI lines to Tern's `rows` cell grid so unknown APCs
 * never disturb cell rendering.
 */
export function sanitizeTuiRows(lines: readonly string[]): string[] {
	return lines.map((line) => line.replace(/\x1b_[\s\S]*?(?:\x07|\x1b\\|\x9c)/g, ""));
}

type ToastToneInput = "info" | "success" | "warning" | "error";

function isToastType(value: unknown): value is ToastToneInput {
	return value === "info" || value === "success" || value === "warning" || value === "error";
}

function buildToastNode(id: string, type: ToastToneInput, rawMessage: string): TspNode {
	const text = stripAnsi(rawMessage).trim();
	const tone = type === "error" ? "error" : type === "warning" ? "warning" : type === "success" ? "success" : "info";
	return { id, k: "toast", p: { text, tone } };
}

function extractFallbackToast(
	comp: ToastCardComponent,
	cols: number,
): { readonly type: ToastToneInput; readonly text: string } | undefined {
	// ToastCardComponent keeps `type` and `message` as private fields; read them when present
	// so we preserve toast type and avoid scraping box-drawing frames.
	const fields = comp as unknown as { readonly type?: unknown; readonly message?: unknown };
	if (isToastType(fields.type) && typeof fields.message === "string") {
		const clean = stripAnsi(fields.message).trim();
		if (clean) return { type: fields.type, text: clean };
	}
	const stripped = comp
		.render(Math.max(20, cols - 4))
		.map((line) =>
			stripAnsi(line)
				.replace(/[╭╮╰╯┌┐└┘─│]/g, "")
				.trim(),
		)
		.filter((line) => line.length > 0)
		.join(" ")
		.trim();
	if (!stripped) return undefined;
	if (stripped.startsWith("✖")) return { type: "error", text: stripped.slice(1).trim() };
	if (stripped.startsWith("\u26a0")) return { type: "warning", text: stripped.slice(1).trim() };
	if (stripped.startsWith("✓")) return { type: "success", text: stripped.slice(1).trim() };
	if (stripped.startsWith("•")) return { type: "info", text: stripped.slice(1).trim() };
	return { type: "info", text: stripped };
}

function namespaceTspNode(node: TspNode, prefix: string): TspNode {
	const id = node.id.startsWith(`${prefix}.`) ? node.id : `${prefix}.${node.id}`;
	if (!node.c || node.c.length === 0) {
		return id === node.id ? node : { ...node, id };
	}
	return {
		...node,
		id,
		c: node.c.map((child) => namespaceTspNode(child, prefix)),
	};
}

/**
 * Wrap pre-rendered TUI component lines in Tern's exact-column `rows` cell grid.
 *
 * Passing `min: { w: `${cols}ch` }` pins the node's intrinsic minimum width to the
 * exact cell-grid column count (`cols * var(--sf-cw)`) so auto-sized modal cards
 * never clip the right-hand box border when `cols` exceeds Tern's default `sz-lg`
 * (`720px`) card width.
 */
function buildTuiRowsNode(
	id: string,
	renderedLines: readonly string[],
	cols: number,
	pinWidth = true,
): TspNode | undefined {
	if (renderedLines.length === 0) return undefined;
	const lines = sanitizeTuiRows(renderedLines);
	if (lines.every((l) => stripAnsi(l).trim().length === 0)) return undefined;
	return {
		id,
		k: "rows",
		p: {
			lines,
			cols,
			role: "mpi.tui.rows",
			...(pinWidth ? { min: { w: `${cols}ch` } } : {}),
		},
	};
}

export interface WidgetDrawerInput {
	readonly open: boolean;
	readonly widgets: readonly { readonly id: string; readonly component: Component }[];
	/** Active top tab-bar row count (`0..5`) so the right panel begins flush below the tab bar. */
	readonly tabBarRows?: number;
	/** Per-tab dragged width in terminal columns (`WidgetPanelTabState.width`). */
	readonly customWidthCols?: number;
}

export interface OverlayProjectorInput {
	/** Top-pinned Multi-Tab bar rendered first in `layer` so modal overlays stack above it. */
	readonly tabBarNode?: TspNode;
	readonly widgetDrawer?: WidgetDrawerInput;
	readonly caretOverlay?: TspNode;
	readonly activeNativeOverlay?: ActiveTspNativeOverlay;
	/** Non-editor components currently mounted in `editorContainer` (slash-command selectors & dialogs). */
	readonly activeSelectors?: readonly Component[];
	readonly toast?: { readonly type: "info" | "success" | "warning" | "error"; readonly message: string };
	readonly trackedOverlays: readonly TspOverlaySnapshot[];
	/** Optional helper to temporarily inset `terminal.rows` while rendering full-height TUI overlays. */
	readonly withOverlayRowInset?: <T>(insetRows: number, fn: () => T) => T;
	readonly context: TspRenderContext;
}

export interface OverlayEventHandlers {
	readonly onCloseWidgetDrawer: () => void;
	readonly onResizeWidgetDrawer?: (widthCols: number | undefined) => void;
	readonly onDismissOverlay?: (target?: Component) => void;
	readonly onDismissSelector?: () => void;
	readonly onInjectKey?: (data: string) => void;
}

function buildMobileRowsTouchBar(prefix: string): {
	readonly closeId: string;
	readonly footId: string;
	readonly closeBtn: TspNode;
	readonly footNode: TspNode;
} {
	const closeId = `${prefix}.close`;
	const footId = `${prefix}.touchbar`;
	const closeBtn: TspNode = {
		id: closeId,
		k: "button",
		p: {
			icon: "x",
			text: "Close",
			size: "sm",
			variant: "quiet",
			aria: "Close overlay",
			actions: { click: "tui-close" },
		},
	};
	const footNode: TspNode = {
		id: footId,
		k: "row",
		p: { role: "mpi.tui.touchbar", gap: "sm", align: "center" },
		c: [
			{
				id: `${footId}.up`,
				k: "button",
				p: { icon: "arrow-up", size: "sm", variant: "quiet", aria: "Up", actions: { click: "tui-key:up" } },
			},
			{
				id: `${footId}.down`,
				k: "button",
				p: { icon: "arrow-down", size: "sm", variant: "quiet", aria: "Down", actions: { click: "tui-key:down" } },
			},
			{ id: `${footId}.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
			{
				id: `${footId}.esc`,
				k: "button",
				p: { text: "Esc", size: "sm", variant: "quiet", actions: { click: "tui-key:esc" } },
			},
			{
				id: `${footId}.enter`,
				k: "button",
				p: { text: "Enter", size: "sm", variant: "primary", actions: { click: "tui-key:enter" } },
			},
		],
	};
	return { closeId, footId, closeBtn, footNode };
}

function handleMobileRowsTouchAction(
	event: TspEvent,
	prefix: string,
	handlers: OverlayEventHandlers,
	onClose: () => void,
): boolean {
	if (event.ev !== "action" || typeof event.act !== "string") return false;
	if (event.id !== `${prefix}.close` && !event.id?.startsWith(`${prefix}.touchbar.`)) return false;
	switch (event.act) {
		case "tui-close":
			onClose();
			return true;
		case "tui-key:up":
			handlers.onInjectKey?.("\x1b[A");
			return true;
		case "tui-key:down":
			handlers.onInjectKey?.("\x1b[B");
			return true;
		case "tui-key:enter":
			handlers.onInjectKey?.("\r");
			return true;
		case "tui-key:esc":
			if (handlers.onInjectKey) handlers.onInjectKey("\x1b");
			else onClose();
			return true;
		default:
			return false;
	}
}

function stripNodeIdPrefix(event: TspEvent, prefix: string): TspEvent {
	const dotted = `${prefix}.`;
	if (typeof event.id === "string" && event.id.startsWith(dotted)) {
		return { ...event, id: event.id.slice(dotted.length) };
	}
	return event;
}

function createRenderableDialogAdapter(
	comp: Component & {
		handleTspEvent?(event: TspEvent): boolean;
		getTspFocusId?(): string | null;
	},
	node: TspNode,
	idPrefix?: string,
): ProjectedNativeDialog {
	const rawFocus = comp.getTspFocusId?.() ?? undefined;
	const focusId = rawFocus ? (idPrefix ? `${idPrefix}.${rawFocus}` : rawFocus) : undefined;
	return {
		node,
		...(focusId ? { focusId } : {}),
		handleEvent(event) {
			if (!comp.handleTspEvent) return false;
			return comp.handleTspEvent(idPrefix ? stripNodeIdPrefix(event, idPrefix) : event);
		},
	};
}

interface ProjectedOverlayLayerEntry {
	readonly modal: boolean;
	readonly focusId?: string;
	readonly handleEvent: (event: TspEvent, handlers: OverlayEventHandlers) => boolean;
}

export class TspOverlayProjector {
	private readonly overlayIdByComponent = new WeakMap<Component, number>();
	private nextOverlayId = 1;
	private readonly overlayStack: ProjectedOverlayLayerEntry[] = [];
	private activeFocusId: string | null = null;
	private readonly drawerCollapsedKeys = new Set<string>();
	private readonly drawerCardKeyByNodeId = new Map<string, string>();
	private readonly drawerRowHitByNodeId = new Map<string, TspWidgetRowHit>();
	private readonly drawerCustomWidgets = new Map<string, TspRenderable>();
	private hasModalBlockingDrawer = false;
	private hasModalWidgetSheet = false;
	private lastDrawerActiveKeys: string[] = [];
	private lastViewportCols = 120;

	/** Focus target requested by the topmost projected native input/editor dialog, if any. */
	getActiveFocusId(): string | null {
		return this.activeFocusId;
	}

	/** Whether the currently projected layer contains any modal overlay blocking background interaction. */
	hasBlockingModal(): boolean {
		return this.hasModalBlockingDrawer;
	}

	/** Whether the widget drawer is currently projected as a full-width modal sheet (phone viewport). */
	hasModalWidgetDrawer(): boolean {
		return this.hasModalWidgetSheet;
	}

	private getStableOverlayNumber(component: Component): number {
		let id = this.overlayIdByComponent.get(component);
		if (id === undefined) {
			id = this.nextOverlayId++;
			this.overlayIdByComponent.set(component, id);
		}
		return id;
	}

	project(input: OverlayProjectorInput): TspNode[] {
		const {
			tabBarNode,
			widgetDrawer,
			caretOverlay,
			activeNativeOverlay,
			activeSelectors,
			toast,
			trackedOverlays,
			withOverlayRowInset,
			context,
		} = input;
		this.overlayStack.length = 0;
		this.activeFocusId = null;
		const layer: TspNode[] = [];

		// Build active selector children early so we know whether a modal selector is actually rendered.
		const nativeSelectorOverlays: TspNode[] = [];
		const selectorStackEntries: ProjectedOverlayLayerEntry[] = [];
		const selectorChildren: TspNode[] = [];
		const selectorChildDialogs: ProjectedNativeDialog[] = [];
		if (activeSelectors && activeSelectors.length > 0) {
			const selectorWidth = Math.max(20, Math.min(context.cols - 6, 92));
			for (let i = 0; i < activeSelectors.length; i++) {
				const comp = activeSelectors[i]!;
				const nativeDialog = projectNativeSelectorDialog(comp, `${TSP_SELECTOR_OVERLAY_ID}.dlg.${i}`);
				if (nativeDialog) {
					nativeSelectorOverlays.push(nativeDialog.node);
					selectorStackEntries.push({
						modal: nativeDialog.node.p?.modal !== false,
						focusId: nativeDialog.focusId,
						handleEvent: (event) => nativeDialog.handleEvent(event),
					});
					continue;
				}
				if (isTspRenderable(comp)) {
					const rendered = comp.renderTsp(context);
					if (rendered) {
						if (!Array.isArray(rendered) && (rendered as TspNode).k === "overlay") {
							const rootOverlay = rendered as TspNode;
							const adapter = createRenderableDialogAdapter(comp, rootOverlay);
							nativeSelectorOverlays.push(rootOverlay);
							selectorStackEntries.push({
								modal: rootOverlay.p?.modal !== false,
								focusId: adapter.focusId,
								handleEvent: (event) => adapter.handleEvent(event),
							});
							continue;
						}
						const prefix = `${TSP_SELECTOR_OVERLAY_ID}.s.${i}`;
						const nodes = Array.isArray(rendered)
							? (rendered as readonly TspNode[]).map((n) => namespaceTspNode(n, prefix))
							: [namespaceTspNode(rendered as TspNode, prefix)];
						if (nodes.length === 0) continue;
						selectorChildren.push(...nodes);
						if (comp.handleTspEvent || comp.getTspFocusId) {
							selectorChildDialogs.push(createRenderableDialogAdapter(comp, nodes[0]!, prefix));
						}
						continue;
					}
				}
				const lines = comp.render(selectorWidth);
				const rowsBlock = buildTuiRowsNode(`${TSP_SELECTOR_OVERLAY_ID}.body.${i}`, lines, selectorWidth, true);
				if (rowsBlock) selectorChildren.push(rowsBlock);
			}
		}

		const hasCapturingTrackedOverlay = trackedOverlays.some(
			(entry) => !entry.hidden && !(entry.component instanceof ToastCardComponent) && !entry.options?.nonCapturing,
		);
		const hasModalOverlay =
			Boolean(activeNativeOverlay) ||
			nativeSelectorOverlays.some((node) => node.p?.modal !== false) ||
			selectorChildren.length > 0 ||
			hasCapturingTrackedOverlay;
		const drawerLayout = widgetDrawer?.open
			? resolveWidgetDrawerLayout(context, widgetDrawer.customWidthCols)
			: undefined;
		const drawerFullSheet = drawerLayout?.fullSheet === true;
		this.hasModalBlockingDrawer = hasModalOverlay;
		this.hasModalWidgetSheet = drawerFullSheet && !hasModalOverlay;

		// Omit top-pinned tab bar whenever a modal overlay or full-width widget sheet is active
		// (Tern cannot match `.sf-layer:has(...)`).
		if (tabBarNode && !hasModalOverlay && !drawerFullSheet) {
			layer.push(tabBarNode);
		}

		// Right-edge resizable inspector panel for WidgetPanel when toggled open.
		// Wide viewports use true side-by-side reflow (via `mpi-drawer` stylesheet);
		// mid-width viewports (600..960px) float over the right edge; phones (<= 600px)
		// promote the drawer to a full-width native modal bottom sheet.
		this.drawerCardKeyByNodeId.clear();
		this.drawerRowHitByNodeId.clear();
		this.drawerCustomWidgets.clear();
		this.lastDrawerActiveKeys = [];
		this.lastViewportCols = Math.max(1, context.cols);
		if (widgetDrawer?.open && drawerLayout) {
			const layout = drawerLayout;
			const bodyChildren: TspNode[] = [];
			const activeKeys: string[] = [];
			let activeCount = 0;
			for (const w of widgetDrawer.widgets) {
				const key = extractWidgetKey(w.id);
				const collapsed = this.drawerCollapsedKeys.has(key);
				const node = projectWidgetDrawerNode(w, context, {
					bodyCols: layout.bodyCols,
					collapsed,
					rowHits: this.drawerRowHitByNodeId,
					customWidgets: this.drawerCustomWidgets,
				});
				if (node) {
					if (node.p?.mark === "live") activeCount++;
					this.drawerCardKeyByNodeId.set(node.id, key);
					activeKeys.push(key);
					bodyChildren.push(node);
				}
			}
			this.lastDrawerActiveKeys = activeKeys;
			const count = bodyChildren.length;
			const meta =
				count === 0
					? undefined
					: activeCount > 0
						? `${count} · ${activeCount} live`
						: `${count} widget${count === 1 ? "" : "s"}`;
			const allCollapsed = activeKeys.length > 0 && activeKeys.every((k) => this.drawerCollapsedKeys.has(k));
			const closeBtnId = `${TSP_WIDGET_DRAWER_ID}.close`;
			const bodyContent: TspNode[] =
				bodyChildren.length > 0
					? bodyChildren
					: [{ id: "mpi.drawer.empty", k: "empty", p: { title: "No active widgets" } }];

			if (layout.fullSheet) {
				const footId = `${TSP_WIDGET_DRAWER_ID}.foot`;
				const footChildren: TspNode[] = [];
				if (count >= 2) {
					footChildren.push({
						id: `${TSP_WIDGET_DRAWER_ID}.foldall`,
						k: "button",
						p: {
							text: allCollapsed ? "Expand all" : "Collapse all",
							variant: "quiet",
							actions: { click: allCollapsed ? "drawer-expand-all" : "drawer-fold-all" },
						},
					});
				}
				footChildren.push(
					{ id: `${footId}.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
					{
						id: `${TSP_WIDGET_DRAWER_ID}.foot.close`,
						k: "button",
						p: {
							text: "Close",
							variant: "primary",
							actions: { click: "close-drawer" },
						},
					},
				);
				layer.push({
					id: TSP_WIDGET_DRAWER_ID,
					k: "overlay",
					p: {
						anchor: "center",
						size: "full",
						modal: true,
						icon: "sidebar",
						head: "Widgets",
						...(meta ? { meta } : {}),
						end: closeBtnId,
						foot: footId,
						role: "mpi.widget-drawer.sheet",
						actions: { outside: "close-drawer" },
					},
					c: [
						{
							id: closeBtnId,
							k: "button",
							p: {
								icon: "x",
								text: "Done",
								size: "sm",
								variant: "quiet",
								aria: "Close widgets",
								actions: { click: "close-drawer" },
							},
						},
						...bodyContent,
						{
							id: footId,
							k: "row",
							p: { role: "mpi.widget-drawer.foot", align: "center", gap: "sm" },
							c: footChildren,
						},
					],
				});
			} else {
				const headerNodes: TspNode[] = [
					{
						id: `${TSP_WIDGET_DRAWER_ID}.ic`,
						k: "icon",
						p: { name: "sidebar", role: "mpi.widget-drawer.ic" },
					},
					{
						id: `${TSP_WIDGET_DRAWER_ID}.title`,
						k: "text",
						p: { text: "Widgets", role: "mpi.widget-drawer.title", wrap: "none" },
					},
					...(meta
						? [
								{
									id: `${TSP_WIDGET_DRAWER_ID}.meta`,
									k: "text",
									p: { text: meta, role: "mpi.widget-drawer.meta", wrap: "none" },
								} satisfies TspNode,
							]
						: []),
					{
						id: `${TSP_WIDGET_DRAWER_ID}.head.sp`,
						k: "spacer",
						p: { size: "xs", grow: 1 },
					},
					...(layout.isCustomWidth
						? [
								{
									id: `${TSP_WIDGET_DRAWER_ID}.reset`,
									k: "button",
									p: {
										text: "Reset",
										size: "sm",
										variant: "quiet",
										role: "mpi.widget-drawer.action",
										title: "Reset panel width to default",
										actions: { click: "drawer-reset-width" },
									},
								} satisfies TspNode,
							]
						: []),
					...(count >= 2
						? [
								{
									id: `${TSP_WIDGET_DRAWER_ID}.foldall`,
									k: "button",
									p: {
										text: allCollapsed ? "Expand" : "Fold",
										size: "sm",
										variant: "quiet",
										role: "mpi.widget-drawer.action",
										title: allCollapsed ? "Expand all widget sections" : "Collapse all widget sections",
										actions: { click: allCollapsed ? "drawer-expand-all" : "drawer-fold-all" },
									},
								} satisfies TspNode,
							]
						: []),
					{
						id: closeBtnId,
						k: "button",
						p: {
							icon: "x",
							size: "sm",
							variant: "quiet",
							aria: "Close widgets drawer",
							title: "Close (→) · Drag left edge to resize",
							actions: { click: "close-drawer" },
						},
					},
				];

				const panelMarks: string[] = [];
				if (layout.compact) panelMarks.push("compact");
				if (!layout.splitReflow) panelMarks.push("floating");
				const panelMark = panelMarks.length > 0 ? panelMarks.join(" ") : undefined;
				const tabBarRows = Math.min(5, Math.max(0, widgetDrawer.tabBarRows ?? 0));

				if (context.capabilities.kinds.has("split")) {
					layer.push({
						id: TSP_WIDGET_DRAWER_SPLIT_ID,
						k: "split",
						p: {
							key: "mpi.widget.drawer",
							role: "mpi.widget-drawer.split",
							mark: `rows-${tabBarRows}`,
							variant: "hairline",
							dir: "row",
							sizes: [layout.leftRatio, layout.ratio],
							min: [roundRatio(1 - layout.maxRatio), layout.minRatio],
							grow: 1,
						},
						c: [
							{
								id: `${TSP_WIDGET_DRAWER_ID}.void`,
								k: "spacer",
								p: { size: "xs", role: "mpi.widget-drawer.void" },
							},
							{
								id: TSP_WIDGET_DRAWER_ID,
								k: "col",
								p: {
									role: "mpi.widget-drawer.panel",
									...(panelMark ? { mark: panelMark } : {}),
									gap: "none",
								},
								c: [
									{
										id: `${TSP_WIDGET_DRAWER_ID}.head`,
										k: "row",
										p: { role: "mpi.widget-drawer.head", align: "center", gap: "xs" },
										c: headerNodes,
									},
									{
										id: `${TSP_WIDGET_DRAWER_ID}.body`,
										k: "col",
										p: { role: "mpi.widget-drawer.body", gap: "none" },
										c: bodyContent,
									},
								],
							},
						],
					});
				} else {
					layer.push({
						id: TSP_WIDGET_DRAWER_ID,
						k: "overlay",
						p: {
							side: "right",
							variant: "edge",
							size: layout.ratio,
							modal: false,
							icon: "sidebar",
							head: "Widgets",
							...(meta ? { meta } : {}),
							end: closeBtnId,
							role: "mpi.widget-drawer",
							...(panelMark ? { mark: panelMark } : {}),
							actions: { outside: "close-drawer" },
						},
						c: [headerNodes[headerNodes.length - 1]!, ...bodyContent],
					});
				}
			}
		}

		// Place caret autocomplete above the non-modal side drawer so overlapping rows stay clickable.
		if (caretOverlay) {
			layer.push(caretOverlay);
		}

		// Active slash-command selector or extension dialog mounted in `editorContainer`.
		if (nativeSelectorOverlays.length > 0) {
			layer.push(...nativeSelectorOverlays);
			this.overlayStack.push(...selectorStackEntries);
		}
		if (selectorChildren.length > 0) {
			const hasRawRowsFallback = selectorChildren.some((node) => node.k === "rows");
			const mobileFallback = hasRawRowsFallback && estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
			const touchChrome = mobileFallback ? buildMobileRowsTouchBar(TSP_SELECTOR_OVERLAY_ID) : undefined;
			layer.push({
				id: TSP_SELECTOR_OVERLAY_ID,
				k: "overlay",
				p: {
					anchor: "center",
					size: "lg",
					modal: true,
					...(touchChrome ? { head: "Menu", end: touchChrome.closeId, foot: touchChrome.footId } : {}),
					role: "mpi.tui.overlay",
					actions: { outside: "close-selector" },
				},
				c: touchChrome ? [touchChrome.closeBtn, ...selectorChildren, touchChrome.footNode] : selectorChildren,
			});
			let selectorFocusId: string | undefined;
			for (let i = selectorChildDialogs.length - 1; i >= 0; i--) {
				if (selectorChildDialogs[i]!.focusId) {
					selectorFocusId = selectorChildDialogs[i]!.focusId;
					break;
				}
			}
			this.overlayStack.push({
				modal: true,
				focusId: selectorFocusId,
				handleEvent: (event, handlers) => {
					for (let i = selectorChildDialogs.length - 1; i >= 0; i--) {
						if (selectorChildDialogs[i]!.handleEvent(event)) return true;
					}
					if (
						handleMobileRowsTouchAction(event, TSP_SELECTOR_OVERLAY_ID, handlers, () =>
							handlers.onDismissSelector?.(),
						)
					) {
						return true;
					}
					if (
						event.id === TSP_SELECTOR_OVERLAY_ID &&
						event.ev === "action" &&
						(event.act === "close-selector" || event.act === "close")
					) {
						handlers.onDismissSelector?.();
						return true;
					}
					return false;
				},
			});
		}

		// Project every remaining TUI overlay (including all pi-packages/ extensions and ctx.ui.custom())
		// BEFORE activeNativeOverlay and toast so native pickers and toasts always stack above them.
		const fallbackToasts: TspNode[] = [];
		for (const entry of trackedOverlays) {
			if (entry.hidden) continue;
			const stableId = this.getStableOverlayNumber(entry.component);
			if (entry.component instanceof ToastCardComponent) {
				if (!toast) {
					const extracted = extractFallbackToast(entry.component, context.cols);
					if (extracted) {
						fallbackToasts.push(buildToastNode(`mpi.toast.${stableId}`, extracted.type, extracted.text));
					}
				}
				continue;
			}

			const ovId = `mpi.ov.${stableId}`;
			const nativeOverlayDialog = projectNativeTrackedOverlay(entry.component, ovId);
			if (nativeOverlayDialog) {
				layer.push(nativeOverlayDialog.node);
				this.overlayStack.push({
					modal: nativeOverlayDialog.node.p?.modal !== false,
					focusId: nativeOverlayDialog.focusId,
					handleEvent: (event, handlers) => {
						if (nativeOverlayDialog.handleEvent(event)) return true;
						if (event.ev === "action" && event.act === "close" && event.id === ovId) {
							handlers.onDismissOverlay?.(entry.component);
							return true;
						}
						return false;
					},
				});
				continue;
			}
			const isModal = !entry.options?.nonCapturing;
			if (isTspRenderable(entry.component)) {
				const rendered = entry.component.renderTsp(context);
				if (rendered) {
					if (!Array.isArray(rendered) && (rendered as TspNode).k === "overlay") {
						const rootOverlay = rendered as TspNode;
						const adapter = createRenderableDialogAdapter(entry.component, rootOverlay);
						layer.push(rootOverlay);
						this.overlayStack.push({
							modal: rootOverlay.p?.modal !== false,
							focusId: adapter.focusId,
							handleEvent: (event, handlers) => {
								if (adapter.handleEvent(event)) return true;
								if (event.ev === "action" && event.act === "close" && event.id === rootOverlay.id) {
									handlers.onDismissOverlay?.(entry.component);
									return true;
								}
								return false;
							},
						});
						continue;
					}
					const rawChildren = Array.isArray(rendered) ? (rendered as readonly TspNode[]) : [rendered as TspNode];
					if (rawChildren.length === 0) continue;
					const children = rawChildren.map((child) => namespaceTspNode(child, ovId));
					const overlayNode: TspNode = {
						id: ovId,
						k: "overlay",
						p: {
							anchor: "center",
							size: "lg",
							modal: isModal,
							role: "mpi.tui.overlay",
							...(isModal ? { actions: { outside: "close" } } : {}),
						},
						c: children,
					};
					const adapter =
						entry.component.handleTspEvent || entry.component.getTspFocusId
							? createRenderableDialogAdapter(entry.component, overlayNode, ovId)
							: undefined;
					layer.push(overlayNode);
					this.overlayStack.push({
						modal: isModal,
						focusId: adapter?.focusId,
						handleEvent: (event, handlers) => {
							if (adapter?.handleEvent(event)) return true;
							if (event.ev === "action" && event.act === "close" && event.id === ovId) {
								handlers.onDismissOverlay?.(entry.component);
								return true;
							}
							return false;
						},
					});
					continue;
				}
			}

			const {
				cols: overlayWidth,
				size: overlaySize,
				fullSheet,
			} = resolveTuiOverlayGeometry(entry.options, context.cols);
			const insetRows = fullSheet ? 2 : 3;
			const maxHeight = resolveOverlaySizeValue(entry.options?.maxHeight, context.rows);
			const rawLines = withOverlayRowInset
				? withOverlayRowInset(insetRows, () => entry.component.render(overlayWidth))
				: entry.component.render(overlayWidth);
			const lines = maxHeight !== undefined && maxHeight > 0 ? rawLines.slice(0, maxHeight) : rawLines;
			const rowsBlock = buildTuiRowsNode(`${ovId}.rows`, lines, overlayWidth, !fullSheet);
			if (rowsBlock) {
				const anchorOpt = entry.options?.anchor;
				const tspAnchor: "center" | "top" | "bottom" =
					anchorOpt === "top-left" || anchorOpt === "top-center" || anchorOpt === "top-right"
						? "top"
						: anchorOpt === "bottom-left" || anchorOpt === "bottom-center" || anchorOpt === "bottom-right"
							? "bottom"
							: "center";
				const role = fullSheet ? "mpi.tui.overlay.full" : "mpi.tui.overlay";
				const mobileFallback = isModal && estimateTspViewportPx(context) <= TSP_MOBILE_MAX_PX;
				const touchChrome = mobileFallback ? buildMobileRowsTouchBar(ovId) : undefined;
				layer.push({
					id: ovId,
					k: "overlay",
					p: {
						anchor: tspAnchor,
						size: overlaySize,
						modal: isModal,
						...(touchChrome ? { head: "Panel", end: touchChrome.closeId, foot: touchChrome.footId } : {}),
						role,
						...(isModal ? { actions: { outside: "close" } } : {}),
					},
					c: touchChrome ? [touchChrome.closeBtn, rowsBlock, touchChrome.footNode] : [rowsBlock],
				});
				this.overlayStack.push({
					modal: isModal,
					handleEvent: (event, handlers) => {
						if (
							handleMobileRowsTouchAction(event, ovId, handlers, () =>
								handlers.onDismissOverlay?.(entry.component),
							)
						) {
							return true;
						}
						if (event.ev === "action" && event.act === "close" && event.id === ovId) {
							handlers.onDismissOverlay?.(entry.component);
							return true;
						}
						return false;
					},
				});
			}
		}

		// Native pickers / prefs stack above extension overlays so Ctrl+T / Ctrl+P remain usable.
		if (activeNativeOverlay) {
			layer.push(activeNativeOverlay.buildNode(context));
			if (activeNativeOverlay.focusId) {
				this.activeFocusId = activeNativeOverlay.focusId;
			}
		} else {
			for (let i = this.overlayStack.length - 1; i >= 0; i--) {
				const entry = this.overlayStack[i]!;
				if (entry.focusId) {
					this.activeFocusId = entry.focusId;
					break;
				}
				if (entry.modal) break;
			}
		}

		// Toast notifications render topmost above every overlay.
		if (toast) {
			layer.push(buildToastNode("mpi.toast", toast.type, toast.message));
		} else if (fallbackToasts.length > 0) {
			layer.push(...fallbackToasts);
		}

		return layer;
	}

	handleEvent(
		event: TspEvent,
		activeNativeOverlay: ActiveTspNativeOverlay | undefined,
		handlers: OverlayEventHandlers,
	): boolean {
		if (activeNativeOverlay) {
			return activeNativeOverlay.handleEvent(event);
		}
		for (let i = this.overlayStack.length - 1; i >= 0; i--) {
			const entry = this.overlayStack[i]!;
			if (entry.handleEvent(event, handlers)) return true;
			if (entry.modal) return false;
		}
		if (this.hasModalBlockingDrawer) return false;

		if (
			event.ev === "action" &&
			(event.act === "close-drawer" || (event.id === TSP_WIDGET_DRAWER_ID && event.act === "close"))
		) {
			handlers.onCloseWidgetDrawer();
			return true;
		}
		if (event.id === TSP_WIDGET_DRAWER_SPLIT_ID && event.ev === "change") {
			const val = event.value;
			if (Array.isArray(val) && typeof val[1] === "number" && Number.isFinite(val[1]) && val[1] > 0 && val[1] < 1) {
				const widthCols = Math.max(20, Math.round(this.lastViewportCols * val[1]));
				handlers.onResizeWidgetDrawer?.(widthCols);
				return true;
			}
		}
		if (dispatchCustomWidgetTspEvent(event, this.drawerCustomWidgets)) {
			return true;
		}
		if (event.ev === "action" && typeof event.act === "string") {
			if (event.act === TSP_WIDGET_ROW_CLICK_ACTION && typeof event.id === "string") {
				const hit = this.drawerRowHitByNodeId.get(event.id);
				if (hit) {
					dispatchTspWidgetRowClick(hit, event);
					return true;
				}
			}
			if (event.act === "drawer-reset-width") {
				handlers.onResizeWidgetDrawer?.(undefined);
				return true;
			}
			if (event.act === "drawer-fold-all") {
				for (const key of this.lastDrawerActiveKeys) this.drawerCollapsedKeys.add(key);
				return true;
			}
			if (event.act === "drawer-expand-all") {
				this.drawerCollapsedKeys.clear();
				return true;
			}
		}
		if (event.ev === "toggle" && typeof event.id === "string" && event.id.startsWith("mpi.drawer.w.")) {
			const key =
				this.drawerCardKeyByNodeId.get(event.id) ?? (typeof event.key === "string" ? event.key : undefined);
			if (key) {
				const collapsed =
					typeof event.collapsed === "boolean"
						? event.collapsed
						: typeof event.open === "boolean"
							? !event.open
							: true;
				if (collapsed) this.drawerCollapsedKeys.add(key);
				else this.drawerCollapsedKeys.delete(key);
				return true;
			}
		}
		return false;
	}
}
