/**
 * Data-driven TSP `main` transcript projector aligned with Tern's built-in
 * `omp-chat-reader.css` / `omp-transcript.css` / `omp-tools.css` styles.
 *
 * Projects session entries, live streaming assistant messages, running tool
 * executions, live & pending `!`/`!!` bash commands (`omp.run`), custom extension
 * tool renderers, and chronologically ordered notices (`omp.notice.*` / monospace
 * tables such as `/hotkeys`) through semantic TSP nodes.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, ImageContent, TextContent, ThinkingContent, ToolCall } from "@earendil-works/pi-ai";
import type { Component, TspEvent, TspNode, TspRenderable, TspRenderContext } from "@earendil-works/pi-tui";
import {
	Box,
	Container,
	dispatchScopedTspEvent,
	isTspRenderable,
	Marked,
	namespaceTspNode,
	projectTspComponent,
	Text,
} from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import { bashTruncationNote, createCustomMessage } from "../../../../core/messages.ts";
import type { SessionEntry } from "../../../../core/session-manager.ts";
import { resolveToCwd } from "../../../../core/tools/path-utils.ts";
import { formatReadLineRange } from "../../../../core/tools/render-utils.ts";
import { stripAnsi } from "../../../../utils/ansi.ts";
import { AssistantMessageComponent } from "../../components/assistant-message.ts";
import { BashExecutionComponent } from "../../components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "../../components/branch-summary-message.ts";
import { CompactedHistoryNoticeComponent } from "../../components/compacted-history-notice.ts";
import { CompactionSummaryMessageComponent } from "../../components/compaction-summary-message.ts";
import { CustomEntryComponent } from "../../components/custom-entry.ts";
import { CustomMessageComponent } from "../../components/custom-message.ts";
import { DynamicBorder } from "../../components/dynamic-border.ts";
import { formatCwdForFooter } from "../../components/footer.ts";
import { keyHint, keyText } from "../../components/keybinding-hints.ts";
import { compactWorkdir } from "../../components/mixcode/layout-text.ts";
import { SkillInvocationMessageComponent } from "../../components/skill-invocation-message.ts";
import { ThemedText } from "../../components/themed-text.ts";
import { ToolExecutionComponent } from "../../components/tool-execution.ts";
import { UserMessageComponent } from "../../components/user-message.ts";
import { theme } from "../../theme/theme.ts";
import { EarlierHistoryIndicator } from "../multi-tab/deferred-transcript-history.ts";
import { chronologicalTranscriptEntries } from "../multi-tab/transcript-entries.ts";
import { sanitizeTuiRows } from "./overlay-projector.ts";

export interface ActiveToolSnapshot {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly args: unknown;
	readonly isPartial: boolean;
	readonly isError?: boolean;
	readonly durationMs?: number;
	readonly startedAtMs?: number;
	readonly resultText?: string;
	readonly images?: readonly { readonly data: string; readonly mimeType: string }[];
	readonly details?: Record<string, unknown>;
	/** Optional custom extension component when an extension provides custom rendering. */
	readonly customComponent?: Component;
}

/** Nested file-mutation call (`edit`/`write` or diff-bearing tool) captured from `ctx.executeTool()`. */
export interface NestedToolEditSnapshot {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly args: unknown;
	readonly durationMs?: number;
	readonly details?: Record<string, unknown>;
}

export interface ChatProjectorInput {
	readonly session: AgentSession;
	readonly tabId: string;
	readonly version?: string;
	readonly streamingMessage?: AssistantMessage;
	readonly activeTools?: ReadonlyMap<string, ActiveToolSnapshot>;
	/** Fallback snapshot for tools finished via `tool_execution_end` before `toolResult` persists. */
	readonly resolveFinishedTool?: (callId: string) => ActiveToolSnapshot | undefined;
	/** Retain custom extension renderer components across `tool_execution_end` → `toolResult` settle. */
	readonly resolveCustomToolComponent?: (callId: string) => Component | undefined;
	/** Captured nested edit/write calls made by a parent tool (e.g. `codemode`) in the live session. */
	readonly resolveNestedToolEdits?: (callId: string) => readonly NestedToolEditSnapshot[] | undefined;
	readonly chatContainerChildren?: readonly Component[];
	readonly pendingBashComponents?: readonly BashExecutionComponent[];
	readonly toolOutputExpanded: boolean;
	readonly hideThinkingBlock: boolean;
	/** Optional user-message node id currently targeted by Vim prompt jump (`→`/`Shift+→`) for visual highlight. */
	readonly highlightedPromptId?: string;
	/** Reserve top scroll clearance inside `main` when the floating Multi-Tab bar is pinned in `layer`. */
	readonly hasTabBar?: boolean;
	/** Number of visible rows in the top floating Multi-Tab bar; supersedes `hasTabBar` when provided. */
	readonly tabBarRows?: number;
	readonly context: TspRenderContext;
}

export interface ImagePixelSize {
	readonly widthPx: number;
	readonly heightPx: number;
}

export interface TspScrollMetrics {
	/** Effective wrap columns inside Tern's chat column. */
	readonly wrapCols: number;
	/** Effective content column width in CSS px (Reader caps at ~846px). */
	readonly colPx: number;
	/** Approximate CSS px per visual transcript row in Tern chat (~21px). */
	readonly linePx: number;
	/** Working directory for resolving relative Markdown image paths (`![alt](rel.png)`). */
	readonly cwd?: string;
	/** Terminal appearance (`true` = dark), used for `#gh-dark-mode-only` / `#gh-light-mode-only` images. */
	readonly dark?: boolean;
	/** Natural pixel sizes of blobs registered by the chat projector (keyed by blob SHA-256 id). */
	readonly blobDimensions?: ReadonlyMap<string, ImagePixelSize>;
}

/**
 * Normalize Tern's reported terminal cell size into logical CSS pixels.
 * On HiDPI displays (e.g. `deviceScaleFactor = 2`), Tern reports `cell` in physical pixels
 * (`w: 16, h: 33` instead of `8, 16.5`), which would otherwise double `linePx` and `panePx`.
 */
export function resolveLogicalCellPx(cell?: { readonly w: number; readonly h: number }): {
	readonly cellW: number;
	readonly cellH: number;
} {
	let cellW = cell?.w ?? 8;
	let cellH = cell?.h ?? 17;
	if (cellH >= 28 || cellW >= 14) {
		const dpr = Math.max(2, Math.round(cellH / 16.5));
		cellW /= dpr;
		cellH /= dpr;
	}
	return {
		cellW: Math.max(6, cellW),
		cellH: Math.max(12, cellH),
	};
}

/** Derive visual transcript scroll metrics from the active Tern render context. */
export function resolveScrollMetrics(
	context: TspRenderContext,
	options?: {
		readonly cwd?: string;
		readonly blobDimensions?: ReadonlyMap<string, ImagePixelSize>;
	},
): TspScrollMetrics {
	const { cellW, cellH } = resolveLogicalCellPx(context.capabilities.cell);
	const panePx = Math.max(240, context.cols * cellW);
	// Tern Reader's `--rd-measure` caps the transcript column at 880px (`panePx - 54` on narrower panes).
	const colPx = Math.max(200, Math.min(panePx - 32, 880));
	const linePx = Math.max(18, Math.round(cellH * 1.24));
	const wrapCols = Math.max(24, Math.floor(colPx / cellW));
	return {
		wrapCols,
		colPx,
		linePx,
		dark: context.capabilities.dark,
		...(options?.cwd ? { cwd: options.cwd } : {}),
		...(options?.blobDimensions ? { blobDimensions: options.blobDimensions } : {}),
	};
}

export type VimPinPlacement = "start" | "before-first-answer" | "end";

export interface ChatScrollTarget {
	readonly id: string;
	/** Approximate vertical weight in visual transcript rows as rendered by Tern. */
	readonly approxLines: number;
	/** True when the node sits inside a Tern work-fold run or thought section and must not be targeted by `reveal`. */
	readonly inWorkFold?: boolean;
	/** Visual rows of Tern-rendered work-fold chrome (`.sf-work-head`, `.sf-work-shots`, `.sf-work-line`) above this target. */
	readonly leadingGapRows?: number;
	/** Estimated CSS pixel height of Tern-rendered work-fold chrome directly above this target. */
	readonly leadingGapPx?: number;
	/** Optional `position: relative` container id that can host `mpi.vim.pin` for monotonic sub-block scrolling. */
	readonly pinParentId?: string;
	/** Insertion point for `mpi.vim.pin` inside `pinParentId` so sibling spacing and work-fold stay intact. */
	readonly pinPlacement?: VimPinPlacement;
	/** Leading fraction of `pinParentId` height occupied by prior thought blocks above this target. */
	readonly pinMinFraction?: number;
}

export interface ChatProjectionResult {
	readonly nodes: readonly TspNode[];
	readonly settleIds: readonly string[];
	/** Ordered list of scrollable content targets inside `main` (oldest to newest) for Vim navigation. */
	readonly scrollTargets: readonly ChatScrollTarget[];
	/** Ordered list of user prompt nodes (`id` + single-line label) for Vim `→`/`Shift+→` prompt jumps. */
	readonly userMessages: readonly { readonly id: string; readonly label: string }[];
	/** Top clearance spacer node id when the floating tab bar is shown over a non-empty transcript. */
	readonly topClearanceNodeId?: string;
	/** Reveal-safe bottom target for `main`; resolves to `"main"` when the tail sits inside a work-fold run. */
	readonly tailRevealNodeId?: string;
	/** Visual rows of an open/trailing work-fold run sitting after the last non-workFold target. */
	readonly trailingGapRows?: number;
	/** Estimated CSS pixel height of an open/trailing work-fold run sitting after the last non-workFold target. */
	readonly trailingGapPx?: number;
}

interface BashProjectionData {
	readonly command: string;
	readonly output: string;
	readonly status: "running" | "complete" | "cancelled" | "error";
	readonly exitCode?: number;
	readonly excludeFromContext?: boolean;
	readonly truncated?: boolean;
	readonly fullOutputPath?: string;
	readonly fullOutputError?: string;
}

interface SettledBashRecord {
	readonly entryId: string;
	readonly command: string;
	readonly output: string;
	readonly status: BashProjectionData["status"];
	readonly exitCode: number | undefined;
	readonly excludeFromContext: boolean;
	readonly truncated: boolean;
}

interface SettledToolResult {
	readonly text: string;
	readonly isError: boolean;
	readonly images: ImageContent[];
	readonly details?: Record<string, unknown>;
	readonly durationMs?: number;
	readonly startedAtMs?: number;
}

interface BranchIndexSnapshot {
	readonly sessionManager: AgentSession["sessionManager"];
	readonly sessionId: string;
	readonly leafId: string | null;
	readonly entryCount: number;
	readonly visibleEntries: readonly SessionEntry[];
	readonly visibleEntryIds: ReadonlySet<string>;
	readonly assistantEntryByMessage: ReadonlyMap<AssistantMessage, string>;
	readonly entryIdByToolCallId: ReadonlyMap<string, string>;
	readonly lastVisibleEntryId: string | undefined;
	readonly toolResults: ReadonlyMap<string, SettledToolResult>;
	readonly settledBashes: readonly SettledBashRecord[];
	readonly settledBashIndexByEntryId: ReadonlyMap<string, number>;
	readonly customTypes: readonly string[];
	readonly customMessageTypes: readonly string[];
}

interface SettledProjectionCache {
	readonly sessionManager: AgentSession["sessionManager"];
	readonly sessionId: string;
	readonly leafId: string | null;
	readonly entryCount: number;
	readonly tabId: string;
	readonly version: string | undefined;
	readonly hasNestedToolEditsResolver: boolean;
	readonly resolveCustomToolComponent: ChatProjectorInput["resolveCustomToolComponent"];
	readonly cwd: string;
	readonly showLinkUrls: boolean;
	readonly toolOutputExpanded: boolean;
	readonly hideThinkingBlock: boolean;
	readonly highlightedPromptId: string | undefined;
	readonly clearanceRows: number;
	readonly noticeCols: number;
	readonly customEntryCols: number;
	readonly scrollWrapCols: number;
	readonly dark: boolean;
	readonly foldRevision: number;
	readonly customRenderers: readonly unknown[];
	readonly customMessageRenderers: readonly unknown[];
	readonly outputPad: 0 | 1;
	readonly chatContainerSnapshot: readonly Component[];
	readonly isEmptyWelcome: boolean;
	readonly endsInWorkRun: boolean;
	readonly activeWorkTailNodeId: string | undefined;
	readonly trailingWorkSteps: number;
	readonly trailingWorkImages: number;
	readonly toolCallCounts: ReadonlyMap<string, number>;
	readonly result: ChatProjectionResult;
}

interface ReadStep {
	readonly node: TspNode;
	readonly target?: string;
	readonly path?: string;
	readonly tool: ActiveToolSnapshot;
}

interface ActiveStreamAlias {
	readonly aliasId: string;
	readonly sessionManager: AgentSession["sessionManager"];
	readonly timestamp: number;
	readonly prevLastVisibleEntryId: string | undefined;
	lastMessage: AssistantMessage;
}

interface ToolIdAllocator {
	readonly seen: Map<string, number>;
	readonly used: Set<string>;
}

function createToolIdAllocator(seedCallCounts?: ReadonlyMap<string, number>): ToolIdAllocator {
	const seen = new Map<string, number>();
	const used = new Set<string>();
	if (seedCallCounts) {
		for (const [callId, count] of seedCallCounts) {
			if (!callId || count <= 0) continue;
			seen.set(callId, count);
			used.add(callId);
			for (let i = 1; i < count; i++) {
				used.add(`${callId}.${i}`);
			}
		}
	}
	return { seen, used };
}

function allocateToolId(
	allocator: ToolIdAllocator,
	prefix: string,
	baseId: string,
	callId: string | undefined,
	fallbackIdx: number,
): string {
	if (!callId) {
		return `${baseId}.tool.idx_${fallbackIdx}`;
	}
	const occ = allocator.seen.get(callId) ?? 0;
	allocator.seen.set(callId, occ + 1);
	let uniqueKey = occ === 0 ? callId : `${callId}.${occ}`;
	let disambig = occ + 1;
	while (allocator.used.has(uniqueKey)) {
		uniqueKey = `${callId}.${disambig++}`;
	}
	allocator.used.add(uniqueKey);
	return `${prefix}.tool.${uniqueKey}`;
}

interface AssistantProjection {
	readonly routes: readonly ChatRoute[];
	readonly nodes: readonly TspNode[];
	readonly scrollTargets: readonly ChatScrollTarget[];
}

interface CachedEntryProjection {
	readonly tabId: string;
	readonly cwd: string;
	readonly showLinkUrls: boolean;
	readonly dark: boolean;
	readonly toolOutputExpanded: boolean;
	readonly hideThinkingBlock: boolean;
	readonly globalFoldVersion: number;
	readonly entryFoldVersion: number;
	readonly highlighted: boolean;
	readonly scrollWrapCols: number;
	readonly renderCols?: number;
	readonly outputPad?: 0 | 1;
	readonly entryRenderer?: unknown;
	readonly route?: ChatComponentRoute;
	readonly promptRoute?: PromptRoute;
	readonly customToolComponents?: readonly (Component | undefined)[];
	readonly settledToolResults?: readonly (SettledToolResult | undefined)[];
	readonly nestedToolEdits?: readonly (readonly NestedToolEditSnapshot[] | undefined)[];
	readonly node?: TspNode;
	readonly scrollTargets: readonly ChatScrollTarget[];
	readonly userMessage?: { readonly id: string; readonly label: string };
	readonly assistant?: AssistantProjection;
}

const MAX_DATA_BLOB_CACHE = 16;
const MAX_DATA_BLOB_CACHE_CHARS = 4 * 1024 * 1024;
const MAX_SINGLE_DATA_BLOB_CHARS = 1024 * 1024;
const MAX_BLOB_DIMENSIONS_CACHE = 256;
const MAX_LOCAL_IMAGE_SIZE_CACHE = 256;
const MAX_SETTLED_PROJECTION_TABS = 8;

function extractEntryBaseId(nodeId: string): string | undefined {
	const entryMarker = nodeId.indexOf(".e.");
	const aliasMarker = nodeId.indexOf(".m.");
	const marker =
		entryMarker > 0 && aliasMarker > 0
			? Math.min(entryMarker, aliasMarker)
			: entryMarker > 0
				? entryMarker
				: aliasMarker;
	if (marker <= 0) return undefined;
	const nextDot = nodeId.indexOf(".", marker + 3);
	return nextDot === -1 ? nodeId : nodeId.slice(0, nextDot);
}

function sameComponentList(a: readonly Component[], b: readonly Component[] | undefined): boolean {
	if (!b) return a.length === 0;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function sameOptionalValues<T>(
	a: readonly (T | undefined)[] | undefined,
	b: readonly (T | undefined)[] | undefined,
): boolean {
	if (!a?.length && !b?.length) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export { namespaceTspNode };

type PromptRoute = { kind: "prompt"; id: string };

type ChatRoute = ChatComponentRoute | { kind: "arguments"; id: string; dirty?: boolean };

interface ChatComponentRoute {
	readonly kind: "component";
	readonly component: Component;
	readonly adapter: TspRenderable;
	readonly prefix: string;
	readonly nodes: readonly TspNode[];
	dirty?: boolean;
}

class ChatComponentRoutes {
	readonly byId = new Map<string, ChatRoute | PromptRoute>();

	add(route: ChatRoute | PromptRoute, nodes?: readonly TspNode[]): void {
		if (route.kind !== "component") {
			this.byId.set(route.id, route);
			return;
		}
		nodes ??= route.nodes;
		for (const node of nodes) {
			this.byId.set(node.id, route);
			if (node.c) this.add(route, node.c);
		}
	}
}

function projectChatComponent(
	component: Component,
	id: string,
	cols: number,
	context: TspRenderContext,
): { nodes: TspNode[]; route?: ChatComponentRoute } {
	const adapter = projectTspComponent(component, context, cols, "pointer");
	const rendered = adapter?.renderTsp(context);
	if (!rendered) return { nodes: [] };
	const prefix = `${id}.`;
	const nodes = Array.isArray(rendered)
		? rendered.map((child) => namespaceTspNode(child, prefix))
		: [namespaceTspNode(rendered as TspNode, prefix)];
	const route: ChatComponentRoute | undefined =
		adapter?.handleTspEvent && nodes.length ? { kind: "component", component, adapter, prefix, nodes } : undefined;
	return { nodes, route };
}

interface ProjectedExtensionComponent {
	readonly route?: ChatComponentRoute;
	readonly node: TspNode | undefined;
	readonly approxLines: number;
}

function projectExtensionComponent(
	renderedComp: Component | undefined,
	baseId: string,
	role: string,
	cols: number,
	context: TspRenderContext,
	scrollMetrics: TspScrollMetrics,
): ProjectedExtensionComponent {
	if (!renderedComp) return { node: undefined, approxLines: 1 };

	const { nodes: children, route } = projectChatComponent(renderedComp, baseId, cols, context);
	if (children.length > 0) {
		return {
			route,
			node: {
				id: baseId,
				k: "col",
				p: { role, chatPart: "note" },
				c: children,
			},
			approxLines: children.reduce((sum, child) => sum + estimateNodeRows(child, scrollMetrics), 0),
		};
	}

	const lines = trimOuterBlankRows(sanitizeTuiRows(renderedComp.render(cols)));
	if (lines.length === 0) return { node: undefined, approxLines: 1 };
	return {
		node: {
			id: baseId,
			k: "rows",
			p: { lines, cols, role, chatPart: "note" },
		},
		approxLines: lines.length,
	};
}

function customToolBody(comp: Component, resultText: string | undefined): Component | undefined {
	if (comp instanceof ToolExecutionComponent) {
		const internals = comp as unknown as {
			argsPending?: boolean;
			rebuildPending?: boolean;
			updateDisplay?: () => void;
		};
		if (internals.argsPending || internals.rebuildPending) {
			internals.updateDisplay?.();
		}
	}
	if (isTspRenderable(comp)) return comp;
	const { callRendererComponent: call, resultRendererComponent: result } = comp as Component & {
		callRendererComponent?: Component;
		resultRendererComponent?: Component;
	};
	if (isTspRenderable(result)) return result;
	if (!resultText && isTspRenderable(call)) return call;

	// The shell includes the call and fallback labels, but not the card gap or separately projected images.
	if (comp instanceof ToolExecutionComponent) {
		if (!result) return resultText ? undefined : call;
		const shell = comp.children.find((child) => child instanceof Box || child instanceof Container);
		if (shell instanceof Container) return shell;
		if (shell instanceof Box) {
			const body = new Container();
			for (const child of shell.children) body.addChild(child);
			return body;
		}
		return result;
	}
	return result ?? comp;
}

/** Generous preview cap for running custom tools whose renderers already produce collapsed live progress and key hints. */
const RUNNING_CUSTOM_TOOL_PREVIEW_LINES = 24;

function trimOuterBlankRows(lines: string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && stripAnsi(lines[start]!).trim().length === 0) start += 1;
	while (end > start && stripAnsi(lines[end - 1]!).trim().length === 0) end -= 1;
	return start === 0 && end === lines.length ? lines : lines.slice(start, end);
}

const TOOL_VERB_TITLES: Readonly<Record<string, string>> = {
	bash: "Run",
	powershell: "Run",
	read: "Read",
	edit: "Edit",
	write: "Write",
	grep: "Grep",
	find: "Find",
	ls: "List",
};

const TOOL_ACCESS_KINDS: Readonly<Record<string, "read" | "write" | "execute">> = {
	read: "read",
	grep: "read",
	find: "read",
	ls: "read",
	edit: "write",
	write: "write",
	bash: "execute",
	powershell: "execute",
};

function isShellToolName(toolName: string): boolean {
	return toolName === "bash" || toolName === "powershell";
}

function splitFileLines(content: string): string[] {
	if (content.length === 0) return [];
	const normalized = content.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

function countDiffChanges(diffText: string): { readonly added: number; readonly removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diffText.split(/\r?\n/)) {
		if (line.length === 0) continue;
		const ch = line[0];
		if (ch === "+") {
			if (line.startsWith("+++ ") || line === "+++") continue;
			added += 1;
		} else if (ch === "-") {
			if (line.startsWith("--- ") || line === "---") continue;
			removed += 1;
		}
	}
	return { added, removed };
}

function formatDiffStatMeta(stats: {
	readonly added: number;
	readonly removed: number;
}): readonly string[] | undefined {
	if (stats.added > 0 && stats.removed > 0) return [`+${stats.added} \u2212${stats.removed}`];
	if (stats.added > 0) return [`+${stats.added}`];
	if (stats.removed > 0) return [`\u2212${stats.removed}`];
	return undefined;
}

function parseShellExitCode(resultText: string | undefined): number | undefined {
	if (!resultText) return undefined;
	const match = /(?:^|\n)Command exited with code (\d+)\s*$/.exec(resultText);
	if (!match) return undefined;
	const code = Number(match[1]);
	return Number.isFinite(code) ? code : undefined;
}

function extractUserText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
			const text = (block as TextContent).text;
			if (text) parts.push(text);
		}
	}
	return parts.join("\n");
}

