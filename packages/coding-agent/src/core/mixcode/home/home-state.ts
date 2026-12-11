/**
 * MixCode Home surface state: the Home pseudo-tab's selection in the Agent View
 * roster, its non-idle filter, and the tab cycle that includes Home.
 *
 * Home is not a real agent tab: it has no session and no runtime. The roster
 * lists the open agent tabs in tab-manager order, and the selection is an index
 * into that list.
 */

import type { TabStatus } from "../multi-tab/types.ts";

/** Sentinel id of the Home surface in the tab cycle; never a session id. */
export const HOME_TAB_ID = "home";

/**
 * Built-in slash commands allowed from the MixCode Home launch page.
 * Session-scoped, transcript-only, and tab-mutating commands stay off Home so
 * running a slash command there cannot silently act on an unseen background tab.
 */
export const HOME_LAUNCHER_SLASH_COMMANDS: ReadonlySet<string> = new Set([
	"workdir",
	"model",
	"thinking",
	"scoped-models",
	"resume",
	"resume-trash",
	"new-session",
	"batch",
	"jump",
	"tab",
	"save-tabs",
	"load-tabs",
	"settings",
	"login",
	"logout",
	"editor",
	"console-history",
	"palette",
	"quit",
]);

/** Extract the slash command name without its leading `/`, or undefined for non-slash input. */
export function parseSlashCommandName(text: string): string | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) return undefined;
	const spaceIndex = trimmed.indexOf(" ");
	const name = spaceIndex === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIndex);
	return name || undefined;
}

/** True when `text` is a slash command permitted on the MixCode Home launch page. */
export function isAllowedHomeLauncherCommand(text: string): boolean {
	const name = parseSlashCommandName(text);
	return name !== undefined && HOME_LAUNCHER_SLASH_COMMANDS.has(name);
}

/** Which Home surface is in front: an agent tab (`none`), the launcher (`home`), or the Agents roster (`agents`). */
export type HomeSurface = "none" | "home" | "agents";

/** Visual group order for the MixCode Agents board. */
export type HomeBoardGroup = "needs-you" | "working" | "completed" | "failed" | "idle";

/** Groups in display order, matching highest urgency first. */
export const HOME_BOARD_GROUPS: readonly HomeBoardGroup[] = ["needs-you", "working", "completed", "failed", "idle"];

/** Minimal tab shape the roster logic needs. */
export interface HomeRosterTab {
	id: string;
	status: TabStatus;
	unread: boolean;
	/** True while an extension dialog on the tab waits on a human. */
	waiting?: boolean;
}

/** Mutable Home surface state, owned by the interactive mode. */
export interface HomeSelectionState {
	/** True while either Home surface (`home` or `agents`) covers the agent tabs. */
	active: boolean;
	/** Which Home surface is rendered, or `"none"` while an agent tab is in front. */
	surface: HomeSurface;
	/** Index into the agent tab list; see {@link clampHomeSelectedTabIndex}. */
	selectedIndex: number;
	/** When true the roster hides idle tabs. */
	nonIdleOnly: boolean;
}

/** Initial Home selection: inactive, on the first tab, filter off. */
export function createHomeSelection(): HomeSelectionState {
	return { active: false, surface: "none", selectedIndex: 0, nonIdleOnly: false };
}

/** Switch which Home surface is in front, keeping `active` synchronized with `surface`. */
export function setHomeSurface(state: HomeSelectionState, surface: HomeSurface): void {
	state.surface = surface;
	state.active = surface !== "none";
}

/** True while the centered Home launcher is the surface in front. */
export function isHomeLauncherActive(state: HomeSelectionState): boolean {
	return state.active && state.surface === "home";
}

/** True while the Agents overview roster is the surface in front. */
export function isAgentsSurfaceActive(state: HomeSelectionState): boolean {
	return state.active && state.surface !== "home";
}

/** Map one roster tab to its live board group. */
export function homeBoardGroup(tab: HomeRosterTab): HomeBoardGroup {
	if (tab.waiting) return "needs-you";
	if (tab.status === "error") return "failed";
	if (tab.status === "loading" || tab.status === "running" || tab.status === "thinking") return "working";
	if (tab.status === "done" || tab.unread) return "completed";
	return "idle";
}

/**
 * A tab the roster keeps visible under the non-idle filter: waiting on input,
 * working, failed, finished, or holding output the user has not viewed.
 */
export function isTabNonIdle(tab: HomeRosterTab): boolean {
	return tab.waiting === true || tab.status !== "idle" || tab.unread;
}

