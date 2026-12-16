import { type Component, Container, Text } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import { WindowedTranscript } from "../../src/modes/interactive/components/mixcode/windowed-chat/windowed-transcript.ts";
import {
	DeferredTranscriptHistory,
	EarlierHistoryIndicator,
	splitDeferredHistoryTail,
} from "../../src/modes/interactive/mixcode/multi-tab/deferred-transcript-history.ts";
import {
	TabUiHandover,
	type TabUiHandoverPorts,
} from "../../src/modes/interactive/mixcode/multi-tab/tab-ui-handover.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

beforeAll(() => {
	initTheme();
});

function makeMessageEntry(
	id: string,
	role: "user" | "assistant" | "toolResult",
	extra: Record<string, unknown> = {},
): SessionEntry {
	if (role === "user") {
		return {
			type: "message",
			id,
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user", content: `msg-${id}`, timestamp: 1 },
		};
	}
	if (role === "assistant") {
		return {
			type: "message",
			id,
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: `reply-${id}` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
				...extra,
			},
		} as SessionEntry;
	}
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: String(extra.toolCallId ?? "call-1"),
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 1,
		},
	};
}

function makeHandoverFixture(maxCached = 3) {
	const sessions = new Map<
		string,
		{ isStreaming: boolean; sessionManager: { getBranch: () => Array<{ id: string }> } }
	>();
	let currentSession = { isStreaming: false, sessionManager: { getBranch: () => [{ id: "init" }] } };
	const chat = new Container();
	const loaded = new Container();
	const restoreScrollAnchor = vi.fn();
	const scrollAnchor = vi.fn();
	const ports: TabUiHandoverPorts = {
		tabs: { manager: undefined },
		runtime: {
			get current() {
				return { session: currentSession } as never;
			},
			set current(value) {
				currentSession = (value as unknown as { session: typeof currentSession }).session;
			},
			unsubscribe: undefined,
			applySettings: () => {},
			subscribe: () => {},
		},
		transcript: {
			chat,
			loaded,
			pending: new Container(),
			pendingTools: new Map(),
			streamingComponent: undefined,
			streamingMessage: undefined,
			beforeCapture: () => {},
			rebuild: () => {},
			showCompactionHistory: () => {},
			renderEntries: () => {},
			resyncQueues: () => {},
			updatePending: () => {},
			scrollAnchor,
			restoreScrollAnchor,
		},
		turn: { endInterruptArm: () => {}, resetRunMarkers: () => {} },
		extensions: {
			controller: {
				activeTabIdForUi: undefined,
				tabUi: new Map(),
				detachTabUi: () => {},
				attachTabUi: () => {},
				focusTabInteractions: () => {},
			},
			bind: async () => {},
			setupShortcuts: () => {},
			showResources: () => {},
		},
		view: {
			ui: { requestRender: () => {}, terminal: { columns: 80, rows: 24 } } as never,
			homeActive: false,
			hiddenThinkingLabel: undefined,
			toolOutputExpanded: false,
			leaveHome: () => {},
			showWorking: () => {},
			showCompaction: () => {},
			clearWorking: () => {},
			setDraft: () => {},
			updateProviderCount: () => {},
			updateBorder: () => {},
			updateTitle: () => {},
			syncToast: () => {},
			hidePreview: () => {},
			showError: () => {},
		},
	};
	const handover = new TabUiHandover(ports, maxCached);
	const selectTab = (tabId: string, streaming = false) => {
		let session = sessions.get(tabId);
		if (!session) {
			session = { isStreaming: streaming, sessionManager: { getBranch: () => [{ id: `${tabId}-m1` }] } };
			sessions.set(tabId, session);
		} else {
			session.isStreaming = streaming;
		}
		currentSession = session;
		return session;
	};
	return { handover, chat, selectTab, scrollAnchor, restoreScrollAnchor };
}