function extractImages(content: unknown): ImageContent[] {
	if (!Array.isArray(content)) return [];
	const images: ImageContent[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: string }).type === "image") {
			const img = block as ImageContent;
			if (img.data && img.mimeType) {
				images.push(img);
			}
		}
	}
	return images;
}

function extractToolResultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
			parts.push((block as TextContent).text ?? "");
		}
	}
	return parts.join("\n");
}

const MAX_TOOL_SUMMARY_LENGTH = 120;
const MAX_TOOL_SUMMARY_DEPTH = 4;
const MAX_TOOL_SUMMARY_VALUES = 24;

function summarizeToolValue(value: unknown, depth: number, state: { values: number; text: string }): void {
	state.values++;
	if (typeof value === "string") {
		state.text += JSON.stringify(value.slice(0, MAX_TOOL_SUMMARY_LENGTH));
		return;
	}
	if (value === null || typeof value !== "object") {
		state.text += String(value);
		return;
	}
	const array = Array.isArray(value);
	if (depth >= MAX_TOOL_SUMMARY_DEPTH) {
		state.text += array ? "[…]" : "{…}";
		return;
	}
	state.text += array ? "[" : "{";
	let first = true;
	const append = (key: string | number) => {
		if (!first) state.text += ", ";
		first = false;
		if (state.values >= MAX_TOOL_SUMMARY_VALUES || state.text.length >= MAX_TOOL_SUMMARY_LENGTH) {
			state.text += "…";
			return false;
		}
		if (typeof key === "string") state.text += `${key.slice(0, MAX_TOOL_SUMMARY_LENGTH)}: `;
		if (state.text.length >= MAX_TOOL_SUMMARY_LENGTH) return false;
		summarizeToolValue((value as Record<string, unknown>)[key], depth + 1, state);
		return true;
	};
	if (array) {
		for (let i = 0; i < value.length && append(i); i++) {}
	} else {
		for (const key in value) {
			if (Object.hasOwn(value, key) && !append(key)) break;
		}
	}
	state.text += array ? "]" : "}";
}

interface ToolSummaryRenderer {
	renderTspSummary?(args: unknown, context: { details: unknown; isPartial: boolean; isError: boolean }): unknown;
}

function summaryLabel(value: string): string {
	const text = stripAnsi(value.slice(0, 512))
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim();
	return text.length > MAX_TOOL_SUMMARY_LENGTH ? `${text.slice(0, MAX_TOOL_SUMMARY_LENGTH - 3)}...` : text;
}

function extensionToolSummary(session: AgentSession, tool: ActiveToolSnapshot) {
	try {
		const definition = session.getToolDefinition?.(tool.toolName) as ToolSummaryRenderer | undefined;
		const result = definition?.renderTspSummary?.(tool.args, {
			details: tool.details,
			isPartial: tool.isPartial,
			isError: tool.isError ?? false,
		});
		if (!result || typeof result !== "object" || !("target" in result) || typeof result.target !== "string") return;
		const target = summaryLabel(result.target);
		if (!target) return;
		const meta = "meta" in result ? result.meta : undefined;
		if (meta === undefined) return { target, targetKind: "text" as const };
		if (!Array.isArray(meta) || meta.length > 4 || !meta.every((part) => typeof part === "string")) return;
		return { target, targetKind: "text" as const, meta: meta.map(summaryLabel).filter(Boolean) };
	} catch {
		// A broken extension must not prevent the rest of the transcript from rendering.
		return undefined;
	}
}

function summarizeToolTarget(
	session: AgentSession,
	tool: ActiveToolSnapshot,
): {
	meta?: readonly string[];
	target?: string;
	targetKind?: "command" | "path" | "pattern" | "text";
	command?: string;
	path?: string;
} {
	const custom = extensionToolSummary(session, tool);
	if (custom && tool.toolName !== "write") return custom;
	const args = tool.args;
	if (!args || typeof args !== "object") return custom ?? {};
	const rec = args as Record<string, unknown>;
	if (!custom && typeof rec.command === "string") {
		return { target: rec.command.slice(0, 160), targetKind: "command", command: rec.command };
	}
	const filePath =
		typeof rec.path === "string" ? rec.path : typeof rec.file_path === "string" ? rec.file_path : undefined;
	if (custom) return { ...custom, path: filePath };
	if (filePath) {
		const range = formatReadLineRange(rec.offset, rec.limit);
		return { target: `${filePath}${range}`, targetKind: "path", path: filePath };
	}
	if (typeof rec.pattern === "string") return { target: rec.pattern, targetKind: "pattern" };
	const state = { values: 0, text: "" };
	try {
		summarizeToolValue(args, 0, state);
	} catch {
		return {};
	}
	if (state.text === "{}" || state.text === "[]") return {};
	const target =
		state.text.length > MAX_TOOL_SUMMARY_LENGTH
			? `${state.text.slice(0, MAX_TOOL_SUMMARY_LENGTH - 3)}...`
			: state.text;
	return { target, targetKind: "text" };
}

function readSectionHead({ path: file, target }: ReadStep, cwd: string | undefined) {
	if (!file || !target || !cwd) return target ?? "…";

	// Tern decodes the path but expects the trailing line range in plain text.
	const path = resolveToCwd(file, cwd);
	const escapedPath = path.replaceAll("%", "%25").replaceAll("#", "%23").replaceAll("?", "%3F");
	const range = target.slice(file.length);
	return [{ t: target, href: escapedPath + range }];
}

// Match omp's file list: use the shortest unambiguous suffix and avoid a one-file overflow label.
function readGroupTarget(paths: readonly string[]): string {
	if (paths.length === 1) return paths[0]!;
	const parts = paths.map((file) => file.split(/[\\/]/));
	const visible = paths.length > 4 ? parts.slice(0, 3) : parts;
	const labels = visible.map((file) => {
		let depth = 1;
		for (const other of parts) {
			if (other === file) continue;
			let common = 0;
			while (common < file.length && file.at(-common - 1) === other.at(-common - 1)) common++;
			depth = Math.max(depth, common + 1);
		}
		return file.slice(-depth).join("/");
	});
	if (paths.length > labels.length) labels.push(`${paths.length - labels.length} more files`);
	return labels.join(", ");
}

function inferLangFromPath(filePath: string | undefined): string | undefined {
	if (!filePath) return undefined;
	const base = path.basename(filePath);
	const dotIdx = base.lastIndexOf(".");
	if (dotIdx <= 0 || dotIdx === base.length - 1) return undefined;
	const ext = base.slice(dotIdx + 1).toLowerCase();
	switch (ext) {
		case "ts":
		case "mts":
		case "cts":
			return "typescript";
		case "tsx":
			return "tsx";
		case "js":
		case "mjs":
		case "cjs":
			return "javascript";
		case "jsx":
			return "jsx";
		case "py":
			return "python";
		case "rs":
			return "rust";
		case "go":
			return "go";
		case "json":
			return "json";
		case "md":
			return "markdown";
		case "sh":
		case "bash":
		case "zsh":
			return "bash";
		case "css":
			return "css";
		case "html":
			return "html";
		case "yml":
		case "yaml":
			return "yaml";
		case "toml":
			return "toml";
		default:
			return undefined;
	}
}

function resolveTranscriptComponentEntryId(
	comp: Component,
	assistantEntryByMessage: ReadonlyMap<AssistantMessage, string>,
	entryIdByToolCallId: ReadonlyMap<string, string>,
	visibleEntryIds: ReadonlySet<string>,
): string | undefined {
	if (comp instanceof CustomEntryComponent) {
		const entry = (comp as unknown as { entry?: { id?: string } }).entry;
		if (entry?.id && visibleEntryIds.has(entry.id)) return entry.id;
		return undefined;
	}
	if (comp instanceof ToolExecutionComponent) {
		const callId = (comp as unknown as { toolCallId?: string }).toolCallId;
		return callId ? entryIdByToolCallId.get(callId) : undefined;
	}
	const messageId = (comp as unknown as { messageId?: string }).messageId;
	if (typeof messageId === "string" && visibleEntryIds.has(messageId)) {
		return messageId;
	}
	if (comp instanceof AssistantMessageComponent) {
		const msg = (comp as unknown as { lastMessage?: AssistantMessage }).lastMessage;
		if (msg) return assistantEntryByMessage.get(msg);
	}
	return undefined;
}

function isTranscriptComponent(comp: Component): boolean {
	return (
		comp instanceof UserMessageComponent ||
		comp instanceof AssistantMessageComponent ||
		comp instanceof ToolExecutionComponent ||
		comp instanceof BashExecutionComponent ||
		comp instanceof CompactionSummaryMessageComponent ||
		comp instanceof BranchSummaryMessageComponent ||
		comp instanceof CustomMessageComponent ||
		comp instanceof CustomEntryComponent ||
		comp instanceof SkillInvocationMessageComponent
	);
}

function isDecorativeComponent(comp: Component): boolean {
	if (comp instanceof DynamicBorder || comp instanceof EarlierHistoryIndicator) return true;
	const ctorName = comp.constructor?.name ?? "";
	return ctorName === "Spacer";
}

/** Detect notices that rely on box-drawing / column alignment (e.g. `/hotkeys`). */
function isMonospaceTabularText(text: string): boolean {
	return /[┌┐└┘├┤┬┴┼─│═║╔╗╚╝╠╣╦╩╬]/.test(text);
}

function inferNoticeLevel(plain: string, rawAnsi: string): "info" | "warning" | "error" {
	const trimmed = plain.trim();
	if (/^(error:|✗|failed|bash command failed)/i.test(trimmed)) return "error";
	if (/^(warning:|⚠|caution:)/i.test(trimmed)) return "warning";
	if (/\x1b\[(?:31|91|38;2;2[0-5]\d;[0-9]{1,2};[0-9]{1,2})m/.test(rawAnsi)) return "error";
	if (/\x1b\[(?:33|93)m/.test(rawAnsi)) return "warning";
	return "info";
}

function buildNoticeNode(id: string, rawJoined: string, collapsed: boolean | undefined): TspNode | undefined {
	const strippedLines = stripAnsi(rawJoined)
		.split("\n")
		.map((line) => line.trimEnd());
	while (strippedLines.length > 0 && strippedLines[0]!.trim().length === 0) strippedLines.shift();
	while (strippedLines.length > 0 && strippedLines[strippedLines.length - 1]!.trim().length === 0) strippedLines.pop();
	if (strippedLines.length === 0) return undefined;

	const joined = strippedLines.join("\n");
	if (isMonospaceTabularText(joined)) {
		return {
			id,
			k: "text",
			p: {
				text: joined,
				role: "mpi.notice.mono",
				chatPart: "notice",
				wrap: "none",
			},
		};
	}

	const level = inferNoticeLevel(joined, rawJoined);
	const iconName = level === "error" ? "x-circle" : level === "warning" ? "warn" : "info";
	const head = strippedLines[0]!.trimStart();
	const more = strippedLines.length - 1;
	if (more > 0) {
		return {
			id,
			k: "card",
			p: {
				role: `omp.notice.${level}`,
				chatPart: "notice",
				variant: "bare",
				icon: iconName,
				head,
				meta: `${more} more line${more === 1 ? "" : "s"}`,
				collapsible: true,
				collapsed: collapsed ?? level !== "error",
			},
			c: [{ id: `${id}.t`, k: "text", p: { text: strippedLines.slice(1).join("\n") } }],
		};
	}
	return {
		id,
		k: "row",
		p: {
			role: `omp.notice.${level}`,
			chatPart: "notice",
			gap: "sm",
		},
		c: [
			{ id: `${id}.ic`, k: "icon", p: { name: iconName } },
			{ id: `${id}.t`, k: "text", p: { text: head } },
		],
	};
}

/** Estimate approximate rendered terminal rows for a markdown/text block so Vim scroll stepping stays proportional. */
const DEFAULT_SCROLL_METRICS: TspScrollMetrics = { wrapCols: 96, colPx: 846, linePx: 21 };

function visualLineCols(line: string): number {
	let cols = 0;
	for (let i = 0; i < line.length; i++) {
		const code = line.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < line.length) {
			cols += 2;
			i += 1;
		} else if (code >= 0x2e80) {
			cols += 1.8;
		} else {
			cols += 1;
		}
	}
	return cols;
}

function estimateTextRows(text: string, wrapCols = 96): number {
	if (!text) return 1;
	const width = Math.max(24, wrapCols);
	let rows = 0;
	for (const line of text.split(/\r?\n/)) {
		rows += Math.max(1, Math.ceil(visualLineCols(line) / width));
	}
	return Math.max(1, rows);
}

function parseCssPx(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const m = /^\s*([\d.]+)\s*(?:px)?\s*$/i.exec(raw);
	if (!m) return undefined;
	const val = Number.parseFloat(m[1]!);
	return Number.isFinite(val) && val > 0 ? val : undefined;
}

function parseImageBufferDimensions(buf: Buffer, mimeHint?: string): ImagePixelSize | undefined {
	if (buf.length < 10) return undefined;
	// PNG: 8-byte signature + IHDR chunk (width at 16, height at 20, big-endian).
	if (
		buf.length >= 24 &&
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47 &&
		buf[4] === 0x0d &&
		buf[5] === 0x0a &&
		buf[6] === 0x1a &&
		buf[7] === 0x0a
	) {
		const widthPx = buf.readUInt32BE(16);
		const heightPx = buf.readUInt32BE(20);
		return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : undefined;
	}
	// GIF87a / GIF89a: width at 6, height at 8 (little-endian).
	if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
		const widthPx = buf.readUInt16LE(6);
		const heightPx = buf.readUInt16LE(8);
		return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : undefined;
	}
	// WebP: RIFF....WEBP + VP8 / VP8L / VP8X chunk.
	if (
		buf.length >= 30 &&
		buf[0] === 0x52 &&
		buf[1] === 0x49 &&
		buf[2] === 0x46 &&
		buf[3] === 0x46 &&
		buf[8] === 0x57 &&
		buf[9] === 0x45 &&
		buf[10] === 0x42 &&
		buf[11] === 0x50
	) {
		const chunk = buf.subarray(12, 16).toString("ascii");
		if (chunk === "VP8 ") {
			const widthPx = buf.readUInt16LE(26) & 0x3fff;
			const heightPx = buf.readUInt16LE(28) & 0x3fff;
			return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : undefined;
		}
		if (chunk === "VP8L") {
			const bits = buf.readUInt32LE(21);
			const widthPx = (bits & 0x3fff) + 1;
			const heightPx = ((bits >> 14) & 0x3fff) + 1;
			return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : undefined;
		}
		if (chunk === "VP8X") {
			const widthPx = (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16)) + 1;
			const heightPx = (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16)) + 1;
			return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : undefined;
		}
	}
	// JPEG: scan SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15 segments.
	if (buf[0] === 0xff && buf[1] === 0xd8) {
		let offset = 2;
		while (offset + 9 <= buf.length) {
			if (buf[offset] !== 0xff) {
				offset += 1;
				continue;
			}
			while (offset < buf.length && buf[offset] === 0xff) offset += 1;
			if (offset >= buf.length) break;
			const marker = buf[offset]!;
			offset += 1;
			if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
				continue;
			}
			if (offset + 2 > buf.length) break;
			const segLen = buf.readUInt16BE(offset);
			if (segLen < 2 || offset + segLen > buf.length) break;
			const isSof =
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf);
			if (isSof && segLen >= 7) {
				const heightPx = buf.readUInt16BE(offset + 3);
				const widthPx = buf.readUInt16BE(offset + 5);
				return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : undefined;
			}
			offset += segLen;
		}
		return undefined;
	}
	// BMP: `BM` magic + DIB header (width at 18, height at 22, signed 32-bit LE).
	if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
		const widthPx = buf.readInt32LE(18);
		const heightPx = Math.abs(buf.readInt32LE(22));
		return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : undefined;
	}
	// SVG: read viewBox / width / height from the opening `<svg ...>` tag.
	if (mimeHint === "image/svg+xml" || buf.subarray(0, 256).toString("utf8").includes("<svg")) {
		const head = buf.subarray(0, 4096).toString("utf8");
		return parseSvgPixelSize(head);
	}
	return undefined;
}

