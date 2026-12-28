import { getDefaultSessionDir } from "../../session-manager.ts";
import {
	forgetOpenTabs,
	isStateLockHeldAsync,
	mutateOpenTabs,
	readTabMeta,
	replaceOpenTabSessionIds,
	resolveSessionPath,
	saveTabMeta,
	saveTabMetaAsync,
	stateFilePath,
	type TabLayoutEntry,
	type TabMetaUpdate,
	waitForStateLockAsync,
	writeOpenTabs,
} from "./mixcode-state.ts";
import { type PeerTabSync, startPeerTabSync } from "./peer-tab-sync.ts";
import { ensureTabSessionPersisted } from "./tab-layout-file.ts";
import { type AgentTab, type TabManager, tabBusyPhrase, tabSessionId, tabWorkdir } from "./tab-manager.ts";

/** Coalescing window for background metadata updates (e.g. unread badges on `agent_settled`). */
const DEFAULT_DEFERRED_PUBLISH_DEBOUNCE_MS = 150;

interface TabMetaSnapshot extends TabLayoutEntry {
	readRevision: number;
}

interface TabSnapshot {
	id: string;
	tab: AgentTab;
	meta: TabMetaSnapshot;
}

export interface SharedTabLayoutOptions {
	manager: TabManager;
	workdir: string;
	sessionDir: string;
	enqueue: (operation: () => Promise<void>) => Promise<void>;
	refreshActiveTab: () => Promise<void>;
	disposeTabUi: (id: string) => void;
	/** Bind a tab opened for a peer in the background, so its chip leaves the loading state. */
	onTabOpened: (tab: AgentTab) => void;
	onError: (error: unknown) => void;
	/** Debounce window in milliseconds for deferred metadata flushes. Default: 150. */
	deferredDebounceMs?: number;
}

function sameBadge(previous: TabMetaSnapshot, next: TabMetaSnapshot): boolean {
	return previous.unread === next.unread && previous.readRevision === next.readRevision;
}

function sameTabMeta(previous: TabMetaSnapshot | undefined, next: TabMetaSnapshot): boolean {
	if (!previous) return false;
	return (
		previous.sessionId === next.sessionId &&
		previous.title === next.title &&
		previous.autoTitle === next.autoTitle &&
		previous.titleLocked === next.titleLocked &&
		previous.workdir === next.workdir &&
		previous.color === next.color &&
		previous.keepAlive === next.keepAlive &&
		sameBadge(previous, next)
	);
}

function buildMetaPatch(previous: TabMetaSnapshot | undefined, meta: TabMetaSnapshot, full: boolean): TabMetaUpdate {
	if (!previous || previous.sessionId !== meta.sessionId) {
		// An unmarked tab may have joined a session a peer already marked. Only an explicit off clears it.
		const { keepAlive, ...other } = meta;
		return keepAlive ? meta : other;
	}
	if (full) return meta;
	return {
		sessionId: meta.sessionId,
		...(meta.title !== previous.title ||
		meta.autoTitle !== previous.autoTitle ||
		meta.titleLocked !== previous.titleLocked
			? { title: meta.title, autoTitle: meta.autoTitle, titleLocked: meta.titleLocked }
			: {}),
		...(meta.color !== previous.color ? { color: meta.color } : {}),
		...(meta.keepAlive !== previous.keepAlive ? { keepAlive: meta.keepAlive } : {}),
		...(meta.workdir !== previous.workdir ? { workdir: meta.workdir } : {}),
		...(!sameBadge(previous, meta) ? { unread: meta.unread } : {}),
	};
}

/**
 * Put a tab this instance opened at the position it was created in instead of at the end of
 * the record. A fork, a clone, or a `/new-session` from an agent tab is created right after
 * its source, so the nearest local tab that follows it in the record marks where it belongs;
 * a tab with none after it (the last one locally) keeps the record's end, which is where a
 * peer's own tabs stay put.
 */
function keepLocalPlacementOfAddedTabs(
	ordered: string[],
	added: readonly TabSnapshot[],
	localOrder: readonly TabSnapshot[],
): void {
	for (const tab of added) {
		const id = tab.meta.sessionId;
		if (ordered.includes(id)) continue;

		const localIndex = localOrder.findIndex((entry) => entry.id === tab.id);
		const followingLocalTabs = localOrder.slice(localIndex + 1);
		const followingPosition = followingLocalTabs
			.map((sibling) => ordered.indexOf(sibling.meta.sessionId))
			.find((position) => position >= 0);
		ordered.splice(followingPosition ?? ordered.length, 0, id);
	}
}

