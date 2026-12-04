import * as path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import { type HomeSelectionState, syncHomeSelectionToTab } from "../../../../core/mixcode/home/home-state.ts";
import {
	type MixcodeTabMeta,
	readOpenTabs,
	readTabMeta,
	replaceOpenTabSessionIds,
	resolveSessionPath,
} from "../../../../core/mixcode/multi-tab/mixcode-state.ts";
import type { SharedTabLayout } from "../../../../core/mixcode/multi-tab/shared-tab-layout.ts";
import type { AgentTab, TabManager } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { waitForTabBindOrPark } from "../../../../core/mixcode/multi-tab/tab-restore-park.ts";
import { defaultAgentTitle, nextAvailableAgentTitle } from "../../../../core/mixcode/multi-tab/types.ts";
import { sessionFileHasConversation } from "../../../../core/mixcode/session-file-conversation.ts";
import { listTrash, moveToTrash } from "../../../../core/mixcode/session-trash.ts";
import { getDefaultSessionDir, getDefaultSessionDirPath } from "../../../../core/session-manager.ts";
import { TypedWordConfirmComponent } from "../../components/mixcode/typed-word-confirm/typed-word-confirm.ts";
import type { BlockedStatus } from "../../program-status-reporter.ts";
import { theme } from "../../theme/theme.ts";
import type { HomeRosterEntry, RestoringTabEntry } from "../home/home-controller.ts";
import type { TabController } from "./tab-controller.ts";

/** One tab reopened from the persisted startup layout. */
interface RestoredTab {
	id: string;
	title?: string;
	titleLocked?: boolean;
	unread: boolean;
}

/** Input options for loading persisted tabs during startup restore. */
export interface LoadRestoredTabsOptions {
	entries: readonly string[];
	meta: Map<string, MixcodeTabMeta>;
	sessionDir: string;
	currentId: string;
	persistedIds: readonly string[];
	activeSessionId?: string;
	trashedDirsBySessionId: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface TabRestoreControllerHost {
	readonly tabManager: TabManager | undefined;
	readonly tabs: TabController | undefined;
	readonly sharedTabLayout: SharedTabLayout | undefined;
	readonly session: AgentSession;
	readonly tabsWorkdir: string;
	readonly homeSelection: HomeSelectionState;
	readonly activeTabIdForUi: string | undefined;
	readonly ui: TUI;
	readonly quitConfirmWidth: number;
	getRestoringTabs(): RestoringTabEntry[];
	setRestoringTabs(entries: RestoringTabEntry[]): void;
	getTabsRestoreAttempted(): boolean;
	setTabsRestoreAttempted(attempted: boolean): void;
	isConversationMessage(message: AgentMessage): boolean;
	activateHome(): Promise<void>;
	homeRoster(): HomeRosterEntry[];
	bindTabExtensions(tab: AgentTab): Promise<void>;
	warmTabTranscript(tab: AgentTab): void;
	persistOpenTabs(): void;
	loadRestoredTabs(options: LoadRestoredTabsOptions): Promise<void>;
	showStatus(message: string): void;
	showWarning(message: string): void;
	setExtensionDialogBlock<T>(status: BlockedStatus, promise: Promise<T>): Promise<T>;
}

/** Title of `/delete-all-sessions`'s confirmation panel. */
const DELETE_ALL_SESSIONS_CONFIRM_TITLE = "Delete all sessions";
/** Word the user must type to confirm `/delete-all-sessions` (case-insensitive). */
const DELETE_ALL_SESSIONS_CONFIRM_WORD = "delete";
/** Title of `/close-all-sessions`'s confirmation panel. */
const CLOSE_ALL_SESSIONS_CONFIRM_TITLE = "Close all sessions";
/** Word the user must type to confirm `/close-all-sessions` (case-insensitive). */
const CLOSE_ALL_SESSIONS_CONFIRM_WORD = "close";

/** Status text for the sessions a restore dropped because they were deleted. */
function deletedStatus(count: number): string {
	return `skipped ${count} deleted session${count === 1 ? "" : "s"}`;
}

/** True when this session id was deleted from one of the directories the restore reads. */
function isTrashedSession(trashedDirs: ReadonlySet<string> | undefined, dirs: readonly string[]): boolean {
	return trashedDirs !== undefined && dirs.some((dir) => trashedDirs.has(dir));
}

/** Owns startup tab layout restoration, exit layout publishing, and typed-word bulk-session confirms. */
export class TabRestoreController {
	private readonly host: TabRestoreControllerHost;