function parseSvgPixelSize(head: string): ImagePixelSize | undefined {
	let w: number | undefined;
	let h: number | undefined;
	const vbMatch = /viewBox\s*=\s*["']?\s*[-+\d.eE]+[\s,]+[-+\d.eE]+[\s,]+([\d.eE]+)[\s,]+([\d.eE]+)/i.exec(head);
	if (vbMatch) {
		const vw = Number.parseFloat(vbMatch[1]!);
		const vh = Number.parseFloat(vbMatch[2]!);
		if (Number.isFinite(vw) && vw > 0 && Number.isFinite(vh) && vh > 0) {
			w = vw;
			h = vh;
		}
	}
	const svgTag = /<svg\b[^>]*>/i.exec(head)?.[0] ?? head;
	const attrW = parseCssPx(/\bwidth\s*=\s*["']?([^"'\s>]+)/i.exec(svgTag)?.[1]);
	const attrH = parseCssPx(/\bheight\s*=\s*["']?([^"'\s>]+)/i.exec(svgTag)?.[1]);
	if (attrW && attrH) {
		w = attrW;
		h = attrH;
	} else if (attrH && !h) {
		h = attrH;
		if (!w) w = attrH;
	} else if (attrW && !w && h) {
		w = attrW;
	}
	return w !== undefined && h !== undefined ? { widthPx: w, heightPx: h } : undefined;
}

const localImageSizeCache = new Map<string, { readonly mtimeMs: number; readonly size: ImagePixelSize | null }>();

function readLocalImageDimensions(filePath: string): ImagePixelSize | undefined {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(filePath);
		if (!stat.isFile()) return undefined;
	} catch {
		return undefined;
	}
	const cached = localImageSizeCache.get(filePath);
	if (cached && cached.mtimeMs === stat.mtimeMs) {
		return cached.size ?? undefined;
	}
	let size: ImagePixelSize | undefined;
	let fd: number | undefined;
	try {
		fd = fs.openSync(filePath, "r");
		const ext = path.extname(filePath).toLowerCase();
		const isJpeg = ext === ".jpg" || ext === ".jpeg";
		const isSvg = ext === ".svg";
		const maxRead = isJpeg ? 65536 : isSvg ? 8192 : 128;
		const buf = Buffer.alloc(Math.min(stat.size, maxRead));
		const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
		size = parseImageBufferDimensions(buf.subarray(0, bytesRead), isSvg ? "image/svg+xml" : undefined);
	} catch {
		size = undefined;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close errors on read-only header probes.
			}
		}
	}
	if (localImageSizeCache.size >= MAX_LOCAL_IMAGE_SIZE_CACHE) {
		const oldest = localImageSizeCache.keys().next().value;
		if (oldest !== undefined) localImageSizeCache.delete(oldest);
	}
	localImageSizeCache.set(filePath, { mtimeMs: stat.mtimeMs, size: size ?? null });
	return size;
}

type ResolvedMarkdownImageSource =
	| { readonly kind: "hidden" }
	| { readonly kind: "missing" }
	| { readonly kind: "sized"; readonly size: ImagePixelSize }
	| { readonly kind: "unknown" };

function parseMarkdownImageDestination(raw: string): string {
	let s = raw.trim();
	if (s.startsWith("<")) {
		const closeAngle = s.indexOf(">");
		if (closeAngle > 1) s = s.slice(1, closeAngle).trim();
	} else {
		// Strip optional title suffix (`src "title"` or `src 'title'`).
		const spaceIdx = s.search(/\s/);
		if (spaceIdx > 0) s = s.slice(0, spaceIdx);
	}
	return s;
}

const KNOWN_IMAGE_EXTENSIONS = new Set([
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".svg",
	".bmp",
	".ico",
	".avif",
	".tif",
	".tiff",
]);

function resolveExistingLocalPath(rawPath: string): string | undefined {
	try {
		if (fs.existsSync(rawPath)) return rawPath;
	} catch {
		return undefined;
	}
	if (rawPath.includes("%")) {
		try {
			const decoded = decodeURIComponent(rawPath);
			if (decoded !== rawPath && fs.existsSync(decoded)) return decoded;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function resolveMarkdownImageSource(rawSrc: string, metrics: TspScrollMetrics): ResolvedMarkdownImageSource {
	const trimmed = rawSrc.trim();
	if (!trimmed) return { kind: "missing" };
	const hashIdx = trimmed.indexOf("#");
	const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx).toLowerCase() : "";
	if (fragment === "#gh-dark-mode-only" && metrics.dark === false) return { kind: "hidden" };
	if (fragment === "#gh-light-mode-only" && metrics.dark === true) return { kind: "hidden" };
	const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;

	// Inline `data:image/...;base64,...` URI.
	if (/^data:/i.test(withoutHash)) {
		const m = /^data:([^;,]+)?(?:;[^,]*)?(;base64)?,(.*)$/i.exec(withoutHash);
		if (!m) return { kind: "missing" };
		const mime = (m[1] ?? "").toLowerCase();
		const isBase64 = Boolean(m[2]);
		const payload = m[3] ?? "";
		if (!isBase64) {
			if (mime === "image/svg+xml") {
				try {
					const decoded = decodeURIComponent(payload.slice(0, 8192));
					const size = parseSvgPixelSize(decoded);
					return size ? { kind: "sized", size } : { kind: "unknown" };
				} catch {
					return { kind: "unknown" };
				}
			}
			return { kind: "unknown" };
		}
		// Decode only enough base64 prefix to inspect image headers (64 KiB for JPEG EXIF, 4 KiB otherwise).
		const b64Limit = mime === "image/jpeg" || mime === "image/jpg" ? 87_384 : mime === "image/svg+xml" ? 10_924 : 512;
		const sliced = payload.slice(0, b64Limit - (b64Limit % 4));
		try {
			const buf = Buffer.from(sliced, "base64");
			const size = parseImageBufferDimensions(buf, mime);
			return size ? { kind: "sized", size } : { kind: "unknown" };
		} catch {
			return { kind: "missing" };
		}
	}

	if (/^https?:\/\//i.test(withoutHash)) {
		return { kind: "unknown" };
	}

	const queryIdx = withoutHash.indexOf("?");
	const cleanPath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
	let candidatePath: string | undefined;
	if (/^file:\/\//i.test(cleanPath)) {
		try {
			candidatePath = fileURLToPath(cleanPath);
		} catch {
			return { kind: "missing" };
		}
	} else if (cleanPath.startsWith("~/")) {
		candidatePath = path.join(os.homedir(), cleanPath.slice(2));
	} else if (path.isAbsolute(cleanPath)) {
		candidatePath = cleanPath;
	} else if (metrics.cwd) {
		candidatePath = path.resolve(metrics.cwd, cleanPath);
	} else {
		return { kind: "unknown" };
	}

	let localPath = resolveExistingLocalPath(candidatePath);
	if (!localPath && !path.isAbsolute(cleanPath) && !cleanPath.startsWith("~/") && !/^file:\/\//i.test(cleanPath)) {
		const fallbackPath = path.resolve(process.cwd(), cleanPath);
		if (fallbackPath !== candidatePath) {
			localPath = resolveExistingLocalPath(fallbackPath);
		}
	}
	if (!localPath) return { kind: "missing" };

	const size = readLocalImageDimensions(localPath);
	if (size) return { kind: "sized", size };
	const ext = path.extname(localPath).toLowerCase();
	// Non-image files fail Tern decode and stay as a 1-row `.md-img` chip.
	return ext === "" || KNOWN_IMAGE_EXTENSIONS.has(ext) ? { kind: "unknown" } : { kind: "missing" };
}

function parseHtmlImageLengthPx(
	raw: string | undefined,
	metrics: TspScrollMetrics,
	axis: "w" | "h",
): number | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	const px = parseCssPx(trimmed);
	if (px !== undefined) return px;
	const pctMatch = /^([\d.]+)%$/.exec(trimmed);
	if (pctMatch) {
		const pct = Number.parseFloat(pctMatch[1]!);
		if (Number.isFinite(pct) && pct > 0) {
			return axis === "w" ? (metrics.colPx * pct) / 100 : (720 * pct) / 100;
		}
	}
	const unitMatch = /^([\d.]+)(em|ch|vw|vh)$/i.exec(trimmed);
	if (unitMatch) {
		const val = Number.parseFloat(unitMatch[1]!);
		const unit = unitMatch[2]!.toLowerCase();
		if (Number.isFinite(val) && val > 0) {
			if (unit === "em") return val * 14;
			if (unit === "ch") return val * 8;
			if (unit === "vw") return (metrics.colPx * val) / 100;
			if (unit === "vh") return (720 * val) / 100;
		}
	}
	return undefined;
}

function computeRenderedImagePx(
	natural: ImagePixelSize | undefined,
	maxW: number,
	maxH?: number,
	attrW?: number,
	attrH?: number,
): { readonly w: number; readonly h: number } | undefined {
	if (attrW !== undefined && attrH !== undefined) {
		let w = attrW;
		let h = attrH;
		if (natural) {
			const scale = Math.min(attrW / natural.widthPx, attrH / natural.heightPx);
			w = natural.widthPx * scale;
			h = natural.heightPx * scale;
		}
		if (w > maxW && w > 0) {
			h *= maxW / w;
			w = maxW;
		}
		if (maxH !== undefined && h > maxH && h > 0) {
			w *= maxH / h;
			h = maxH;
		}
		return { w, h };
	}
	if (attrW !== undefined) {
		const clampedW = Math.min(attrW, maxW);
		const aspect = natural ? natural.heightPx / natural.widthPx : 0.72;
		let w = clampedW;
		let h = clampedW * aspect;
		if (maxH !== undefined && h > maxH && h > 0) {
			w *= maxH / h;
			h = maxH;
		}
		return { w, h };
	}
	if (attrH !== undefined) {
		const aspect = natural ? natural.widthPx / natural.heightPx : 1.38;
		let h = attrH;
		let w = attrH * aspect;
		if (w > maxW && w > 0) {
			h *= maxW / w;
			w = maxW;
		}
		if (maxH !== undefined && h > maxH && h > 0) {
			w *= maxH / h;
			h = maxH;
		}
		return { w, h };
	}
	if (!natural) return undefined;
	let w = natural.widthPx;
	let h = natural.heightPx;
	if (w > maxW && w > 0) {
		h *= maxW / w;
		w = maxW;
	}
	if (maxH !== undefined && h > maxH && h > 0) {
		w *= maxH / h;
		h = maxH;
	}
	return { w, h };
}

interface MarkdownImageToken {
	readonly start: number;
	readonly end: number;
	readonly src: string;
	readonly attrW?: number;
	readonly attrH?: number;
}

function collectMarkdownLinkDefs(lines: readonly string[]): ReadonlyMap<string, string> {
	const defs = new Map<string, string>();
	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	for (const line of lines) {
		if (!inFence) {
			const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
			if (open && (open[1]![0] !== "`" || !open[2]!.includes("`"))) {
				inFence = true;
				fenceChar = open[1]![0]!;
				fenceLen = open[1]!.length;
				continue;
			}
			const m = /^ {0,3}\[([^\]]+)\]:[ \t]*(\S+)/.exec(line);
			if (m) {
				const key = m[1]!.trim().replace(/\s+/g, " ").toLowerCase();
				const dest = parseMarkdownImageDestination(m[2]!);
				if (key && dest && !defs.has(key)) defs.set(key, dest);
			}
		} else {
			const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
			if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
				inFence = false;
			}
		}
	}
	return defs;
}

/** Find inline Markdown `![alt](src)`, reference `![alt][ref]`, and HTML `<img ...>` tokens outside inline code spans. */
function findMarkdownImagesInLine(
	line: string,
	linkDefs: ReadonlyMap<string, string>,
	metrics: TspScrollMetrics,
): MarkdownImageToken[] {
	const tokens: MarkdownImageToken[] = [];
	const len = line.length;
	let i = 0;
	while (i < len) {
		// Skip inline code spans (`` `...` ``).
		if (line[i] === "`") {
			let ticks = 1;
			while (i + ticks < len && line[i + ticks] === "`") ticks += 1;
			const closeIdx = line.indexOf("`".repeat(ticks), i + ticks);
			if (closeIdx !== -1) {
				i = closeIdx + ticks;
				continue;
			}
			i += ticks;
			continue;
		}
		// Markdown image: `![alt](dest)` or `![alt][ref]` / `![alt][]`.
		if (line[i] === "!" && line[i + 1] === "[") {
			let j = i + 2;
			let bracketDepth = 1;
			while (j < len && bracketDepth > 0) {
				if (line[j] === "\\" && j + 1 < len) {
					j += 2;
					continue;
				}
				if (line[j] === "[") bracketDepth += 1;
				else if (line[j] === "]") bracketDepth -= 1;
				j += 1;
			}
			if (bracketDepth === 0) {
				const alt = line.slice(i + 2, j - 1);
				if (line[j] === "(") {
					let k = j + 1;
					let parenDepth = 1;
					while (k < len && parenDepth > 0) {
						if (line[k] === "\\" && k + 1 < len) {
							k += 2;
							continue;
						}
						if (line[k] === "(") parenDepth += 1;
						else if (line[k] === ")") parenDepth -= 1;
						k += 1;
					}
					if (parenDepth === 0) {
						const src = parseMarkdownImageDestination(line.slice(j + 1, k - 1));
						if (src) tokens.push({ start: i, end: k, src });
						i = k;
						continue;
					}
				} else if (line[j] === "[") {
					const closeRef = line.indexOf("]", j + 1);
					if (closeRef !== -1) {
						const rawRef = line.slice(j + 1, closeRef).trim() || alt.trim();
						const refKey = rawRef.replace(/\s+/g, " ").toLowerCase();
						const src = linkDefs.get(refKey);
						if (src) tokens.push({ start: i, end: closeRef + 1, src });
						i = closeRef + 1;
						continue;
					}
				}
			}
		}
		// Skip HTML comments (`<!-- ... -->`).
		if (line.startsWith("<!--", i)) {
			const closeComment = line.indexOf("-->", i + 4);
			i = closeComment !== -1 ? closeComment + 3 : len;
			continue;
		}
		// HTML `<img ...>` tag.
		if (line[i] === "<" && /^<img\b/i.test(line.slice(i, i + 6))) {
			const endTag = line.indexOf(">", i + 4);
			if (endTag !== -1) {
				const tag = line.slice(i, endTag + 1);
				const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
				const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "").replace(/&amp;/gi, "&").trim();
				if (src) {
					const wMatch = /\bwidth\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
					const hMatch = /\bheight\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
					const attrW = parseHtmlImageLengthPx(wMatch?.[1] ?? wMatch?.[2] ?? wMatch?.[3], metrics, "w");
					const attrH = parseHtmlImageLengthPx(hMatch?.[1] ?? hMatch?.[2] ?? hMatch?.[3], metrics, "h");
					tokens.push({ start: i, end: endTag + 1, src, attrW, attrH });
				}
				i = endTag + 1;
				continue;
			}
		}
		i += 1;
	}
	return tokens;
}

/**
 * Estimate visual rows of a Markdown line that contains one or more rendered images
 * (`![alt](src)`, `![alt][ref]`, `<img ...>`, including inside lists, quotes, links, or tables).
 */
function estimateMarkdownLineWithImages(
	line: string,
	tokens: readonly MarkdownImageToken[],
	metrics: TspScrollMetrics,
	maxW: number,
): number {
	const resolvedBoxes: Array<{ readonly w: number; readonly h: number }> = [];
	for (const tok of tokens) {
		const res = resolveMarkdownImageSource(tok.src, metrics);
		if (res.kind === "hidden") continue;
		if (res.kind === "missing") {
			resolvedBoxes.push({ w: Math.min(120, maxW), h: metrics.linePx });
			continue;
		}
		const natural = res.kind === "sized" ? res.size : undefined;
		const box = computeRenderedImagePx(natural, maxW, undefined, tok.attrW, tok.attrH);
		if (box) {
			// Guard against pathological extreme tall dimensions while allowing real screenshots (~1600px+).
			resolvedBoxes.push({ w: box.w, h: Math.min(box.h, 2400) });
		} else {
			// Unknown remote image with no explicit size: assume ~480px wide (~320px tall, clamped to colPx).
			const fallbackW = Math.min(480, maxW);
			resolvedBoxes.push({ w: fallbackW, h: Math.round(fallbackW * 0.68) });
		}
	}

	// Flow image boxes left-to-right on inline lines (Tern draws `.md-img.framed` as `inline-block`).
	let imageRows = 0;
	let curRowW = 0;
	let curRowH = 0;
	const gapPx = 6;
	for (const box of resolvedBoxes) {
		if (curRowW > 0 && curRowW + gapPx + box.w > maxW) {
			imageRows += Math.max(1, curRowH / metrics.linePx);
			curRowW = box.w;
			curRowH = box.h;
		} else {
			curRowW = curRowW === 0 ? box.w : curRowW + gapPx + box.w;
			curRowH = Math.max(curRowH, box.h);
		}
	}
	if (curRowH > 0) {
		imageRows += Math.max(1, curRowH / metrics.linePx);
	}

	// Count residual non-image prose on the same line (ignoring wrapper `<p>` / `<a>` / list markers / `[![...](...)](url)`).
	let residual = "";
	let cursor = 0;
	for (const tok of tokens) {
		residual += line.slice(cursor, tok.start);
		cursor = tok.end;
	}
	residual += line.slice(cursor);
	residual = residual
		.replace(/<\/?(?:p|a|div|picture|source|figure|figcaption|span|br)\b[^>]*>/gi, "")
		.replace(/\[([^\]]*)\]\([^)]+\)/g, "$1")
		.replace(/^\s*(?:[-*+]|\d+[.)]|>+)\s*/, "")
		.replace(/^[[\]()| \t]+|[[\]()| \t]+$/g, "")
		.trim();
	const textRows = residual.length > 0 ? Math.max(1, Math.ceil(visualLineCols(residual) / metrics.wrapCols)) : 0;
	if (resolvedBoxes.length === 0) {
		return textRows;
	}
	// When prose sits beside a full-width image, Tern wraps the image onto its own line(s).
	const wideImage = resolvedBoxes.some((b) => b.w > maxW * 0.6);
	return wideImage ? imageRows + textRows : Math.max(imageRows, textRows);
}

function estimateSvgFenceRows(bodyLines: readonly string[], metrics: TspScrollMetrics): number {
	const head = bodyLines.slice(0, 12).join(" ");
	const size = parseSvgPixelSize(head);
	if (size) {
		const drawH = size.widthPx > metrics.colPx ? size.heightPx * (metrics.colPx / size.widthPx) : size.heightPx;
		return Math.max(4, Math.ceil((Math.min(drawH, 1200) + 50) / metrics.linePx));
	}
	return Math.max(6, Math.ceil(280 / metrics.linePx));
}

function normalizeMermaidNodeId(raw: string): string | undefined {
	let s = raw.trim();
	// Strip edge labels (`|label|`), trailing punctuation, and node shape brackets (`[Label]`, `(Label)`, `{Label}`).
	s = s.replace(/^\|[^|]*\|\s*/, "").replace(/[;,\s]+$/, "");
	const idMatch = /^([A-Za-z0-9_.-]+)/.exec(s);
	return idMatch?.[1];
}

function estimateMermaidFlowchartDepth(lines: readonly string[]): number {
	const adj = new Map<string, Set<string>>();
	const nodes = new Set<string>();
	const edgeRe = /-->|==>|-\.->|-\.-|---|--[^>]*-->|--[^>]*---/;
	for (const raw of lines) {
		const trimmed = raw.trim();
		if (!trimmed || /^(?:subgraph|end|style|classDef|class|linkStyle|click|direction)\b/i.test(trimmed)) continue;
		const parts = trimmed.split(edgeRe);
		if (parts.length >= 2) {
			for (let i = 0; i < parts.length - 1; i++) {
				const from = normalizeMermaidNodeId(parts[i]!);
				const to = normalizeMermaidNodeId(parts[i + 1]!);
				if (!from || !to) continue;
				nodes.add(from);
				nodes.add(to);
				let next = adj.get(from);
				if (!next) {
					next = new Set();
					adj.set(from, next);
				}
				next.add(to);
			}
		} else {
			const lone = normalizeMermaidNodeId(trimmed);
			if (lone) nodes.add(lone);
		}
	}
	if (nodes.size === 0) return 3;
	const memo = new Map<string, number>();
	const visiting = new Set<string>();
	const depthOf = (id: string): number => {
		const cached = memo.get(id);
		if (cached !== undefined) return cached;
		if (visiting.has(id)) return 1;
		visiting.add(id);
		let best = 1;
		const neighbors = adj.get(id);
		if (neighbors) {
			for (const nxt of neighbors) {
				best = Math.max(best, 1 + depthOf(nxt));
			}
		}
		visiting.delete(id);
		memo.set(id, best);
		return best;
	};
	let maxDepth = 1;
	for (const id of nodes) {
		maxDepth = Math.max(maxDepth, depthOf(id));
	}
	return Math.max(2, Math.min(maxDepth, 24));
}

function estimateMermaidFenceRows(bodyLines: readonly string[], metrics: TspScrollMetrics): number {
	const active = bodyLines.map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith("%%"));
	if (active.length === 0) return 4;
	const header = active[0]!;
	const rest = active.slice(1);
	let px: number;
	if (/^(?:flowchart|graph)\s+(?:LR|RL)\b/i.test(header)) {
		const edgeCount = rest.filter((l) => /-->|==>|-\.->|---/.test(l)).length;
		px = Math.max(85, Math.min(340, 72 + Math.sqrt(Math.max(1, edgeCount)) * 40));
	} else if (/^(?:flowchart|graph)\b/i.test(header)) {
		const levels = estimateMermaidFlowchartDepth(rest);
		px = 55 + levels * 78;
	} else if (/^sequenceDiagram\b/i.test(header)) {
		const msgCount = rest.filter((l) => /--?>>|--?x|--?\)|->/.test(l)).length;
		px = 120 + Math.max(1, msgCount) * 44;
	} else if (/^stateDiagram\b/i.test(header)) {
		const transCount = rest.filter((l) => l.includes("-->")).length;
		px = 80 + Math.max(2, transCount) * 62;
	} else if (/^(?:classDiagram|erDiagram)\b/i.test(header)) {
		const relCount = rest.filter((l) => /--|\.\.|\|\||\{|\}/.test(l)).length;
		px = 90 + Math.max(2, Math.min(relCount, 14)) * 64;
	} else {
		px = Math.max(180, Math.min(520, 120 + rest.length * 24));
	}
	return Math.max(4, Math.ceil(px / metrics.linePx));
}

function isMathOnlyLatex(bodyLines: readonly string[]): boolean {
	const joined = bodyLines.join("\n");
	if (/\\(?:documentclass|section|subsection|chapter|begin\{document\}|begin\{tikzpicture\})\b/.test(joined)) {
		return false;
	}
	return joined.trim().length > 0;
}

function estimateMathRows(bodyLines: readonly string[], metrics: TspScrollMetrics): number {
	const joined = bodyLines.join("\n");
	const eqRows = Math.max(1, (joined.match(/\\\\/g)?.length ?? 0) + 1);
	return Math.max(3, Math.ceil((eqRows * 30 + 40) / metrics.linePx));
}

function estimateDiffFenceRows(bodyLines: readonly string[], metrics: TspScrollMetrics): number {
	const codeWrapCols = Math.max(24, metrics.wrapCols - 4);
	let hasAdd = false;
	let hasDel = false;
	let maxLen = 0;
	for (const line of bodyLines) {
		if (line.startsWith("+") && !line.startsWith("+++")) hasAdd = true;
		else if (line.startsWith("-") && !line.startsWith("---")) hasDel = true;
		const len = visualLineCols(line);
		if (len > maxLen) maxLen = len;
	}
	// Tern draws diff fences side by side when both halves fit without wrapping.
	if (hasAdd && hasDel && maxLen * 2 + 8 <= codeWrapCols) {
		let rows = 0;
		let delRun = 0;
		let addRun = 0;
		const flushRun = () => {
			if (delRun > 0 || addRun > 0) {
				rows += Math.max(delRun, addRun);
				delRun = 0;
				addRun = 0;
			}
		};
		for (const line of bodyLines) {
			if (line.startsWith("-") && !line.startsWith("---")) {
				if (addRun > 0) flushRun();
				delRun += 1;
			} else if (line.startsWith("+") && !line.startsWith("+++")) {
				addRun += 1;
			} else {
				flushRun();
				rows += 1;
			}
		}
		flushRun();
		return Math.max(3, Math.ceil(rows * 1.07) + 2);
	}
	let wrapped = 0;
	for (const line of bodyLines) {
		wrapped += Math.max(1, Math.ceil(visualLineCols(line) / codeWrapCols));
	}
	return Math.max(3, Math.ceil(wrapped * 1.07) + 2);
}

function estimateCodeFenceRows(lang: string, bodyLines: readonly string[], metrics: TspScrollMetrics): number {
	if (lang === "svg" || (lang === "" && bodyLines.some((l) => /^\s*<svg\b/i.test(l)))) {
		return estimateSvgFenceRows(bodyLines, metrics);
	}
	if (lang === "mermaid") {
		return estimateMermaidFenceRows(bodyLines, metrics);
	}
	if (
		lang === "tikz" ||
		((lang === "latex" || lang === "tex") && bodyLines.some((l) => l.includes("\\begin{tikzpicture}")))
	) {
		const drawCount = bodyLines.filter((l) => /\\(?:draw|node|path|fill|shade|foreach|coordinate)\b/.test(l)).length;
		return Math.max(7, Math.min(20, Math.ceil((110 + drawCount * 16) / metrics.linePx)));
	}
	if (lang === "math" || ((lang === "latex" || lang === "tex") && isMathOnlyLatex(bodyLines))) {
		return estimateMathRows(bodyLines, metrics);
	}
	if (lang === "3d" || lang === "stl" || lang === "obj") {
		return Math.max(7, Math.ceil(180 / metrics.linePx));
	}
	if (lang === "diff" || lang === "patch") {
		return estimateDiffFenceRows(bodyLines, metrics);
	}
	const codeWrapCols = Math.max(24, metrics.wrapCols - 4);
	let wrapped = 0;
	for (const line of bodyLines) {
		wrapped += Math.max(1, Math.ceil(visualLineCols(line) / codeWrapCols));
	}
	// Tern `.code` draws ~22.5px/line plus ~30px vertical chrome/padding.
	return Math.max(3, Math.ceil((wrapped * metrics.linePx * 1.07 + 30) / metrics.linePx));
}

function findDirectiveEnd(lines: readonly string[], startIdx: number, openColons: number): number {
	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	let depth = 1;
	for (let i = startIdx + 1; i < lines.length; i++) {
		const line = lines[i]!;
		if (!inFence) {
			const fenceOpen = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
			if (fenceOpen && (fenceOpen[1]![0] !== "`" || !fenceOpen[2]!.includes("`"))) {
				inFence = true;
				fenceChar = fenceOpen[1]![0]!;
				fenceLen = fenceOpen[1]!.length;
				continue;
			}
			const dirOpen = /^ {0,3}(:{3,})\s*[A-Za-z]/.exec(line);
			if (dirOpen) {
				depth += 1;
				continue;
			}
			const dirClose = /^ {0,3}(:{3,})[ \t]*$/.exec(line);
			if (dirClose) {
				if (depth === 1 && dirClose[1]!.length >= openColons) return i;
				depth = Math.max(0, depth - 1);
				if (depth === 0) return i;
			}
		} else {
			const fenceClose = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
			if (fenceClose && fenceClose[1]![0] === fenceChar && fenceClose[1]!.length >= fenceLen) {
				inFence = false;
			}
		}
	}
	return lines.length - 1;
}

/**
 * Estimate Tern's rendered height (in visual transcript rows) for a Markdown block,
 * accounting for natively rendered fences (`mermaid`, `svg`, `tikz`, `math`, `3d`, `diff`, `code`),
 * collapsed folds (`:::details`, `<details>`), `:::tabs`, side-by-side `:::columns`, tables, and images.
 */
