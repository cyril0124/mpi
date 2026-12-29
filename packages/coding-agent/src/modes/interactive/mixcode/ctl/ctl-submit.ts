import * as path from "node:path";
import { isValidThinkingLevel } from "../../../../cli/args.ts";
import type { CtlCompactResult, CtlLoadExtensionResult } from "../../../../cli/mixcode/ctl.ts";
import { applyContextLimitToSession, parseContextLimitValue } from "../../../../core/mixcode/context-limit.ts";
import type { AgentTab } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { findExactModelReferenceMatch } from "../../../../core/model-resolver.ts";
import { runInTabConsole } from "../interactive-helpers.ts";
import { resolveCompactTargetArgs } from "./ctl-compact.ts";
import { parseLoadExtensionArgs } from "./ctl-load-extension.ts";

export interface CtlSubmitAdapter {
	ensureSessionBound(tab: AgentTab): Promise<void>;
	/** Run through the live focused editor submit path when the request is focused (implied or --focus). */
	submitFocused(text: string): void | Promise<void>;
	/** Open a new tab without stealing UI focus. */
	newBackgroundTab(title?: string): Promise<void>;
	/** Load local extension paths into a tab (or queue until idle when busy). */
	loadExtensions?(
		tab: AgentTab,
		paths: readonly string[],
		options?: { baseCwd?: string; continuePrompt?: string },
	): Promise<CtlLoadExtensionResult>;
	/** Compact a tab's context (or queue until turn end when busy). */
	compactTab?(tab: AgentTab, options?: { args?: string; continuePrompt?: string }): Promise<CtlCompactResult>;
	/** Queue a steer message while the target tab is compacting. */
	queueCompactionSteer(tab: AgentTab, text: string): void;
	/** Record submitted prompt into per-tab prompt history. */
	recordPromptHistory(tab: AgentTab, text: string): void;
	/** Show a status/error toast on the target tab. */
	showTabToast(tab: AgentTab, type: "info" | "error", message: string): void;
	requestRender(): void;
}

function parseBackgroundNewSessionTitle(rawArgs: string): string | undefined {
	const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
	const titleParts: string[] = [];
	for (const token of tokens) {
		if (token === "--focus") {
			throw new Error("/new-session --focus requires UI focus; re-run mpi ctl with --focus");
		}
		if (token === "--no-focus") continue;
		titleParts.push(token);
	}
	return titleParts.length > 0 ? titleParts.join(" ") : undefined;
}

async function runBackgroundSlashCommand(adapter: CtlSubmitAdapter, tab: AgentTab, text: string): Promise<boolean> {
	const spaceIndex = text.indexOf(" ");
	const cmdName = (spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex)).trim();
	const rawArgs = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
	if (!tab.runtime) throw new Error(`Tab is not loaded: ${tab.title}`);
	const session = tab.runtime.session;

	if (session.extensionRunner?.getCommand(cmdName)) {
		adapter.recordPromptHistory(tab, text);
		await runInTabConsole(tab, () => session.prompt(text));
		return true;
	}

	switch (cmdName) {
		case "new-session": {
			const title = parseBackgroundNewSessionTitle(rawArgs);
			await adapter.newBackgroundTab(title);
			return true;
		}
		case "compact": {
			if (adapter.compactTab) {
				await adapter.compactTab(tab, { args: rawArgs || undefined });
				return true;
			}
			const { model, instructions } = resolveCompactTargetArgs(session, rawArgs);
			await runInTabConsole(tab, () => session.compact(instructions, model));
			return true;
		}
		case "model": {
			if (!rawArgs) {
				throw new Error("Slash command '/model' without arguments opens a selector; pass a model id or --focus");
			}
			const models = [...session.modelRuntime.getAvailableSnapshot()];
			const match = findExactModelReferenceMatch(rawArgs, models);
			if (!match) throw new Error(`Unknown model: ${rawArgs}`);
			await session.setModel(match);
			adapter.showTabToast(tab, "info", `Model: ${match.provider}/${match.id}`);
			adapter.requestRender();
			return true;
		}
		case "thinking": {
			if (!rawArgs) {
				throw new Error("Slash command '/thinking' without arguments opens a selector; pass a level or --focus");
			}
			if (!isValidThinkingLevel(rawArgs)) {
				throw new Error(`Invalid thinking level: ${rawArgs}`);
			}
			session.setThinkingLevel(rawArgs);
			adapter.showTabToast(tab, "info", `Thinking: ${rawArgs}`);
			adapter.requestRender();
			return true;
		}
		case "context-limit": {
			if (!rawArgs) {
				throw new Error(
					"Slash command '/context-limit' without arguments opens a selector; pass a value or --focus",
				);
			}
			const parsed = parseContextLimitValue(rawArgs);
			if (parsed === undefined) throw new Error(`Invalid context limit: ${rawArgs}`);
			const toast = applyContextLimitToSession(tab, parsed, session);
			adapter.showTabToast(tab, "info", toast.message);
			adapter.requestRender();
			return true;
		}
		case "load-extension": {
			const paths = parseLoadExtensionArgs(rawArgs);
			if (paths.length === 0) {
				throw new Error("Usage: /load-extension <path...>");
			}
			if (!adapter.loadExtensions) {
				throw new Error("load-extension is not supported by this host");
			}
			const result = await adapter.loadExtensions(tab, paths, {
				baseCwd: session.sessionManager.getCwd(),
			});
			const names = result.paths.map((item) => path.basename(item)).join(", ");
			adapter.showTabToast(
				tab,
				"info",
				result.queued ? `Queued extension (after turn): ${names}` : `Loaded extension: ${names}`,
			);
			adapter.requestRender();
			return true;
		}
		default:
			return false;
	}
}

/**
 * Route a `mpi ctl send-prompt` submission into `tab`.
 * Focused requests reuse the live editor submit path; background requests run
 * directly on `tab.runtime.session` without switching UI focus.
 */
export async function submitCtlPrompt(
	adapter: CtlSubmitAdapter,
	tab: AgentTab,
	text: string,
	options: { focus: boolean },
): Promise<void> {
	const trimmed = text.trim();
	if (!trimmed) throw new Error("send-prompt requires text");
	await adapter.ensureSessionBound(tab);

	if (options.focus) {
		await adapter.submitFocused(trimmed);
		return;
	}

	if (!tab.runtime) throw new Error(`Tab is not loaded: ${tab.title}`);
	const session = tab.runtime.session;
	if (trimmed.startsWith("!")) {
		const excludeFromContext = trimmed.startsWith("!!");
		const command = (excludeFromContext ? trimmed.slice(2) : trimmed.slice(1)).trim();
		if (!command) throw new Error("Bash command cannot be empty");
		adapter.recordPromptHistory(tab, trimmed);
		await runInTabConsole(tab, () => session.executeBash(command, undefined, { excludeFromContext }));
		return;
	}

	if (trimmed.startsWith("/")) {
		const handled = await runBackgroundSlashCommand(adapter, tab, trimmed);
		if (handled) return;
		const cmdName = trimmed.split(/\s+/, 1)[0]!;
		throw new Error(`Slash command '${cmdName}' requires UI focus; re-run mpi ctl with --focus`);
	}

	adapter.recordPromptHistory(tab, trimmed);
	if (session.isCompacting) {
		adapter.queueCompactionSteer(tab, trimmed);
		return;
	}
	if (session.isStreaming) {
		await runInTabConsole(tab, () => session.prompt(trimmed, { streamingBehavior: "steer" }));
		return;
	}
	await runInTabConsole(tab, () => session.prompt(trimmed));
}