/** Publish local layout changes and reconcile remote changes through the same tab queue. */
export class SharedTabLayout {
	private readonly options: SharedTabLayoutOptions;
	private readonly deferredDebounceMs: number;
	private baseline: TabSnapshot[] = [];
	private metaBaseline = new Map<string, TabMetaSnapshot>();
	private inFlightMeta = new Map<string, TabMetaSnapshot>();
	private activeSessionId: string | undefined;
	private suspensionDepth = 0;
	private sync: PeerTabSync | undefined;
	private deferredTimer: ReturnType<typeof setTimeout> | undefined;
	private activeMetaWrite: Promise<void> | undefined;
	private pendingMetaFlush = false;
	private pendingMetaReplace = false;
	private started = false;
	private disposed = false;

	constructor(options: SharedTabLayoutOptions) {
		this.options = options;
		this.deferredDebounceMs = options.deferredDebounceMs ?? DEFAULT_DEFERRED_PUBLISH_DEBOUNCE_MS;
	}

	/** Seed local sessions without replacing peer entries, then begin polling. */
	start(): void {
		if (this.started || this.disposed) return;
		const persisted = this.options.manager.list().some((tab) => tab.runtime?.session.sessionManager.isPersisted());
		if (!persisted) return;
		// Must precede the first publish; publishing before adopting overwrites the record.
		this.adoptStoredTabMeta();
		this.started = true;
		this.publish();
		const localKeepAlive = new Map<AgentTab, boolean>();
		this.sync = startPeerTabSync({
			workdir: this.options.workdir,
			getLocalSessionIds: () => this.snapshot().map((tab) => tab.meta.sessionId),
			execute: (operation) =>
				this.options.enqueue(async () => {
					if (this.disposed) return;
					// Flush any coalesced local metadata before peer reconciliation reads disk,
					// so `adoptStoredTabMeta()` cannot overwrite a freshly set unread badge.
					await this.flush();
					if (this.disposed) return;
					this.suspensionDepth++;
					try {
						await operation();
					} finally {
						this.suspensionDepth--;
						this.remember();
						for (const [tab, enabled] of localKeepAlive) {
							if (this.options.manager.get(tab.id) === tab) this.options.manager.setKeepAlive(tab.id, enabled);
						}
						localKeepAlive.clear();
					}
				}),
			openTab: async ({ sessionId }) => {
				const manager = this.options.manager;
				const meta = readTabMeta(this.options.workdir).get(sessionId);
				const sessionDir = meta?.workdir ? getDefaultSessionDir(meta.workdir) : this.options.sessionDir;
				const path =
					resolveSessionPath(this.options.sessionDir, sessionId) ?? resolveSessionPath(sessionDir, sessionId);
				if (!path) throw new Error(`Shared session is not on disk yet: ${sessionId}`);
				const previous = manager.getActive().id;
				const tab = await manager.openSessionTab(path, { title: meta?.title, workdir: meta?.workdir });
				// This pass asked for the id the file name carries; the session's own id is
				// in its header. Point the shared set at the real id, or the next pass asks
				// for the stale one again and opens another tab.
				const actualId = tabSessionId(tab);
				if (actualId !== sessionId) {
					await waitForStateLockAsync(`${stateFilePath(this.options.workdir)}.lock`);
					if (this.disposed) return;
					try {
						replaceOpenTabSessionIds(this.options.workdir, [{ from: sessionId, to: actualId }]);
					} catch (error) {
						this.options.onError(error);
					}
				}
				if (meta?.title) manager.restoreTitle(tab.id, meta.title, { titleLocked: meta.titleLocked });
				manager.setColor(tab.id, meta?.color);
				manager.setKeepAlive(tab.id, meta?.keepAlive === true);
				manager.setUnread(tab.id, meta?.unread ?? false);
				// A background open binds the tab's extensions, so its chip leaves the loading
				// state instead of spinning until a first focus.
				this.options.onTabOpened(tab);
				// The background open must not steal the user's editor focus, nor the
				// badge the tab it returns to was showing.
				if (manager.get(previous)) manager.restoreFocus(previous);
			},
			closeTab: async (sessionId) => {
				const manager = this.options.manager;
				const tab = manager.list().find((entry) => tabSessionId(entry) === sessionId);
				if (!tab || tabBusyPhrase(tab) || manager.size <= 1) return;
				const wasActive = manager.getActive() === tab;
				await manager.closeTab(tab.id);
				this.options.disposeTabUi(tab.id);
				if (wasActive) await this.options.refreshActiveTab();
			},
			reorderTabs: (sessionIds) => {
				const manager = this.options.manager;
				const tabIds = sessionIds.flatMap((sessionId) => {
					const tab = manager.list().find((entry) => tabSessionId(entry) === sessionId);
					return tab ? [tab.id] : [];
				});
				manager.reorder(tabIds);
				// A user can toggle a tab while a peer open awaits its runtime and publishing is suspended.
				for (const tab of manager.list()) {
					const previous = this.metaBaseline.get(tab.id);
					if (previous?.sessionId === tabSessionId(tab) && previous.keepAlive !== tab.keepAlive) {
						localKeepAlive.set(tab, tab.keepAlive === true);
					}
				}
				this.adoptStoredTabMeta();
			},
			onError: this.options.onError,
		});
	}

