import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type CtlLoadExtensionResult, normalizeLocalExtensionPath } from "../../../../cli/mixcode/ctl.ts";
import { type AgentTab, tabWorkdir } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { runInTabConsole } from "../interactive-helpers.ts";

export interface TabExtensionLoaderAdapter {
	findTabById(tabId: string): AgentTab | undefined;
	isMountedTab(tabId: string): boolean;
	ensureSessionBound(tab: AgentTab): Promise<void>;
	getMountedEditorText(): string;
	setMountedEditorText(text: string): void;
	resetTabExtensionUi(tabId: string): void;
	onMountedTabReloaded(tab: AgentTab): void;
	onBackgroundTabReloaded(tab: AgentTab): void;
	showTabToast(tab: AgentTab, type: "info" | "error", message: string): void;
	onSnapshotChanged(): void;
	requestRender(): void;
}

interface PendingTabExtensionReload {
	paths: string[];
	continuePrompt?: string;
}

/** Parse space-separated paths with optional single or double quotes for `/load-extension`. */
export function parseLoadExtensionArgs(rawArgs: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;
	let escaped = false;
	for (const ch of rawArgs) {
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (quote === '"' && ch === "\\") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			else current += ch;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (escaped) current += "\\";
	if (quote) throw new Error(`Unterminated quote in /load-extension arguments: ${rawArgs.trim()}`);
	if (current) tokens.push(current);
	return tokens;
}

/** Validate and resolve local extension paths against `baseCwd`, rejecting remote specs. */
export async function resolveLocalExtensionPaths(rawPaths: readonly string[], baseCwd: string): Promise<string[]> {
	const resolved: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawPaths) {
		if (!raw.trim()) continue;
		const absolute = normalizeLocalExtensionPath(raw, baseCwd);
		let stat: Awaited<ReturnType<typeof fs.stat>>;
		try {
			stat = await fs.stat(absolute);
		} catch {
			throw new Error(`Extension path not found: ${absolute}`);
		}
		if (!stat.isFile() && !stat.isDirectory()) {
			throw new Error(`Extension path must be a file or directory: ${absolute}`);
		}
		if (seen.has(absolute)) continue;
		seen.add(absolute);
		resolved.push(absolute);
	}
	if (resolved.length === 0) {
		throw new Error("load-extension requires at least one local extension path");
	}
	return resolved;
}

function pathMatchesTarget(candidatePath: string, targetPath: string): boolean {
	const normalizedCandidate = path.resolve(candidatePath);
	const normalizedTarget = path.resolve(targetPath);
	if (normalizedCandidate === normalizedTarget) return true;
	const prefix = normalizedTarget.endsWith(path.sep) ? normalizedTarget : `${normalizedTarget}${path.sep}`;
	return normalizedCandidate.startsWith(prefix);
}

/**
 * Own per-tab dynamic extension loading and turn-boundary reload queueing.
 * Idle tabs reload immediately; busy tabs queue until the current turn or compaction settles.
 */
export class TabExtensionLoader {
	private readonly adapter: TabExtensionLoaderAdapter;
	private readonly pendingByTab = new Map<string, PendingTabExtensionReload>();
	private readonly reloadingTabs = new Set<string>();

	constructor(adapter: TabExtensionLoaderAdapter) {
		this.adapter = adapter;
	}

	/** Load local extension paths into `tab` immediately when idle, or queue for turn end when busy. */
	async load(
		tab: AgentTab,
		rawPaths: readonly string[],
		options: { baseCwd?: string; continuePrompt?: string } = {},
	): Promise<CtlLoadExtensionResult> {
		const resolvedPaths = await resolveLocalExtensionPaths(rawPaths, options.baseCwd ?? tabWorkdir(tab));
		const continuePrompt = options.continuePrompt?.trim() || undefined;
		await this.adapter.ensureSessionBound(tab);

		if (!tab.runtime) throw new Error(`Tab is not loaded: ${tab.title}`);
		const session = tab.runtime.session;
		if (session.isStreaming || session.isCompacting || this.reloadingTabs.has(tab.id)) {
			const existing = this.pendingByTab.get(tab.id);
			if (existing) {
				const merged = new Set(existing.paths);
				for (const item of resolvedPaths) merged.add(item);
				existing.paths = [...merged];
				if (continuePrompt !== undefined) existing.continuePrompt = continuePrompt;
			} else {
				this.pendingByTab.set(tab.id, { paths: [...resolvedPaths], continuePrompt });
			}
			return {
				status: "queued",
				paths: resolvedPaths,
				queued: true,
				continued: Boolean(continuePrompt),
			};
		}

		await this.applyReload(tab, resolvedPaths, continuePrompt, { notifyOnSuccess: false });
		return {
			status: "loaded",
			paths: resolvedPaths,
			queued: false,
			continued: Boolean(continuePrompt),
		};
	}

