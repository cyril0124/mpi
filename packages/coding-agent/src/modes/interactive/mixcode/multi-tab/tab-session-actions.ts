/**
 * Session commands: `/close-session`, `/delete-session`, `/close-all-sessions`,
 * `/delete-all-sessions`.
 *
 * Each one checks its preconditions, asks for confirmation, then delegates to the
 * tab lifecycle module, which owns the shared-layout transaction.
 */

import { existsSync } from "node:fs";
import type { AgentSession } from "../../../../core/agent-session.ts";
import type { SharedTabLayout } from "../../../../core/mixcode/multi-tab/shared-tab-layout.ts";
import { canPersistTabLayout } from "../../../../core/mixcode/multi-tab/tab-layout-file.ts";
import type { AgentTab } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import {
	type TabManager,
	tabDeletionPhrase,
	tabDeletionReason,
	tabSessionFile,
} from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { isInTrash } from "../../../../core/mixcode/session-trash.ts";
import type { SaveLayoutBeforeCloseChoice } from "../../components/mixcode/multi-tab/tab-layout-name-prompt.ts";
import { handleCloseTab, handleDeleteTabs } from "./tab-lifecycle.ts";

export interface SessionActionHost {
	readonly tabManager: TabManager | undefined;
	readonly sharedTabLayout: SharedTabLayout | undefined;
	readonly session: AgentSession;
	/** Park the composer's text as the draft of the tab that mounts it; a no-op from Home. */
	saveComposerDraft(): void;
	enqueueTabSwitch(run: () => Promise<void>): Promise<void>;
	switchActiveTab(tab: AgentTab): Promise<void>;
	disposeTabUi(tabId: string): void;
	unsubscribeFromAgent(): void;
	subscribeToAgent(): void;
	runtimeHost: { newSession(options?: unknown): Promise<{ cancelled: boolean }> };
	showExtensionConfirm(title: string, message: string): Promise<boolean>;
	/** Ask for the typed DELETE confirmation of `/delete-all-sessions`. */
	showDeleteAllSessionsConfirm(totalTabs: number): Promise<boolean>;
	/** Ask for the typed CLOSE confirmation of `/close-all-sessions`. */
	showCloseAllSessionsConfirm(otherTabs: number): Promise<boolean>;
	/** Ask whether to save the current tab layout before closing all other tabs. */
	promptSaveLayoutBeforeClose(tabCount: number): Promise<SaveLayoutBeforeCloseChoice>;
	/** Prompt for a filename and save the current tab layout; returns true when saved. */
	saveTabsLayout(): Promise<boolean>;
	showError(message: string): void;
	showWarning(message: string): void;
	showStatus(message: string): void;
}

/**
 * Parse a session-action argument: empty opens a confirmation overlay,
 * `yes`/`y` skips it, and anything else is a usage error.
 */
export function parseSessionActionArgs(
	args: string,
	command: string,
	showError: (msg: string) => void,
): "confirm" | "skip" | "none" {
	const token = args.trim().toLowerCase();
	if (token === "") return "confirm";
	if (token === "yes" || token === "y") return "skip";
	showError(`Usage: /${command} [yes]`);
	return "none";
}

/** `/close-session [yes]` closes the active tab (session file is kept). */
export async function handleCloseSession(host: SessionActionHost, args: string): Promise<void> {
	const mode = parseSessionActionArgs(args, "close-session", (msg) => host.showError(msg));
	if (mode === "none") return;
	if (mode === "confirm") {
		const title = host.tabManager?.getActive().title ?? "this tab";
		const confirmed = await host.showExtensionConfirm(
			"Close session",
			`Close tab "${title}"? The session file is kept and can be resumed later.`,
		);
		if (!confirmed) return;
	}
	await handleCloseTab(host);
}

export type DeleteSessionArgs =
	| { kind: "delete"; confirm: boolean; target?: string }
	| { kind: "error"; message: string };