	/**
	 * Adopt stored metadata for every local tab. A start that does not
	 * run the layout restore leaves the tabs at their defaults, so the first publish would
	 * write those defaults over the recorded state and drop a badge the previous run saved.
	 */
	private adoptStoredTabMeta(): void {
		const manager = this.options.manager;
		const meta = readTabMeta(this.options.workdir);
		for (const tab of manager.list()) {
			const stored = meta.get(tabSessionId(tab));
			if (!stored) continue;
			if (stored.title) manager.restoreTitle(tab.id, stored.title, { titleLocked: stored.titleLocked });
			manager.setColor(tab.id, stored.color);
			manager.setKeepAlive(tab.id, stored.keepAlive === true);
			manager.setUnread(tab.id, stored.unread);
		}
	}

	/** Persist only the deltas since the previous local mutation; report failures for retry. */
	publish(): void {
		if (!this.started || this.disposed || this.suspensionDepth > 0) return;
		this.clearDeferredTimer();
		try {
			this.publishChanges(false);
		} catch (error) {
			this.options.onError(error);
		}
	}

	/**
	 * Coalesce background metadata changes (such as unread badges when many tabs
	 * finish turns together) and flush them asynchronously so high-latency
	 * filesystems never block the TUI event loop.
	 */
	schedulePublish(): void {
		if (!this.started || this.disposed || this.suspensionDepth > 0) return;
		if (this.activeMetaWrite) {
			this.pendingMetaFlush = true;
			return;
		}
		this.clearDeferredTimer();
		this.deferredTimer = setTimeout(() => {
			this.deferredTimer = undefined;
			void this.runDeferredPublish();
		}, this.deferredDebounceMs);
		this.deferredTimer.unref?.();
	}

	/** Await any scheduled or in-flight deferred metadata write. */
	async flush(): Promise<void> {
		if (!this.started || this.disposed) return;
		while (!this.disposed) {
			if (this.activeMetaWrite) {
				await this.activeMetaWrite;
				continue;
			}
			// While suspended (inside a transaction or peer reconciliation), drain any
			// in-flight async write above so sync callers cannot collide with it, but
			// leave scheduled work intact for the enclosing scope to settle.
			if (this.suspensionDepth > 0) return;
			if (this.deferredTimer) {
				this.clearDeferredTimer();
				await this.runDeferredPublish();
				continue;
			}
			if (this.pendingMetaFlush) {
				this.pendingMetaFlush = false;
				await this.runDeferredPublish();
				continue;
			}
			break;
		}
	}

	/**
	 * Record the focused tab for the next start.
	 *
	 * Focus is not a layout change, so no delta publish covers it: the peer poll folds the focused
	 * tab into its baseline without writing it, and the next `publish()` then sees no change and
	 * skips the write. The exit path calls this so a restart selects the tab the user left on
	 * (`docs/tabs.md`, Startup restore) instead of whichever tab was published last.
	 */
	publishFocus(): void {
		if (!this.started || this.disposed) return;
		const activeTab = this.options.manager.activeTab();
		const active = activeTab ? tabSessionId(activeTab) : undefined;
		if (!active) return;
		try {
			// No membership change, so a peer's entries survive; the delta baseline follows the write.
			mutateOpenTabs(this.options.workdir, () => {}, active);
			this.activeSessionId = active;
		} catch (error) {
			this.options.onError(error);
		}
	}