	constructor(host: TabRestoreControllerHost) {
		this.host = host;
	}

	/** Publish the current tab layout through SharedTabLayout (no-op before start()). */
	persistOpenTabs(): void {
		if (!this.host.getTabsRestoreAttempted()) return;
		this.host.tabs?.publish();
	}

	/**
	 * Record the layout and the tab the user left on as the app exits. A delta publish cannot
	 * report the focus: the peer poll folds it into its baseline, so `publish()` then sees no
	 * change and the next start selects the tab that was published last, not the focused one.
	 */
	persistExitLayout(): void {
		if (!this.host.getTabsRestoreAttempted()) return;
		this.host.persistOpenTabs();
		this.host.tabs?.publishFocus();
	}

	async restoreOpenTabsOnStartup(): Promise<boolean> {
		const manager = this.host.tabManager;
		if (!manager) {
			this.host.setTabsRestoreAttempted(true);
			return false;
		}
		let enteredHome = false;
		try {
			const session = this.host.session;
			if (!session.sessionManager.isPersisted()) return false;
			// A fresh session may still hold a startup `custom` entry, so look for
			// actual conversation turns to distinguish it from a resumed session.
			if (session.sessionManager.buildSessionContext().messages.some((m) => this.host.isConversationMessage(m))) {
				return false;
			}

			// Shared state: open_tabs.json holds the ordered session ids, and
			// mixcode_state.json holds titles, colors, and workdirs.
			const stored = readOpenTabs(this.host.tabsWorkdir);
			if (stored.kind !== "ok" || stored.snapshot.sessionIds.length === 0) return false;
			const snapshot = stored.snapshot;
			const meta = readTabMeta(this.host.tabsWorkdir);
			const currentId = session.sessionManager.getSessionId();
			const sessionDir = session.sessionManager.getSessionDir();
			// The recorded startup session is already open as this instance's first tab.
			const entries = snapshot.sessionIds.filter((id) => id !== currentId);
			if (entries.length === 0) return false;
			// Sessions sitting in the trash were deleted on purpose. A restore that rebuilt one of
			// them leaves a placeholder file behind, so the id has to be checked against the trash
			// rather than against the files on disk. The trash is shared across project directories
			// and one session id can appear in several of them, so the directory the file came from
			// is part of the match.
			const trashedDirsBySessionId = new Map<string, Set<string>>();
			for (const entry of await listTrash()) {
				const dirs = trashedDirsBySessionId.get(entry.sessionId) ?? new Set<string>();
				dirs.add(path.dirname(entry.originalPath));
				trashedDirsBySessionId.set(entry.sessionId, dirs);
			}

			// List the whole persisted layout as loading chips and move to Home before the
			// first tab is built, so the frame the user sees does not wait for the restore:
			// the tabs are built one at a time behind it, each chip spinning until its tab
			// is ready.
			this.host.setRestoringTabs(
				entries.map((id, index) => {
					const tabMeta = meta.get(id);
					return { id, title: tabMeta?.title ?? defaultAgentTitle(index + 1), color: tabMeta?.color };
				}),
			);
			await this.host.activateHome();
			enteredHome = true;
			// Awaited: the loader is what settles the layout, and peer sync must not
			// start before it, or the poll opens a second tab for every session the
			// loader has not reached yet. Home is already on screen, so the first
			// frame does not wait for this.
			await this.host.loadRestoredTabs({
				entries,
				meta,
				sessionDir,
				currentId,
				persistedIds: snapshot.sessionIds,
				activeSessionId: snapshot.activeSessionId,
				trashedDirsBySessionId,
			});
			return true;
		} catch (error) {
			this.host.setRestoringTabs([]);
			this.host.showWarning(`Could not restore tabs: ${error instanceof Error ? error.message : String(error)}`);
			return enteredHome;
		} finally {
			// Persisting stays off while a loader is still building the layout, so a change
			// the user makes meanwhile cannot write a partial one over the recorded set; the
			// loader turns it back on when it is done. Nothing pending means this read is the
			// last word on the previous layout.
			this.host.setTabsRestoreAttempted(this.host.getRestoringTabs().length === 0);
		}
	}