const DELETE_SESSION_USAGE = "Usage: /delete-session [--yes|-y] [index|title]";
const DELETE_SESSION_SKIP_FLAG = /^(--yes|-y)(?:\s+(.*))?$/iu;

/**
 * Parse `/delete-session [--yes|-y] [index|title]` (and legacy `/delete-session yes|y`).
 * Bare `yes`/`y` and `--yes`/`-y` skip confirmation on the active tab; `--yes <target>`
 * or `-y <target>` skips confirmation on the named tab.
 */
export function parseDeleteSessionArgs(args: string): DeleteSessionArgs {
	const trimmed = args.trim();
	if (trimmed === "") return { kind: "delete", confirm: true };
	const lower = trimmed.toLowerCase();
	if (lower === "yes" || lower === "y") return { kind: "delete", confirm: false };

	const flagMatch = DELETE_SESSION_SKIP_FLAG.exec(trimmed);
	if (flagMatch) {
		const target = flagMatch[2]?.trim();
		return target ? { kind: "delete", confirm: false, target } : { kind: "delete", confirm: false };
	}

	if (trimmed.startsWith("--")) {
		return { kind: "error", message: DELETE_SESSION_USAGE };
	}
	return { kind: "delete", confirm: true, target: trimmed };
}

type TabLookupResult = { kind: "found"; tab: AgentTab } | { kind: "error"; message: string };

/** Resolve an open tab by 1-based index or exact title, matching `/tab <index|title>`. */
function resolveOpenTabTarget(tabManager: TabManager, target: string): TabLookupResult {
	const index = Number.parseInt(target, 10);
	if (!Number.isNaN(index) && String(index) === target) {
		const tab = tabManager.list()[index - 1];
		if (!tab) return { kind: "error", message: `No tab at index ${index}` };
		return { kind: "found", tab };
	}
	const tab = tabManager.list().find((item) => item.title === target);
	if (!tab) return { kind: "error", message: `Unknown tab: ${target}` };
	return { kind: "found", tab };
}