	/**
	 * Drop sessions from the shared membership. Called for sessions that were deleted,
	 * whose removal must not depend on the local delta snapshot.
	 *
	 * Call it after the transaction that closed the tabs, never inside one: that
	 * transaction's own publish re-adds every id a local tab still holds. There is no
	 * `started` guard because the startup restore runs before `start()`, and the write is
	 * a read-modify-write, so it keeps the entries a peer published.
	 */
	forgetSessions(sessionIds: readonly string[]): void {
		if (this.disposed) return;
		try {
			forgetOpenTabs(this.options.workdir, sessionIds);
		} catch (error) {
			this.options.onError(error);
		}
	}

	/** Batch a local workflow into one publication. */
	async transaction(operation: () => Promise<void>, options: { replace?: boolean } = {}): Promise<void> {
		this.suspensionDepth++;
		try {
			await operation();
		} finally {
			this.suspensionDepth--;
			if (this.suspensionDepth === 0 && this.started && !this.disposed) {
				this.clearDeferredTimer();
				try {
					this.publishChanges(options.replace ?? false);
				} catch (error) {
					this.options.onError(error);
				}
			}
		}
	}

	/** Reconcile immediately, using the same queue and callbacks as the periodic poll. */
	async reconcileNow(): Promise<void> {
		await this.sync?.reconcileNow();
	}

	/** Stop polling before the host tears down runtimes. */
	dispose(): void {
		this.clearDeferredTimer();
		this.inFlightMeta.clear();
		this.pendingMetaFlush = false;
		this.pendingMetaReplace = false;
		this.disposed = true;
		this.sync?.dispose();
		this.sync = undefined;
	}

	private clearDeferredTimer(): void {
		if (!this.deferredTimer) return;
		clearTimeout(this.deferredTimer);
		this.deferredTimer = undefined;
	}

	private snapshot(): TabSnapshot[] {
		return this.options.manager.list().map((tab) => ({
			id: tab.id,
			tab,
			meta: {
				sessionId: tabSessionId(tab),
				title: tab.title,
				autoTitle: tab.autoTitle,
				titleLocked: tab.titleLocked,
				workdir: tabWorkdir(tab),
				color: tab.color,
				keepAlive: tab.keepAlive,
				unread: tab.unread,
				readRevision: tab.readRevision ?? 0,
			},
		}));
	}

	private remember(): void {
		this.baseline = this.snapshot();
		this.metaBaseline = new Map(this.baseline.map((tab) => [tab.id, tab.meta]));
		const active = this.options.manager.activeTab();
		this.activeSessionId = active ? tabSessionId(active) : undefined;
	}

	private publishMembership(next: readonly TabSnapshot[], replace: boolean): void {
		const previousById = new Map(this.baseline.map((tab) => [tab.id, tab]));
		const nextById = new Map(next.map((tab) => [tab.id, tab]));
		const added = next.filter((tab) => !previousById.has(tab.id));
		const removed = this.baseline.filter((tab) => !nextById.has(tab.id));
		const rebound = next.flatMap((tab) => {
			const previous = previousById.get(tab.id);
			return previous && previous.meta.sessionId !== tab.meta.sessionId ? [{ previous, tab }] : [];
		});
		const reordered =
			next.length === this.baseline.length && next.some((tab, index) => tab.id !== this.baseline[index]?.id);
		const activeTab = this.options.manager.activeTab();
		const active = activeTab ? tabSessionId(activeTab) : undefined;
		const activeChanged = active !== this.activeSessionId;

		for (const tab of next) {
			if (added.includes(tab) || replace || rebound.some((entry) => entry.tab === tab)) {
				ensureTabSessionPersisted(tab.tab);
			}
		}
		if (replace) {
			writeOpenTabs(
				this.options.workdir,
				next.map((tab) => tab.meta.sessionId),
				active,
			);
		} else if (added.length || removed.length || rebound.length || reordered || activeChanged) {
			mutateOpenTabs(
				this.options.workdir,
				(ids) => {
					let ordered = [...ids];
					for (const tab of removed) ordered = ordered.filter((id) => id !== tab.meta.sessionId);
					for (const { previous, tab } of rebound) {
						const index = ordered.indexOf(previous.meta.sessionId);
						const existingIndex = ordered.indexOf(tab.meta.sessionId);
						ordered = ordered.filter((id) => id !== tab.meta.sessionId);
						if (index >= 0) ordered.splice(index, 1, tab.meta.sessionId);
						else if (existingIndex >= 0) ordered.splice(existingIndex, 0, tab.meta.sessionId);
						else ordered.push(tab.meta.sessionId);
					}
					keepLocalPlacementOfAddedTabs(ordered, added, next);
					if (reordered) {
						const localOrder = next.map((tab) => tab.meta.sessionId);
						ordered = [
							...localOrder.filter((id) => ordered.includes(id)),
							...ordered.filter((id) => !localOrder.includes(id)),
						];
					}
					ids.clear();
					for (const id of ordered) ids.add(id);
				},
				activeChanged ? active : undefined,
			);
		}
		this.baseline = [...next];
		this.activeSessionId = active;
	}

