import { type Component, Container } from "@earendil-works/pi-tui";
import type { SessionEntry } from "../../../../core/session-manager.ts";
import { theme } from "../../theme/theme.ts";

/** Maximum recent entries materialized synchronously when entering a large transcript. */
export const INITIAL_TRANSCRIPT_TAIL_ENTRIES = 200;
/** Number of earlier entries prepended per upward-scroll batch. */
export const DEFERRED_TRANSCRIPT_BATCH_ENTRIES = 200;
/** Bound backward lookback for toolCall/toolResult pairing so an orphan result cannot force full load. */
const MAX_TOOL_PAIR_LOOKBACK = 64;

export interface DeferredTranscriptSnapshot {
	readonly remaining: readonly SessionEntry[];
	readonly indicator: EarlierHistoryIndicator;
}

/** Minimal host surface needed to render deferred batches ahead of the mounted chat container. */
export interface DeferredHistoryHost<T = unknown> {
	getChat(): Container;
	setChat(container: Container): void;
	readonly pendingTools: Map<string, T>;
	renderEntries(entries: SessionEntry[]): void;
}

/** Lightweight header shown at index 0 of chatContainer while earlier history remains deferred. */
export class EarlierHistoryIndicator implements Component {
	private remainingCount: number;
	private cachedWidth = -1;
	private cachedLines: string[] | undefined;

	constructor(remainingCount: number) {
		this.remainingCount = remainingCount;
	}

	setRemainingCount(count: number): void {
		if (this.remainingCount === count) return;
		this.remainingCount = count;
		this.invalidate();
	}

	invalidate(): void {
		this.cachedWidth = -1;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const text = `  ↑ ${this.remainingCount} earlier entries (scroll up to load)`;
		this.cachedWidth = width;
		this.cachedLines = [theme.fg("muted", text.slice(0, Math.max(1, width)))];
		return this.cachedLines;
	}
}

/**
 * Split `entries` into an earlier deferred prefix and a tail of at least `tailCount` entries,
 * nudging the cut backwards so a toolResult in the tail keeps its paired assistant toolCall.
 */
export function splitDeferredHistoryTail(
	entries: readonly SessionEntry[],
	tailCount: number,
): { earlier: SessionEntry[]; tail: SessionEntry[] } {
	if (tailCount <= 0 || entries.length <= tailCount) {
		return { earlier: [], tail: [...entries] };
	}

	let cut = entries.length - tailCount;
	const declaredInTail = new Set<string>();
	const neededToolCallIds = new Set<string>();
	for (let i = cut; i < entries.length; i += 1) {
		const entry = entries[i]!;
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "assistant") {
			for (const block of msg.content) {
				if (block.type === "toolCall") declaredInTail.add(block.id);
			}
		} else if (msg.role === "toolResult" && !declaredInTail.has(msg.toolCallId)) {
			neededToolCallIds.add(msg.toolCallId);
		}
	}

	const minCut = Math.max(0, cut - MAX_TOOL_PAIR_LOOKBACK);
	while (neededToolCallIds.size > 0 && cut > minCut) {
		cut -= 1;
		const entry = entries[cut]!;
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "assistant") {
			for (const block of msg.content) {
				if (block.type === "toolCall") neededToolCallIds.delete(block.id);
			}
		} else if (msg.role === "toolResult") {
			neededToolCallIds.add(msg.toolCallId);
		}
	}

	return { earlier: entries.slice(0, cut), tail: entries.slice(cut) };
}

/** Tracks unmaterialized older entries for the mounted transcript and supports tab snapshot/restore. */
export class DeferredTranscriptHistory {
	private remaining: SessionEntry[] = [];
	private indicatorComponent: EarlierHistoryIndicator | undefined;

	get hasRemaining(): boolean {
		return this.remaining.length > 0;
	}

	get indicator(): EarlierHistoryIndicator | undefined {
		return this.indicatorComponent;
	}

	clear(): void {
		this.remaining = [];
		this.indicatorComponent = undefined;
	}

	/** Partition `entries` and return only the initial tail to materialize synchronously. */
	reset(entries: readonly SessionEntry[], tailCount = INITIAL_TRANSCRIPT_TAIL_ENTRIES): SessionEntry[] {
		const { earlier, tail } = splitDeferredHistoryTail(entries, tailCount);
		this.remaining = earlier;
		this.indicatorComponent = earlier.length > 0 ? new EarlierHistoryIndicator(earlier.length) : undefined;
		return tail;
	}

	/** Mount the header indicator if `entries` exceeds the initial tail budget and return the visible tail. */
	beginRender(entries: SessionEntry[], chatContainer: Container): SessionEntry[] {
		if (entries.length <= INITIAL_TRANSCRIPT_TAIL_ENTRIES) {
			this.clear();
			return entries;
		}
		const tail = this.reset(entries);
		if (this.indicatorComponent) chatContainer.addChild(this.indicatorComponent);
		return tail;
	}

	/** Render either the next batch or all remaining entries into a scratch container and prepend them. */
	prependInto<T>(host: DeferredHistoryHost<T>, mode: "batch" | "all"): boolean {
		if (this.remaining.length === 0) return false;
		const entries = mode === "batch" ? this.takeEarlierBatch() : this.takeAll();
		if (entries.length === 0) return false;
		const indicator = this.indicatorComponent;
		const previousChat = host.getChat();
		const previousPendingTools = new Map(host.pendingTools);
		const scratch = new Container();
		host.setChat(scratch);
		try {
			host.renderEntries(entries);
		} finally {
			host.setChat(previousChat);
			host.pendingTools.clear();
			for (const [id, component] of previousPendingTools) host.pendingTools.set(id, component);
		}
		const existing = previousChat.children;
		const hadIndicator = existing.length > 0 && existing[0] instanceof EarlierHistoryIndicator;
		const existingRest = hadIndicator ? existing.slice(1) : existing;
		previousChat.children = indicator
			? [indicator, ...scratch.children, ...existingRest]
			: [...scratch.children, ...existingRest];
		return scratch.children.length > 0;
	}

	/** Pop the next batch of earlier entries for upward-scroll materialization. */
	takeEarlierBatch(batchSize = DEFERRED_TRANSCRIPT_BATCH_ENTRIES): SessionEntry[] {
		if (this.remaining.length === 0) return [];
		const { earlier, tail } = splitDeferredHistoryTail(this.remaining, batchSize);
		this.remaining = earlier;
		if (earlier.length > 0) {
			this.indicatorComponent?.setRemainingCount(earlier.length);
		} else {
			this.indicatorComponent = undefined;
		}
		return tail;
	}

	/** Pop all remaining deferred entries (used by whole-document search, jump, or copy). */
	takeAll(): SessionEntry[] {
		if (this.remaining.length === 0) return [];
		const all = this.remaining;
		this.clear();
		return all;
	}

	snapshot(): DeferredTranscriptSnapshot | undefined {
		if (this.remaining.length === 0 || !this.indicatorComponent) return undefined;
		return { remaining: this.remaining, indicator: this.indicatorComponent };
	}

	restore(snapshot: DeferredTranscriptSnapshot | undefined): void {
		if (!snapshot || snapshot.remaining.length === 0) {
			this.clear();
			return;
		}
		this.remaining = [...snapshot.remaining];
		snapshot.indicator.setRemainingCount(this.remaining.length);
		this.indicatorComponent = snapshot.indicator;
	}
}