/** Roster indices to render in grouped display order, keeping tab order within each group. */
export function visibleRosterIndices(nonIdleOnly: boolean, tabs: readonly HomeRosterTab[]): number[] {
	const buckets: Record<HomeBoardGroup, number[]> = {
		"needs-you": [],
		working: [],
		completed: [],
		failed: [],
		idle: [],
	};
	for (let index = 0; index < tabs.length; index++) {
		const tab = tabs[index]!;
		if (nonIdleOnly && !isTabNonIdle(tab)) continue;
		buckets[homeBoardGroup(tab)].push(index);
	}
	return HOME_BOARD_GROUPS.flatMap((group) => buckets[group]);
}

/**
 * Clamp the selection to a valid index after a tab mutation. With the filter on
 * a hidden selection snaps forward to the next visible tab, or back to the last
 * one when none follows.
 */
export function clampHomeSelectedTabIndex(state: HomeSelectionState, tabs: readonly HomeRosterTab[]): void {
	if (tabs.length === 0) {
		state.selectedIndex = 0;
		return;
	}
	state.selectedIndex = Math.max(0, Math.min(state.selectedIndex, tabs.length - 1));
	const visible = visibleRosterIndices(state.nonIdleOnly, tabs);
	if (visible.length === 0 || visible.includes(state.selectedIndex)) return;
	state.selectedIndex = visible.find((index) => index >= state.selectedIndex) ?? visible[visible.length - 1]!;
}

/** Move the selection by `delta` within the visible roster, wrapping around. */
export function moveHomeSelection(state: HomeSelectionState, tabs: readonly HomeRosterTab[], delta: number): void {
	const visible = visibleRosterIndices(state.nonIdleOnly, tabs);
	if (visible.length === 0) return;
	const position = Math.max(0, visible.indexOf(state.selectedIndex));
	// `%` keeps the dividend's sign, so a delta larger than the list would index backwards.
	const step = ((delta % visible.length) + visible.length) % visible.length;
	state.selectedIndex = visible[(position + step) % visible.length]!;
}

/** Flip the non-idle filter and re-clamp the selection to a tab it still shows. */
export function toggleHomeNonIdleOnly(state: HomeSelectionState, tabs: readonly HomeRosterTab[]): void {
	state.nonIdleOnly = !state.nonIdleOnly;
	clampHomeSelectedTabIndex(state, tabs);
}

/** The tab the roster highlights, or undefined with no tabs. */
export function homeSelectedTab<T extends HomeRosterTab>(state: HomeSelectionState, tabs: readonly T[]): T | undefined {
	return tabs[state.selectedIndex];
}

/**
 * Keep the selection on the same agent after a tab was removed. Closing a tab
 * before the selection shifts it down; closing the selected tab itself leaves
 * the index for {@link clampHomeSelectedTabIndex} to fix.
 */
export function adjustHomeSelectionAfterClose(
	state: HomeSelectionState,
	tabs: readonly HomeRosterTab[],
	removedIndex: number,
): void {
	if (removedIndex < state.selectedIndex) state.selectedIndex -= 1;
	clampHomeSelectedTabIndex(state, tabs);
}

/**
 * Point the selection at `tabId` (or keep it when the id is gone) and clamp it,
 * for callers that must follow the same agent across a reorder or a rebuild.
 */
export function selectHomeTabById(
	state: HomeSelectionState,
	tabs: readonly HomeRosterTab[],
	tabId: string | undefined,
): void {
	const index = tabId === undefined ? -1 : tabs.findIndex((tab) => tab.id === tabId);
	if (index >= 0) state.selectedIndex = index;
	clampHomeSelectedTabIndex(state, tabs);
}

/** Ids in tab-cycle order: Home first, then the agent tabs. */
export function homeTabCycleIds(tabs: readonly HomeRosterTab[]): string[] {
	return [HOME_TAB_ID, ...tabs.map((tab) => tab.id)];
}

/** Tab id `delta` positions away in the cycle order, wrapping in both directions. */
export function nextTabId(activeId: string, tabs: readonly HomeRosterTab[], delta: number): string {
	const ids = homeTabCycleIds(tabs);
	const current = Math.max(0, ids.indexOf(activeId));
	const step = ((delta % ids.length) + ids.length) % ids.length;
	return ids[(current + step) % ids.length]!;
}

/**
 * Point the roster at the focused agent when Home becomes active, so Home
 * highlights the agent the user just left. No-op when the focus is elsewhere or
 * the id is unknown.
 */
export function syncHomeSelectionToTab(
	state: HomeSelectionState,
	tabs: readonly HomeRosterTab[],
	activeId: string,
): void {
	if (activeId === HOME_TAB_ID) return;
	const index = tabs.findIndex((tab) => tab.id === activeId);
	if (index >= 0) state.selectedIndex = index;
}