	/** Write the membership and metadata that changed since the last publish. */
	private publishChanges(replace: boolean): void {
		const next = this.snapshot();
		this.publishMembership(next, replace);

		const effectiveReplace = replace || this.pendingMetaReplace;
		const changedMeta = next.filter(
			(tab) => !sameTabMeta(this.inFlightMeta.get(tab.id) ?? this.metaBaseline.get(tab.id), tab.meta),
		);
		if (changedMeta.length === 0 && !effectiveReplace) {
			this.pruneMetaBaseline(next);
			return;
		}
		if (this.activeMetaWrite || isStateLockHeldAsync(`${stateFilePath(this.options.workdir)}.lock`)) {
			// An async metadata write in this same process may currently hold
			// `mixcode_state.json.lock`. Deferring instead of calling sync `saveTabMeta`
			// avoids self-deadlocking on `Atomics.wait`.
			if (effectiveReplace) this.pendingMetaReplace = true;
			if (this.activeMetaWrite) {
				this.pendingMetaFlush = true;
			} else {
				void this.runDeferredPublish();
			}
			return;
		}
		const patches = (effectiveReplace ? next : changedMeta).map((tab) =>
			buildMetaPatch(this.metaBaseline.get(tab.id), tab.meta, effectiveReplace),
		);
		try {
			saveTabMeta(this.options.workdir, patches);
		} catch (error) {
			if (effectiveReplace) this.pendingMetaReplace = true;
			throw error;
		}
		this.pendingMetaFlush = false;
		this.pendingMetaReplace = false;
		this.metaBaseline = new Map(next.map((tab) => [tab.id, tab.meta]));
	}

	private async runDeferredPublish(): Promise<void> {
		if (!this.started || this.disposed || this.suspensionDepth > 0) return;
		if (this.activeMetaWrite) {
			this.pendingMetaFlush = true;
			return;
		}
		const replace = this.pendingMetaReplace;
		this.pendingMetaReplace = false;
		// Leave membership to the rename so it can migrate the saved focus from the old session id.
		const next = this.snapshot();
		const changedMeta = next.filter((tab) => !sameTabMeta(this.metaBaseline.get(tab.id), tab.meta));
		if (changedMeta.length === 0 && !replace) {
			this.pruneMetaBaseline(next);
			return;
		}
		const target = replace ? next : changedMeta;
		const patches = target.map((tab) => buildMetaPatch(this.metaBaseline.get(tab.id), tab.meta, replace));
		const committed = target.map((tab) => [tab.id, tab.meta] as const);
		this.inFlightMeta = new Map(committed);

		const writePromise = saveTabMetaAsync(this.options.workdir, patches)
			.then(() => {
				if (this.disposed) return;
				for (const [id, meta] of committed) this.metaBaseline.set(id, meta);
				this.pruneMetaBaseline(this.snapshot());
			})
			.catch((error) => {
				if (this.disposed) return;
				if (replace) this.pendingMetaReplace = true;
				this.options.onError(error);
			})
			.finally(() => {
				this.inFlightMeta.clear();
				this.activeMetaWrite = undefined;
				if (this.pendingMetaFlush && !this.disposed && this.started && this.suspensionDepth === 0) {
					this.pendingMetaFlush = false;
					void this.runDeferredPublish();
				}
			});
		this.activeMetaWrite = writePromise;
		await writePromise;
	}

	private pruneMetaBaseline(live: readonly TabSnapshot[]): void {
		if (this.metaBaseline.size === live.length) return;
		const liveIds = new Set(live.map((tab) => tab.id));
		for (const id of this.metaBaseline.keys()) {
			if (!liveIds.has(id)) this.metaBaseline.delete(id);
		}
	}
}