export function estimateMarkdownRows(text: string, metrics: TspScrollMetrics = DEFAULT_SCROLL_METRICS): number {
	if (!text) return 1;
	const lines = text.split(/\r?\n/);
	const linkDefs = collectMarkdownLinkDefs(lines);
	let rows = 0;
	let prevBlank = false;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const trimmed = line.trim();

		// 1. Fenced code / diagram / math / diff blocks.
		const fenceOpen = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fenceOpen && (fenceOpen[1]![0] !== "`" || !fenceOpen[2]!.includes("`"))) {
			prevBlank = false;
			const fenceChar = fenceOpen[1]![0]!;
			const fenceLen = fenceOpen[1]!.length;
			const lang = fenceOpen[2]!.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
			const body: string[] = [];
			let j = i + 1;
			while (j < lines.length) {
				const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[j]!);
				if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) break;
				body.push(lines[j]!);
				j += 1;
			}
			rows += estimateCodeFenceRows(lang, body, metrics);
			i = j;
			continue;
		}

		// 2. Tern Markdown directives (`:::details`, `:::fold`, `:::tabs`, `:::columns`).
		const dirMatch = /^ {0,3}(:{3,})\s*([A-Za-z]+)\b/.exec(line);
		if (dirMatch) {
			const openColons = dirMatch[1]!.length;
			const name = dirMatch[2]!.toLowerCase();
			if (name === "details" || name === "fold") {
				prevBlank = false;
				i = findDirectiveEnd(lines, i, openColons);
				rows += 1.5;
				continue;
			}
			if (name === "tabs" || name === "columns") {
				prevBlank = false;
				const endIdx = findDirectiveEnd(lines, i, openColons);
				const childKind = name === "tabs" ? "tab" : "column";
				const panels: string[][] = [];
				let currentPanel: string[] | undefined;
				let innerDepth = 0;
				for (let j = i + 1; j < endIdx; j++) {
					const innerLine = lines[j]!;
					const innerOpen = /^ {0,3}(:{3,})\s*([A-Za-z]+)\b/.exec(innerLine);
					if (innerOpen) {
						if (innerDepth === 0 && innerOpen[2]!.toLowerCase() === childKind) {
							currentPanel = [];
							panels.push(currentPanel);
							innerDepth = 1;
							continue;
						}
						innerDepth += 1;
					} else if (/^ {0,3}:{3,}[ \t]*$/.test(innerLine)) {
						if (innerDepth > 0) {
							innerDepth -= 1;
							if (innerDepth === 0) {
								currentPanel = undefined;
								continue;
							}
						}
					}
					if (currentPanel) currentPanel.push(innerLine);
				}
				if (name === "tabs") {
					const firstPanelRows = panels[0] ? estimateMarkdownRows(panels[0].join("\n"), metrics) : 2;
					rows += firstPanelRows + 2;
				} else if (panels.length > 0) {
					const sideBySide = metrics.colPx >= 480;
					const colMetrics = sideBySide
						? {
								...metrics,
								colPx: Math.max(180, Math.floor(metrics.colPx / panels.length)),
								wrapCols: Math.max(20, Math.floor(metrics.wrapCols / panels.length)),
							}
						: metrics;
					const heights = panels.map((panel) => estimateMarkdownRows(panel.join("\n"), colMetrics));
					rows += (sideBySide ? Math.max(...heights) : heights.reduce((a, b) => a + b, 0)) + 1;
				}
				i = endIdx;
				continue;
			}
		}

		// 3. Collapsed HTML `<details>` (without `open` attribute).
		if (/^ {0,3}<details(?:\s+[^>]*)?>/i.test(line) && !/\bopen\b/i.test(line)) {
			prevBlank = false;
			let j = i;
			while (j < lines.length && !/<\/details>/i.test(lines[j]!)) j += 1;
			if (j < lines.length) {
				rows += 1.5;
				i = j;
				continue;
			}
		}

		// 4. Display math `$$...$$`.
		if (/^ {0,3}\$\$/.test(line)) {
			prevBlank = false;
			if (trimmed.length > 2 && trimmed.endsWith("$$")) {
				rows += 3;
				continue;
			}
			const mathBody: string[] = [];
			let j = i + 1;
			while (j < lines.length && !/^ {0,3}\$\$[ \t]*$/.test(lines[j]!)) {
				mathBody.push(lines[j]!);
				j += 1;
			}
			rows += estimateMathRows(mathBody, metrics);
			i = j;
			continue;
		}

		// 5. GFM table separator & rows.
		if (/^ {0,3}\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)) {
			prevBlank = false;
			continue;
		}
		if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 2) {
			prevBlank = false;
			const tableImgTokens = findMarkdownImagesInLine(line, linkDefs, metrics);
			const textRowH = Math.max(1.25, Math.ceil(visualLineCols(trimmed) / metrics.wrapCols) * 1.25);
			if (tableImgTokens.length > 0) {
				const cellCount = Math.max(1, trimmed.split("|").length - 2);
				const imgMaxW = Math.max(
					140,
					Math.min(metrics.colPx - 52, Math.floor(metrics.colPx / Math.min(cellCount, 2)) + 160),
				);
				const imgRowH = estimateMarkdownLineWithImages(line, tableImgTokens, metrics, imgMaxW);
				rows += Math.max(textRowH, imgRowH + 0.5);
			} else {
				rows += textRowH;
			}
			continue;
		}

		// 6. Link reference definitions (`[ref]: url`) do not render visibly.
		if (/^ {0,3}\[[^\]]+\]:[ \t]*\S+/.test(line)) {
			continue;
		}

		// 7. Inline/block images (`![alt](src)`, `![alt][ref]`, `<img ...>`, including inside lists/links/prose).
		const imgTokens = findMarkdownImagesInLine(line, linkDefs, metrics);
		if (imgTokens.length > 0) {
			prevBlank = false;
			const isIndentedOrList = /^ {0,3}(?:[-*+]|\d+[.)]|>+)\s+/.test(line);
			const lineMaxW = Math.max(160, metrics.colPx - (isIndentedOrList ? 16 : 0));
			rows += estimateMarkdownLineWithImages(line, imgTokens, metrics, lineMaxW);
			continue;
		}

		// 8. Blank lines collapse into paragraph spacing (~0.5 row in `.sf-md`).
		if (trimmed.length === 0) {
			if (!prevBlank && rows > 0) {
				rows += 0.5;
				prevBlank = true;
			}
			continue;
		}

		prevBlank = false;
		rows += Math.max(1, Math.ceil(visualLineCols(line) / metrics.wrapCols));
	}

	return Math.max(1, Math.round(rows));
}

const linkParser = new Marked();

