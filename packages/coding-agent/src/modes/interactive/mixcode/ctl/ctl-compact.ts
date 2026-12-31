import type { Api, Model } from "@earendil-works/pi-ai";
import type { CtlCompactResult } from "../../../../cli/mixcode/ctl.ts";
import type { AgentSession } from "../../../../core/agent-session.ts";
import { splitCompactArguments } from "../../../../core/mixcode/compact-arguments.ts";
import type { AgentTab } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { findExactModelReferenceMatch } from "../../../../core/model-resolver.ts";
import { runInTabConsole } from "../interactive-helpers.ts";

export interface TabCompactorAdapter {
	findTabById(tabId: string): AgentTab | undefined;
	ensureSessionBound(tab: AgentTab): Promise<void>;
	onCompactionClaimed?(tab: AgentTab, session: AgentSession, modelRef?: string): void;
	onCompactionReleased?(tab: AgentTab, session: AgentSession): void;
	showTabToast(tab: AgentTab, type: "info" | "error", message: string): void;
	onSnapshotChanged(): void;
	requestRender(): void;
}

export interface ResolvedCompactArgs {
	modelRef?: string;
	model?: Model<Api>;
	instructions?: string;
}

interface PendingTabCompaction {
	rawArgs: string;
	modelRef?: string;
	continuePrompt?: string;
}

/** Parse optional leading `provider/modelId` and instructions for `/compact` or `mpi ctl compact`. */
export function resolveCompactTargetArgs(session: AgentSession, rawArgs = ""): ResolvedCompactArgs {
	const availableModels = [...session.modelRuntime.getAvailableSnapshot()];
	const { modelRef, unknownModelRef, instructions } = splitCompactArguments(rawArgs, {
		hasModel: (reference) => Boolean(findExactModelReferenceMatch(reference, availableModels)),
		// Every provider the catalog knows, whether or not this session is signed in for it, so an
		// unavailable model is still reported instead of sliding into the instructions.
		hasProvider: (provider) => session.modelRuntime.getProvider(provider) !== undefined,
	});
	if (unknownModelRef) {
		throw new Error(`Unknown model: ${unknownModelRef}. Run \`mpi --list-models\` to see available models.`);
	}
	const model = modelRef ? findExactModelReferenceMatch(modelRef, availableModels) : undefined;
	return {
		modelRef,
		model,
		instructions: instructions || undefined,
	};
}

/**
 * Own per-tab `mpi ctl compact` execution and turn-boundary compaction queueing.
 * Idle tabs start compacting immediately; busy tabs queue until the current turn or compaction
 * settles, then compact and submit the optional `--continue` prompt without aborting the turn.
 */
export class TabCompactor {
	private readonly adapter: TabCompactorAdapter;
	private readonly pendingByTab = new Map<string, PendingTabCompaction>();
	private readonly activeTabs = new Set<string>();

	constructor(adapter: TabCompactorAdapter) {
		this.adapter = adapter;
	}

	/** Compact `tab` immediately when idle, or queue for turn end when busy. */
	async compact(tab: AgentTab, options: { args?: string; continuePrompt?: string } = {}): Promise<CtlCompactResult> {
		await this.adapter.ensureSessionBound(tab);
		if (!tab.runtime) throw new Error(`Tab is not loaded: ${tab.title}`);
		const session = tab.runtime.session;
		const rawArgs = options.args?.trim() ?? "";
		const continuePrompt = options.continuePrompt?.trim() || undefined;
		const resolved = resolveCompactTargetArgs(session, rawArgs);

		if (session.isStreaming || session.isCompacting || this.activeTabs.has(tab.id)) {
			const existing = this.pendingByTab.get(tab.id);
			const nextRawArgs = options.args !== undefined ? rawArgs : (existing?.rawArgs ?? "");
			const nextModelRef = options.args !== undefined ? resolved.modelRef : existing?.modelRef;
			const nextContinuePrompt = continuePrompt ?? existing?.continuePrompt;
			this.pendingByTab.set(tab.id, {
				rawArgs: nextRawArgs,
				modelRef: nextModelRef,
				continuePrompt: nextContinuePrompt,
			});
			return {
				status: "queued",
				queued: true,
				continued: Boolean(nextContinuePrompt),
				...(nextModelRef ? { modelRef: nextModelRef } : {}),
			};
		}

		void this.applyCompact(tab, rawArgs, continuePrompt);
		return {
			status: "started",
			queued: false,
			continued: Boolean(continuePrompt),
			...(resolved.modelRef ? { modelRef: resolved.modelRef } : {}),
		};
	}