describe("TabUiHandover transcript LRU and streaming policy", () => {
	it("evicts the least recently used idle tab and its scroll anchor once the LRU cap is exceeded", () => {
		const { handover, chat, selectTab, scrollAnchor, restoreScrollAnchor } = makeHandoverFixture(2);
		const s1 = selectTab("t1");
		const b1 = new Text("t1", 0, 0);
		chat.addChild(b1);
		scrollAnchor.mockReturnValue({ block: b1, rowInBlock: 0, blockProgress: 0, blockHeight: 1, width: 80 });
		handover.captureScroll("t1");
		handover.captureTranscript("t1");

		const s2 = selectTab("t2");
		const b2 = new Text("t2", 0, 0);
		chat.addChild(b2);
		scrollAnchor.mockReturnValue({ block: b2, rowInBlock: 0, blockProgress: 0, blockHeight: 1, width: 80 });
		handover.captureScroll("t2");
		handover.captureTranscript("t2");

		// Touch t1 via restoreTranscript so t2 becomes least recently used.
		selectTab("t1");
		expect(handover.restoreTranscript("t1")).toBe(true);
		chat.clear();

		const s3 = selectTab("t3");
		chat.addChild(new Text("t3", 0, 0));
		handover.captureTranscript("t3");

		expect(handover.cachedTranscriptComponents("t1", s1 as never)).toHaveLength(1);
		expect(handover.cachedTranscriptComponents("t2", s2 as never)).toBeUndefined();
		expect(handover.cachedTranscriptComponents("t3", s3 as never)).toHaveLength(1);

		handover.restoreScroll("t2");
		expect(restoreScrollAnchor).toHaveBeenLastCalledWith(undefined);
		handover.restoreScroll("t1");
		expect(restoreScrollAnchor).toHaveBeenLastCalledWith(expect.objectContaining({ block: b1 }));
	});

	it("does not cache streaming tabs and drops any prior cached tree for them", () => {
		const { handover, chat, selectTab } = makeHandoverFixture(3);
		const s1 = selectTab("t1", false);
		chat.addChild(new Text("idle-t1", 0, 0));
		handover.captureTranscript("t1");
		expect(handover.cachedTranscriptComponents("t1", s1 as never)).toHaveLength(1);

		selectTab("t1", true);
		chat.addChild(new Text("streaming-t1", 0, 0));
		handover.captureTranscript("t1");
		s1.isStreaming = false;
		expect(handover.cachedTranscriptComponents("t1", s1 as never)).toBeUndefined();
	});
});

