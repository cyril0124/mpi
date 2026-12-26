/**
 * Interactive commands for saving and restoring tab layout files (`/save-tabs`,
 * `/load-tabs`), plus the save-before-close prompt used by `/close-all-sessions`.
 *
 * Layout restoration runs inside `enqueueTabSwitch` and
 * `SharedTabLayout.transaction(..., { replace: true })` so concurrent peer syncs
 * cannot interleave with half-applied tab changes.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import type { ProjectTrustContext } from "../../../../core/extensions/index.ts";
import { type HomeSelectionState, syncHomeSelectionToTab } from "../../../../core/mixcode/home/home-state.ts";
import type { SharedTabLayout } from "../../../../core/mixcode/multi-tab/shared-tab-layout.ts";
import {
	buildTrashedDirsBySessionId,
	isTrashedSessionInDirs,
	SessionDirIndex,
} from "../../../../core/mixcode/multi-tab/startup-restore-plan.ts";
import {
	buildTabLayoutSnapshot,
	canPersistTabLayout,
	defaultTabLayoutsDir,
	readTabLayoutFile,
	resolveLoadLayoutPath,
	resolveSaveLayoutPath,
	type SavedTabLayoutEntry,
	writeTabLayoutFile,
} from "../../../../core/mixcode/multi-tab/tab-layout-file.ts";
import {
	type AgentTab,
	type TabManager,
	tabBusyReason,
	tabSessionId,
} from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { waitForTabBindOrPark } from "../../../../core/mixcode/multi-tab/tab-restore-park.ts";
import { nextAvailableAgentTitle } from "../../../../core/mixcode/multi-tab/types.ts";
import { getDefaultSessionDir, getDefaultSessionDirPath } from "../../../../core/session-manager.ts";
import { formatPathRelativeToCwdOrAbsolute } from "../../../../utils/paths.ts";
import {
	type SaveLayoutBeforeCloseChoice,
	SaveLayoutBeforeCloseComponent,
	TabLayoutNamePromptComponent,
} from "../../components/mixcode/multi-tab/tab-layout-name-prompt.ts";
import {
	TAB_LAYOUT_PICKER_HEIGHT_PERCENT,
	TAB_LAYOUT_PICKER_WIDTH_PERCENT,
	TabLayoutPickerComponent,
} from "../../components/mixcode/multi-tab/tab-layout-picker.ts";
import type { BlockedStatus } from "../../program-status-reporter.ts";
import type { HomeRosterEntry } from "../home/home-controller.ts";

export interface TabLayoutActionHost {
	readonly tabManager: TabManager | undefined;
	readonly sharedTabLayout: SharedTabLayout | undefined;
	readonly tabsWorkdir: string;
	readonly sessionDir: string;
	readonly homeSelection: HomeSelectionState;
	readonly ui: TUI;
	readonly quitConfirmWidth: number;
	saveComposerDraft(): void;
	leaveHome(): void;
	enqueueTabSwitch(run: () => Promise<void>): Promise<void>;
	switchActiveTab(tab: AgentTab, homeBehind?: boolean): Promise<void>;
	bindTabExtensions(tab: AgentTab): Promise<void>;
	disposeTabUi(tabId: string): void;
	projectTrustContext(cwd: string): ProjectTrustContext;
	homeRoster(): HomeRosterEntry[];
	setExtensionDialogBlock<T>(status: BlockedStatus, promise: Promise<T>): Promise<T>;
	showError(message: string): void;
	showWarning(message: string): void;
	showStatus(message: string): void;
	/** Override the filename prompt overlay. */
	promptLayoutName?: () => Promise<string | undefined>;
	/** Override the layout file picker overlay. */
	pickLayoutFile?: () => Promise<string | undefined>;
	/** Optional TSP-native layout file picker hook. */
	openTspTabLayoutPicker?: (startDir: string, onChoose: (filePath: string) => void, onCancel: () => void) => boolean;
}