// Tern renders Markdown without pi-tui's MarkdownTheme. Keep the original links and add
// the destinations only in the projection, leaving the stored conversation unchanged.
function appendLinkTargets(source: string): string {
	if (!source.includes("]")) return source;
	let result = "";
	let cursor = 0;
	let copied = 0;
	linkParser.walkTokens(linkParser.lexer(source), (token) => {
		// A later link can have exactly the same spelling as code or an image before it.
		if (
			token.type !== "link" &&
			token.type !== "code" &&
			token.type !== "codespan" &&
			token.type !== "html" &&
			token.type !== "image" &&
			token.type !== "escape"
		)
			return;
		const start = source.indexOf(token.raw, cursor);
		if (start < 0) return;
		cursor = start + token.raw.length;
		if (token.type !== "link" || token.text === token.href || `mailto:${token.text}` === token.href) return;
		const href: string = token.href;
		let fence = "`";
		for (const run of href.match(/`+/g) ?? []) {
			if (run.length >= fence.length) fence = "`".repeat(run.length + 1);
		}
		const label = href.startsWith("`") || href.endsWith("`") ? ` ${href} ` : href;
		result += `${source.slice(copied, cursor)} (${fence}${label}${fence})`;
		copied = cursor;
	});
	return result + source.slice(copied);
}

/**
 * Split long settled markdown blocks into stable chunked `md` siblings at paragraph
 * boundaries (never inside fenced code blocks) so Vim `j`/`k`/`Ctrl+U`/`Ctrl+D`
 * can scroll smoothly through long replies instead of jumping an entire 100-line
 * reply in a single `reveal` op.
 */
function splitMarkdownForScroll(text: string): string[] {
	const lines = text.split(/\r?\n/);
	if (lines.length <= 16 && text.length <= 1200) return [text];
	// Keep markdown link-reference definitions intact in one `md` block so `![alt][ref]` and `[a][ref]` always resolve.
	if (collectMarkdownLinkDefs(lines).size > 0) return [text];

	const chunks: string[] = [];
	let current: string[] = [];
	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;

	const flush = () => {
		while (current.length > 0 && current[0]!.trim() === "") current.shift();
		while (current.length > 0 && current[current.length - 1]!.trim() === "") current.pop();
		if (current.length === 0) return;
		chunks.push(current.join("\n"));
		current = [];
	};

	for (const line of lines) {
		if (!inFence) {
			const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
			if (openMatch) {
				const marker = openMatch[1]!;
				const info = openMatch[2]!;
				if (marker[0] !== "`" || !info.includes("`")) {
					inFence = true;
					fenceChar = marker[0]!;
					fenceLen = marker.length;
				}
			}
		} else {
			const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
			if (closeMatch) {
				const marker = closeMatch[1]!;
				if (marker[0] === fenceChar && marker.length >= fenceLen) {
					inFence = false;
					fenceChar = "";
					fenceLen = 0;
				}
			}
		}
		current.push(line);
		if (!inFence && line.trim() === "" && current.length >= 6) {
			flush();
		}
	}
	flush();
	return chunks.length > 0 ? chunks : [text];
}

function parsePreviewLimit(preview: unknown): number | undefined {
	if (!preview || typeof preview !== "object") return undefined;
	const rec = preview as Record<string, unknown>;
	const raw = typeof rec.tail === "number" ? rec.tail : typeof rec.lines === "number" ? rec.lines : undefined;
	return raw !== undefined && raw >= 1 ? Math.floor(raw) : undefined;
}

function parseMaxLinesLimit(max: unknown): number | undefined {
	if (!max || typeof max !== "object") return undefined;
	const h = (max as Record<string, unknown>).h;
	if (typeof h !== "string") return undefined;
	const m = /^(\d+)lines$/.exec(h.trim());
	return m ? Number.parseInt(m[1]!, 10) : undefined;
}

function estimateImageNodeRows(node: TspNode, metrics: TspScrollMetrics, maxW: number, maxH?: number): number {
	const p = node.p ?? {};
	const blobId = typeof p.blob === "string" ? p.blob : undefined;
	const natural = blobId ? metrics.blobDimensions?.get(blobId) : undefined;
	const attrW = typeof p.w === "number" && p.w > 0 ? p.w : undefined;
	const attrH = typeof p.h === "number" && p.h > 0 ? p.h : undefined;
	const maxLines = parseMaxLinesLimit(p.max);
	const effectiveMaxH =
		maxLines !== undefined
			? maxH !== undefined
				? Math.min(maxH, maxLines * metrics.linePx)
				: maxLines * metrics.linePx
			: maxH;
	const box = computeRenderedImagePx(natural, maxW, effectiveMaxH, attrW, attrH);
	if (box) {
		return Math.max(2, Math.ceil(box.h / metrics.linePx));
	}
	if (effectiveMaxH !== undefined) {
		return Math.max(2, Math.ceil(Math.min(effectiveMaxH, 220) / metrics.linePx));
	}
	return 12;
}

function estimateNodeRows(node: TspNode, metrics: TspScrollMetrics = DEFAULT_SCROLL_METRICS): number {
	const p = node.p ?? {};
	const codeWrapCols = Math.max(24, metrics.wrapCols - 4);
	switch (node.k) {
		case "md": {
			if (p.role === "mpi.prompt.preview") return 4;
			const mdCwd = typeof p.cwd === "string" && p.cwd.length > 0 ? p.cwd : undefined;
			const mdMetrics = mdCwd && mdCwd !== metrics.cwd ? { ...metrics, cwd: mdCwd } : metrics;
			return estimateMarkdownRows(typeof p.text === "string" ? p.text : "", mdMetrics);
		}
		case "text":
			return estimateTextRows(typeof p.text === "string" ? p.text : "", metrics.wrapCols);
		case "code": {
			const raw = typeof p.text === "string" ? p.text : "";
			const lines = estimateTextRows(raw, codeWrapCols);
			const limit = parsePreviewLimit(p.preview);
			return Math.max(2, (limit !== undefined ? Math.min(lines, limit) : lines) + 2);
		}
		case "diff": {
			let lineCount = 0;
			if (typeof p.text === "string" && p.text.length > 0) {
				lineCount = estimateDiffFenceRows(p.text.split(/\r?\n/), metrics);
			} else if (Array.isArray(p.hunks)) {
				for (const hunk of p.hunks) {
					if (hunk && typeof hunk === "object" && Array.isArray((hunk as { lines?: unknown }).lines)) {
						lineCount += (hunk as { lines: readonly unknown[] }).lines.length + 1;
					}
				}
			}
			return Math.max(3, lineCount + 2);
		}
		case "ansi": {
			const raw = typeof p.text === "string" ? stripAnsi(p.text) : "";
			const lines = estimateTextRows(raw, codeWrapCols);
			const limit = parseMaxLinesLimit(p.max) ?? parsePreviewLimit(p.preview);
			return Math.max(2, (limit !== undefined ? Math.min(lines, limit) : lines) + 1);
		}
		case "image":
			// Tern caps `.sf-tool-body` and `[data-role="omp.assistant"]` images at `20 * --sf-lh` (~330px).
			return estimateImageNodeRows(node, metrics, metrics.colPx, 330);
		case "section": {
			if (p.collapsed) return 2;
			const childRows = (node.c ?? []).reduce((sum, child) => sum + estimateNodeRows(child, metrics), 0);
			return Math.max(3, 2 + childRows);
		}
		case "tool": {
			const childRows = (node.c ?? []).reduce((sum, child) => sum + estimateNodeRows(child, metrics), 0);
			if (p.collapsed) {
				const previewLimit = parsePreviewLimit(p.preview);
				if (previewLimit !== undefined && childRows > 0) {
					return 2 + Math.min(previewLimit, childRows) + 1;
				}
				return 2;
			}
			return Math.max(3, 2 + childRows);
		}
		case "rule":
			return 2;
		case "rows":
			return Math.max(1, Array.isArray(p.lines) ? p.lines.length : 1);
		case "card": {
			if (p.collapsed) return 3;
			const childRows = (node.c ?? []).reduce((sum, child) => sum + estimateNodeRows(child, metrics), 0);
			return Math.max(3, 2 + childRows);
		}
		case "col": {
			const childRows = (node.c ?? []).reduce((sum, child) => sum + estimateNodeRows(child, metrics), 0);
			return Math.max(1, childRows);
		}
		case "row": {
			if (p.role === "omp.user.images") {
				// Tern constrains `[data-role="omp.user.images"] > .sf-image` to `max-width: 360px` and
				// `.sf-img-frame` to `max-height: 160px`, sharing horizontal width across all images in the row.
				const children = node.c ?? [];
				const count = Math.max(1, children.length);
				const availW = Math.max(120, Math.min(metrics.colPx, 520));
				const slotMaxW = Math.min(360, Math.max(72, (availW - (count - 1) * 6) / count));
				let maxRows = 1;
				for (const child of children) {
					const r =
						child.k === "image"
							? estimateImageNodeRows(child, metrics, slotMaxW, 160)
							: estimateNodeRows(child, metrics);
					if (r > maxRows) maxRows = r;
				}
				return maxRows;
			}
			const childRows = (node.c ?? []).reduce((max, child) => Math.max(max, estimateNodeRows(child, metrics)), 1);
			return Math.max(1, childRows);
		}
		default:
			return 4;
	}
}

function countNodeImages(node: TspNode): number {
	let count = node.k === "image" ? 1 : 0;
	if (node.c) {
		for (const child of node.c) {
			count += countNodeImages(child);
		}
	}
	return count;
}

/**
 * Estimate Tern's rendered CSS pixel height of a folded work-fold run:
 * `.sf-work-head` (24px), `.sf-work-shots` grid (186px for 1..5 images, +96px per extra 4),
 * up to 5 visible `.sf-work-line` rows (26px each), plus the 20px turn gap below the run.
 */
function estimateWorkFoldRunPx(steps: number, images: number): number {
	if (steps <= 0 && images <= 0) return 0;
	let px = 24; // `.sf-work-head`
	if (images > 0) {
		// Tern's `.sf-work-shots` grid is 2 rows tall (186px) for 1..5 images, then +1 row (96px) per 4 more.
		const gridRows = images <= 5 ? 2 : 2 + Math.ceil((images - 5) / 4);
		px += 6 + gridRows * 90 + Math.max(0, gridRows - 1) * 6;
	}
	const visibleLines = Math.min(5, Math.max(0, steps));
	if (visibleLines > 0) {
		px += 6 + visibleLines * 26;
	}
	return px + 20;
}

function estimateWorkFoldRunRows(steps: number, images: number, metrics: TspScrollMetrics): number {
	const px = estimateWorkFoldRunPx(steps, images);
	if (px <= 0) return 0;
	return Math.max(1, Math.round(px / metrics.linePx));
}

interface WorkFoldState {
	readonly workFoldIds: ReadonlySet<string>;
	readonly endsInWorkRun: boolean;
	/** Current tail node of an open work run (Tern's `.sf-work-now`), safe for bottom `"end"` reveals. */
	readonly activeWorkTailNodeId: string | undefined;
	/** Visual rows of Tern-rendered work-fold chrome immediately preceding each non-workFold anchor id. */
	readonly leadingGapRowsByTargetId: ReadonlyMap<string, number>;
	/** Estimated CSS pixel height of Tern-rendered work-fold chrome immediately preceding each non-workFold anchor id. */
	readonly leadingGapPxByTargetId: ReadonlyMap<string, number>;
	/** Visual rows of a trailing work-fold run after the last non-workFold block. */
	readonly trailingGapRows: number;
	/** Estimated CSS pixel height of a trailing work-fold run after the last non-workFold block. */
	readonly trailingGapPx: number;
	readonly trailingWorkSteps: number;
	readonly trailingWorkImages: number;
}

// Mirror Tern's work-fold grouping so `reveal` never targets a folded step (mode < 2),
// which would cause Tern's `reveal_work_step` to expand the work head and step body,
// while still accounting for the visual height of `.sf-work-head` / `.sf-work-shots` / `.sf-work-line`.
function classifyWorkFoldNodes(
	nodes: readonly TspNode[],
	metrics: TspScrollMetrics,
	initialInWorkRun = false,
	initialActiveWorkTailNodeId?: string,
	initialRunSteps = 0,
	initialRunImages = 0,
): WorkFoldState {
	const workFoldIds = new Set<string>();
	const leadingGapRowsByTargetId = new Map<string, number>();
	const leadingGapPxByTargetId = new Map<string, number>();
	let inWorkRun = initialInWorkRun;
	let activeWorkTailNodeId = initialActiveWorkTailNodeId;
	let runSteps = initialRunSteps;
	let runImages = initialRunImages;

	const flushRunBefore = (anchorId: string | undefined) => {
		if (!inWorkRun) return;
		const gapPx = estimateWorkFoldRunPx(runSteps, runImages);
		const gapRows = gapPx > 0 ? Math.max(1, Math.round(gapPx / metrics.linePx)) : 0;
		if (anchorId && gapRows > 0) {
			leadingGapRowsByTargetId.set(anchorId, (leadingGapRowsByTargetId.get(anchorId) ?? 0) + gapRows);
			leadingGapPxByTargetId.set(anchorId, (leadingGapPxByTargetId.get(anchorId) ?? 0) + gapPx);
		}
		inWorkRun = false;
		activeWorkTailNodeId = undefined;
		runSteps = 0;
		runImages = 0;
	};

	for (const node of nodes) {
		if (node.k === "tool") {
			inWorkRun = true;
			runSteps += 1;
			runImages += countNodeImages(node);
			workFoldIds.add(node.id);
			activeWorkTailNodeId = node.id;
			continue;
		}
		const chatPart = node.p?.chatPart;
		if (chatPart === "reply") {
			const children = node.c ?? [];
			if (children.length === 0) {
				if (inWorkRun) workFoldIds.add(node.id);
				if (node.p?.interrupted === true) activeWorkTailNodeId = undefined;
				continue;
			}
			const firstNonThought = children.findIndex((child) => child.p?.chatPart !== "thought");
			if (firstNonThought === -1) {
				inWorkRun = true;
				runSteps += 1;
				workFoldIds.add(node.id);
				let isLiveThought = false;
				for (const child of children) {
					workFoldIds.add(child.id);
					if (child.p?.live === true) isLiveThought = true;
				}
				activeWorkTailNodeId = node.p?.interrupted === true || !isLiveThought ? undefined : node.id;
				continue;
			}
			for (const child of children) {
				if (child.p?.chatPart === "thought") workFoldIds.add(child.id);
			}
			const firstVisibleChildId = children[firstNonThought]!.id;
			flushRunBefore(firstVisibleChildId);
			continue;
		}
		if (chatPart === "note" || chatPart === "notice") {
			if (inWorkRun) {
				workFoldIds.add(node.id);
				if (activeWorkTailNodeId !== undefined) {
					activeWorkTailNodeId = node.id;
				}
			}
			continue;
		}
		flushRunBefore(node.id);
	}

	const trailingGapPx = inWorkRun ? estimateWorkFoldRunPx(runSteps, runImages) : 0;
	const trailingGapRows = inWorkRun ? estimateWorkFoldRunRows(runSteps, runImages, metrics) : 0;
	return {
		workFoldIds,
		endsInWorkRun: inWorkRun,
		activeWorkTailNodeId,
		leadingGapRowsByTargetId,
		leadingGapPxByTargetId,
		trailingGapRows,
		trailingGapPx,
		trailingWorkSteps: runSteps,
		trailingWorkImages: runImages,
	};
}

function annotateWorkFoldTargets(
	scrollTargets: readonly ChatScrollTarget[],
	workFold: WorkFoldState,
): readonly ChatScrollTarget[] {
	if (workFold.workFoldIds.size === 0 && workFold.leadingGapRowsByTargetId.size === 0) return scrollTargets;
	return scrollTargets.map((target) => {
		const inWorkFold = workFold.workFoldIds.has(target.id);
		const leadingGapRows = !inWorkFold ? workFold.leadingGapRowsByTargetId.get(target.id) : undefined;
		const leadingGapPx = !inWorkFold ? workFold.leadingGapPxByTargetId.get(target.id) : undefined;
		if (!inWorkFold && leadingGapRows === undefined) return target;
		return {
			...target,
			...(inWorkFold ? { inWorkFold: true } : {}),
			...(leadingGapRows !== undefined ? { leadingGapRows } : {}),
			...(leadingGapPx !== undefined ? { leadingGapPx } : {}),
		};
	});
}

function resolveTailRevealNodeId(nodes: readonly TspNode[], workFold: WorkFoldState): string | undefined {
	const tail = nodes[nodes.length - 1];
	if (!tail) return undefined;
	if (workFold.workFoldIds.has(tail.id)) {
		return workFold.activeWorkTailNodeId ?? "main";
	}
	if (tail.p?.chatPart === "reply") {
		const children = tail.c ?? [];
		for (let i = children.length - 1; i >= 0; i--) {
			const child = children[i]!;
			if (!workFold.workFoldIds.has(child.id)) return child.id;
		}
		return "main";
	}
	return tail.id;
}

class TabComponentState {
	readonly entries = new WeakMap<SessionEntry, CachedEntryProjection>();
	readonly settled = new ChatComponentRoutes();
	readonly live = new ChatComponentRoutes();
}

export class TspChatProjector {
	/** User-toggled fold overrides per node id (`true` = collapsed). */
	private readonly foldOverrides = new Map<string, boolean>();
	private readonly openArguments = new Set<string>();
	/** Last known anchor node id per tab for `reveal` on tab switch. */
	private readonly tabAnchors = new Map<string, string>();
	/** Last observed per-tab global fold flags so switching tabs never wipes overrides. */
	private readonly lastToolOutputExpandedByTab = new Map<string, boolean>();
	private readonly lastHideThinkingBlockByTab = new Map<string, boolean>();
	/** Global version incremented when tab-wide fold flags change. */
	private globalFoldVersion = 0;
	/** Per-entry fold versions keyed by entry `baseId` so toggling one card never invalidates the whole transcript. */
	private readonly entryFoldVersions = new Map<string, number>();
	/** Monotonic counter bumped on any fold change to invalidate the whole-projection cache. */
	private foldRevision = 0;
	private readonly componentsByTab = new Map<string, TabComponentState>();
	/** Cached parsed tool-result and bash-record projections per immutable session entry. */
	private readonly settledToolResultCache = new WeakMap<SessionEntry, SettledToolResult>();
	private readonly settledBashRecordCache = new WeakMap<SessionEntry, SettledBashRecord>();
	/** Cached settled-entry matches for completed BashExecutionComponents to avoid repeated `outputLines.join("\n")`. */
	private readonly bashCompSettledMatch = new WeakMap<BashExecutionComponent, string>();
	/** Cached branch + index snapshots per SessionManager, keyed by `(leafId, entryCount)`. */
	private readonly branchIndexCache = new WeakMap<AgentSession["sessionManager"], BranchIndexSnapshot>();
	/** Cached settled transcript projections per tab (LRU), reused across keystrokes, streaming deltas, and tab revisits. */
	private readonly settledProjectionCache = new Map<string, SettledProjectionCache>();
	/** Cached blob IDs by image object identity and bounded `(data, mimeType)` fallback. */
	private readonly imageBlobCache = new WeakMap<object, string>();
	private readonly dataBlobCache = new Map<string, { readonly mimeType: string; readonly blobId: string }>();
	private dataBlobCacheChars = 0;
	/** Bounded cache of natural pixel dimensions for registered image blobs (keyed by blob SHA-256 id). */
	private readonly blobDimensions = new Map<string, ImagePixelSize>();
	/** Stable numeric IDs for notice and live bash components so siblings never renumber. */
	private readonly noticeIds = new WeakMap<Component, number>();
	private nextNoticeId = 0;
	/** Entry id a non-transcript notice first appeared after (`null` = before first entry). */
	private readonly noticeAnchors = new WeakMap<Component, string | null>();
	private readonly bashComponentIds = new WeakMap<BashExecutionComponent, number>();
	private nextBashComponentId = 0;
	/** Stable initial `age` sent to Tern for each running tool so Tern's native timer runs without per-frame churn. */
	private readonly liveToolAges = new Map<string, { readonly startedAtMs: number; readonly age: number }>();
	/** Canonical first-observed `startedAtMs` per `tabId:callId` so `toolResult` settle does not drift `at`. */
	private readonly toolStartedAtByKey = new Map<string, number>();
	/** Monotonic counter for stable streaming-to-persisted assistant message IDs (`t.<tab>.m.<seq>`). */
	private nextStreamAliasSeq = 0;
	/** Active streaming assistant alias per tab, bound to the persisted `SessionEntry` once `message_end` lands. */
	private readonly activeStreamByTab = new Map<string, ActiveStreamAlias>();
	/** Persisted entries that keep their streaming alias ID so `message_end` patches in place instead of `del`+`add`. */
	private readonly entryAliasByEntry = new WeakMap<
		SessionEntry,
		{ readonly tabId: string; readonly aliasId: string }
	>();
	/** Maps canonical tool node IDs (`t.<tab>.tool.<callId>`) back to their entry `baseId` for single-entry fold updates. */
	private readonly toolEntryBaseIdByNodeId = new Map<string, string>();
	/** Live thinking block start/duration measurements preserved across streaming-to-settled transition. */
	private readonly thinkTimingByBlock = new WeakMap<
		ThinkingContent,
		{ readonly startedAtMs: number; tookMs?: number }
	>();

	handleComponentEvent(tabId: string, event: TspEvent): boolean {
		const state = this.componentsByTab.get(tabId);
		if (!state || !event.id) return false;
		const live = state.live.byId.get(event.id);
		const route = live ?? state.settled.byId.get(event.id);
		if (!route) return false;
		if (route.kind === "prompt") {
			if (event.ev !== "action" || event.act !== "toggle-prompt") return false;
			this.handleToggle(route.id, !this.isCollapsed(route.id, true));
			return true;
		}
		if (route.kind === "arguments") {
			if (event.ev !== "action" || event.act !== "arguments") return false;
			if (!this.openArguments.delete(route.id)) this.openArguments.add(route.id);
		} else if (!dispatchScopedTspEvent(route.adapter, event, route.prefix)) return false;
		if (!live) {
			route.dirty = true;
			this.settledProjectionCache.delete(tabId);
		}
		return true;
	}

	toggleUserMessage(tabId: string, nodeId: string): boolean {
		const route = this.componentsByTab.get(tabId)?.settled.byId.get(`${nodeId}.prompt`);
		if (route?.kind !== "prompt") return false;
		this.handleToggle(route.id, !this.isCollapsed(route.id, true));
		return true;
	}

	handleToggle(nodeId: string, collapsed: boolean): void {
		const closedArguments = collapsed && this.openArguments.delete(nodeId);
		if (!closedArguments && this.foldOverrides.get(nodeId) === collapsed) return;
		this.foldOverrides.set(nodeId, collapsed);
		this.foldRevision += 1;
		const nestedMarker = nodeId.indexOf(".nested.");
		const baseId =
			extractEntryBaseId(nodeId) ??
			this.toolEntryBaseIdByNodeId.get(nodeId) ??
			(nodeId.endsWith(".file")
				? this.toolEntryBaseIdByNodeId.get(nodeId.slice(0, -5))
				: nestedMarker > 0
					? this.toolEntryBaseIdByNodeId.get(nodeId.slice(0, nestedMarker))
					: undefined);
		if (baseId) {
			this.entryFoldVersions.set(baseId, (this.entryFoldVersions.get(baseId) ?? 0) + 1);
		} else {
			this.globalFoldVersion += 1;
		}
	}

	isCollapsed(nodeId: string, defaultCollapsed: boolean): boolean {
		return this.foldOverrides.get(nodeId) ?? defaultCollapsed;
	}

	rememberTabAnchor(tabId: string, nodeId: string | undefined): void {
		if (nodeId) this.tabAnchors.set(tabId, nodeId);
		else this.tabAnchors.delete(tabId);
	}

	getTabAnchor(tabId: string): string | undefined {
		return this.tabAnchors.get(tabId);
	}

	clearTab(tabId: string): void {
		this.componentsByTab.delete(tabId);
		this.tabAnchors.delete(tabId);
		this.lastToolOutputExpandedByTab.delete(tabId);
		this.lastHideThinkingBlockByTab.delete(tabId);
		this.settledProjectionCache.delete(tabId);
		this.activeStreamByTab.delete(tabId);
		const tabPrefix = `t.${tabId}.`;
		for (const id of this.openArguments) {
			if (id.startsWith(tabPrefix)) this.openArguments.delete(id);
		}
		let removed = false;
		for (const key of [...this.foldOverrides.keys()]) {
			if (key.startsWith(tabPrefix)) {
				this.foldOverrides.delete(key);
				removed = true;
			}
		}
		for (const key of [...this.entryFoldVersions.keys()]) {
			if (key.startsWith(tabPrefix)) {
				this.entryFoldVersions.delete(key);
			}
		}
		for (const key of [...this.liveToolAges.keys()]) {
			if (key.startsWith(tabPrefix)) {
				this.liveToolAges.delete(key);
			}
		}
		for (const key of [...this.toolEntryBaseIdByNodeId.keys()]) {
			if (key.startsWith(tabPrefix)) {
				this.toolEntryBaseIdByNodeId.delete(key);
			}
		}
		for (const key of [...this.toolStartedAtByKey.keys()]) {
			if (key.startsWith(tabPrefix)) {
				this.toolStartedAtByKey.delete(key);
			}
		}
		if (removed) {
			this.globalFoldVersion += 1;
			this.foldRevision += 1;
		}
	}

	private resolveStableToolStartedAt(toolId: string, candidate: number | undefined): number | undefined {
		const cached = this.toolStartedAtByKey.get(toolId);
		if (cached !== undefined) return cached;
		if (candidate !== undefined && Number.isFinite(candidate)) {
			this.toolStartedAtByKey.set(toolId, candidate);
			return candidate;
		}
		return undefined;
	}

	private bindPendingStreamAlias(
		tabId: string,
		sessionManager: AgentSession["sessionManager"],
		visibleEntries: readonly SessionEntry[],
		streamingMessage: AssistantMessage | undefined,
	): void {
		const pending = this.activeStreamByTab.get(tabId);
		if (!pending) return;
		if (pending.sessionManager !== sessionManager) {
			this.activeStreamByTab.delete(tabId);
			return;
		}
		let startIdx: number | undefined;
		if (pending.prevLastVisibleEntryId === undefined) {
			startIdx = 0;
		} else {
			const prevIdx = visibleEntries.findIndex((entry) => entry.id === pending.prevLastVisibleEntryId);
			if (prevIdx !== -1) startIdx = prevIdx + 1;
		}
		if (startIdx === undefined) {
			if (!streamingMessage) this.activeStreamByTab.delete(tabId);
			return;
		}
		for (let i = visibleEntries.length - 1; i >= startIdx; i--) {
			const entry = visibleEntries[i]!;
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			if (this.entryAliasByEntry.has(entry)) continue;
			if (entry.message === pending.lastMessage || entry.message.timestamp === pending.timestamp) {
				this.entryAliasByEntry.set(entry, { tabId, aliasId: pending.aliasId });
				this.activeStreamByTab.delete(tabId);
				return;
			}
		}
		if (!streamingMessage) {
			this.activeStreamByTab.delete(tabId);
		}
	}

	private resolveActiveStreamBaseId(
		tabId: string,
		prefix: string,
		sessionManager: AgentSession["sessionManager"],
		lastVisibleEntryId: string | undefined,
		streamingMessage: AssistantMessage,
	): string {
		const cur = this.activeStreamByTab.get(tabId);
		if (cur && cur.sessionManager === sessionManager && cur.timestamp === streamingMessage.timestamp) {
			cur.lastMessage = streamingMessage;
			return cur.aliasId;
		}
		const aliasId = `${prefix}.m.${++this.nextStreamAliasSeq}`;
		this.activeStreamByTab.set(tabId, {
			aliasId,
			sessionManager,
			timestamp: streamingMessage.timestamp,
			prevLastVisibleEntryId: lastVisibleEntryId,
			lastMessage: streamingMessage,
		});
		return aliasId;
	}

	private resolveLiveToolAge(toolId: string, startedAtMs: number): number {
		const existing = this.liveToolAges.get(toolId);
		if (existing && existing.startedAtMs === startedAtMs) {
			return existing.age;
		}
		const age = Math.max(0, Date.now() - startedAtMs);
		this.liveToolAges.set(toolId, { startedAtMs, age });
		return age;
	}

	private getNoticeId(comp: Component): number {
		let id = this.noticeIds.get(comp);
		if (id === undefined) {
			id = this.nextNoticeId++;
			this.noticeIds.set(comp, id);
		}
		return id;
	}

	private getBashComponentId(comp: BashExecutionComponent): number {
		let id = this.bashComponentIds.get(comp);
		if (id === undefined) {
			id = this.nextBashComponentId++;
			this.bashComponentIds.set(comp, id);
		}
		return id;
	}

	private registerImageBlob(
		img: { readonly data: string; readonly mimeType: string },
		context: TspRenderContext,
	): string {
		const byObj = this.imageBlobCache.get(img);
		if (byObj !== undefined) return byObj;

		const canStrongCache = img.data.length <= MAX_SINGLE_DATA_BLOB_CHARS;
		if (canStrongCache) {
			const byData = this.dataBlobCache.get(img.data);
			if (byData && byData.mimeType === img.mimeType) {
				this.imageBlobCache.set(img, byData.blobId);
				return byData.blobId;
			}
		}

		const bytes = Buffer.from(img.data, "base64");
		const blobId = context.registerBlob(bytes, img.mimeType);
		const dims = parseImageBufferDimensions(bytes, img.mimeType);
		if (dims) {
			if (this.blobDimensions.size >= MAX_BLOB_DIMENSIONS_CACHE && !this.blobDimensions.has(blobId)) {
				const oldestBlob = this.blobDimensions.keys().next().value;
				if (oldestBlob !== undefined) this.blobDimensions.delete(oldestBlob);
			}
			this.blobDimensions.set(blobId, dims);
		}
		this.imageBlobCache.set(img, blobId);
		if (canStrongCache) {
			if (this.dataBlobCache.delete(img.data)) {
				this.dataBlobCacheChars -= img.data.length;
			}
			while (
				this.dataBlobCache.size >= MAX_DATA_BLOB_CACHE ||
				(this.dataBlobCache.size > 0 && this.dataBlobCacheChars + img.data.length > MAX_DATA_BLOB_CACHE_CHARS)
			) {
				const oldestKey = this.dataBlobCache.keys().next().value;
				if (oldestKey === undefined) break;
				this.dataBlobCache.delete(oldestKey);
				this.dataBlobCacheChars -= oldestKey.length;
			}
			this.dataBlobCache.set(img.data, { mimeType: img.mimeType, blobId });
			this.dataBlobCacheChars += img.data.length;
		}
		return blobId;
	}

	private syncGlobalFoldFlags(tabId: string, toolOutputExpanded: boolean, hideThinkingBlock: boolean): void {
		const tabPrefix = `t.${tabId}.`;
		let changed = false;
		const prevTool = this.lastToolOutputExpandedByTab.get(tabId);
		if (prevTool !== undefined && prevTool !== toolOutputExpanded) {
			for (const id of this.openArguments) {
				if (!id.startsWith(tabPrefix)) continue;
				this.openArguments.delete(id);
				changed = true;
			}
			for (const key of [...this.foldOverrides.keys()]) {
				if (key.startsWith(tabPrefix) && key.includes(".tool.")) {
					this.foldOverrides.delete(key);
					changed = true;
				}
			}
		}
		const prevThink = this.lastHideThinkingBlockByTab.get(tabId);
		if (prevThink !== undefined && prevThink !== hideThinkingBlock) {
			for (const key of [...this.foldOverrides.keys()]) {
				if (key.startsWith(tabPrefix) && key.includes(".think.")) {
					this.foldOverrides.delete(key);
					changed = true;
				}
			}
		}
		this.lastToolOutputExpandedByTab.set(tabId, toolOutputExpanded);
		this.lastHideThinkingBlockByTab.set(tabId, hideThinkingBlock);
		if (changed) {
			this.globalFoldVersion += 1;
			this.foldRevision += 1;
		}
	}

	private getBranchIndex(session: AgentSession): {
		readonly snapshot: BranchIndexSnapshot;
		readonly cacheable: boolean;
	} {
		const sm = session.sessionManager;
		const cacheable = typeof sm.getLeafId === "function" && typeof sm.getEntryCount === "function";
		const sessionId = typeof sm.getSessionId === "function" ? sm.getSessionId() : "";
		const leafId = cacheable ? sm.getLeafId() : null;
		const entryCount = cacheable ? sm.getEntryCount() : -1;
		const cached = cacheable ? this.branchIndexCache.get(sm) : undefined;
		if (
			cacheable &&
			cached &&
			cached.sessionId === sessionId &&
			cached.leafId === leafId &&
			cached.entryCount === entryCount
		) {
			return { snapshot: cached, cacheable: true };
		}

		const branch: SessionEntry[] = sm.getBranch();
		const visibleEntries: SessionEntry[] =
			typeof sm.buildContextEntries === "function"
				? chronologicalTranscriptEntries(sm.buildContextEntries(), branch)
				: branch;

		const visibleEntryIds = new Set<string>();
		const assistantEntryByMessage = new Map<AssistantMessage, string>();
		const entryIdByToolCallId = new Map<string, string>();
		let lastVisibleEntryId: string | undefined;
		const toolResults = new Map<string, SettledToolResult>();
		const settledBashes: SettledBashRecord[] = [];
		const settledBashIndexByEntryId = new Map<string, number>();
		const customTypeSet = new Set<string>();
		const customMessageTypeSet = new Set<string>();

		for (const entry of visibleEntries) {
			visibleEntryIds.add(entry.id);
			lastVisibleEntryId = entry.id;
			if (entry.type === "custom") {
				customTypeSet.add(entry.customType);
				continue;
			}
			if (entry.type === "custom_message") {
				customMessageTypeSet.add(entry.customType);
				continue;
			}
			if (entry.type !== "message") continue;
			if (entry.message.role === "assistant") {
				const assistant = entry.message as AssistantMessage;
				assistantEntryByMessage.set(assistant, entry.id);
				for (const block of assistant.content) {
					if (block.type === "toolCall" && block.id) {
						entryIdByToolCallId.set(block.id, entry.id);
					}
				}
			} else if (entry.message.role === "bashExecution") {
				let rec = this.settledBashRecordCache.get(entry);
				if (!rec) {
					const bash = entry.message as unknown as {
						command: string;
						output: string;
						exitCode?: number;
						cancelled?: boolean;
						excludeFromContext?: boolean;
						truncated?: boolean;
					};
					const status: BashProjectionData["status"] = bash.cancelled
						? "cancelled"
						: bash.exitCode !== undefined && bash.exitCode !== 0
							? "error"
							: "complete";
					rec = {
						entryId: entry.id,
						command: bash.command,
						output: stripAnsi(bash.output || "").replace(/\r\n?/g, "\n"),
						status,
						exitCode: bash.exitCode,
						excludeFromContext: Boolean(bash.excludeFromContext),
						truncated: Boolean(bash.truncated),
					};
					this.settledBashRecordCache.set(entry, rec);
				}
				settledBashIndexByEntryId.set(rec.entryId, settledBashes.length);
				settledBashes.push(rec);
			} else if (entry.message.role === "toolResult") {
				const msg = entry.message;
				let res = this.settledToolResultCache.get(entry);
				if (!res) {
					res = {
						text: extractToolResultText(msg.content),
						isError: Boolean(msg.isError),
						images: extractImages(msg.content),
						details: msg.details as Record<string, unknown> | undefined,
						durationMs: msg.durationMs,
						startedAtMs: msg.durationMs === undefined ? undefined : msg.timestamp - msg.durationMs,
					};
					this.settledToolResultCache.set(entry, res);
				}
				toolResults.set(msg.toolCallId, res);
			}
		}

		const snapshot: BranchIndexSnapshot = {
			sessionManager: sm,
			sessionId,
			leafId,
			entryCount,
			visibleEntries,
			visibleEntryIds,
			assistantEntryByMessage,
			entryIdByToolCallId,
			lastVisibleEntryId,
			toolResults,
			settledBashes,
			settledBashIndexByEntryId,
			customTypes: [...customTypeSet],
			customMessageTypes: [...customMessageTypeSet],
		};
		if (cacheable) this.branchIndexCache.set(sm, snapshot);
		return { snapshot, cacheable };
	}

	project(input: ChatProjectorInput): ChatProjectionResult {
		const {
			session,
			tabId,
			version,
			streamingMessage,
			activeTools,
			resolveFinishedTool,
			resolveCustomToolComponent,
			resolveNestedToolEdits,
			chatContainerChildren,
			pendingBashComponents,
			toolOutputExpanded,
			hideThinkingBlock,
			highlightedPromptId,
			context,
		} = input;

		this.syncGlobalFoldFlags(tabId, toolOutputExpanded, hideThinkingBlock);

		const { snapshot: branchIndex, cacheable: branchCacheable } = this.getBranchIndex(session);
		const {
			visibleEntries,
			visibleEntryIds,
			assistantEntryByMessage,
			entryIdByToolCallId,
			lastVisibleEntryId,
			toolResults,
			settledBashes,
			settledBashIndexByEntryId,
		} = branchIndex;

		this.bindPendingStreamAlias(tabId, branchIndex.sessionManager, visibleEntries, streamingMessage);

		const prefix = `t.${tabId}`;
		const cwd = session.sessionManager.getCwd();
		const showLinkUrls = session.settingsManager?.getShowLinkUrls?.() ?? false;
		const formatMarkdown = showLinkUrls ? appendLinkTargets : (source: string) => source;
		const scrollMetrics = resolveScrollMetrics(context, { cwd, blobDimensions: this.blobDimensions });
		const dark = context.capabilities.dark;
		const noticeCols = Math.max(40, Math.min(context.cols - 4, 100));
		const customEntryCols = Math.max(20, Math.min(context.cols - 4, 100));
		const clearanceRows = input.tabBarRows ?? (input.hasTabBar ? 1 : 0);
		const outputPad = session.settingsManager?.getOutputPad?.() ?? 1;
		const hasActiveTools = Boolean(activeTools && activeTools.size > 0);
		const hasPendingBash = Boolean(pendingBashComponents && pendingBashComponents.length > 0);
		const customRenderers =
			branchIndex.customTypes.length > 0
				? branchIndex.customTypes.map((t) => session.extensionRunner?.getEntryRenderer?.(t))
				: [];
		const customMessageRenderers =
			branchIndex.customMessageTypes.length > 0
				? branchIndex.customMessageTypes.map((t) => session.extensionRunner?.getMessageRenderer?.(t))
				: [];

		// Only the prefix can survive a frame. Stream controls must disappear with their last rendered token.
		let components = this.componentsByTab.get(tabId);
		if (!components) {
			components = new TabComponentState();
			this.componentsByTab.set(tabId, components);
		}
		const { entries: entryCache, settled, live } = components;
		live.byId.clear();

		// Whole-chat / settled-prefix fast path: when settled history has no live notices,
		// pending tools, or active bash components, return the cached result on keystrokes
		// and tab revisits, and reuse the settled prefix directly on every streaming token delta.
		const cachedProj = this.settledProjectionCache.get(tabId);
		if (
			branchCacheable &&
			cachedProj &&
			!hasActiveTools &&
			!hasPendingBash &&
			cachedProj.sessionManager === branchIndex.sessionManager &&
			cachedProj.sessionId === branchIndex.sessionId &&
			cachedProj.leafId === branchIndex.leafId &&
			cachedProj.entryCount === branchIndex.entryCount &&
			cachedProj.tabId === tabId &&
			cachedProj.version === version &&
			cachedProj.resolveCustomToolComponent === resolveCustomToolComponent &&
			cachedProj.hasNestedToolEditsResolver === Boolean(resolveNestedToolEdits) &&
			cachedProj.cwd === cwd &&
			cachedProj.showLinkUrls === showLinkUrls &&
			cachedProj.toolOutputExpanded === toolOutputExpanded &&
			cachedProj.hideThinkingBlock === hideThinkingBlock &&
			cachedProj.highlightedPromptId === highlightedPromptId &&
			cachedProj.clearanceRows === clearanceRows &&
			cachedProj.noticeCols === noticeCols &&
			cachedProj.customEntryCols === customEntryCols &&
			cachedProj.scrollWrapCols === scrollMetrics.wrapCols &&
			cachedProj.dark === dark &&
			cachedProj.foldRevision === this.foldRevision &&
			cachedProj.customRenderers.length === customRenderers.length &&
			cachedProj.customRenderers.every((r, i) => r === customRenderers[i]) &&
			cachedProj.customMessageRenderers.length === customMessageRenderers.length &&
			cachedProj.customMessageRenderers.every((r, i) => r === customMessageRenderers[i]) &&
			cachedProj.outputPad === outputPad &&
			sameComponentList(cachedProj.chatContainerSnapshot, chatContainerChildren)
		) {
			this.settledProjectionCache.delete(tabId);
			this.settledProjectionCache.set(tabId, cachedProj);
			if (!streamingMessage) {
				return cachedProj.result;
			}
			if (!cachedProj.isEmptyWelcome) {
				const streamCallIds = new Set<string>();
				const streamBaseId = this.resolveActiveStreamBaseId(
					tabId,
					prefix,
					branchIndex.sessionManager,
					lastVisibleEntryId,
					streamingMessage,
				);
				const stream = this.projectAssistantMessage(
					session,
					prefix,
					streamBaseId,
					streamingMessage,
					true,
					toolResults,
					activeTools,
					resolveFinishedTool,
					resolveCustomToolComponent,
					resolveNestedToolEdits,
					toolOutputExpanded,
					hideThinkingBlock,
					formatMarkdown,
					context,
					scrollMetrics,
					createToolIdAllocator(cachedProj.toolCallCounts),
					streamCallIds,
				);
				for (const route of stream.routes) live.add(route);
				const base = cachedProj.result;
				const nodes = stream.nodes.length > 0 ? [...base.nodes, ...stream.nodes] : base.nodes;
				const streamWorkFold =
					stream.nodes.length > 0
						? classifyWorkFoldNodes(
								stream.nodes,
								scrollMetrics,
								cachedProj.endsInWorkRun,
								cachedProj.activeWorkTailNodeId,
								cachedProj.trailingWorkSteps,
								cachedProj.trailingWorkImages,
							)
						: undefined;
				const streamTargets = streamWorkFold
					? annotateWorkFoldTargets(stream.scrollTargets, streamWorkFold)
					: stream.scrollTargets;
				const scrollTargets =
					streamTargets.length > 0 ? [...base.scrollTargets, ...streamTargets] : base.scrollTargets;
				return {
					nodes,
					settleIds: base.settleIds,
					scrollTargets,
					userMessages: base.userMessages,
					topClearanceNodeId: base.topClearanceNodeId,
					tailRevealNodeId: streamWorkFold
						? resolveTailRevealNodeId(stream.nodes, streamWorkFold)
						: base.tailRevealNodeId,
					trailingGapRows: streamWorkFold ? streamWorkFold.trailingGapRows : base.trailingGapRows,
					trailingGapPx: streamWorkFold ? streamWorkFold.trailingGapPx : base.trailingGapPx,
				};
			}
		}

		this.settledProjectionCache.delete(tabId);
		settled.byId.clear();
		const nodes: TspNode[] = [];
		const settleIds: string[] = [];
		const scrollTargets: ChatScrollTarget[] = [];
		const userMessages: Array<{ readonly id: string; readonly label: string }> = [];
		const streamCallIds = new Set<string>();
		const claimedBashes = settledBashes.length > 0 ? new Uint8Array(settledBashes.length) : undefined;

		const claimSettledBash = (snap: ReturnType<BashExecutionComponent["getTspSnapshot"]>): string | undefined => {
			if (!claimedBashes) return undefined;
			for (let idx = 0; idx < settledBashes.length; idx++) {
				if (claimedBashes[idx]) continue;
				const rec = settledBashes[idx]!;
				if (
					rec.command !== snap.command ||
					rec.status !== snap.status ||
					rec.exitCode !== snap.exitCode ||
					rec.excludeFromContext !== snap.excludeFromContext
				) {
					continue;
				}
				if (rec.output === snap.output || (snap.truncated && rec.truncated && snap.output.endsWith(rec.output))) {
					claimedBashes[idx] = 1;
					return rec.entryId;
				}
			}
			return undefined;
		};

		// Collect non-transcript notices anchored to the exact transcript entry that precedes them
		// in `chatContainer.children`, plus any live/unrecorded BashExecutionComponents.
		const leadingNotices: TspNode[] = [];
		const noticesAfterEntry = new Map<string, TspNode[]>();
		const trailingNotices: TspNode[] = [];
		const liveBashSnapshots: Array<{ readonly id: string; readonly data: BashProjectionData }> = [];
		const seenBashComps = new Set<BashExecutionComponent>();
		let showCompactedHistoryNotice = false;
		let seenAnyTranscriptComp = false;
		let currentAnchorEntryId: string | undefined;

		const pushNoticeAfter = (entryId: string, notice: TspNode): void => {
			let bucket = noticesAfterEntry.get(entryId);
			if (!bucket) {
				bucket = [];
				noticesAfterEntry.set(entryId, bucket);
			}
			bucket.push(notice);
		};

		if (chatContainerChildren && chatContainerChildren.length > 0) {
			let lastTranscriptIdx = -1;
			for (let i = chatContainerChildren.length - 1; i >= 0; i--) {
				const comp = chatContainerChildren[i]!;
				if (comp instanceof BashExecutionComponent || isTranscriptComponent(comp)) {
					lastTranscriptIdx = i;
					break;
				}
			}
			for (let i = 0; i < chatContainerChildren.length; i++) {
				const comp = chatContainerChildren[i]!;
				if (isDecorativeComponent(comp)) continue;
				if (comp instanceof CompactedHistoryNoticeComponent) {
					showCompactedHistoryNotice = true;
					continue;
				}
				if (comp instanceof BashExecutionComponent) {
					seenAnyTranscriptComp = true;
					seenBashComps.add(comp);
					const cachedEntryId = this.bashCompSettledMatch.get(comp);
					if (cachedEntryId !== undefined && visibleEntryIds.has(cachedEntryId)) {
						const bashIdx = settledBashIndexByEntryId.get(cachedEntryId);
						if (bashIdx !== undefined && claimedBashes) claimedBashes[bashIdx] = 1;
						currentAnchorEntryId = cachedEntryId;
						continue;
					}
					const snap = comp.getTspSnapshot();
					const matchedEntryId = snap.status === "running" ? undefined : claimSettledBash(snap);
					if (matchedEntryId !== undefined) {
						this.bashCompSettledMatch.set(comp, matchedEntryId);
						currentAnchorEntryId = matchedEntryId;
					} else {
						liveBashSnapshots.push({
							id: `${prefix}.live.bash.${this.getBashComponentId(comp)}`,
							data: {
								command: snap.command,
								output: snap.output,
								status: snap.status,
								exitCode: snap.exitCode,
								excludeFromContext: snap.excludeFromContext,
								truncated: snap.truncated,
								fullOutputPath: snap.fullOutputPath,
								fullOutputError: snap.fullOutputError,
							},
						});
					}
					continue;
				}
				if (isTranscriptComponent(comp)) {
					seenAnyTranscriptComp = true;
					const resolvedId = resolveTranscriptComponentEntryId(
						comp,
						assistantEntryByMessage,
						entryIdByToolCallId,
						visibleEntryIds,
					);
					if (resolvedId !== undefined) {
						currentAnchorEntryId = resolvedId;
					}
					continue;
				}
				// ThemedText builds its snapshot on render. Count source lines, not soft wraps at noticeCols.
				const rendered = comp.render(noticeCols);
				const text =
					comp instanceof ThemedText || (comp instanceof Text && comp.render === Text.prototype.render)
						? comp.getTspTextSnapshot().text.replace(/\t/g, "   ")
						: rendered.join("\n");
				const id = `${prefix}.notice.${this.getNoticeId(comp)}`;
				const noticeNode = buildNoticeNode(id, text, this.foldOverrides.get(id));
				if (!noticeNode) continue;

				if (!seenAnyTranscriptComp) {
					this.noticeAnchors.set(comp, null);
					leadingNotices.push(noticeNode);
					continue;
				}

				if (currentAnchorEntryId !== undefined) {
					this.noticeAnchors.set(comp, currentAnchorEntryId);
					pushNoticeAfter(currentAnchorEntryId, noticeNode);
					continue;
				}

				if (this.noticeAnchors.has(comp)) {
					const anchor = this.noticeAnchors.get(comp)!;
					if (anchor === null) {
						leadingNotices.push(noticeNode);
					} else if (visibleEntryIds.has(anchor)) {
						pushNoticeAfter(anchor, noticeNode);
					} else {
						trailingNotices.push(noticeNode);
					}
					continue;
				}

				if (!streamingMessage && i > lastTranscriptIdx && lastVisibleEntryId !== undefined) {
					this.noticeAnchors.set(comp, lastVisibleEntryId);
					pushNoticeAfter(lastVisibleEntryId, noticeNode);
				} else {
					trailingNotices.push(noticeNode);
				}
			}
		}

		// Also include bash commands parked while the agent is streaming (`pendingBashComponents`).
		if (pendingBashComponents && pendingBashComponents.length > 0) {
			for (const comp of pendingBashComponents) {
				if (seenBashComps.has(comp)) continue;
				seenBashComps.add(comp);
				const cachedEntryId = this.bashCompSettledMatch.get(comp);
				if (cachedEntryId !== undefined && visibleEntryIds.has(cachedEntryId)) {
					const bashIdx = settledBashIndexByEntryId.get(cachedEntryId);
					if (bashIdx !== undefined && claimedBashes) claimedBashes[bashIdx] = 1;
					continue;
				}
				const snap = comp.getTspSnapshot();
				const matchedEntryId = snap.status === "running" ? undefined : claimSettledBash(snap);
				if (matchedEntryId !== undefined) {
					this.bashCompSettledMatch.set(comp, matchedEntryId);
				} else {
					liveBashSnapshots.push({
						id: `${prefix}.live.bash.${this.getBashComponentId(comp)}`,
						data: {
							command: snap.command,
							output: snap.output,
							status: snap.status,
							exitCode: snap.exitCode,
							excludeFromContext: snap.excludeFromContext,
							truncated: snap.truncated,
							fullOutputPath: snap.fullOutputPath,
							fullOutputError: snap.fullOutputError,
						},
					});
				}
			}
		}

		const appendAnchoredNotices = (entryId: string): void => {
			const anchored = noticesAfterEntry.get(entryId);
			if (!anchored) return;
			for (const notice of anchored) {
				nodes.push(notice);
				scrollTargets.push({ id: notice.id, approxLines: estimateNodeRows(notice, scrollMetrics) });
			}
		};

		// Only the mounted component distinguishes a live compaction from a replay of the same entries.
		if (showCompactedHistoryNotice) {
			const compaction = visibleEntries.findLast((entry) => entry.type === "compaction");
			if (compaction && compaction !== visibleEntries[0]) {
				const id = `${prefix}.notice.compacted-history`;
				const tokens = compaction.tokensBefore.toLocaleString();
				const text = `Messages before this point (${tokens} tokens) were compacted into the summary below. /tree shows the full history.`;
				const notice: TspNode = {
					id,
					k: "card",
					p: { head: "[earlier messages compacted]", icon: "wand", chatPart: "notice" },
					c: [{ id: `${id}.t`, k: "text", p: { text } }],
				};
				nodes.push(notice);
				scrollTargets.push({ id, approxLines: estimateNodeRows(notice, scrollMetrics) });
			}
		}

		let anyEntryPendingTool = false;
		const toolIdAllocator = createToolIdAllocator();

		for (const entry of visibleEntries) {
			const entryAlias = this.entryAliasByEntry.get(entry);
			const baseId = entryAlias?.tabId === tabId ? entryAlias.aliasId : `${prefix}.e.${entry.id}`;
			const isHighlighted = highlightedPromptId === baseId;
			const entryFoldVer = this.entryFoldVersions.get(baseId) ?? 0;

			const getCached = (
				renderCols?: number,
				entryRenderer?: unknown,
				entryOutputPad?: 0 | 1,
				customToolComponents?: readonly (Component | undefined)[],
				settledToolResults?: readonly (SettledToolResult | undefined)[],
				nestedToolEdits?: readonly (readonly NestedToolEditSnapshot[] | undefined)[],
			): CachedEntryProjection | undefined => {
				const cached = entryCache.get(entry);
				if (
					cached &&
					cached.tabId === tabId &&
					cached.cwd === cwd &&
					cached.showLinkUrls === showLinkUrls &&
					cached.dark === dark &&
					cached.toolOutputExpanded === toolOutputExpanded &&
					cached.hideThinkingBlock === hideThinkingBlock &&
					cached.globalFoldVersion === this.globalFoldVersion &&
					cached.entryFoldVersion === entryFoldVer &&
					cached.highlighted === isHighlighted &&
					cached.scrollWrapCols === scrollMetrics.wrapCols &&
					cached.renderCols === renderCols &&
					cached.entryRenderer === entryRenderer &&
					(entryOutputPad === undefined || cached.outputPad === entryOutputPad) &&
					sameOptionalValues(cached.customToolComponents, customToolComponents) &&
					sameOptionalValues(cached.settledToolResults, settledToolResults) &&
					sameOptionalValues(cached.nestedToolEdits, nestedToolEdits)
				) {
					return cached;
				}
				return undefined;
			};

			const projectEntry = (): void => {
				if (entry.type === "compaction") {
					const cached = getCached();
					if (cached?.node) {
						nodes.push(cached.node);
						settleIds.push(baseId);
						scrollTargets.push(...cached.scrollTargets);
						return;
					}
					const tokensBefore = entry.tokensBefore ?? 0;
					const summary = formatMarkdown(entry.summary ?? "");
					const collapsed = this.isCollapsed(baseId, true);
					const node: TspNode = {
						id: baseId,
						k: "card",
						p: {
							head: `Compacted from ${tokensBefore.toLocaleString()} tokens`,
							icon: "wand",
							collapsible: true,
							collapsed,
							chatPart: "note",
						},
						c: [{ id: `${baseId}.md`, k: "md", p: { text: summary } }],
					};
					const entryTargets: readonly ChatScrollTarget[] = [
						{
							id: baseId,
							approxLines: collapsed ? 3 : Math.max(4, estimateMarkdownRows(summary, scrollMetrics) + 3),
							...(collapsed ? {} : { pinParentId: baseId, pinPlacement: "start" as const }),
						},
					];
					entryCache.set(entry, {
						tabId,
						cwd,
						showLinkUrls,
						dark,
						toolOutputExpanded,
						hideThinkingBlock,
						globalFoldVersion: this.globalFoldVersion,
						entryFoldVersion: entryFoldVer,
						highlighted: isHighlighted,
						scrollWrapCols: scrollMetrics.wrapCols,
						node,
						scrollTargets: entryTargets,
					});
					nodes.push(node);
					settleIds.push(baseId);
					scrollTargets.push(...entryTargets);
					return;
				}

				if (entry.type === "branch_summary") {
					const cached = getCached();
					if (cached?.node) {
						nodes.push(cached.node);
						settleIds.push(baseId);
						scrollTargets.push(...cached.scrollTargets);
						return;
					}
					const collapsed = this.isCollapsed(baseId, true);
					const summary = formatMarkdown(entry.summary);
					const node: TspNode = {
						id: baseId,
						k: "card",
						p: {
							head: "Branch Summary",
							icon: "branch",
							collapsible: true,
							collapsed,
							chatPart: "note",
						},
						c: [{ id: `${baseId}.md`, k: "md", p: { text: summary } }],
					};
					const entryTargets: readonly ChatScrollTarget[] = [
						{
							id: baseId,
							approxLines: collapsed ? 3 : Math.max(4, estimateMarkdownRows(summary, scrollMetrics) + 3),
							...(collapsed ? {} : { pinParentId: baseId, pinPlacement: "start" as const }),
						},
					];
					entryCache.set(entry, {
						tabId,
						cwd,
						showLinkUrls,
						dark,
						toolOutputExpanded,
						hideThinkingBlock,
						globalFoldVersion: this.globalFoldVersion,
						entryFoldVersion: entryFoldVer,
						highlighted: isHighlighted,
						scrollWrapCols: scrollMetrics.wrapCols,
						node,
						scrollTargets: entryTargets,
					});
					nodes.push(node);
					settleIds.push(baseId);
					scrollTargets.push(...entryTargets);
					return;
				}

				if (entry.type === "custom") {
					const renderer = session.extensionRunner?.getEntryRenderer?.(entry.customType);
					if (!renderer) return;
					const cached = getCached(customEntryCols, renderer);
					if (cached && !cached.route?.dirty) {
						if (cached.route) settled.add(cached.route);
						if (cached.node) {
							nodes.push(cached.node);
							settleIds.push(baseId);
							scrollTargets.push(...cached.scrollTargets);
						}
						return;
					}
					let node: TspNode | undefined;
					let route: ChatComponentRoute | undefined;
					let approxLines = 1;
					try {
						const renderedComp =
							cached?.route?.component ??
							renderer(entry, { expanded: toolOutputExpanded, keyText, keyHint }, theme);
						const projected = projectExtensionComponent(
							renderedComp,
							baseId,
							"mpi.custom-entry",
							customEntryCols,
							context,
							scrollMetrics,
						);
						node = projected.node;
						approxLines = projected.approxLines;
						route = projected.route;
						if (route) settled.add(route);
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						node = {
							id: baseId,
							k: "row",
							p: { role: "omp.notice.error", chatPart: "notice", gap: "sm" },
							c: [
								{ id: `${baseId}.ic`, k: "icon", p: { name: "x-circle" } },
								{
									id: `${baseId}.t`,
									k: "text",
									p: { text: `[${entry.customType}] renderer failed: ${message}` },
								},
							],
						};
						approxLines = 2;
					}
					const entryTargets: readonly ChatScrollTarget[] = node
						? [
								{
									id: baseId,
									approxLines,
									...(node.k === "col" ? { pinParentId: baseId, pinPlacement: "start" as const } : {}),
								},
							]
						: [];
					entryCache.set(entry, {
						tabId,
						cwd,
						showLinkUrls,
						dark,
						toolOutputExpanded,
						hideThinkingBlock,
						globalFoldVersion: this.globalFoldVersion,
						entryFoldVersion: entryFoldVer,
						highlighted: isHighlighted,
						scrollWrapCols: scrollMetrics.wrapCols,
						renderCols: customEntryCols,
						entryRenderer: renderer,
						route,
						node,
						scrollTargets: entryTargets,
					});
					if (node) {
						nodes.push(node);
						settleIds.push(baseId);
						scrollTargets.push(...entryTargets);
					}
					return;
				}

				if (entry.type === "custom_message") {
					if (!entry.display) return;
					const messageRenderer = session.extensionRunner?.getMessageRenderer?.(entry.customType);
					const cached = getCached(customEntryCols, messageRenderer, outputPad);
					if (cached?.node && !cached.route?.dirty) {
						if (cached.route) settled.add(cached.route);
						nodes.push(cached.node);
						settleIds.push(baseId);
						scrollTargets.push(...cached.scrollTargets);
						return;
					}

					if (messageRenderer) {
						let node: TspNode | undefined;
						let route: ChatComponentRoute | undefined;
						let approxLines = 1;
						try {
							const message = createCustomMessage(
								entry.customType,
								entry.content,
								entry.display,
								entry.details,
								entry.timestamp,
							);
							const renderedComp =
								cached?.route?.component ??
								messageRenderer(
									message,
									{
										expanded: toolOutputExpanded,
										outputPad: session.settingsManager?.getOutputPad?.() ?? 1,
										keyText,
										keyHint,
									},
									theme,
								);
							const projected = projectExtensionComponent(
								renderedComp,
								baseId,
								"mpi.custom-message",
								customEntryCols,
								context,
								scrollMetrics,
							);
							node = projected.node;
							approxLines = projected.approxLines;
							route = projected.route;
							if (route) settled.add(route);
						} catch {
							node = undefined;
						}

						if (node) {
							const entryTargets: readonly ChatScrollTarget[] = [
								{
									id: baseId,
									approxLines,
									...(node.k === "col" ? { pinParentId: baseId, pinPlacement: "start" as const } : {}),
								},
							];
							entryCache.set(entry, {
								tabId,
								cwd,
								showLinkUrls,
								dark,
								toolOutputExpanded,
								hideThinkingBlock,
								globalFoldVersion: this.globalFoldVersion,
								entryFoldVersion: entryFoldVer,
								highlighted: isHighlighted,
								scrollWrapCols: scrollMetrics.wrapCols,
								renderCols: customEntryCols,
								outputPad,
								entryRenderer: messageRenderer,
								route,
								node,
								scrollTargets: entryTargets,
							});
							nodes.push(node);
							settleIds.push(baseId);
							scrollTargets.push(...entryTargets);
							return;
						}
					}
				}

				if (entry.type === "custom_message") {
					const cached = getCached();
					if (cached?.node) {
						nodes.push(cached.node);
						settleIds.push(baseId);
						scrollTargets.push(...cached.scrollTargets);
						return;
					}
					const text = extractUserText(entry.content);
					const images = extractImages(entry.content);
					const customChildren: TspNode[] = [];
					if (text.length > 0 || images.length === 0) {
						customChildren.push({ id: `${baseId}.md`, k: "md", p: { text: formatMarkdown(text) } });
					}
					if (images.length > 0) {
						customChildren.push({
							id: `${baseId}.imgs`,
							k: "row",
							p: { role: "omp.user.images", gap: "sm" },
							c: images.map((img, idx) => ({
								id: `${baseId}.img.${idx}`,
								k: "image",
								p: {
									blob: this.registerImageBlob(img, context),
									alt: "Attached image",
									actions: { click: "zoom" },
								},
							})),
						});
					}
					const node: TspNode = {
						id: baseId,
						k: "card",
						p: { head: entry.customType, icon: "puzzle", chatPart: "note" },
						c: customChildren,
					};
					const entryTargets: readonly ChatScrollTarget[] = [
						{
							id: baseId,
							approxLines: estimateNodeRows(node, scrollMetrics),
							pinParentId: baseId,
							pinPlacement: "start",
						},
					];
					entryCache.set(entry, {
						tabId,
						cwd,
						showLinkUrls,
						dark,
						toolOutputExpanded,
						hideThinkingBlock,
						globalFoldVersion: this.globalFoldVersion,
						entryFoldVersion: entryFoldVer,
						highlighted: isHighlighted,
						scrollWrapCols: scrollMetrics.wrapCols,
						node,
						scrollTargets: entryTargets,
					});
					nodes.push(node);
					settleIds.push(baseId);
					scrollTargets.push(...entryTargets);
					return;
				}

				if (entry.type !== "message") return;
				const msg = entry.message;

				if (msg.role === "user") {
					const cached = getCached();
					if (cached?.node) {
						if (cached.promptRoute) settled.add(cached.promptRoute);
						nodes.push(cached.node);
						settleIds.push(baseId);
						scrollTargets.push(...cached.scrollTargets);
						if (cached.userMessage) userMessages.push(cached.userMessage);
						return;
					}
					const text = extractUserText(msg.content);
					const images = extractImages(msg.content);
					const foldable = estimateTextRows(text, Math.floor(scrollMetrics.wrapCols * 0.75)) > 8;
					const buttonId = `${baseId}.prompt`;
					const collapsed = foldable && this.isCollapsed(buttonId, true);
					const userChildren: TspNode[] = [
						{
							id: `${baseId}.md`,
							k: "md",
							p: {
								text: formatMarkdown(text),
								...(cwd ? { cwd } : {}),
								...(collapsed ? { role: "mpi.prompt.preview" } : {}),
							},
						},
					];
					let promptRoute: PromptRoute | undefined;
					if (foldable) {
						promptRoute = { kind: "prompt", id: buttonId };
						settled.add(promptRoute);
						userChildren.push({
							id: buttonId,
							k: "button",
							p: {
								role: "mpi.prompt.toggle",
								text: collapsed ? "Show more" : "Show less",
								actions: { click: "toggle-prompt" },
							},
						});
					}
					if (images.length > 0) {
						userChildren.push({
							id: `${baseId}.imgs`,
							k: "row",
							p: { role: "omp.user.images", gap: "sm" },
							c: images.map((img, idx) => ({
								id: `${baseId}.img.${idx}`,
								k: "image",
								p: {
									blob: this.registerImageBlob(img, context),
									alt: "Attached image",
									actions: { click: "zoom" },
								},
							})),
						});
					}
					const node: TspNode = {
						id: baseId,
						k: "card",
						p: {
							role: "omp.user",
							chatPart: "prompt",
							...(isHighlighted ? { mark: "vim-target" } : {}),
						},
						c: userChildren,
					};
					const entryTargets: readonly ChatScrollTarget[] = [
						{
							id: baseId,
							approxLines: estimateNodeRows(node, scrollMetrics),
							pinParentId: baseId,
							pinPlacement: "start",
						},
					];
					const userMessage = { id: baseId, label: text.replace(/\s+/g, " ").trim() };
					entryCache.set(entry, {
						tabId,
						cwd,
						showLinkUrls,
						dark,
						toolOutputExpanded,
						hideThinkingBlock,
						globalFoldVersion: this.globalFoldVersion,
						entryFoldVersion: entryFoldVer,
						highlighted: isHighlighted,
						scrollWrapCols: scrollMetrics.wrapCols,
						node,
						scrollTargets: entryTargets,
						promptRoute,
						userMessage,
					});
					nodes.push(node);
					settleIds.push(baseId);
					scrollTargets.push(...entryTargets);
					userMessages.push(userMessage);
					return;
				}

				if (msg.role === "bashExecution") {
					const cached = getCached();
					if (cached?.node) {
						nodes.push(cached.node);
						settleIds.push(baseId);
						scrollTargets.push(...cached.scrollTargets);
						return;
					}
					const bash = msg as unknown as {
						command: string;
						output: string;
						exitCode?: number;
						cancelled?: boolean;
						excludeFromContext?: boolean;
						truncated?: boolean;
						fullOutputPath?: string;
						fullOutputError?: string;
					};
					const status: BashProjectionData["status"] = bash.cancelled
						? "cancelled"
						: bash.exitCode !== undefined && bash.exitCode !== 0
							? "error"
							: "complete";
					const bashNode = this.projectBashNode(
						baseId,
						{
							command: bash.command,
							output: bash.output || "",
							status,
							exitCode: bash.exitCode,
							excludeFromContext: bash.excludeFromContext,
							truncated: bash.truncated,
							fullOutputPath: bash.fullOutputPath,
							fullOutputError: bash.fullOutputError,
						},
						toolOutputExpanded,
					);
					const entryTargets: readonly ChatScrollTarget[] = [
						{
							id: baseId,
							approxLines: estimateNodeRows(bashNode, scrollMetrics),
							pinParentId: baseId,
							pinPlacement: "start",
						},
					];
					entryCache.set(entry, {
						tabId,
						cwd,
						showLinkUrls,
						dark,
						toolOutputExpanded,
						hideThinkingBlock,
						globalFoldVersion: this.globalFoldVersion,
						entryFoldVersion: entryFoldVer,
						highlighted: isHighlighted,
						scrollWrapCols: scrollMetrics.wrapCols,
						node: bashNode,
						scrollTargets: entryTargets,
					});
					nodes.push(bashNode);
					settleIds.push(baseId);
					scrollTargets.push(...entryTargets);
					return;
				}

				if (msg.role === "assistant") {
					const assistant = msg as AssistantMessage;
					const terminated = assistant.stopReason === "aborted" || assistant.stopReason === "error";
					let hasActiveTool = false;
					let hasPendingTool = false;
					let hasCustomToolComp = false;
					const customToolComponents: (Component | undefined)[] = [];
					const settledToolResults: (SettledToolResult | undefined)[] = [];
					const nestedToolEdits: (readonly NestedToolEditSnapshot[] | undefined)[] = [];
					for (const b of assistant.content) {
						if (b.type !== "toolCall") continue;
						const callId = b.id;
						settledToolResults.push(callId ? toolResults.get(callId) : undefined);
						nestedToolEdits.push(callId ? resolveNestedToolEdits?.(callId) : undefined);
						const live = callId ? activeTools?.get(callId) : undefined;
						if (live) {
							hasActiveTool = true;
							if (live.isPartial) hasPendingTool = true;
						} else if (!terminated && callId && !toolResults.has(callId)) {
							hasPendingTool = true;
						} else if (callId) {
							const customComp = resolveCustomToolComponent?.(callId);
							customToolComponents.push(customComp);
							if (customComp) hasCustomToolComp = true;
						}
					}
					if (hasPendingTool) anyEntryPendingTool = true;

					const cacheable = !hasPendingTool && !hasActiveTool;
					const previous = cacheable
						? getCached(
								hasCustomToolComp ? customEntryCols : undefined,
								undefined,
								undefined,
								customToolComponents,
								settledToolResults,
								nestedToolEdits,
							)?.assistant
						: undefined;
					const cached = previous?.routes.some((route) => route.dirty) ? undefined : previous;
					let projection: AssistantProjection;
					if (cached) {
						// Reserve canonical tool IDs even when reusing a cached assistant entry so later
						// duplicate call IDs in the same transcript remain distinct.
						for (const b of assistant.content) {
							if (b.type === "toolCall" && b.id) {
								allocateToolId(toolIdAllocator, prefix, baseId, b.id, 0);
							}
						}
						projection = cached;
					} else {
						projection = this.projectAssistantMessage(
							session,
							prefix,
							baseId,
							assistant,
							false,
							toolResults,
							activeTools,
							resolveFinishedTool,
							resolveCustomToolComponent,
							resolveNestedToolEdits,
							toolOutputExpanded,
							hideThinkingBlock,
							formatMarkdown,
							context,
							scrollMetrics,
							toolIdAllocator,
						);
					}
					if (cacheable && !cached) {
						entryCache.set(entry, {
							tabId,
							cwd,
							showLinkUrls,
							dark,
							toolOutputExpanded,
							hideThinkingBlock,
							globalFoldVersion: this.globalFoldVersion,
							entryFoldVersion: entryFoldVer,
							highlighted: isHighlighted,
							scrollWrapCols: scrollMetrics.wrapCols,
							renderCols: hasCustomToolComp ? customEntryCols : undefined,
							customToolComponents,
							settledToolResults,
							nestedToolEdits,
							assistant: projection,
							scrollTargets: projection.scrollTargets,
						});
					}
					for (const route of projection.routes) settled.add(route);
					for (const node of projection.nodes) {
						nodes.push(node);
						if (!hasPendingTool) settleIds.push(node.id);
					}
					scrollTargets.push(...projection.scrollTargets);
				}
			};

			projectEntry();
			appendAnchoredNotices(entry.id);
		}

		// Snapshot the settled prefix before appending ephemeral streaming / live nodes so
		// subsequent streaming token deltas reuse the settled history without re-walking entries.
		const hasNoticesOrLiveBash =
			leadingNotices.length > 0 ||
			trailingNotices.length > 0 ||
			noticesAfterEntry.size > 0 ||
			liveBashSnapshots.length > 0;
		const canCacheSettledPrefix =
			branchCacheable && !hasActiveTools && !hasPendingBash && !anyEntryPendingTool && !hasNoticesOrLiveBash;
		let cachedSettledResult: ChatProjectionResult | undefined;
		let cachedSettledEndsInWorkRun = false;
		let cachedSettledActiveWorkTailNodeId: string | undefined;
		let cachedSettledTrailingWorkSteps = 0;
		let cachedSettledTrailingWorkImages = 0;
		let settledToolCallCounts: Map<string, number> | undefined;
		if (canCacheSettledPrefix && streamingMessage && nodes.length > 0) {
			settledToolCallCounts = new Map(toolIdAllocator.seen);
			const settledNodes = [...nodes];
			let settledTopClearance: string | undefined;
			if (clearanceRows > 0) {
				settledTopClearance = `${prefix}.tabbar.clearance`;
				settledNodes.unshift({
					id: settledTopClearance,
					k: "spacer",
					p: {
						role: "mpi.tabbar.clearance",
						...(clearanceRows > 1 ? { mark: `rows-${Math.min(clearanceRows, 5)}` } : {}),
					},
				});
			}
			const settledWorkFold = classifyWorkFoldNodes(settledNodes, scrollMetrics);
			cachedSettledEndsInWorkRun = settledWorkFold.endsInWorkRun;
			cachedSettledActiveWorkTailNodeId = settledWorkFold.activeWorkTailNodeId;
			cachedSettledTrailingWorkSteps = settledWorkFold.trailingWorkSteps;
			cachedSettledTrailingWorkImages = settledWorkFold.trailingWorkImages;
			cachedSettledResult = {
				nodes: settledNodes,
				settleIds: [...settleIds],
				scrollTargets: annotateWorkFoldTargets([...scrollTargets], settledWorkFold),
				userMessages: [...userMessages],
				topClearanceNodeId: settledTopClearance,
				tailRevealNodeId: resolveTailRevealNodeId(settledNodes, settledWorkFold),
				...(settledWorkFold.trailingGapRows > 0 ? { trailingGapRows: settledWorkFold.trailingGapRows } : {}),
				...(settledWorkFold.trailingGapPx > 0 ? { trailingGapPx: settledWorkFold.trailingGapPx } : {}),
			};
		}

		if (streamingMessage) {
			const streamBaseId = this.resolveActiveStreamBaseId(
				tabId,
				prefix,
				branchIndex.sessionManager,
				lastVisibleEntryId,
				streamingMessage,
			);
			const stream = this.projectAssistantMessage(
				session,
				prefix,
				streamBaseId,
				streamingMessage,
				true,
				toolResults,
				activeTools,
				resolveFinishedTool,
				resolveCustomToolComponent,
				resolveNestedToolEdits,
				toolOutputExpanded,
				hideThinkingBlock,
				formatMarkdown,
				context,
				scrollMetrics,
				toolIdAllocator,
				streamCallIds,
			);
			for (const route of stream.routes) live.add(route);
			nodes.push(...stream.nodes);
			scrollTargets.push(...stream.scrollTargets);
		}

		// Any active tool not yet attached to a message block.
		if (activeTools && activeTools.size > 0) {
			let unattachedIdx = 0;
			for (const [callId, active] of activeTools) {
				if (entryIdByToolCallId.has(callId) || streamCallIds.has(callId)) continue;
				const toolId = allocateToolId(toolIdAllocator, prefix, prefix, callId, unattachedIdx++);
				const stableStart = this.resolveStableToolStartedAt(toolId, active.startedAtMs);
				const snapshot = stableStart !== active.startedAtMs ? { ...active, startedAtMs: stableStart } : active;
				const routes: ChatRoute[] = [];
				const node = this.projectToolNode(
					session,
					toolId,
					routes,
					snapshot,
					toolOutputExpanded,
					context,
					undefined,
					resolveNestedToolEdits?.(callId),
				);
				const toolNode = this.withToolArguments(node, routes, () => snapshot.args);
				for (const route of routes) live.add(route);
				nodes.push(toolNode);
				scrollTargets.push({
					id: toolId,
					approxLines: estimateNodeRows(toolNode, scrollMetrics),
					...(toolNode.p?.collapsed ? {} : { pinParentId: toolId, pinPlacement: "end" as const }),
				});
			}
		}

		// Live / running / streaming-parked `!` and `!!` bash commands.
		for (const liveBash of liveBashSnapshots) {
			const bashNode = this.projectBashNode(liveBash.id, liveBash.data, toolOutputExpanded);
			nodes.push(bashNode);
			scrollTargets.push({
				id: liveBash.id,
				approxLines: estimateNodeRows(bashNode, scrollMetrics),
				pinParentId: liveBash.id,
				pinPlacement: "start",
			});
		}

		let topClearanceNodeId: string | undefined;
		const isEmptyWelcome = nodes.length === 0;
		// Empty transcript: render Tern's `omp.welcome` card so the floating composer seats naturally.
		if (isEmptyWelcome) {
			const displayCwd = formatCwdForFooter(cwd, os.homedir());
			const welcomeCwd = compactWorkdir(displayCwd, Math.max(16, Math.min(64, customEntryCols - 8)));
			nodes.push({
				id: `${prefix}.welcome`,
				k: "card",
				p: {
					role: "omp.welcome",
					chatPart: "welcome",
					variant: "bare",
				},
				c: [
					{
						id: `${prefix}.welcome.title`,
						k: "text",
						p: {
							role: "omp.welcome.wordmark",
							text: version ? `MixCode Pi v${version}` : "MixCode Pi",
						},
					},
					{
						id: `${prefix}.welcome.tip`,
						k: "button",
						p: {
							role: "omp.welcome.tip-text",
							icon: "folder",
							text: welcomeCwd,
							size: "sm",
							variant: "quiet",
							title: `Change working directory: ${cwd}`,
							actions: { click: "open-workdir" },
						},
					},
				],
			});
			// On an empty chat, keep any explicit notices (e.g. `/hotkeys` or warnings) below welcome,
			// while suppressing trivial "New session started" banners so empty chat stays clean.
			for (const notice of [...leadingNotices, ...trailingNotices]) {
				const textChild = notice.c?.find((c) => c.k === "text")?.p?.text ?? notice.p?.text;
				if (typeof textChild === "string" && /^✓?\s*new session started$/i.test(textChild.trim())) {
					continue;
				}
				nodes.push(notice);
			}
		} else {
			// Preserve chronological placement: leading notices stay above entries (skipping redundant
			// startup "New session started" once messages exist), trailing notices appear at the end.
			const filteredLeading = leadingNotices.filter((notice) => {
				const textChild = notice.c?.find((c) => c.k === "text")?.p?.text ?? notice.p?.text;
				return !(typeof textChild === "string" && /^✓?\s*new session started$/i.test(textChild.trim()));
			});
			if (filteredLeading.length > 0) {
				nodes.unshift(...filteredLeading);
			}
			if (trailingNotices.length > 0) {
				nodes.push(...trailingNotices);
			}
		}

		// Reserve top clearance below the floating Multi-Tab bar so scrolled-to-top messages
		// and non-fresh welcome cards (phone, Spine/Console, or empty tabs with notices) are
		// never hidden behind it. Left unsettled so retention never evicts the spacer.
		if (clearanceRows > 0) {
			topClearanceNodeId = `${prefix}.tabbar.clearance`;
			nodes.unshift({
				id: topClearanceNodeId,
				k: "spacer",
				p: {
					role: "mpi.tabbar.clearance",
					...(clearanceRows > 1 ? { mark: `rows-${Math.min(clearanceRows, 5)}` } : {}),
				},
			});
		}

		const workFold = classifyWorkFoldNodes(nodes, scrollMetrics);
		const result: ChatProjectionResult = {
			nodes,
			settleIds,
			scrollTargets: annotateWorkFoldTargets(scrollTargets, workFold),
			userMessages,
			topClearanceNodeId,
			tailRevealNodeId: resolveTailRevealNodeId(nodes, workFold),
			...(workFold.trailingGapRows > 0 ? { trailingGapRows: workFold.trailingGapRows } : {}),
			...(workFold.trailingGapPx > 0 ? { trailingGapPx: workFold.trailingGapPx } : {}),
		};

		if (canCacheSettledPrefix && (!streamingMessage || cachedSettledResult)) {
			this.settledProjectionCache.set(tabId, {
				sessionManager: branchIndex.sessionManager,
				sessionId: branchIndex.sessionId,
				leafId: branchIndex.leafId,
				entryCount: branchIndex.entryCount,
				tabId,
				version,
				resolveCustomToolComponent,
				hasNestedToolEditsResolver: Boolean(resolveNestedToolEdits),
				cwd,
				showLinkUrls,
				toolOutputExpanded,
				hideThinkingBlock,
				highlightedPromptId,
				clearanceRows,
				noticeCols,
				customEntryCols,
				scrollWrapCols: scrollMetrics.wrapCols,
				dark,
				foldRevision: this.foldRevision,
				customRenderers,
				customMessageRenderers,
				outputPad,
				chatContainerSnapshot: chatContainerChildren ? [...chatContainerChildren] : [],
				isEmptyWelcome: streamingMessage ? false : isEmptyWelcome,
				endsInWorkRun: cachedSettledResult ? cachedSettledEndsInWorkRun : workFold.endsInWorkRun,
				activeWorkTailNodeId: cachedSettledResult
					? cachedSettledActiveWorkTailNodeId
					: workFold.activeWorkTailNodeId,
				trailingWorkSteps: cachedSettledResult ? cachedSettledTrailingWorkSteps : workFold.trailingWorkSteps,
				trailingWorkImages: cachedSettledResult ? cachedSettledTrailingWorkImages : workFold.trailingWorkImages,
				toolCallCounts: settledToolCallCounts ?? new Map(toolIdAllocator.seen),
				result: cachedSettledResult ?? result,
			});
			while (this.settledProjectionCache.size > MAX_SETTLED_PROJECTION_TABS) {
				const oldestTabId = this.settledProjectionCache.keys().next().value;
				if (oldestTabId === undefined) break;
				this.settledProjectionCache.delete(oldestTabId);
			}
		}

		return result;
	}

	private projectBashNode(baseId: string, bash: BashProjectionData, toolOutputExpanded: boolean): TspNode {
		const isRunning = bash.status === "running";
		const isError = bash.status === "error";
		const isCancelled = bash.status === "cancelled";
		const tone = isRunning
			? "pending"
			: isCancelled
				? "warning"
				: isError
					? "error"
					: bash.excludeFromContext
						? "muted"
						: "neutral";

		// Always use `code` (`lang: "bash"`) for the command segment: Tern's `shell` kind requires
		// pi-shell's compiled `ShellVizPresentation` payload (`presentation`), not raw command text.
		const runChildren: TspNode[] = [{ id: `${baseId}.cmd`, k: "code", p: { lang: "bash", text: bash.command } }];

		if (bash.output.length > 0) {
			runChildren.push({
				id: `${baseId}.out`,
				k: "ansi",
				p: {
					text: bash.output,
					follow: true,
					...(isRunning ? { max: { h: "16lines" } } : !toolOutputExpanded ? { preview: { lines: 12 } } : {}),
				},
			});
		} else if (isRunning) {
			runChildren.push({
				id: `${baseId}.wait`,
				k: "row",
				p: { role: "mpi.bash.wait", gap: "sm", align: "center" },
				c: [
					{ id: `${baseId}.wait.sp`, k: "spinner", p: { tone: "accent" } },
					{ id: `${baseId}.wait.tx`, k: "text", p: { text: "Running…", tone: "muted", wrap: "none" } },
				],
			});
		}

		const footChildren: TspNode[] = [];
		const stateText = isRunning ? "Running" : isCancelled ? "Cancelled" : isError ? "Failed" : "Done";
		footChildren.push({
			id: `${baseId}.st`,
			k: "text",
			p: {
				role: "omp.run.state",
				tone: isRunning ? "pending" : isCancelled ? "warning" : isError ? "error" : "success",
				text: stateText,
			},
		});
		if (bash.excludeFromContext) {
			footChildren.push({
				id: `${baseId}.noctx`,
				k: "badge",
				p: { text: "!! no context", tone: "muted" },
			});
		}
		const facts: string[] = [];
		if (bash.exitCode !== undefined && !isRunning) {
			facts.push(`exit ${bash.exitCode}`);
		}
		if (bash.truncated) {
			facts.push(bashTruncationNote({ fullOutputPath: bash.fullOutputPath, fullOutputError: bash.fullOutputError }));
		}
		if (facts.length > 0) {
			footChildren.push({
				id: `${baseId}.fc`,
				k: "text",
				p: { role: "omp.run.facts", text: facts.join(" · "), tone: "muted" },
			});
		}
		if (isRunning) {
			footChildren.push({ id: `${baseId}.sp`, k: "spacer", p: { size: "xs", grow: 1 } });
			footChildren.push({
				id: `${baseId}.cancel`,
				k: "button",
				p: {
					text: "Cancel",
					icon: "x",
					size: "sm",
					variant: "quiet",
					role: "mpi.bash.cancel",
					title: "Cancel command (Esc)",
					actions: { click: "stop-turn" },
				},
			});
		}
		runChildren.push({
			id: `${baseId}.foot`,
			k: "row",
			p: { role: "omp.run.foot", gap: "sm" },
			c: footChildren,
		});

		// Render user `!`/`!!` commands as standalone `omp.jobs.run` blocks (not `k: "tool"`),
		// so Tern's work-fold never hides user-initiated shell commands under "Ran N commands".
		return {
			id: baseId,
			k: "col",
			p: {
				role: "omp.jobs.run",
				tone,
			},
			c: runChildren,
		};
	}

	private projectAssistantMessage(
		session: AgentSession,
		prefix: string,
		baseId: string,
		message: AssistantMessage,
		isStreaming: boolean,
		toolResults: ReadonlyMap<string, SettledToolResult>,
		activeTools: ReadonlyMap<string, ActiveToolSnapshot> | undefined,
		resolveFinishedTool: ((callId: string) => ActiveToolSnapshot | undefined) | undefined,
		resolveCustomToolComponent: ((callId: string) => Component | undefined) | undefined,
		resolveNestedToolEdits: ((callId: string) => readonly NestedToolEditSnapshot[] | undefined) | undefined,
		toolOutputExpanded: boolean,
		hideThinkingBlock: boolean,
		formatMarkdown: (source: string) => string,
		context: TspRenderContext,
		scrollMetrics: TspScrollMetrics,
		toolIdAllocator: ToolIdAllocator,
		renderedCallIds?: Set<string>,
	): AssistantProjection {
		const routes: ChatRoute[] = [];
		const nodes: TspNode[] = [];
		const scrollTargets: ChatScrollTarget[] = [];
		let children: TspNode[] = [];
		let part = 0;
		const reads: ReadStep[] = [];
		const flushReads = () => {
			if (reads.length === 0) return;
			const readNode =
				reads.length === 1
					? reads[0]!.node
					: this.projectReadGroup(reads, toolOutputExpanded, message.timestamp, scrollMetrics.cwd);
			const node = this.withToolArguments(readNode, routes, () =>
				reads.length === 1 ? reads[0]!.tool.args : reads.map((read) => read.tool.args),
			);
			nodes.push(node);
			scrollTargets.push({
				id: node.id,
				approxLines: estimateNodeRows(node, scrollMetrics),
				...(node.p?.collapsed ? {} : { pinParentId: node.id, pinPlacement: "end" as const }),
			});
			reads.length = 0;
		};
		// Only tools directly under main participate in Tern's Fold work and Fold finished work.
		const flushReply = () => {
			const id = part === 0 ? baseId : `${baseId}.part.${part}`;
			part++;
			nodes.push({
				id,
				k: "col",
				p: {
					role: "omp.assistant",
					chatPart: "reply",
					at: message.timestamp,
					...(message.stopReason === "aborted" ? { interrupted: true } : {}),
				},
				c: children,
			});
			let leadingThoughtRows = 0;
			let answerRows = 0;
			let seenAnswer = false;
			const childRows = children.map((child) => estimateNodeRows(child, scrollMetrics));
			for (let idx = 0; idx < children.length; idx++) {
				const child = children[idx]!;
				const r = childRows[idx]!;
				if (!seenAnswer && child.p?.chatPart === "thought") {
					// Collapsed thoughts are either pulled into Tern's `sf-work-head` or take only ~1 row;
					// only reserve a leading fraction when an expanded thought actually sits above the answer.
					if (!child.p?.collapsed) leadingThoughtRows += r;
				} else {
					seenAnswer = true;
					answerRows += r;
				}
			}
			const pinMinFraction =
				leadingThoughtRows > 0 && answerRows > 0
					? Math.min(0.85, leadingThoughtRows / (leadingThoughtRows + answerRows))
					: undefined;
			for (let idx = 0; idx < children.length; idx++) {
				const child = children[idx]!;
				const isThought = child.p?.chatPart === "thought";
				scrollTargets.push({
					id: child.id,
					approxLines: childRows[idx]!,
					...(isThought
						? {}
						: {
								pinParentId: id,
								pinPlacement: "before-first-answer" as const,
								...(pinMinFraction !== undefined ? { pinMinFraction } : {}),
							}),
				});
			}
			if (children.length === 0) scrollTargets.push({ id, approxLines: 3 });
			children = [];
		};
		let textIdx = 0;
		let thinkIdx = 0;
		let toolCallIdx = 0;
		const terminated = message.stopReason === "aborted" || message.stopReason === "error";

		for (let blockPos = 0; blockPos < message.content.length; blockPos++) {
			const block = message.content[blockPos]!;
			if (block.type === "thinking") {
				const thinkingBlock = block as ThinkingContent;
				const thinking = thinkingBlock.thinking ?? "";
				const thinkId = `${baseId}.think.${thinkIdx++}`;
				if (!thinking.trim()) continue;
				flushReads();
				const hasLaterBlock = blockPos < message.content.length - 1;
				let timing = this.thinkTimingByBlock.get(thinkingBlock);
				if (isStreaming) {
					if (!timing) {
						timing = { startedAtMs: Date.now() };
						this.thinkTimingByBlock.set(thinkingBlock, timing);
					}
					if (hasLaterBlock && timing.tookMs === undefined) {
						timing.tookMs = Math.max(0, Date.now() - timing.startedAtMs);
					}
				} else if (timing && timing.tookMs === undefined) {
					timing.tookMs = Math.max(0, Date.now() - timing.startedAtMs);
				}
				const thoughtTook = !isStreaming && timing?.tookMs && timing.tookMs > 0 ? timing.tookMs : undefined;
				const collapsed = this.isCollapsed(thinkId, hideThinkingBlock);
				children.push({
					id: thinkId,
					k: "section",
					p: {
						head: isStreaming ? "Thinking…" : "Thought",
						role: isStreaming ? "omp.thinking.live" : "omp.thinking",
						collapsible: true,
						collapsed,
						chatPart: "thought",
						...(isStreaming ? { live: true } : {}),
						...(thoughtTook !== undefined ? { took: thoughtTook } : {}),
					},
					c: [{ id: `${thinkId}.md`, k: "md", p: { text: formatMarkdown(thinking) } }],
				});
			} else if (block.type === "text") {
				const text = formatMarkdown((block as TextContent).text ?? "");
				if (text.length === 0) continue;
				flushReads();
				const blockIdx = textIdx++;
				const mdCwd = scrollMetrics.cwd;
				if (isStreaming) {
					children.push({
						id: `${baseId}.md.${blockIdx}`,
						k: "md",
						p: {
							text,
							icons: true,
							stream: true,
							...(mdCwd ? { cwd: mdCwd } : {}),
						},
					});
				} else {
					const chunks = splitMarkdownForScroll(text);
					for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
						children.push({
							id: cIdx === 0 ? `${baseId}.md.${blockIdx}` : `${baseId}.md.${blockIdx}.c${cIdx}`,
							k: "md",
							p: {
								text: chunks[cIdx]!,
								icons: true,
								...(mdCwd ? { cwd: mdCwd } : {}),
							},
						});
					}
				}
			} else if (block.type === "toolCall") {
				const call = block as ToolCall;
				const currentIdx = toolCallIdx++;
				if (call.id) renderedCallIds?.add(call.id);

				const toolId = allocateToolId(toolIdAllocator, prefix, baseId, call.id, currentIdx);
				if (!isStreaming) {
					this.toolEntryBaseIdByNodeId.set(toolId, baseId);
				}
				const live = call.id ? activeTools?.get(call.id) : undefined;
				const settledResult = call.id ? toolResults.get(call.id) : undefined;
				// Bridge the gap between `tool_execution_end` (`pendingTools.delete`) and `message_end(toolResult)`.
				const finishedBridge = !live && !settledResult && call.id ? resolveFinishedTool?.(call.id) : undefined;
				const baseSnapshot = live ?? finishedBridge;
				const unexecutedTerminated = terminated && !settledResult && !baseSnapshot;
				const rawStartedAtMs = baseSnapshot ? baseSnapshot.startedAtMs : settledResult?.startedAtMs;
				const startedAtMs = this.resolveStableToolStartedAt(toolId, rawStartedAtMs);
				const settledCustomComp =
					!baseSnapshot && settledResult && call.id ? resolveCustomToolComponent?.(call.id) : undefined;
				const snapshot: ActiveToolSnapshot = baseSnapshot
					? startedAtMs !== baseSnapshot.startedAtMs
						? { ...baseSnapshot, startedAtMs }
						: baseSnapshot
					: {
							toolCallId: call.id,
							toolName: call.name,
							args: call.arguments,
							isPartial: !settledResult && !terminated,
							startedAtMs,
							durationMs: settledResult?.durationMs,
							isError: unexecutedTerminated ? true : (settledResult?.isError ?? false),
							resultText: unexecutedTerminated
								? message.errorMessage || (message.stopReason === "aborted" ? "Operation aborted" : "Error")
								: settledResult?.text,
							images: settledResult?.images,
							details: settledResult?.details,
							...(settledCustomComp ? { customComponent: settledCustomComp } : {}),
						};
				if (children.length > 0) flushReply();
				const summary = summarizeToolTarget(session, snapshot);
				const nestedEdits = call.id ? resolveNestedToolEdits?.(call.id) : undefined;
				const tool = this.projectToolNode(
					session,
					toolId,
					routes,
					snapshot,
					toolOutputExpanded,
					context,
					summary,
					nestedEdits,
				);
				if (
					snapshot.toolName === "read" &&
					!snapshot.customComponent &&
					(!summary.path || !summary.path.includes("://"))
				) {
					reads.push({ node: tool, target: summary.target, path: summary.path, tool: snapshot });
				} else {
					flushReads();
					const node = this.withToolArguments(tool, routes, () => snapshot.args);
					nodes.push(node);
					scrollTargets.push({
						id: toolId,
						approxLines: estimateNodeRows(node, scrollMetrics),
						...(node.p?.collapsed ? {} : { pinParentId: toolId, pinPlacement: "end" as const }),
					});
				}
			}
		}

		flushReads();
		if (message.stopReason === "error" && message.errorMessage) {
			children.push({
				id: `${baseId}.err`,
				k: "card",
				p: { head: "Error", icon: "x-circle", tone: "error", role: "omp.error" },
				c: [
					{
						id: `${baseId}.err.t`,
						k: "text",
						p: { text: message.errorMessage, role: "omp.error.message" },
					},
				],
			});
		}

		if (children.length > 0 || message.stopReason === "aborted") flushReply();
		return { nodes, scrollTargets, routes };
	}

	private withToolArguments(node: TspNode, routes: ChatRoute[], getArgs: () => unknown): TspNode {
		if (node.p?.target === undefined) return node;
		const open = this.openArguments.has(node.id);
		routes.push({ kind: "arguments", id: node.id });
		const p = {
			...node.p,
			mark: open ? "arguments-open" : "arguments-closed",
			tools: [{ id: "arguments", label: "{ }" }],
		};
		if (!open) return { ...node, p };
		const id = `${node.id}.arguments`;
		let content: TspNode;
		try {
			const json = JSON.stringify(getArgs(), null, 2);
			content = { id, k: "md", p: { text: `\`\`\`json\n${json}\n\`\`\``, icons: true, head: "always" } };
		} catch {
			content = { id, k: "text", p: { text: "Cannot display arguments as JSON.", tone: "error" } };
		}
		return { ...node, p: { ...p, collapsed: false }, c: [content, ...(node.c ?? [])] };
	}

	private projectReadGroup(
		reads: readonly ReadStep[],
		expanded: boolean,
		timestamp: number,
		cwd: string | undefined,
	): TspNode {
		const first = reads[0]!;
		const paths = [...new Set(reads.map((read) => read.path).filter((p): p is string => Boolean(p)))];
		const groupTarget = paths.length > 0 ? readGroupTarget(paths) : undefined;
		const groupTargetKind = paths.length === 1 ? "path" : paths.length > 1 ? "text" : undefined;
		const failed = reads.some((read) => read.tool.isError);
		const running = reads.some((read) => read.tool.isPartial);
		let minStart: number | undefined;
		let maxEnd: number | undefined;
		let summedDuration = 0;
		let hasDuration = false;
		for (const read of reads) {
			const start = read.tool.startedAtMs;
			const dur = read.tool.durationMs;
			if (start !== undefined && (minStart === undefined || start < minStart)) minStart = start;
			if (dur !== undefined) {
				hasDuration = true;
				summedDuration += dur;
				if (start !== undefined) {
					const end = start + dur;
					if (maxEnd === undefined || end > maxEnd) maxEnd = end;
				}
			}
		}
		const groupAt = minStart ?? timestamp;
		const groupAgeKey = `${first.node.id}#group`;
		const groupAge = running && minStart !== undefined ? this.resolveLiveToolAge(groupAgeKey, minStart) : undefined;
		if (!running) this.liveToolAges.delete(groupAgeKey);
		const groupTook =
			!running && hasDuration
				? minStart !== undefined && maxEnd !== undefined && maxEnd >= minStart
					? maxEnd - minStart
					: summedDuration
				: undefined;
		const sections = reads.map((read): TspNode => {
			const { node, tool } = read;
			const id = `${node.id}.file`;
			const tone = tool.isError ? "error" : tool.isPartial ? "pending" : undefined;
			const hasBody = Boolean(node.c?.length);
			// Keep `k: "section"` from pending through done so arriving read output appends in place instead of del+add.
			return {
				id,
				k: "section",
				p: {
					head: readSectionHead(read, cwd),
					...(tone ? { tone } : {}),
					collapsible: hasBody,
					collapsed: hasBody ? this.isCollapsed(id, !expanded && !tool.isError) : true,
				},
				...(hasBody ? { c: node.c } : {}),
			};
		});
		const groupCollapsed = this.isCollapsed(first.node.id, !expanded && !failed);
		return {
			id: first.node.id,
			k: "tool",
			p: {
				name: "read",
				title: "Read",
				role: "omp.tool.read",
				frame: "inline",
				access: "read",
				...(groupTarget ? { target: groupTarget, targetKind: groupTargetKind } : {}),
				status: failed ? "error" : running ? "running" : "done",
				at: groupAt,
				...(groupAge !== undefined ? { age: groupAge } : {}),
				...(groupTook !== undefined ? { took: groupTook } : {}),
				collapsible: true,
				collapsed: groupCollapsed,
			},
			c: sections,
		};
	}

	private projectToolNode(
		session: AgentSession,
		toolId: string,
		routes: ChatRoute[],
		tool: ActiveToolSnapshot,
		toolOutputExpanded: boolean,
		context: TspRenderContext,
		summary = summarizeToolTarget(session, tool),
		nestedEdits?: readonly NestedToolEditSnapshot[],
	): TspNode {
		const status = tool.isPartial ? "running" : tool.isError ? "error" : "done";
		const tone = tool.isPartial ? "pending" : tool.isError ? "error" : "success";
		const collapsed = this.isCollapsed(toolId, !toolOutputExpanded);
		const bodyChildren: TspNode[] = [];
		const { target, targetKind, command, path: filePath } = summary;
		const isShell = isShellToolName(tool.toolName);
		const isBuiltInRead =
			tool.toolName === "read" && !tool.customComponent && (!filePath || !filePath.includes("://"));
		let diffMeta = summary.meta;

		if (tool.customComponent) {
			const comp = tool.customComponent;
			const cols = Math.max(20, Math.min(context.cols - 8, 92));
			try {
				const body = customToolBody(comp, tool.resultText);
				if (body) {
					const projected = projectChatComponent(body, toolId, cols, context);
					for (const child of projected.nodes) bodyChildren.push(child);
					if (projected.route) routes.push(projected.route);
				}
			} catch {
				bodyChildren.length = 0;
			}
			if (bodyChildren.length === 0) {
				const lines = trimOuterBlankRows(sanitizeTuiRows(comp.render(cols)));
				if (lines.length > 0) {
					bodyChildren.push({ id: `${toolId}.rows`, k: "rows", p: { lines, cols } });
				}
			}
		} else {
			const diffText =
				typeof tool.details?.patch === "string" && tool.details.patch.length > 0
					? tool.details.patch
					: typeof tool.details?.diff === "string" && tool.details.diff.length > 0
						? tool.details.diff
						: undefined;
			const writeContent =
				tool.toolName === "write" && !tool.isError && filePath && tool.args && typeof tool.args === "object"
					? (tool.args as Record<string, unknown>).content
					: undefined;
			if (diffText) {
				const cleanDiff = stripAnsi(diffText);
				diffMeta = formatDiffStatMeta(countDiffChanges(cleanDiff));
				bodyChildren.push({
					id: `${toolId}.diff`,
					k: "diff",
					p: {
						text: cleanDiff,
						...(filePath ? { path: filePath } : {}),
					},
				});
			} else if (typeof writeContent === "string") {
				const writtenLines = splitFileLines(writeContent);
				if (writtenLines.length > 0) {
					diffMeta = [`+${writtenLines.length}`];
					bodyChildren.push({
						id: `${toolId}.diff`,
						k: "diff",
						p: {
							path: filePath,
							hunks: [{ oldStart: 0, newStart: 1, lines: writtenLines.map((line) => `+${line}`) }],
							...(tool.isPartial ? { stream: true } : {}),
						},
					});
				} else if (tool.resultText) {
					bodyChildren.push({
						id: `${toolId}.out`,
						k: "text",
						p: { text: tool.resultText, tone: "muted" },
					});
				}
			} else if (tool.resultText) {
				if (isBuiltInRead && tool.images && tool.images.length > 0) {
					bodyChildren.push({
						id: `${toolId}.out`,
						k: "text",
						p: { text: tool.resultText, tone: "muted" },
					});
				} else {
					const lang = isShell ? undefined : inferLangFromPath(filePath);
					bodyChildren.push({
						id: `${toolId}.out`,
						k: isShell ? "ansi" : "code",
						p: {
							text: tool.resultText,
							...(isShell ? { follow: true } : {}),
							...(isShell && this.openArguments.has(toolId) ? { max: { h: "6lines" } } : {}),
							...(lang ? { lang } : {}),
							...(filePath && !isShell ? { path: filePath } : {}),
						},
					});
				}
			}
		}

		if (tool.images && tool.images.length > 0) {
			const imgAlt =
				tool.toolName === "read" && filePath
					? filePath
					: filePath
						? `${tool.toolName}: ${filePath}`
						: `${tool.toolName} image`;
			for (let i = 0; i < tool.images.length; i++) {
				const img = tool.images[i]!;
				const blobId = this.registerImageBlob(img, context);
				bodyChildren.push({
					id: `${toolId}.img.${i}`,
					k: "image",
					p: { blob: blobId, alt: imgAlt, actions: { click: "zoom" } },
				});
			}
		}

		if (nestedEdits && nestedEdits.length > 0) {
			for (let i = 0; i < nestedEdits.length; i++) {
				const nested = nestedEdits[i]!;
				const nestedId = `${toolId}.nested.${i}`;
				const nestedSnapshot: ActiveToolSnapshot = {
					toolCallId: nested.toolCallId,
					toolName: nested.toolName,
					args: nested.args,
					isPartial: false,
					isError: false,
					durationMs: nested.durationMs,
					details: nested.details,
				};
				const nestedNode = this.projectToolNode(
					session,
					nestedId,
					routes,
					nestedSnapshot,
					toolOutputExpanded,
					context,
				);
				if (nestedNode.c?.some((child) => child.k === "diff")) {
					bodyChildren.push(this.withToolArguments(nestedNode, routes, () => nested.args));
				}
			}
		}

		const exitCode =
			typeof tool.details?.exitCode === "number"
				? tool.details.exitCode
				: isShell && tool.isError
					? parseShellExitCode(tool.resultText)
					: undefined;
		const hasNestedDiff = bodyChildren.some((child) => child.k === "tool");
		const title = TOOL_VERB_TITLES[tool.toolName] ?? tool.toolName;
		const access = TOOL_ACCESS_KINDS[tool.toolName] ?? (hasNestedDiff ? "write" : undefined);
		const preview =
			bodyChildren.length === 0 || isBuiltInRead
				? undefined
				: isShell
					? { tail: 6 }
					: tool.isPartial && tool.customComponent
						? { lines: RUNNING_CUSTOM_TOOL_PREVIEW_LINES }
						: { lines: 6 };
		let age: number | undefined;
		if (tool.isPartial) {
			if (tool.startedAtMs !== undefined) {
				age = this.resolveLiveToolAge(toolId, tool.startedAtMs);
			}
		} else {
			this.liveToolAges.delete(toolId);
		}
		return {
			id: toolId,
			k: "tool",
			p: {
				name: tool.toolName,
				title,
				...(isBuiltInRead ? { role: "omp.tool.read", frame: "inline" } : {}),
				...(access ? { access } : {}),
				...(target !== undefined ? { target, targetKind } : {}),
				...(diffMeta ? { meta: diffMeta } : {}),
				...(command ? { command } : {}),
				...(exitCode !== undefined && exitCode !== 0 ? { exit: exitCode } : {}),
				status,
				tone,
				collapsible: true,
				collapsed,
				...(preview ? { preview } : {}),
				...(tool.startedAtMs !== undefined ? { at: tool.startedAtMs } : {}),
				...(age !== undefined ? { age } : {}),
				...(!tool.isPartial && tool.durationMs !== undefined ? { took: tool.durationMs } : {}),
			},
			...(bodyChildren.length > 0 ? { c: bodyChildren } : {}),
		};
	}
}