	/**
	 * Build the restored tabs one at a time, in the order the layout recorded, and let
	 * each one stop showing the loading spinner once its extensions are bound.
	 */
	async loadRestoredTabs(options: LoadRestoredTabsOptions): Promise<void> {
		const manager = this.host.tabManager;
		if (!manager) return;
		const { entries, meta, sessionDir, currentId, persistedIds, activeSessionId, trashedDirsBySessionId } = options;
		const initialId = manager.getActive().id;
		const errors: string[] = [];
		const restoredTabs: RestoredTab[] = [];
		// Recorded ids whose session opened under a different id; each one is written to
		// the shared set once, before peer polling starts.
		const renamedSessionIds = new Set<string>();
		// Recorded ids whose session was deleted. The layout drops them so the next start
		// does not read them again.
		const deletedSessionIds: string[] = [];
		try {
			for (const sessionId of entries) {
				const restoring = this.host.getRestoringTabs().find((item) => item.id === sessionId);
				try {
					const tabMeta = meta.get(sessionId);
					const title = tabMeta?.title;
					const workdir = tabMeta?.workdir ?? this.host.tabsWorkdir;
					// A tab recorded under another workdir keeps its session in that workdir's
					// default session dir, the same fallback the peer reconcile uses.
					const sessionPath =
						resolveSessionPath(sessionDir, sessionId) ??
						resolveSessionPath(getDefaultSessionDir(workdir), sessionId);
					// A deleted session does not come back as a tab, whether or not a restore already
					// left a placeholder file under its id. The file is kept only when it holds turns of
					// its own, so work done in a tab that came back this way is not thrown away with it.
					if (
						isTrashedSession(trashedDirsBySessionId.get(sessionId), [
							sessionDir,
							getDefaultSessionDirPath(workdir),
						])
					) {
						deletedSessionIds.push(sessionId);
						if (sessionPath && !sessionFileHasConversation(sessionPath)) {
							// The placeholder shadowed the trashed original, because a session id resolves to
							// its newest file. Moving it aside is what lets a `/resume-trash` restore land on
							// the session the user meant.
							try {
								moveToTrash(sessionPath, { sessionId, title: title ?? sessionId });
							} catch (error) {
								// The tabs themselves restored; only this cleanup failed.
								this.host.showWarning(
									`Could not move a deleted session's placeholder: ${error instanceof Error ? error.message : String(error)}`,
								);
							}
						}
						continue;
					}
					// While the session is read, the placeholder chip names this phase.
					if (restoring) restoring.phase = "session";
					// The tab id is the persisted session id, so the chip already waiting for this
					// entry becomes the tab's own chip. A missing session file is rebuilt under
					// that same id, so the shared set keeps one id per tab rather than gaining a
					// second one the next start would restore as another tab.
					const tab = sessionPath
						? await manager.openSessionTab(sessionPath, { title, workdir, id: sessionId, focus: false })
						: await manager.createTab({ title, workdir, id: sessionId, sessionId, focus: false });
					if (tabMeta?.color) manager.setColor(tab.id, tabMeta.color);
					restoredTabs.push({
						id: tab.id,
						title,
						titleLocked: tabMeta?.titleLocked,
						unread: tabMeta?.unread ?? false,
					});
					// Bind before building the next tab: a session build at a time keeps the
					// memory peak at one, and the bind's walk blocks the loop either way.
					tab.loadingPhase = "resources";
					if (restoring) restoring.phase = "resources";
					// A bind that parks in an extension dialog waits on a human, so the queue moves
					// on and lets the tabs behind it load; the parked bind still finishes on its own,
					// so its bookkeeping runs whenever it lands.
					const bind = this.host.bindTabExtensions(tab);
					// The bind can replace the session, and a file whose header id differs from its
					// name reveals the real id only here. A rename is written on sight rather than in a
					// batch at the end, because a parked bind lands after this loop has finished and
					// the shared membership must hold the real ids before peer polling starts.
					const recordRename = (): void => {
						const actualId = tab.runtime.session.sessionManager.getSessionId();
						if (actualId === sessionId) return;
						if (renamedSessionIds.has(sessionId)) return;
						renamedSessionIds.add(sessionId);
						try {
							replaceOpenTabSessionIds(this.host.tabsWorkdir, [{ from: sessionId, to: actualId }]);
						} catch (error) {
							this.host.showWarning(
								`Could not update restored tab ids: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
					};
					const parked = (await waitForTabBindOrPark(tab, bind)) === "parked";
					// A handler can replace the session before a later handler parks the bind, so
					// the rename is recorded now as well, not only when the parked bind lands.
					recordRename();
					if (parked) {
						void bind.then(() => {
							recordRename();
							this.host.warmTabTranscript(tab);
						});
					} else {
						// Build the transcript here too, so the tab's first visit repaints parked
						// blocks instead of building and cold-rendering them on the focus path.
						this.host.warmTabTranscript(tab);
					}
				} catch (error) {
					// Skip unreadable sessions and keep whatever restored so far.
					errors.push(error instanceof Error ? error.message : String(error));
				}
			}
			// Deleted ids leave the shared set by name, before anything else publishes: the
			// delta publish reports the local layout, and these ids were never part of a
			// published baseline. A live tab can hold one of these ids anyway, because a bind
			// can replace a session, and a live tab stays in the set.
			const liveSessionIds = new Set(manager.list().map((tab) => tab.runtime.session.sessionManager.getSessionId()));
			const forgottenSessionIds = deletedSessionIds.filter((id) => !liveSessionIds.has(id));
			if (forgottenSessionIds.length > 0) this.host.sharedTabLayout?.forgetSessions(forgottenSessionIds);
			// A layout that already records the startup session keeps that session's tab;
			// closing it would leave the id in the shared set with no tab behind it.
			const startupInLayout = persistedIds.includes(currentId);
			if (startupInLayout) {
				const startupMeta = meta.get(currentId);
				if (startupMeta?.title)
					manager.restoreTitle(initialId, startupMeta.title, { titleLocked: startupMeta.titleLocked });
				manager.setColor(initialId, startupMeta?.color);
				restoredTabs.push({
					id: initialId,
					title: startupMeta?.title,
					titleLocked: startupMeta?.titleLocked,
					unread: startupMeta?.unread ?? false,
				});
			}
			if (restoredTabs.length === 0) {
				if (errors.length > 0) this.host.showWarning(`Could not restore tabs: ${errors[0]}`);
				else if (deletedSessionIds.length > 0) this.host.showStatus(deletedStatus(deletedSessionIds.length));
				return;
			}
			// A startup session outside the layout is the transient tab the restore replaces.
			if (!startupInLayout && manager.size > 1) await manager.closeTab(initialId);
			this.applyRestoredTabTitles(manager, restoredTabs);

			const mountedId = this.host.homeSelection.active ? undefined : this.host.activeTabIdForUi;
			const mountedTab = mountedId ? manager.get(mountedId) : undefined;
			if (mountedTab) {
				if (manager.getActive() !== mountedTab) manager.activate(mountedTab.id);
			} else {
				const target = restoredTabs.find((item) => item.id === activeSessionId)?.id ?? manager.list()[0]!.id;
				manager.activate(target);
				syncHomeSelectionToTab(this.host.homeSelection, this.host.homeRoster(), target);
			}
			for (const item of restoredTabs) {
				if (item.id !== mountedTab?.id) manager.setUnread(item.id, item.unread);
			}
			// Publish the layout now: sessions created during the restore have new
			// ids, and the next start must read those instead of the old ones.
			this.host.setTabsRestoreAttempted(true);
			this.host.persistOpenTabs();
			this.host.showStatus(
				deletedSessionIds.length > 0
					? `Restored ${restoredTabs.length} tab(s); ${deletedStatus(deletedSessionIds.length)}.`
					: `Restored ${restoredTabs.length} tab(s).`,
			);
		} catch (error) {
			// Best-effort restore: fall back to the single fresh tab.
			this.host.showWarning(`Could not restore tabs: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			// The layout is readable again once the loader settles, and the persisted
			// chips give way to the real ones.
			this.host.setRestoringTabs([]);
			this.host.setTabsRestoreAttempted(true);
			this.host.ui.requestRender();
		}
	}

	/**
	 * `/delete-all-sessions` confirmation panel. The deletion runs only once DELETE
	 * has been typed in full, so no single key can confirm it. Busy tabs are
	 * reported by the command before this panel opens, so a confirmation that could
	 * only fail is never asked for.
	 */
	showDeleteAllSessionsConfirm(totalTabs: number): Promise<boolean> {
		const tabs = totalTabs === 1 ? "1 open tab" : `${totalTabs} open tabs`;
		return this.showTypedWordConfirm({
			title: DELETE_ALL_SESSIONS_CONFIRM_TITLE,
			word: DELETE_ALL_SESSIONS_CONFIRM_WORD,
			body: [
				theme.fg("text", `Delete the session files of all ${tabs} and start fresh?`),
				theme.fg("text", "They move to the trash and can be restored with /resume-trash."),
				theme.fg("text", "A file already in the trash, or one whose move fails,"),
				theme.fg("text", "is deleted for good."),
			],
		});
	}

	/**
	 * `/close-all-sessions` confirmation panel, the typed-word twin of the
	 * delete-all one: closing every other tab also deserves more than a stray `y`.
	 */
	showCloseAllSessionsConfirm(otherTabs: number): Promise<boolean> {
		const tabs = otherTabs === 1 ? "1 other open tab" : `${otherTabs} other open tabs`;
		return this.showTypedWordConfirm({
			title: CLOSE_ALL_SESSIONS_CONFIRM_TITLE,
			word: CLOSE_ALL_SESSIONS_CONFIRM_WORD,
			body: [
				theme.fg("text", `Close ${tabs}?`),
				theme.fg("text", "Session files are kept; /resume can reopen them."),
			],
		});
	}

	/**
	 * Re-apply the persisted titles, then renumber the remaining default-named tabs
	 * in order, so the transient startup tab does not push them to the next free
	 * number.
	 */
	private applyRestoredTabTitles(manager: TabManager, restoredTabs: readonly RestoredTab[]): void {
		const explicitTitles = new Map(restoredTabs.map((item) => [item.id, item.title]));
		const lockedTitles = new Map(restoredTabs.map((item) => [item.id, item.titleLocked]));
		const used = new Set<string>();
		for (const tab of manager.list()) {
			const explicit = explicitTitles.get(tab.id);
			if (explicit) used.add(explicit);
			else if (!tab.autoTitle) used.add(tab.title);
		}
		for (const tab of manager.list()) {
			const explicit = explicitTitles.get(tab.id);
			if (explicit) {
				manager.restoreTitle(tab.id, explicit, { titleLocked: lockedTitles.get(tab.id) });
				continue;
			}
			// Only generated names renumber; a title the user typed as `Agent-03`
			// keeps its text.
			if (tab.autoTitle) {
				const next = nextAvailableAgentTitle(used);
				used.add(next);
				manager.restoreTitle(tab.id, next, { autoTitle: true });
			}
		}
	}

	/** Open the typed-word overlay and resolve once the word is completed or the panel is dismissed. */
	private showTypedWordConfirm(options: { title: string; word: string; body: string[] }): Promise<boolean> {
		return this.host.setExtensionDialogBlock(
			{ kind: "permission", message: options.title },
			new Promise<boolean>((resolve) => {
				let handle: OverlayHandle | undefined;
				let settled = false;
				const finish = (confirmed: boolean) => {
					if (settled) return;
					settled = true;
					handle?.hide();
					resolve(confirmed);
				};
				handle = this.host.ui.showOverlay(
					new TypedWordConfirmComponent({
						title: options.title,
						word: options.word,
						body: options.body,
						onConfirm: () => finish(true),
						onCancel: () => finish(false),
					}),
					{ anchor: "center", width: this.host.quitConfirmWidth, margin: 1 },
				);
			}),
		);
	}
}