/** Open the centered modal prompt asking for a `.pi/<name>.tabs.json` filename. */
export function showSaveLayoutNamePrompt(
	host: Pick<TabLayoutActionHost, "ui" | "quitConfirmWidth" | "setExtensionDialogBlock">,
): Promise<string | undefined> {
	if (host.ui.hasCapturingOverlay()) return Promise.resolve(undefined);
	return host.setExtensionDialogBlock(
		{ kind: "question", message: "Save Tabs Layout" },
		new Promise<string | undefined>((resolve) => {
			let handle: OverlayHandle | undefined;
			let settled = false;
			const finish = (fileName: string | undefined) => {
				if (settled) return;
				settled = true;
				handle?.hide();
				resolve(fileName);
			};
			handle = host.ui.showOverlay(
				new TabLayoutNamePromptComponent({
					onSubmit: (fileName) => finish(fileName),
					onCancel: () => finish(undefined),
				}),
				{ anchor: "center", width: host.quitConfirmWidth, margin: 1 },
			);
		}),
	);
}

/** Open the centered picker overlay to choose a saved tab layout file. */
export function showLoadLayoutPicker(
	host: Pick<TabLayoutActionHost, "ui" | "tabsWorkdir" | "setExtensionDialogBlock" | "openTspTabLayoutPicker">,
): Promise<string | undefined> {
	if (host.ui.hasCapturingOverlay()) return Promise.resolve(undefined);
	const defaultDir = defaultTabLayoutsDir(host.tabsWorkdir);
	const startDir = existsSync(defaultDir) ? defaultDir : host.tabsWorkdir;
	return host.setExtensionDialogBlock(
		{ kind: "question", message: "Load Tabs Layout" },
		new Promise<string | undefined>((resolve) => {
			let handle: OverlayHandle | undefined;
			let settled = false;
			const finish = (filePath: string | undefined) => {
				if (settled) return;
				settled = true;
				handle?.hide();
				resolve(filePath);
			};
			if (
				host.openTspTabLayoutPicker?.(
					startDir,
					(filePath) => finish(filePath),
					() => finish(undefined),
				)
			) {
				return;
			}
			handle = host.ui.showOverlay(
				new TabLayoutPickerComponent({
					startDir,
					terminalRows: () => host.ui.terminal.rows,
					onChoose: (filePath) => finish(filePath),
					onCancel: () => finish(undefined),
				}),
				{
					anchor: "center",
					width: `${TAB_LAYOUT_PICKER_WIDTH_PERCENT}%`,
					maxHeight: `${TAB_LAYOUT_PICKER_HEIGHT_PERCENT}%`,
					margin: 1,
				},
			);
		}),
	);
}

/** Open the centered modal asking whether to save the current tab layout before closing all tabs. */
export function showSaveLayoutBeforeClosePrompt(
	host: Pick<TabLayoutActionHost, "ui" | "quitConfirmWidth" | "setExtensionDialogBlock">,
	tabCount: number,
): Promise<SaveLayoutBeforeCloseChoice> {
	if (host.ui.hasCapturingOverlay()) return Promise.resolve("cancel");
	return host.setExtensionDialogBlock(
		{ kind: "question", message: "Save Tabs Layout?" },
		new Promise<SaveLayoutBeforeCloseChoice>((resolve) => {
			let handle: OverlayHandle | undefined;
			let settled = false;
			const finish = (choice: SaveLayoutBeforeCloseChoice) => {
				if (settled) return;
				settled = true;
				handle?.hide();
				resolve(choice);
			};
			handle = host.ui.showOverlay(
				new SaveLayoutBeforeCloseComponent({
					tabCount,
					onChoose: (choice) => finish(choice),
				}),
				{ anchor: "center", width: host.quitConfirmWidth, margin: 1 },
			);
		}),
	);
}

/**
 * `/save-tabs [path]`: save the current tab layout to a `.tabs.json` file.
 * Without an argument, prompts for a filename and saves under `<tabsWorkdir>/.pi/<name>.tabs.json`.
 * Returns `true` when the file was written, `false` when cancelled or failed.
 */
