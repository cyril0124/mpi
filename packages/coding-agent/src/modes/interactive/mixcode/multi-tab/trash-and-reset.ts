import * as fs from "node:fs";
import type { Component, Container } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import type { KeybindingsManager } from "../../../../core/keybindings.ts";
import type { AgentTab, TabManager } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { listTrash, restoreFromTrash, trashDir } from "../../../../core/mixcode/session-trash.ts";
import { SessionManager } from "../../../../core/session-manager.ts";
import { SessionSelectorComponent } from "../../components/session-selector.ts";
import { bashAlreadyRunningWarning } from "../interactive-helpers.ts";

export interface TrashSelectorHost {
	readonly getCwd: () => string;
	readonly getSessionFile: () => string | undefined;
	readonly keybindings: KeybindingsManager;
	readonly showSelector: (create: (done: () => void) => { component: Component; focus: Component }) => void;
	readonly restoreTrashedSession: (trashPath: string) => Promise<string | undefined>;
	readonly handleResumeIntoTab: (sessionPath: string) => Promise<void>;
	readonly sessionOpenInTabGuard: (sessionPath: string) => string | undefined;
	readonly requestRender: () => void;
	readonly shutdown: () => Promise<void>;
}

export interface ResetCommandHost {
	readonly session: AgentSession;
	readonly tabManager: TabManager | undefined;
	readonly homeActive: () => boolean;
	readonly activeTabIdForUi: () => string | undefined;
	readonly chatContainer: Container;
	readonly renderInitialMessages: () => void;
	readonly showStatus: (message: string) => void;
	readonly showWarning: (message: string) => void;
	readonly showError: (message: string) => void;
	readonly flushCompactionQueue: (options: { willRetry: boolean; tabId?: string }) => Promise<void> | void;
}

export function showTrashSelectorUi(host: TrashSelectorHost): void {
	const trashRoot = trashDir();
	host.showSelector((done) => {
		const selector = new SessionSelectorComponent(
			(onProgress, signal) => SessionManager.list(host.getCwd(), trashRoot, onProgress, signal),
			(onProgress, signal) => SessionManager.listAll(trashRoot, onProgress, signal),
			async (trashPath) => {
				done();
				const restoredPath = await host.restoreTrashedSession(trashPath);
				if (restoredPath) await host.handleResumeIntoTab(restoredPath);
				else host.requestRender();
			},
			() => {
				done();
				host.requestRender();
			},
			() => {
				void host.shutdown();
			},
			() => host.requestRender(),
			{
				renameSession: async (sessionFilePath: string, nextName: string | undefined) => {
					const next = (nextName ?? "").trim();
					if (!next) return;
					SessionManager.open(sessionFilePath).appendSessionInfo(next);
				},
				showRenameHint: true,
				keybindings: host.keybindings,
			},
			host.getSessionFile(),
		);
		// An unindexed trash file opens in place, so a row here can be an open tab's session.
		selector.setSessionDeleteGuard((sessionPath) => host.sessionOpenInTabGuard(sessionPath));
		return { component: selector, focus: selector };
	});
}

export async function restoreTrashedSessionFile(
	trashPath: string,
	showError: (message: string) => void,
): Promise<string | undefined> {
	const entry = (await listTrash()).find((item) => item.trashPath === trashPath);
	if (!entry) return trashPath;
	try {
		return restoreFromTrash(entry.trashPath).originalPath;
	} catch (error) {
		// A move that landed before the index write failed leaves the file at its original path
		// and no trash copy behind, which is a restore. A path an unrelated file or directory
		// holds is not.
		const trashCopyGone = !fs.existsSync(entry.trashPath);
		const originalStats = trashCopyGone ? fs.statSync(entry.originalPath, { throwIfNoEntry: false }) : undefined;
		if (originalStats?.isFile()) return entry.originalPath;
		showError(
			`Could not restore the session: ${error instanceof Error ? error.message : String(error)}. ` +
				`Its file stays in the trash at ${entry.trashPath}.`,
		);
		return undefined;
	}
}

export async function runResetCommand(host: ResetCommandHost): Promise<void> {
	if (host.session.isBashRunning) {
		host.showWarning(bashAlreadyRunningWarning());
		return;
	}
	// `/reset` awaits the `session_tree` handlers while keys keep arriving, so the mounted tab can
	// change under it. The transcript rebuild and the notice belong to the tab that asked; a tab
	// behind another one rebuilds from the new branch when it is shown again.
	const requestingTab: AgentTab | undefined = host.tabManager?.activeTab();
	const requestingSession = host.session;
	const requestingTabIsMounted = () =>
		host.tabManager === undefined ||
		(requestingTab !== undefined && !host.homeActive() && host.activeTabIdForUi() === requestingTab.id);
	try {
		const result = await requestingSession.resetLeafToRoot();
		if (result.noop) {
			if (requestingTabIsMounted()) host.showStatus("Already at session root (nothing to reset).");
			return;
		}
		if (requestingTabIsMounted()) {
			host.chatContainer.clear();
			host.renderInitialMessages();
			host.showStatus("Reset to session root. Earlier branches are in /tree.");
		}
		// Parked messages belong to the tab that reset, even when it is no longer the one in front.
		const resetTabStillOpen = requestingTab !== undefined && host.tabManager?.get(requestingTab.id) === requestingTab;
		if (host.tabManager === undefined) {
			void host.flushCompactionQueue({ willRetry: false });
		} else if (resetTabStillOpen) {
			void host.flushCompactionQueue({ willRetry: false, tabId: requestingTab.id });
		}
	} catch (error: unknown) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}