/** `/delete-session [--yes|-y] [index|title]` closes a tab and deletes its session file. */
export async function handleDeleteSession(host: SessionActionHost, args: string): Promise<void> {
	const parsed = parseDeleteSessionArgs(args);
	if (parsed.kind === "error") {
		host.showError(parsed.message);
		return;
	}

	let targetTab: AgentTab | undefined;
	if (parsed.target !== undefined) {
		if (!host.tabManager) {
			host.showWarning("Multi-tab is unavailable in this session.");
			return;
		}
		const resolved = resolveOpenTabTarget(host.tabManager, parsed.target);
		if (resolved.kind === "error") {
			host.showError(resolved.message);
			return;
		}
		targetTab = resolved.tab;
	} else {
		targetTab = host.tabManager?.getActive();
	}

	if (targetTab) {
		const busyPhrase = tabDeletionPhrase(targetTab);
		if (busyPhrase) {
			host.showError(`Cannot delete a session while ${busyPhrase}`);
			return;
		}
	}

	let filePath: string | undefined;
	if (targetTab?.deferred && host.tabManager) {
		const manager = host.tabManager;
		const tab = targetTab;
		const spec = targetTab.deferred;
		try {
			filePath = manager.resolveDeferredFile(tab);
			if (!filePath && (spec.sessionPath || !existsSync(spec.workdir) || tab.status === "error")) {
				if (
					parsed.confirm &&
					!(await host.showExtensionConfirm(
						"Remove missing session",
						`No session file found for "${tab.title}". Remove only the tab from the layout?`,
					))
				) {
					return;
				}
				const close = async () => {
					if (manager.get(tab.id) !== tab || tab.runtime || tab.loading || manager.resolveDeferredFile(tab)) {
						throw new Error("Tab changed; retry /delete-session.");
					}
					const wasActive = tab.id === manager.getActive().id;
					if (!(await manager.closeTab(tab.id))) throw new Error("Cannot close the last tab.");
					if (wasActive) {
						await host.enqueueTabSwitch(() => host.switchActiveTab(manager.getActive()));
					}
					host.disposeTabUi(tab.id);
				};
				await (host.sharedTabLayout?.transaction(close) ?? close());
				host.sharedTabLayout?.forgetSessions([spec.sessionId]);
				host.showStatus("Removed tab; no session file was deleted.");
				return;
			}
		} catch (error) {
			host.showError(error instanceof Error ? error.message : String(error));
			return;
		}
	} else {
		filePath = targetTab ? tabSessionFile(targetTab) : host.session.sessionFile;
	}
	if (!filePath) {
		host.showError(
			parsed.target !== undefined && targetTab
				? `Session "${targetTab.title}" has not been saved yet; nothing to delete.`
				: "This session has not been saved yet; nothing to delete.",
		);
		return;
	}

	if (parsed.confirm) {
		const label = targetTab ? `session "${targetTab.title}"` : "the session file";
		// A session file can already sit in the trash (an unindexed file opens in
		// place), and deleting that one is permanent rather than recoverable.
		const message = isInTrash(filePath)
			? `Remove ${label} from the trash for good?\n${filePath}\nThis cannot be undone.`
			: `Delete ${label}?\n${filePath}\nIt moves to the trash and can be restored with /resume-trash; if that move fails it is deleted for good.`;
		const confirmed = await host.showExtensionConfirm("Delete session", message);
		if (!confirmed) return;
	}

	try {
		await handleDeleteTabs(host, { scope: "one", target: targetTab });
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}

/** `/close-all-sessions` closes every tab except the active one, after the typed CLOSE confirmation. */
export async function handleCloseAllSessions(host: SessionActionHost): Promise<void> {
	const { tabManager } = host;
	if (!tabManager) {
		host.showWarning("Multi-tab is unavailable in this session.");
		return;
	}
	if (!(await host.showCloseAllSessionsConfirm(tabManager.size - 1))) return;
	if (tabManager.size > 1 && canPersistTabLayout(tabManager)) {
		const choice = await host.promptSaveLayoutBeforeClose(tabManager.size);
		if (choice === "cancel") return;
		if (choice === "save") {
			const saved = await host.saveTabsLayout();
			if (!saved) return;
		}
	}
	const keep = tabManager.getActive();
	const blocked: string[] = [];

	const runCloseAll = async () => {
		for (const tab of [...tabManager.list()]) {
			if (tab.id === keep.id) continue;
			try {
				await tabManager.closeTab(tab.id);
			} catch (error) {
				blocked.push(error instanceof Error ? error.message : String(error));
				continue;
			}
			host.disposeTabUi(tab.id);
		}
	};

	await (host.sharedTabLayout?.transaction(runCloseAll) ?? runCloseAll());
	await host.enqueueTabSwitch(() => host.switchActiveTab(tabManager.getActive()));
	if (blocked.length > 0) {
		host.showError(blocked.join("; "));
		return;
	}
	host.showStatus("Closed all other tabs.");
}

/**
 * `/delete-all-sessions` deletes every tab's session file, after the typed
 * DELETE confirmation. The busy preconditions are checked first, so a tab that
 * cannot be deleted is reported instead of asking for a confirmation that
 * could only fail.
 */
export async function handleDeleteAllSessions(host: SessionActionHost): Promise<void> {
	const { tabManager } = host;
	if (!tabManager) {
		host.showWarning("Multi-tab is unavailable in this session.");
		return;
	}
	const blocked = tabManager
		.list()
		.map((tab) => tabDeletionReason(tab))
		.filter((reason): reason is string => reason !== undefined);
	if (blocked.length > 0) {
		host.showError(`Cannot delete all sessions while ${blocked.join(", ")}`);
		return;
	}
	if (!(await host.showDeleteAllSessionsConfirm(tabManager.size))) return;
	try {
		await handleDeleteTabs(host, { scope: "all" });
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}
