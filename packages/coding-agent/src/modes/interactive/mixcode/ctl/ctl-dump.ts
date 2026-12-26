import * as fsSync from "node:fs";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Component } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import { HOME_TAB_ID } from "../../../../core/mixcode/home/home-state.ts";
import type { AgentTab } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { type SessionEntry, SessionManager } from "../../../../core/session-manager.ts";
import {
	InlineWidgetsComponent,
	type InlineWidgetTabState,
} from "../../components/mixcode/inline-widgets/inline-widgets.ts";
import {
	WIDGET_PANEL_MIN_TERMINAL_WIDTH,
	WidgetPanelComponent,
	type WidgetPanelTabState,
} from "../../components/mixcode/widget-panel/widget-panel.ts";
import { chronologicalTranscriptEntries } from "../multi-tab/transcript-entries.ts";

const FALLBACK_PANEL_VIEWPORT_ROWS = 24;
const MIN_PANEL_VIEWPORT_ROWS = 12;

export interface TabWidgetDumpSource {
	readonly above: ReadonlyMap<string, Component>;
	readonly below: ReadonlyMap<string, Component>;
	/** Per-tab inline widget state; undefined falls back to `defaultInlineWidgets`. */
	readonly inlineState?: InlineWidgetTabState;
	/** Global default for inline widgets when a tab has not initialized its own state. */
	readonly defaultInlineWidgets: boolean;
	/** Per-tab side panel state; when open and wide enough, renders the panel view. */
	readonly panelState?: WidgetPanelTabState;
	/** Viewport rows used to window an open side panel (defaults to 24, minimum 12). */
	readonly viewportRows?: number;
}

export interface CtlDumpAdapter {
	renderHome(width: number): string[];
	findTabBySessionId(sessionId: string): AgentTab | undefined;
	cachedTranscriptComponents(tabId: string, session: AgentSession): readonly Component[] | undefined;
	renderTabWidgets?(tabId: string, width: number): string[];
}

export interface TspLiveDumpSource {
	readonly activeSurfaceId: string;
	readonly findTabBySessionId: (sessionId: string) => AgentTab | undefined;
	readonly fallbackSession?: AgentSession;
	readonly streamingMessage?: AssistantMessage;
	readonly pendingTools?: Iterable<Component>;
	readonly pendingBashComponents?: readonly Component[];
	readonly tabBar?: Component;
	readonly pendingMessages?: Component;
	readonly status?: Component;
	readonly editor?: Component;
	readonly footer?: Component;
	readonly renderHome: (width: number) => string[];
	readonly renderWidgets?: (width: number) => string[];
}

/**
 * Render one tab's extension widgets offscreen using its current presentation mode
 * (side panel, inline tail, or dock) without mutating live tab UI state.
 */
export function renderOffscreenTabWidgets(source: TabWidgetDumpSource, width: number): string[] {
	if (source.above.size === 0 && source.below.size === 0) return [];
	const safeWidth = Math.max(1, Math.floor(width));

	if (source.panelState?.open === true && safeWidth >= WIDGET_PANEL_MIN_TERMINAL_WIDTH) {
		const panelState: WidgetPanelTabState = { ...source.panelState };
		const rawViewportRows =
			source.viewportRows !== undefined && source.viewportRows > 0
				? source.viewportRows
				: FALLBACK_PANEL_VIEWPORT_ROWS;
		const viewportHeight = Math.max(MIN_PANEL_VIEWPORT_ROWS, Math.floor(rawViewportRows));
		const panel = new WidgetPanelComponent({
			widgets: () => ({ above: source.above, below: source.below }),
			state: () => panelState,
			terminalWidth: () => safeWidth,
			viewportHeight: () => viewportHeight,
			interactive: () => false,
			copySelection: () => {},
		});
		const lines = panel.render(safeWidth);
		return lines.length > 0 ? ["", ...lines] : [];
	}

	const inlineEnabled = source.inlineState?.enabled ?? source.defaultInlineWidgets;
	if (inlineEnabled) {
		const inlineState: InlineWidgetTabState = {
			enabled: true,
			collapsed: source.inlineState ? new Map(source.inlineState.collapsed) : new Map(),
			autoCollapsed: source.inlineState ? new Set(source.inlineState.autoCollapsed) : new Set(),
		};
		const inline = new InlineWidgetsComponent({
			widgets: () => ({ above: source.above, below: source.below }),
			state: () => inlineState,
			// Uncapped offscreen dump: apply manual collapse state without mutating viewport auto-hold state.
			viewportRows: () => undefined,
		});
		return inline.render(safeWidth);
	}

	const lines: string[] = [];
	for (const component of [...source.above.values(), ...source.below.values()]) {
		const rendered = component.render(safeWidth);
		if (rendered.length > 0) lines.push(...rendered);
	}
	return lines.length > 0 ? ["", ...lines] : [];
}

