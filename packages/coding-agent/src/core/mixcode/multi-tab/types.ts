/**
 * Multi-tab domain types: one open agent tab per concurrent `AgentSessionRuntime`.
 */

/**
 * Live status of a tab, driving its glyph in the tab bar. `"loading"` is a view state: a tab
 * carries it until its runtime is bound, and `AgentTab.status` never holds it.
 */
export type TabStatus = "loading" | "idle" | "running" | "thinking" | "error" | "done";

/**
 * What a still-loading tab is doing, shown as its Home card chip. The phases
 * follow the restore order; `waiting for input` parks a build in an extension
 * dialog. `undefined` means the generic `loading` label.
 */
export type TabLoadingPhase = "session" | "resources" | "waiting for input";

/** Named tab colors offered by `/color`. */
export const TAB_COLOR_NAMES = ["red", "green", "yellow", "blue", "magenta", "cyan", "white", "gray"] as const;

export type TabColorName = (typeof TAB_COLOR_NAMES)[number];

/** True while a tab is working: streaming a reply, compacting, or running a `!` command. */
export function isWorkingStatus(status: TabStatus): boolean {
	return status === "running" || status === "thinking";
}

/** Default title for the agent tab at 1-based position `index`: `Agent-NN`. */
export function defaultAgentTitle(index: number): string {
	return `Agent-${String(index).padStart(2, "0")}`;
}

const TAB_COLOR_SET: ReadonlySet<string> = new Set(TAB_COLOR_NAMES);

/** True for a known tab color name; validates `/color` arguments. */
export function isTabColorName(value: unknown): value is TabColorName {
	return typeof value === "string" && TAB_COLOR_SET.has(value);
}

/** The next free `Agent-NN` title, skipping titles already in use. */
export function nextAvailableAgentTitle(usedTitles: Iterable<string>): string {
	return firstFree(defaultAgentTitle, usedTitles);
}

/**
 * First candidate `candidate(index)` that `usedTitles` does not contain. Both
 * scans terminate: `usedTitles` is finite, so the candidate generator outruns it.
 */
function firstFree(candidate: (index: number) => string, usedTitles: Iterable<string>): string {
	const used = new Set(usedTitles);
	for (let index = 1; ; index += 1) {
		const title = candidate(index);
		if (!used.has(title)) return title;
	}
}

/**
 * Make `base` unique against `usedTitles` by appending `-1`, `-2`, and so on.
 */
export function uniquifyTitle(base: string, usedTitles: Iterable<string>): string {
	const used = new Set(usedTitles);
	if (!used.has(base)) return base;
	return firstFree((index) => `${base}-${index}`, used);
}
