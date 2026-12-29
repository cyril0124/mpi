import { existsSync } from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { createProjectTrustContext } from "../../../../cli/project-trust.ts";
import type { AgentSession } from "../../../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../../../core/agent-session-runtime.ts";
import type { ProjectTrustContext } from "../../../../core/extensions/index.ts";
import { type HomeSelectionState, syncHomeSelectionToTab } from "../../../../core/mixcode/home/home-state.ts";
import {
	type MixcodeTabMeta,
	readOpenTabs,
	readTabMeta,
	replaceOpenTabSessionIds,
	stateFilePath,
	waitForStateLockAsync,
} from "../../../../core/mixcode/multi-tab/mixcode-state.ts";
import type { SharedTabLayout } from "../../../../core/mixcode/multi-tab/shared-tab-layout.ts";
import {
	buildTrashedDirsBySessionId,
	isTrashedSessionInDirs,
	SessionDirIndex,
	type StartupRestoreContext,
} from "../../../../core/mixcode/multi-tab/startup-restore-plan.ts";
import {
	type AgentTab,
	type LayoutChangeReason,
	type TabManager,
	tabSessionId,
} from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { waitForTabBindOrPark } from "../../../../core/mixcode/multi-tab/tab-restore-park.ts";
import { defaultAgentTitle, nextAvailableAgentTitle } from "../../../../core/mixcode/multi-tab/types.ts";
import { sessionFileHasConversation } from "../../../../core/mixcode/session-file-conversation.ts";
import { moveToTrash } from "../../../../core/mixcode/session-trash.ts";
import { getDefaultSessionDirPath } from "../../../../core/session-manager.ts";
import { ProjectTrustStore } from "../../../../core/trust-manager.ts";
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
	startupRestore?: StartupRestoreContext;
}

export interface TabRestoreControllerHost {
	readonly tabManager: TabManager | undefined;
	readonly tabs: TabController | undefined;
	readonly sharedTabLayout: SharedTabLayout | undefined;
	readonly session: AgentSession;
	readonly tabsWorkdir: string;
	readonly agentDir: string;
	readonly stopping: boolean;
	readonly startupRestore?: StartupRestoreContext;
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
	enqueueTabSwitch(run: () => Promise<void>): Promise<void>;
	projectTrustContext(cwd: string): ProjectTrustContext;
	clearTabPreviewCache(tabId: string): void;
	homeRoster(): HomeRosterEntry[];
	bindTabExtensions(tab: AgentTab): Promise<void>;
	warmTabTranscript(tab: AgentTab): void;
	persistOpenTabs(): void;
	loadRestoredTabs(options: LoadRestoredTabsOptions): Promise<void>;
	showStatus(message: string): void;
	showWarning(message: string): void;
	showError(message: string): void;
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

/** Owns startup tab layout restoration, exit layout publishing, and typed-word bulk-session confirms. */
export class TabRestoreController {
	private readonly host: TabRestoreControllerHost;
	private readonly pendingKeepAlive = new Set<AgentTab>();
	private keepAliveStarted = false;
	private drainingKeepAlive = false;

	constructor(host: TabRestoreControllerHost) {
		this.host = host;
	}