function extractEntryContentText(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function formatSessionTranscript(
	header: string | undefined,
	entries: readonly SessionEntry[],
	streaming?: AssistantMessage,
	includeToolCallPlaceholders = true,
): string[] {
	const lines: string[] = header ? [header] : [];
	const settledToolCallIds = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		switch (msg.role) {
			case "user": {
				const text = extractEntryContentText(msg.content);
				if (text.trim()) lines.push(`> ${text}`);
				break;
			}
			case "assistant": {
				const text = extractEntryContentText(msg.content);
				if (text.trim()) lines.push(text);
				break;
			}
			case "toolResult": {
				settledToolCallIds.add(msg.toolCallId);
				const text = extractEntryContentText(msg.content);
				lines.push(`[tool:${msg.toolName} ${msg.isError ? "error" : "done"}]${text ? `\n${text}` : ""}`);
				break;
			}
			case "bashExecution": {
				const status = msg.cancelled
					? "cancelled"
					: msg.exitCode !== undefined && msg.exitCode !== 0
						? `exit ${msg.exitCode}`
						: "done";
				lines.push(`[$ ${msg.command} (${status})]${msg.output ? `\n${msg.output}` : ""}`);
				break;
			}
		}
	}
	if (streaming && !entries.some((entry) => entry.type === "message" && entry.message === streaming)) {
		const text = extractEntryContentText(streaming.content);
		if (text.trim()) lines.push(text);
		if (includeToolCallPlaceholders) {
			for (const block of streaming.content) {
				if (block.type === "toolCall" && !settledToolCallIds.has(block.id)) {
					lines.push(`[tool:${block.name} running]`);
				}
			}
		}
	}
	return lines;
}

function readDeferredTabEntries(tab: AgentTab): SessionEntry[] {
	const sessionPath = tab.deferred?.sessionPath;
	if (!sessionPath || !fsSync.existsSync(sessionPath)) return [];
	try {
		const sm = SessionManager.open(sessionPath, undefined, tab.deferred?.workdir);
		return chronologicalTranscriptEntries(sm.buildContextEntries(), sm.getBranch());
	} catch {
		return [];
	}
}

function streamingAssistantOf(session: AgentSession | undefined): AssistantMessage | undefined {
	const msg = session?.agent?.state?.streamingMessage;
	return msg?.role === "assistant" ? msg : undefined;
}

function tabDumpHeader(tab: AgentTab): string {
	return `[tab: ${tab.title} | status: ${tab.loading ? "Not Ready" : tab.status}]`;
}

/** Render a tab or Home surface offscreen without switching UI focus or touching the mounted chatContainer. */
export function dumpTabSurface(adapter: CtlDumpAdapter, sessionId: string, width: number): string[] {
	if (sessionId === HOME_TAB_ID) {
		return adapter.renderHome(width);
	}
	const tab = adapter.findTabBySessionId(sessionId);
	if (!tab) throw new Error(`Unknown session: ${sessionId}`);
	let lines: string[];
	if (!tab.runtime) {
		lines = formatSessionTranscript(tabDumpHeader(tab), readDeferredTabEntries(tab));
	} else {
		const session = tab.runtime.session;
		const cached = adapter.cachedTranscriptComponents(tab.id, session);
		if (cached) {
			lines = [];
			for (const component of cached) {
				lines.push(...component.render(width));
			}
		} else {
			const entries = chronologicalTranscriptEntries(
				session.sessionManager.buildContextEntries(),
				session.sessionManager.getBranch(),
			);
			lines = formatSessionTranscript(tabDumpHeader(tab), entries, streamingAssistantOf(session));
		}
	}
	const widgets = adapter.renderTabWidgets?.(tab.id, width) ?? [];
	if (widgets.length > 0) {
		lines.push(...widgets);
	}
	if (tab.draftInput) {
		lines.push(`draft: ${tab.draftInput}`);
	}
	return lines;
}

/**
 * Render the live focused TSP surface for `mpi ctl dump-screen`.
 *
 * TSP skips populating the legacy `chatContainer` on cold tab switches and skips
 * per-chunk `streamingComponent` updates, so live dumps assemble the full
 * `SessionManager` transcript + in-flight streaming message alongside live dock chrome.
 */
export function dumpTspLiveSurface(source: TspLiveDumpSource, width: number): string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	const lines: string[] = [];
	const appendComponent = (component: Component | undefined): void => {
		if (!component) return;
		const rendered = component.render(safeWidth);
		if (rendered.length > 0) lines.push(...rendered);
	};

	appendComponent(source.tabBar);
	if (source.activeSurfaceId === HOME_TAB_ID) {
		lines.push(...source.renderHome(safeWidth));
		return lines;
	}

	const tab = source.findTabBySessionId(source.activeSurfaceId);
	const session = tab?.runtime?.session ?? source.fallbackSession;
	const pendingTools = source.pendingTools ? [...source.pendingTools] : [];
	const streaming = source.streamingMessage ?? streamingAssistantOf(session);

	if (tab && !tab.runtime) {
		lines.push(...formatSessionTranscript(tabDumpHeader(tab), readDeferredTabEntries(tab)));
	} else if (session) {
		const entries = chronologicalTranscriptEntries(
			session.sessionManager.buildContextEntries(),
			session.sessionManager.getBranch(),
		);
		lines.push(
			...formatSessionTranscript(
				tab ? tabDumpHeader(tab) : undefined,
				entries,
				streaming,
				pendingTools.length === 0,
			),
		);
	}

	for (const tool of pendingTools) appendComponent(tool);
	for (const bash of source.pendingBashComponents ?? []) appendComponent(bash);
	appendComponent(source.pendingMessages);
	appendComponent(source.status);
	const widgets = source.renderWidgets?.(safeWidth) ?? [];
	if (widgets.length > 0) lines.push(...widgets);
	appendComponent(source.editor);
	appendComponent(source.footer);
	return lines;
}
