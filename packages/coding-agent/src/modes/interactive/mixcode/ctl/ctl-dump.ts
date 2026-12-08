import type { Component } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import { HOME_TAB_ID } from "../../../../core/mixcode/home/home-state.ts";
import type { AgentTab } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import type { SessionEntry } from "../../../../core/session-manager.ts";
import { chronologicalTranscriptEntries } from "../multi-tab/transcript-entries.ts";

export interface CtlDumpAdapter {
	renderHome(width: number): string[];
	findTabBySessionId(sessionId: string): AgentTab | undefined;
	cachedTranscriptComponents(tabId: string, session: AgentSession): readonly Component[] | undefined;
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

function formatOffscreenEntries(tab: AgentTab, entries: readonly SessionEntry[]): string[] {
	const lines: string[] = [`[tab: ${tab.title} | status: ${tab.loading ? "Not Ready" : tab.status}]`];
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
	if (tab.draftInput) {
		lines.push(`draft: ${tab.draftInput}`);
	}
	return lines;
}

/** Render a tab or Home surface offscreen without switching UI focus or touching the mounted chatContainer. */
export function dumpTabSurface(adapter: CtlDumpAdapter, sessionId: string, width: number): string[] {
	if (sessionId === HOME_TAB_ID) {
		return adapter.renderHome(width);
	}
	const tab = adapter.findTabBySessionId(sessionId);
	if (!tab) throw new Error(`Unknown session: ${sessionId}`);
	const session = tab.runtime.session;
	const cached = adapter.cachedTranscriptComponents(tab.id, session);
	if (cached) {
		const lines: string[] = [];
		for (const component of cached) {
			lines.push(...component.render(width));
		}
		if (tab.draftInput) lines.push(`draft: ${tab.draftInput}`);
		return lines;
	}
	const entries = chronologicalTranscriptEntries(
		session.sessionManager.buildContextEntries(),
		session.sessionManager.getBranch(),
	);
	return formatOffscreenEntries(tab, entries);
}