export async function handleSaveTabs(host: TabLayoutActionHost, rawArg: string): Promise<boolean> {
	const manager = host.tabManager;
	if (!manager) {
		host.showWarning("Multi-tab is unavailable in this session.");
		return false;
	}
	if (!canPersistTabLayout(manager)) {
		host.showError("Cannot save tab layout when session persistence is disabled (--no-session).");
		return false;
	}

	let targetPath: string;
	const trimmed = rawArg.trim();
	if (trimmed) {
		const resolved = resolveSaveLayoutPath(host.tabsWorkdir, trimmed);
		if (resolved.kind === "invalid") {
			host.showError(resolved.error);
			return false;
		}
		targetPath = resolved.path;
	} else {
		const fileName = await (host.promptLayoutName ? host.promptLayoutName() : showSaveLayoutNamePrompt(host));
		if (!fileName) return false;
		targetPath = join(defaultTabLayoutsDir(host.tabsWorkdir), fileName);
	}

	try {
		const snapshot = buildTabLayoutSnapshot(manager, host.tabsWorkdir);
		writeTabLayoutFile(targetPath, snapshot);
		const displayPath = formatPathRelativeToCwdOrAbsolute(targetPath, host.tabsWorkdir);
		host.showStatus(`Saved ${snapshot.tabs.length} tab(s) to ${displayPath}`);
		return true;
	} catch (error) {
		host.showError(`Failed to save tab layout: ${error instanceof Error ? error.message : String(error)}`);
		return false;
	}
}

interface ResolvedLayoutCandidate {
	entry: SavedTabLayoutEntry;
	sessionPath: string | undefined;
}

/**
 * `/load-tabs [path|name]`: restore a saved tab layout from a `.tabs.json` file (or explicit path).
 * Without an argument, opens the layout picker rooted at `<tabsWorkdir>/.pi`.
 */