	/** Drain a queued compaction once `tabId` is no longer streaming or compacting. */
	drainIfIdle(tabId: string): void {
		const pending = this.pendingByTab.get(tabId);
		if (!pending || this.activeTabs.has(tabId)) return;
		const tab = this.adapter.findTabById(tabId);
		if (!tab?.runtime) {
			this.pendingByTab.delete(tabId);
			return;
		}
		const session = tab.runtime.session;
		if (session.isStreaming || session.isCompacting) return;

		this.pendingByTab.delete(tabId);
		void this.applyCompact(tab, pending.rawArgs, pending.continuePrompt);
	}

	/** Discard any pending compaction for a closed tab. */
	cancel(tabId: string): void {
		this.pendingByTab.delete(tabId);
	}

	/** True while `tabId` has a ctl compaction running or waiting for turn end. */
	hasActiveOrPending(tabId: string): boolean {
		return this.activeTabs.has(tabId) || this.pendingByTab.has(tabId);
	}

	private async applyCompact(tab: AgentTab, rawArgs: string, continuePrompt: string | undefined): Promise<void> {
		if (!tab.runtime) return;
		const session = tab.runtime.session;
		let resolved: ResolvedCompactArgs;
		try {
			resolved = resolveCompactTargetArgs(session, rawArgs);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const current = this.adapter.findTabById(tab.id);
			if (current) {
				this.adapter.showTabToast(current, "error", `compact failed: ${message}`);
				this.adapter.requestRender();
			}
			return;
		}

		this.activeTabs.add(tab.id);
		this.adapter.onCompactionClaimed?.(tab, session, resolved.modelRef);
		try {
			await runInTabConsole(tab, () => session.compact(resolved.instructions, resolved.model));
			this.adapter.onCompactionReleased?.(tab, session);
			this.adapter.onSnapshotChanged();
			this.adapter.requestRender();

			if (continuePrompt) {
				const current = this.adapter.findTabById(tab.id);
				if (current?.runtime) {
					const targetSession = current.runtime.session;
					const submitContinue = () =>
						targetSession.isStreaming
							? targetSession.prompt(continuePrompt, { streamingBehavior: "followUp" })
							: targetSession.prompt(continuePrompt);
					void runInTabConsole(current, submitContinue).catch((error) => {
						const message = error instanceof Error ? error.message : String(error);
						const latest = this.adapter.findTabById(tab.id);
						if (latest) {
							this.adapter.showTabToast(latest, "error", `Continue prompt failed: ${message}`);
							this.adapter.requestRender();
						}
					});
				}
			}
		} catch (error) {
			this.adapter.onCompactionReleased?.(tab, session);
			const message = error instanceof Error ? error.message : String(error);
			if (message !== "Compaction cancelled") {
				const current = this.adapter.findTabById(tab.id);
				if (current) {
					this.adapter.showTabToast(current, "error", `Compaction failed: ${message}`);
					this.adapter.requestRender();
				}
			}
			this.adapter.onSnapshotChanged();
		} finally {
			this.activeTabs.delete(tab.id);
			if (this.pendingByTab.has(tab.id)) {
				this.drainIfIdle(tab.id);
			}
		}
	}
}