describe("DeferredTranscriptHistory and WindowedTranscript upward loading", () => {
	it("keeps assistant toolCall paired with its toolResult across split boundaries", () => {
		const entries: SessionEntry[] = [
			makeMessageEntry("u0", "user"),
			makeMessageEntry("a1", "assistant", {
				content: [{ type: "toolCall", id: "call-42", name: "bash", arguments: {} }],
			}),
			makeMessageEntry("r1", "toolResult", { toolCallId: "call-42" }),
			makeMessageEntry("u2", "user"),
		];
		const { earlier, tail } = splitDeferredHistoryTail(entries, 2);
		expect(earlier.map((e) => e.id)).toEqual(["u0"]);
		expect(tail.map((e) => e.id)).toEqual(["a1", "r1", "u2"]);
	});

	it("loads earlier batches on upward scroll while preserving anchor stability and loads all on materialize", () => {
		const entries = Array.from({ length: 12 }, (_, i) => makeMessageEntry(`m${i}`, "user"));
		const deferred = new DeferredTranscriptHistory();
		const initial = deferred.reset(entries, 4);
		let blocks: Component[] = [
			...(deferred.indicator ? [deferred.indicator] : []),
			...initial.map((e) => new Text(e.id, 0, 0)),
		];
		const loadEarlier = vi.fn(() => {
			const batch = deferred.takeEarlierBatch(4);
			if (batch.length === 0) return false;
			const rest = blocks[0] instanceof EarlierHistoryIndicator ? blocks.slice(1) : blocks;
			blocks = [
				...(deferred.indicator ? [deferred.indicator] : []),
				...batch.map((e) => new Text(e.id, 0, 0)),
				...rest,
			];
			return true;
		});
		const loadAll = vi.fn(() => {
			const all = deferred.takeAll();
			if (all.length === 0) return false;
			const rest = blocks[0] instanceof EarlierHistoryIndicator ? blocks.slice(1) : blocks;
			blocks = [...all.map((e) => new Text(e.id, 0, 0)), ...rest];
			return true;
		});

		const transcript = new WindowedTranscript({
			blocks: () => blocks,
			estimatedBlockHeight: 1,
			onLoadEarlier: loadEarlier,
			onLoadAll: loadAll,
		});

		// Initial paint at bottom does not load earlier batches.
		transcript.renderWindow(40, 100, 3, 1);
		expect(loadEarlier).not.toHaveBeenCalled();

		// Scrolling up to the top triggers one earlier batch and keeps the view stable.
		const nearTop = transcript.renderWindow(40, 0, 3, 1, true, -2);
		expect(loadEarlier).toHaveBeenCalledTimes(1);
		expect(nearTop.total).toBeGreaterThan(5);
		expect(deferred.hasRemaining).toBe(true);

		// Whole-document materialize loads all remaining entries.
		const allLines = transcript.materialize(40);
		expect(loadAll).toHaveBeenCalledTimes(1);
		expect(deferred.hasRemaining).toBe(false);
		expect(allLines.some((line) => line.includes("m0"))).toBe(true);
	});

	it("prependInto prepends rendered batches while preserving active pendingTools and indicator", () => {
		const entries = Array.from({ length: 205 }, (_, i) => makeMessageEntry(`m${i}`, "user"));
		const deferred = new DeferredTranscriptHistory();
		let chat = new Container();
		const tail = deferred.beginRender(entries, chat);
		expect(tail).toHaveLength(200);
		for (const entry of tail) chat.addChild(new Text(entry.id, 0, 0));
		expect(chat.children[0]).toBeInstanceOf(EarlierHistoryIndicator);
		expect(chat.children).toHaveLength(201);

		const liveTool = { id: "live-tool" };
		const pendingTools = new Map<string, { id: string }>([["live-1", liveTool]]);
		const prepended = deferred.prependInto(
			{
				getChat: () => chat,
				setChat: (next) => {
					chat = next;
				},
				pendingTools,
				renderEntries: (batch) => {
					pendingTools.clear();
					for (const entry of batch) chat.addChild(new Text(entry.id, 0, 0));
				},
			},
			"batch",
		);
		expect(prepended).toBe(true);
		expect(deferred.hasRemaining).toBe(false);
		expect(chat.children[0]).not.toBeInstanceOf(EarlierHistoryIndicator);
		expect(chat.children).toHaveLength(205);
		expect(pendingTools.get("live-1")).toBe(liveTool);
	});

	it("anchors on the first shifted block below leading headers and does not cascade-load on the next frame", () => {
		const entries = Array.from({ length: 12 }, (_, i) => makeMessageEntry(`m${i}`, "user"));
		const deferred = new DeferredTranscriptHistory();
		const initial = deferred.reset(entries, 4);
		const header = new Text("h0\nh1\nh2\nh3\nh4", 0, 0);
		const resources = new Text("r0\nr1", 0, 0);
		let chatBlocks: Component[] = [
			...(deferred.indicator ? [deferred.indicator] : []),
			...initial.map((e) => new Text(e.id, 0, 0)),
		];
		const loadEarlier = vi.fn(() => {
			const batch = deferred.takeEarlierBatch(4);
			if (batch.length === 0) return false;
			const rest = chatBlocks[0] instanceof EarlierHistoryIndicator ? chatBlocks.slice(1) : chatBlocks;
			chatBlocks = [
				...(deferred.indicator ? [deferred.indicator] : []),
				...batch.map((e) => new Text(e.id, 0, 0)),
				...rest,
			];
			return true;
		});

		const transcript = new WindowedTranscript({
			blocks: () => [header, resources, ...chatBlocks],
			estimatedBlockHeight: 1,
			earlierTriggerBlock: () => deferred.indicator,
			onLoadEarlier: loadEarlier,
		});

		// Measure the tall leading header + resources (5 + 2 = 7 rows) so the indicator sits at row 7 (> margin 1).
		transcript.getLines(40, 0, 7);

		// Scrolling up to the indicator (row 7, past the tall header) loads one batch and shifts scrollTop past prepended rows.
		const firstLoad = transcript.renderWindow(40, 7, 3, 1, true);
		expect(loadEarlier).toHaveBeenCalledTimes(1);
		expect(firstLoad.scrollTop).toBeGreaterThan(8);
		expect(deferred.hasRemaining).toBe(true);

		// A subsequent frame at the settled scrollTop does not trigger another batch.
		transcript.renderWindow(40, firstLoad.scrollTop, 3, 1, true);
		expect(loadEarlier).toHaveBeenCalledTimes(1);
	});

	it("restore resyncs the shared indicator count after earlier batches mutated it", () => {
		const entries = Array.from({ length: 12 }, (_, i) => makeMessageEntry(`m${i}`, "user"));
		const deferred = new DeferredTranscriptHistory();
		deferred.reset(entries, 4);
		const snap = deferred.snapshot();
		expect(snap).toBeDefined();
		expect(snap!.indicator.render(80)[0]).toContain("8 earlier entries");

		deferred.takeEarlierBatch(4);
		expect(snap!.indicator.render(80)[0]).toContain("4 earlier entries");

		deferred.restore(snap);
		expect(deferred.indicator?.render(80)[0]).toContain("8 earlier entries");
	});

	it("ignores a stale lower scroll anchor when an absolute jump lands near the top trigger", () => {
		const entries = Array.from({ length: 16 }, (_, i) => makeMessageEntry(`m${i}`, "user"));
		const deferred = new DeferredTranscriptHistory();
		const initial = deferred.reset(entries, 8);
		let blocks: Component[] = [
			...(deferred.indicator ? [deferred.indicator] : []),
			...initial.map((e) => new Text(e.id, 0, 0)),
		];
		const loadEarlier = vi.fn(() => {
			const batch = deferred.takeEarlierBatch(4);
			if (batch.length === 0) return false;
			const rest = blocks[0] instanceof EarlierHistoryIndicator ? blocks.slice(1) : blocks;
			blocks = [
				...(deferred.indicator ? [deferred.indicator] : []),
				...batch.map((e) => new Text(e.id, 0, 0)),
				...rest,
			];
			return true;
		});

		const transcript = new WindowedTranscript({
			blocks: () => blocks,
			estimatedBlockHeight: 1,
			earlierTriggerBlock: () => deferred.indicator,
			onLoadEarlier: loadEarlier,
		});

		// Establish a scroll anchor near the lower half of the initial tail (row 5).
		transcript.renderWindow(40, 5, 3, 1, true);
		// Absolute jump to row 0 (e.g. Home / gg) loads one batch and anchors at the old top boundary, not row 5 + 4.
		const jumped = transcript.renderWindow(40, 0, 3, 1, false);
		expect(loadEarlier).toHaveBeenCalledTimes(1);
		expect(jumped.scrollTop).toBe(5);
	});

	it("backfills earlier batches when an underfilled initial tail fits within one viewport", () => {
		const entries = Array.from({ length: 12 }, (_, i) => makeMessageEntry(`m${i}`, "user"));
		const deferred = new DeferredTranscriptHistory();
		const initial = deferred.reset(entries, 2);
		let blocks: Component[] = [
			...(deferred.indicator ? [deferred.indicator] : []),
			...initial.map((e) => new Text(e.id, 0, 0)),
		];
		const loadEarlier = vi.fn(() => {
			const batch = deferred.takeEarlierBatch(4);
			if (batch.length === 0) return false;
			const rest = blocks[0] instanceof EarlierHistoryIndicator ? blocks.slice(1) : blocks;
			blocks = [
				...(deferred.indicator ? [deferred.indicator] : []),
				...batch.map((e) => new Text(e.id, 0, 0)),
				...rest,
			];
			return true;
		});

		const transcript = new WindowedTranscript({
			blocks: () => blocks,
			estimatedBlockHeight: 1,
			earlierTriggerBlock: () => deferred.indicator,
			onLoadEarlier: loadEarlier,
		});

		// Initial tail (3 rows) fits inside a 6-row viewport, so backfill runs while staying pinned to the end.
		const frame = transcript.renderWindow(40, 0, 6, 1, false);
		expect(loadEarlier).toHaveBeenCalledTimes(1);
		expect(frame.total).toBeGreaterThan(6);
		expect(frame.scrollTop).toBe(frame.total - 6);
	});
});