export async function handleLoadTabs(host: TabLayoutActionHost, rawArg: string): Promise<void> {
	const manager = host.tabManager;
	if (!manager) {
		host.showWarning("Multi-tab is unavailable in this session.");
		return;
	}

	let filePath: string;
	const trimmed = rawArg.trim();
	if (trimmed) {
		const resolved = resolveLoadLayoutPath(host.tabsWorkdir, trimmed);
		if (resolved.kind === "invalid") {
			host.showError(resolved.error);
			return;
		}
		filePath = resolved.path;
	} else {
		const picked = await (host.pickLayoutFile ? host.pickLayoutFile() : showLoadLayoutPicker(host));
		if (!picked) return;
		filePath = picked;
	}

	const read = readTabLayoutFile(filePath);
	if (read.kind === "missing") {
		host.showError(`Tab layout file not found: ${filePath}`);
		return;
	}
	if (read.kind === "invalid") {
		host.showError(read.error);
		return;
	}

	const layout = read.layout;
	const trashedDirsBySessionId = await buildTrashedDirsBySessionId();
	const dirIndex = new SessionDirIndex();
	const candidates: ResolvedLayoutCandidate[] = [];
	let skippedDeleted = 0;
	let skippedMissingWorkdir = 0;

	for (const entry of layout.tabs) {
		if (!existsSync(entry.workdir)) {
			skippedMissingWorkdir++;
			continue;
		}
		if (
			isTrashedSessionInDirs(trashedDirsBySessionId.get(entry.sessionId), [
				host.sessionDir,
				getDefaultSessionDirPath(entry.workdir),
			])
		) {
			skippedDeleted++;
			continue;
		}
		const sessionPath =
			dirIndex.resolve(host.sessionDir, entry.sessionId) ??
			dirIndex.resolve(getDefaultSessionDir(entry.workdir), entry.sessionId);
		candidates.push({ entry, sessionPath });
	}

	if (candidates.length === 0) {
		host.showError("No restorable tabs found in layout file.");
		return;
	}

	const targetSessionIds = new Set(candidates.map((candidate) => candidate.entry.sessionId));
	const busyBeforeQueue = findBusyClosingTabs(manager, targetSessionIds);
	if (busyBeforeQueue.length > 0) {
		host.showError(`Cannot load tab layout while ${busyBeforeQueue.join(", ")}`);
		return;
	}

	host.saveComposerDraft();

	await host.enqueueTabSwitch(async () => {
		const busyInQueue = findBusyClosingTabs(manager, targetSessionIds);
		if (busyInQueue.length > 0) {
			host.showError(`Cannot load tab layout while ${busyInQueue.join(", ")}`);
			return;
		}

		let loadedCount = 0;
		const loadErrors: string[] = [];
		let targetActiveTab: AgentTab | undefined;
		let aborted = false;

		const apply = async (): Promise<void> => {
			const existingBySessionId = new Map<string, AgentTab>();
			for (const tab of manager.list()) {
				const sid = tabSessionId(tab);
				if (!existingBySessionId.has(sid)) existingBySessionId.set(sid, tab);
			}

			const resolvedBySessionId = new Map<string, { tab: AgentTab; entry: SavedTabLayoutEntry }>();
			for (const candidate of candidates) {
				const existing = existingBySessionId.get(candidate.entry.sessionId);
				if (existing) {
					resolvedBySessionId.set(candidate.entry.sessionId, { tab: existing, entry: candidate.entry });
				}
			}

			const preferredActive =
				(layout.activeSessionId
					? candidates.find((candidate) => candidate.entry.sessionId === layout.activeSessionId)
					: undefined) ?? candidates[0]!;

			const eagerOrder = [preferredActive, ...candidates.filter((candidate) => candidate !== preferredActive)];

			// Ensure at least the target active tab is loaded (or reused) before closing anything.
			for (const candidate of eagerOrder) {
				const alreadyOpen = resolvedBySessionId.get(candidate.entry.sessionId);
				if (alreadyOpen) {
					targetActiveTab = alreadyOpen.tab;
					break;
				}
				try {
					const tab = await openLayoutTab(host, manager, candidate);
					resolvedBySessionId.set(candidate.entry.sessionId, { tab, entry: candidate.entry });
					targetActiveTab = tab;
					const bind = host.bindTabExtensions(tab);
					await waitForTabBindOrPark(tab, bind);
					break;
				} catch (error) {
					loadErrors.push(error instanceof Error ? error.message : String(error));
				}
			}

			if (!targetActiveTab) {
				aborted = true;
				return;
			}

			// Register all remaining non-open target tabs as lightweight deferred placeholders.
			for (const candidate of candidates) {
				if (resolvedBySessionId.has(candidate.entry.sessionId)) continue;
				const { entry, sessionPath } = candidate;
				const deferredId = uniqueTabId(manager, entry.sessionId);
				const tab = manager.registerDeferredTab({
					id: deferredId,
					sessionId: entry.sessionId,
					workdir: entry.workdir,
					sessionPath,
					title: entry.autoTitle ? undefined : entry.title,
					titleLocked: entry.titleLocked,
					color: entry.color,
				});
				resolvedBySessionId.set(entry.sessionId, { tab, entry });
			}

			const keepTabIds = new Set([...resolvedBySessionId.values()].map((item) => item.tab.id));

			// Close extra tabs that are not part of the loaded layout (preserving their session files).
			for (const tab of [...manager.list()]) {
				if (keepTabIds.has(tab.id)) continue;
				try {
					await manager.closeTab(tab.id);
					host.disposeTabUi(tab.id);
				} catch (error) {
					loadErrors.push(error instanceof Error ? error.message : String(error));
				}
			}

			const orderedResolved = candidates
				.map((candidate) => resolvedBySessionId.get(candidate.entry.sessionId))
				.filter((item): item is { tab: AgentTab; entry: SavedTabLayoutEntry } => item !== undefined);

			manager.reorder(orderedResolved.map((item) => item.tab.id));
			applyLoadedTabMetadata(manager, orderedResolved);

			loadedCount = orderedResolved.length;
			const finalActive = manager.get(targetActiveTab.id) ?? orderedResolved[0]?.tab;
			targetActiveTab = finalActive;
			if (finalActive) {
				if (finalActive.runtime) manager.activate(finalActive.id);
			}
		};

		await (host.sharedTabLayout?.transaction(apply, { replace: true }) ?? apply());

		if (aborted || !targetActiveTab) {
			host.showError(
				loadErrors.length > 0 ? `Failed to load tab layout: ${loadErrors[0]}` : "Failed to load tab layout.",
			);
			return;
		}

		const leavingHome = host.homeSelection.active;
		if (leavingHome) host.leaveHome();
		await host.switchActiveTab(targetActiveTab, leavingHome);
		if (targetActiveTab.runtime && manager.getActive().id !== targetActiveTab.id) {
			manager.activate(targetActiveTab.id);
		}
		host.sharedTabLayout?.publishFocus();
		syncHomeSelectionToTab(host.homeSelection, host.homeRoster(), targetActiveTab.id);

		const notes: string[] = [];
		if (skippedDeleted > 0) {
			notes.push(`skipped ${skippedDeleted} deleted session${skippedDeleted === 1 ? "" : "s"}`);
		}
		if (skippedMissingWorkdir > 0) {
			notes.push(`skipped ${skippedMissingWorkdir} missing workdir${skippedMissingWorkdir === 1 ? "" : "s"}`);
		}
		if (loadErrors.length > 0) {
			notes.push(`${loadErrors.length} warning${loadErrors.length === 1 ? "" : "s"}`);
		}
		const displayPath = formatPathRelativeToCwdOrAbsolute(filePath, host.tabsWorkdir);
		const suffix = notes.length > 0 ? ` (${notes.join(", ")})` : "";
		host.showStatus(`Loaded ${loadedCount} tab(s) from ${displayPath}${suffix}`);
	});
}