	/** Publish the current tab layout through SharedTabLayout (no-op before start()). */
	persistOpenTabs(reason: LayoutChangeReason = "immediate"): void {
		if (!this.host.getTabsRestoreAttempted()) return;
		if (reason === "deferred") this.host.tabs?.schedulePublish();
		else this.host.tabs?.publish();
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

	/** Persist a canonical session-id rename once startup restore has settled. */
	async persistCanonicalSessionRename(fromId: string, toId: string): Promise<void> {
		if (toId === fromId || !this.host.getTabsRestoreAttempted()) return;
		// Drain any in-flight async metadata flush (and any other in-process async lock
		// on mixcode_state.json) before taking the synchronous state lock.
		await this.host.sharedTabLayout?.flush();
		await waitForStateLockAsync(`${stateFilePath(this.host.tabsWorkdir)}.lock`);
		try {
			replaceOpenTabSessionIds(this.host.tabsWorkdir, [{ from: fromId, to: toId }]);
		} catch (error) {
			this.host.showWarning(
				`Could not update restored tab ids: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		this.host.persistOpenTabs();
	}

	/** Bind extensions for `runtime` and publish any session-id replacement that `session_start` triggered. */
	async bindWithCanonicalRename(
		runtime: AgentSessionRuntime,
		backgroundTabId: string,
		bind: (runtime: AgentSessionRuntime, backgroundTabId: string) => Promise<void>,
	): Promise<void> {
		const beforeSessionId = runtime.session.sessionManager.getSessionId();
		await bind(runtime, backgroundTabId);
		const afterSessionId = runtime.session.sessionManager.getSessionId();
		await this.persistCanonicalSessionRename(beforeSessionId, afterSessionId);
	}

	/** Start only after the shared layout has adopted its baseline and Home has rendered. */
	startKeepAlive(): void {
		this.keepAliveStarted = true;
		for (const tab of this.host.tabManager?.list() ?? []) {
			if (tab.keepAlive) this.updateKeepAlive(tab);
		}
	}

	/** Schedule opted-in tabs without activating them or replaying their transcripts. */
	updateKeepAlive(tab: AgentTab): void {
		if (!tab.keepAlive) {
			this.pendingKeepAlive.delete(tab);
			return;
		}
		if (!this.keepAliveStarted || this.host.stopping || !tab.deferred || tab.loading) return;
		this.pendingKeepAlive.add(tab);
		if (this.drainingKeepAlive) return;
		this.drainingKeepAlive = true;
		setImmediate(() => void this.drainKeepAlive());
	}

	private async drainKeepAlive(): Promise<void> {
		try {
			for (const tab of this.pendingKeepAlive) {
				this.pendingKeepAlive.delete(tab);
				if (this.host.stopping) break;
				if (!tab.keepAlive || !tab.deferred || tab.loading || this.host.tabManager?.get(tab.id) !== tab) continue;
				try {
					await this.loadKeepAlive(tab, tab.deferred.workdir);
				} catch (error) {
					this.host.showWarning(
						`Keep alive: ${tab.title}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		} finally {
			this.drainingKeepAlive = false;
		}
	}

	private async loadKeepAlive(tab: AgentTab, cwd: string): Promise<void> {
		if (!existsSync(cwd)) {
			this.host.showWarning(`Keep alive: ${tab.title} skipped; directory not found: ${cwd}`);
			return;
		}
		const { session } = this.host;
		const saved = new ProjectTrustStore(this.host.agentDir).get(cwd);
		const trusted =
			session.sessionManager.getCwd() === cwd
				? session.settingsManager.isProjectTrusted() && saved !== false
				: saved === true;
		if (!trusted) {
			this.host.showWarning(`Keep alive: open ${tab.title} to review project trust for ${cwd}.`);
			return;
		}
		const loaded = await this.ensureTabLoaded(tab, (dir) =>
			createProjectTrustContext({
				cwd: dir,
				mode: "interactive",
				settingsManager: session.settingsManager,
				hasUI: false,
			}),
		);
		if (!loaded || this.host.stopping || this.host.tabManager?.get(tab.id) !== tab) return;
		if (!tab.runtime?.session.settingsManager.isProjectTrusted()) {
			tab.loading = false;
			tab.loadingPhase = undefined;
			this.host.showWarning(`Keep alive: ${tab.title} skipped; project not trusted.`);
			return;
		}
		await waitForTabBindOrPark(tab, this.host.bindTabExtensions(tab));
	}

	/** Materialize a deferred tab's runtime on demand, persisting any canonical session-id rename. */
	async ensureTabLoaded(
		tab: AgentTab,
		trustContext = (cwd: string) => this.host.projectTrustContext(cwd),
	): Promise<boolean> {
		if (tab.runtime) return true;
		const manager = this.host.tabManager;
		if (!manager) return false;
		try {
			const { recordedSessionId, actualSessionId } = await manager.materializeTab(tab.id, {
				projectTrustContextFactory: trustContext,
			});
			await this.persistCanonicalSessionRename(recordedSessionId, actualSessionId);
			this.host.clearTabPreviewCache(tab.id);
			return true;
		} catch (error) {
			this.host.showError(
				`Failed to load tab "${tab.title}": ${error instanceof Error ? error.message : String(error)}`,
			);
			this.host.ui.requestRender();
			return false;
		}
	}

	/** Materialize a deferred tab inside the serialized switch queue so rapid switches cannot interleave. */
	async activateDeferredTab(tab: AgentTab, mountLoadedTab: (tab: AgentTab) => Promise<void>): Promise<void> {
		const manager = this.host.tabManager;
		if (!manager) return;
		await this.host.enqueueTabSwitch(async () => {
			if (manager.get(tab.id) !== tab) return;
			const spec = tab.deferred;
			if (spec && !existsSync(spec.workdir)) {
				const cwd = this.host.tabsWorkdir;
				try {
					if (!manager.resolveDeferredFile(tab)) {
						this.host.showError(
							`Missing directory: ${spec.workdir}. No session file found. Use /delete-session ${tab.title} to remove the tab.`,
						);
						return;
					}
				} catch (error) {
					this.host.showError(error instanceof Error ? error.message : String(error));
					return;
				}
				// A tab-scoped dialog would park behind Home while this switch owns the queue.
				const confirmed = await this.showTypedWordConfirm({
					title: "Missing working directory",
					word: "use",
					body: [
						theme.fg("text", `Directory no longer exists: ${spec.workdir}`),
						theme.fg("text", `Open "${tab.title}" in ${cwd} instead?`),
					],
				});
				if (!confirmed || manager.get(tab.id) !== tab || !tab.deferred || tab.runtime) return;
				tab.deferred = { ...tab.deferred, workdir: cwd };
			}
			if (!(await this.ensureTabLoaded(tab))) return;
			if (manager.get(tab.id) !== tab || !tab.runtime) return;
			await mountLoadedTab(tab);
		});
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
			const startupRestore = this.host.startupRestore;
			// A fresh session may still hold a startup `custom` entry, so look for
			// actual conversation turns to distinguish it from a resumed session.
			// When `main.ts` pre-loaded a persisted tab from `open_tabs.json`, that
			// session already holds conversation turns by design.
			if (
				!startupRestore &&
				session.sessionManager.buildSessionContext().messages.some((m) => this.host.isConversationMessage(m))
			) {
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
			const preloadedId = startupRestore?.recordedSessionId;
			// Entries that are not already mounted as the initial tab.
			const entries = snapshot.sessionIds.filter((id) => id !== currentId && id !== preloadedId);
			if (entries.length === 0 && !startupRestore) return false;
			// Sessions sitting in the trash were deleted on purpose. A restore that rebuilt one of
			// them leaves a placeholder file behind, so the id has to be checked against the trash
			// rather than against the files on disk. The trash is shared across project directories
			// and one session id can appear in several of them, so the directory the file came from
			// is part of the match.
			const trashedDirsBySessionId = await buildTrashedDirsBySessionId();

			// List the whole persisted layout as loading chips only when startup still needs to
			// eagerly build an active tab (when `main.ts` did not already boot into one).
			const startupAlreadyInLayout = Boolean(startupRestore) || snapshot.sessionIds.includes(currentId);
			if (!startupAlreadyInLayout) {
				this.host.setRestoringTabs(
					entries.map((id, index) => {
						const tabMeta = meta.get(id);
						return {
							id,
							title: tabMeta?.title ?? defaultAgentTitle(index + 1),
							color: tabMeta?.color,
							keepAlive: tabMeta?.keepAlive,
						};
					}),
				);
			}
			await this.host.activateHome();
			enteredHome = true;
			if (!startupAlreadyInLayout) this.host.ui.renderNow();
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
				startupRestore,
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
	 * Restore the persisted tab layout in O(1) startup work: at most one active
	 * tab is built eagerly (zero when `main.ts` already booted directly into it),
	 * and every other persisted tab is registered as a lightweight deferred tab
	 * that materializes on demand when visited or targeted.
	 */
	async loadRestoredTabs(options: LoadRestoredTabsOptions): Promise<void> {
		const manager = this.host.tabManager;
		if (!manager) return;
		const {
			entries,
			meta,
			sessionDir,
			currentId,
			persistedIds,
			activeSessionId,
			trashedDirsBySessionId,
			startupRestore,
		} = options;
		const initialId = manager.getActive().id;
		const errors: string[] = [];
		const failedCandidateIds = new Set<string>();
		const restoredById = new Map<string, RestoredTab>();
		// Recorded ids whose session opened under a different id; each one is written to
		// the shared set once, before peer polling starts.
		const renamedSessionIds = new Set<string>();
		// Recorded ids whose session was deleted. The layout drops them so the next start
		// does not read them again.
		const deletedSessionIds: string[] = [];
		const dirIndex = new SessionDirIndex();

		const resolveEntryPath = (sessionId: string, workdir: string): string | undefined =>
			dirIndex.resolve(sessionDir, sessionId) ??
			dirIndex.resolve(getDefaultSessionDirPath(this.host.tabsWorkdir), sessionId) ??
			dirIndex.resolve(getDefaultSessionDirPath(workdir), sessionId);

		const recordRename = (fromId: string, toId: string): void => {
			if (toId === fromId || renamedSessionIds.has(fromId)) return;
			renamedSessionIds.add(fromId);
			try {
				replaceOpenTabSessionIds(this.host.tabsWorkdir, [{ from: fromId, to: toId }]);
			} catch (error) {
				this.host.showWarning(
					`Could not update restored tab ids: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		};

		try {
			// Filter trashed sessions up front and clean up empty shadow placeholders.
			const nonDeletedEntries: Array<{
				sessionId: string;
				tabMeta: MixcodeTabMeta | undefined;
				workdir: string;
				sessionPath: string | undefined;
			}> = [];
			for (const sessionId of entries) {
				const tabMeta = meta.get(sessionId);
				const title = tabMeta?.title;
				const workdir = tabMeta?.workdir ?? this.host.tabsWorkdir;
				const sessionPath = resolveEntryPath(sessionId, workdir);
				if (
					isTrashedSessionInDirs(trashedDirsBySessionId.get(sessionId), [
						sessionDir,
						getDefaultSessionDirPath(this.host.tabsWorkdir),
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
							this.host.showWarning(
								`Could not move a deleted session's placeholder: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
					}
					continue;
				}
				nonDeletedEntries.push({ sessionId, tabMeta, workdir, sessionPath });
			}

			// A layout that already records the startup session (or was pre-loaded by `main.ts`)
			// keeps that session's tab as the single eagerly built runtime.
			const preloadedRecordedId = startupRestore?.recordedSessionId;
			const startupInLayout = Boolean(preloadedRecordedId) || persistedIds.includes(currentId);
			let eagerTabId: string | undefined;
			if (startupInLayout) {
				const metaKey = preloadedRecordedId ?? currentId;
				const startupMeta = meta.get(metaKey);
				if (preloadedRecordedId && preloadedRecordedId !== currentId) {
					recordRename(preloadedRecordedId, currentId);
				}
				if (startupMeta?.title) {
					manager.restoreTitle(initialId, startupMeta.title, { titleLocked: startupMeta.titleLocked });
				}
				manager.setColor(initialId, startupMeta?.color);
				if (startupMeta?.keepAlive) manager.setKeepAlive(initialId, true);
				restoredById.set(metaKey, {
					id: initialId,
					title: startupMeta?.title,
					titleLocked: startupMeta?.titleLocked,
					unread: startupMeta?.unread ?? false,
				});
				eagerTabId = initialId;
			} else if (nonDeletedEntries.length > 0) {
				// No persisted tab is loaded yet (direct InteractiveMode startup with a transient tab):
				// eagerly load only the active target tab (falling back to the next candidate on failure).
				const activeCandidate = activeSessionId
					? nonDeletedEntries.find((entry) => entry.sessionId === activeSessionId)
					: undefined;
				const eagerCandidates = activeCandidate
					? [activeCandidate, ...nonDeletedEntries.filter((entry) => entry !== activeCandidate)]
					: nonDeletedEntries;

				for (const candidate of eagerCandidates) {
					const { sessionId, tabMeta, workdir, sessionPath } = candidate;
					const title = tabMeta?.title;
					const restoring = this.host.getRestoringTabs().find((item) => item.id === sessionId);
					try {
						if (restoring) restoring.phase = "session";
						const tab = sessionPath
							? await manager.openSessionTab(sessionPath, { title, workdir, id: sessionId, focus: false })
							: await manager.createTab({ title, workdir, id: sessionId, sessionId, focus: false });
						if (tabMeta?.color) manager.setColor(tab.id, tabMeta.color);
						if (tabMeta?.keepAlive) manager.setKeepAlive(tab.id, true);
						restoredById.set(sessionId, {
							id: tab.id,
							title,
							titleLocked: tabMeta?.titleLocked,
							unread: tabMeta?.unread ?? false,
						});
						eagerTabId = tab.id;
						tab.loadingPhase = "resources";
						if (restoring) restoring.phase = "resources";
						const bind = this.host.bindTabExtensions(tab);
						const recordTabRename = (): void => {
							recordRename(sessionId, tabSessionId(tab));
						};
						const parked = (await waitForTabBindOrPark(tab, bind)) === "parked";
						recordTabRename();
						if (parked) {
							void bind.then(() => {
								recordTabRename();
							});
						}
						break;
					} catch (error) {
						failedCandidateIds.add(sessionId);
						errors.push(error instanceof Error ? error.message : String(error));
					}
				}
			}

			// Register all remaining non-deleted persisted tabs as lightweight deferred tabs
			// (only when at least one eager tab succeeded, so an all-failed restore retains the fresh tab).
			if (eagerTabId) {
				for (const entry of nonDeletedEntries) {
					if (restoredById.has(entry.sessionId) || failedCandidateIds.has(entry.sessionId)) continue;
					const { sessionId, tabMeta, workdir, sessionPath } = entry;
					const tab = manager.registerDeferredTab({
						id: sessionId,
						sessionId,
						workdir,
						sessionPath,
						title: tabMeta?.title,
						titleLocked: tabMeta?.titleLocked,
						color: tabMeta?.color,
						keepAlive: tabMeta?.keepAlive,
						unread: tabMeta?.unread ?? false,
					});
					restoredById.set(sessionId, {
						id: tab.id,
						title: tabMeta?.title,
						titleLocked: tabMeta?.titleLocked,
						unread: tabMeta?.unread ?? false,
					});
				}
			}

			// Build restoredTabs in the exact persisted order.
			const restoredTabs: RestoredTab[] = [];
			for (const persistedId of persistedIds) {
				const item = restoredById.get(persistedId);
				if (item) restoredTabs.push(item);
			}
			for (const item of restoredById.values()) {
				if (!restoredTabs.includes(item)) restoredTabs.push(item);
			}

			// Deleted ids leave the shared set by name, before anything else publishes: the
			// delta publish reports the local layout, and these ids were never part of a
			// published baseline. A live tab can hold one of these ids anyway, because a bind
			// can replace a session, and a live tab stays in the set.
			const liveSessionIds = new Set(manager.list().map((tab) => tabSessionId(tab)));
			const forgottenSessionIds = deletedSessionIds.filter((id) => !liveSessionIds.has(id));
			if (forgottenSessionIds.length > 0) this.host.sharedTabLayout?.forgetSessions(forgottenSessionIds);

			if (restoredTabs.length === 0) {
				if (errors.length > 0) this.host.showWarning(`Could not restore tabs: ${errors[0]}`);
				else if (deletedSessionIds.length > 0) this.host.showStatus(deletedStatus(deletedSessionIds.length));
				return;
			}

			// A startup session outside the layout is the transient tab the restore replaces.
			if (!startupInLayout && manager.size > 1) await manager.closeTab(initialId);
			manager.reorder(restoredTabs.map((item) => item.id));
			this.applyRestoredTabTitles(manager, restoredTabs);

			const mountedId = this.host.homeSelection.active ? undefined : this.host.activeTabIdForUi;
			const mountedTab = mountedId ? manager.get(mountedId) : undefined;
			if (mountedTab) {
				if (manager.getActive() !== mountedTab) manager.activate(mountedTab.id);
			} else {
				const target =
					(eagerTabId && manager.get(eagerTabId)?.id) ??
					restoredTabs.find((item) => item.id === activeSessionId)?.id ??
					manager.list()[0]!.id;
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