	/** Drain a queued extension load once `tabId` is no longer streaming or compacting. */
	drainIfIdle(tabId: string): void {
		const pending = this.pendingByTab.get(tabId);
		if (!pending || this.reloadingTabs.has(tabId)) return;
		const tab = this.adapter.findTabById(tabId);
		if (!tab?.runtime) {
			this.pendingByTab.delete(tabId);
			return;
		}
		const session = tab.runtime.session;
		if (session.isStreaming || session.isCompacting) return;

		this.pendingByTab.delete(tabId);
		void this.applyReload(tab, pending.paths, pending.continuePrompt, { notifyOnSuccess: true }).catch((error) => {
			const message = error instanceof Error ? error.message : String(error);
			const current = this.adapter.findTabById(tabId);
			if (current) {
				this.adapter.showTabToast(current, "error", `load-extension failed: ${message}`);
				this.adapter.requestRender();
			}
		});
	}

	/** Discard any pending extension reload for a closed tab. */
	cancel(tabId: string): void {
		this.pendingByTab.delete(tabId);
	}

	/** Parse and execute `/load-extension <path...>` against `tab`, reporting status or error. */
	async runSlashCommand(
		rawArgs: string,
		tab: AgentTab | undefined,
		feedback: { showStatus(message: string): void; showError(message: string): void },
	): Promise<void> {
		let paths: string[];
		try {
			paths = parseLoadExtensionArgs(rawArgs);
		} catch (error) {
			feedback.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		if (paths.length === 0) {
			feedback.showError("Usage: /load-extension <path...>");
			return;
		}
		if (!tab) {
			feedback.showError("No active tab available for /load-extension");
			return;
		}
		try {
			const result = await this.load(tab, paths, {
				baseCwd: tab.runtime?.session.sessionManager.getCwd() ?? tabWorkdir(tab),
			});
			const names = result.paths.map((item) => path.basename(item)).join(", ");
			feedback.showStatus(result.queued ? `Queued extension (after turn): ${names}` : `Loaded extension: ${names}`);
		} catch (error) {
			feedback.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async applyReload(
		tab: AgentTab,
		resolvedPaths: readonly string[],
		continuePrompt: string | undefined,
		options: { notifyOnSuccess: boolean },
	): Promise<void> {
		if (!tab.runtime) throw new Error(`Tab is not loaded: ${tab.title}`);
		this.reloadingTabs.add(tab.id);
		const session = tab.runtime.session;
		const resourceLoader = session.resourceLoader;
		if (!resourceLoader.addExtensionPaths) {
			this.reloadingTabs.delete(tab.id);
			throw new Error("Session resource loader does not support dynamic extension loading");
		}

		const added = resourceLoader.addExtensionPaths(resolvedPaths);
		const wasMounted = this.adapter.isMountedTab(tab.id);
		const savedDraft = wasMounted ? this.adapter.getMountedEditorText() : undefined;

		const restoreUiAfterReload = () => {
			if (this.adapter.isMountedTab(tab.id)) {
				this.adapter.onMountedTabReloaded(tab);
				if (savedDraft && !this.adapter.getMountedEditorText().trim()) {
					this.adapter.setMountedEditorText(savedDraft);
				}
			} else {
				this.adapter.onBackgroundTabReloaded(tab);
			}
			this.adapter.onSnapshotChanged();
			this.adapter.requestRender();
		};

		let rolledBack = false;
		const rollbackAdded = async () => {
			if (rolledBack) return;
			rolledBack = true;
			if (added.length > 0) resourceLoader.removeExtensionPaths?.(added);
			try {
				this.adapter.resetTabExtensionUi(tab.id);
				await session.reload();
			} catch {
				// Best-effort rollback; preserve the original load error.
			}
			restoreUiAfterReload();
		};

		try {
			this.adapter.resetTabExtensionUi(tab.id);
			await session.reload();

			const matchingErrors = resourceLoader
				.getExtensions()
				.errors.filter((entry) => resolvedPaths.some((target) => pathMatchesTarget(entry.path, target)));
			if (matchingErrors.length > 0) {
				await rollbackAdded();
				const detail = matchingErrors.map((entry) => `${entry.path}: ${entry.error}`).join("; ");
				throw new Error(`Failed to load extension(s): ${detail}`);
			}

			restoreUiAfterReload();
			if (options.notifyOnSuccess) {
				const names = resolvedPaths.map((item) => path.basename(item)).join(", ");
				this.adapter.showTabToast(tab, "info", `Loaded extension: ${names}`);
				this.adapter.requestRender();
			}

			if (continuePrompt) {
				void runInTabConsole(tab, () => session.prompt(continuePrompt)).catch((error) => {
					const message = error instanceof Error ? error.message : String(error);
					const current = this.adapter.findTabById(tab.id);
					if (current) {
						this.adapter.showTabToast(current, "error", `Continue prompt failed: ${message}`);
						this.adapter.requestRender();
					}
				});
			}
		} catch (error) {
			if (!rolledBack && added.length > 0) {
				resourceLoader.removeExtensionPaths?.(added);
				restoreUiAfterReload();
			}
			throw error;
		} finally {
			this.reloadingTabs.delete(tab.id);
			if (this.pendingByTab.has(tab.id)) {
				this.drainIfIdle(tab.id);
			}
		}
	}
}