function findBusyClosingTabs(manager: TabManager, targetSessionIds: ReadonlySet<string>): string[] {
	const busy: string[] = [];
	for (const tab of manager.list()) {
		if (targetSessionIds.has(tabSessionId(tab))) continue;
		const reason = tabBusyReason(tab);
		if (reason) busy.push(reason);
	}
	return busy;
}

function uniqueTabId(manager: TabManager, preferred: string): string {
	if (!manager.get(preferred)) return preferred;
	return `${preferred}-${randomUUID().slice(0, 8)}`;
}

async function openLayoutTab(
	host: TabLayoutActionHost,
	manager: TabManager,
	candidate: ResolvedLayoutCandidate,
): Promise<AgentTab> {
	const { entry, sessionPath } = candidate;
	const id = uniqueTabId(manager, entry.sessionId);
	const title = entry.autoTitle ? undefined : entry.title;
	const tab = sessionPath
		? await manager.openSessionTab(sessionPath, {
				title,
				workdir: entry.workdir,
				id,
				focus: false,
				projectTrustContextFactory: (cwd) => host.projectTrustContext(cwd),
			})
		: await manager.createTab({
				title,
				workdir: entry.workdir,
				id,
				sessionId: entry.sessionId,
				focus: false,
			});
	manager.setColor(tab.id, entry.color);
	return tab;
}

/** Apply saved titles, title locks, auto-title numbering, and colors across restored tabs. */
function applyLoadedTabMetadata(
	manager: TabManager,
	resolved: readonly { tab: AgentTab; entry: SavedTabLayoutEntry }[],
): void {
	const used = new Set<string>();
	for (const { entry } of resolved) {
		if (!entry.autoTitle && entry.title) used.add(entry.title);
	}
	for (const { tab, entry } of resolved) {
		manager.setColor(tab.id, entry.color);
		if (!entry.autoTitle && entry.title) {
			manager.restoreTitle(tab.id, entry.title, { titleLocked: entry.titleLocked });
		} else {
			const next = nextAvailableAgentTitle(used);
			used.add(next);
			manager.restoreTitle(tab.id, next, { autoTitle: true });
		}
	}
}
