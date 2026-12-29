import { normalizeTspCapabilities, type TspRenderContext } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { TspChatProjector } from "../../src/modes/interactive/mixcode/tsp/index.ts";

function makeContext(): TspRenderContext {
	return {
		cols: 120,
		rows: 40,
		dark: true,
		reduceMotion: false,
		hour12: false,
		capabilities: normalizeTspCapabilities({ r: "hello", v: 1, cols: 120, dark: true, hour12: false }),
		registerBlob: () => "blob-0",
	};
}

function liveTool(args: unknown) {
	const projector = new TspChatProjector();
	const tool = { toolCallId: "call", toolName: "custom", args, isPartial: true };
	const input = {
		session: { sessionManager: SessionManager.inMemory() } as AgentSession,
		tabId: "summary",
		activeTools: new Map([[tool.toolCallId, tool]]),
		toolOutputExpanded: false,
		hideThinkingBlock: false,
		context: makeContext(),
	};
	return () => projector.project(input).nodes[0]?.p;
}

describe("TspChatProjector tool summaries", () => {
	it("opens full arguments only for the selected tool and keeps its result on close", () => {
		const projector = new TspChatProjector();
		const args = { brief: "a".repeat(300), workers: [{ task: "show \n``` and 中文" }] };
		const tool = { toolCallId: "one", toolName: "custom", args, isPartial: true, resultText: "Added" };
		const input = {
			session: { sessionManager: SessionManager.inMemory() } as AgentSession,
			tabId: "summary",
			activeTools: new Map([
				["one", tool],
				["two", { ...tool, toolCallId: "two" }],
			]),
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		};
		const [before] = projector.project(input).nodes;
		expect(before.p?.tools).toEqual([{ id: "arguments", label: "{ }" }]);
		expect(before.c).toHaveLength(1);
		const event = { ev: "action", act: "arguments", id: before.id } as const;
		expect(projector.handleComponentEvent("other", event)).toBe(false);
		expect(projector.handleComponentEvent(input.tabId, event)).toBe(true);
		const [opened, other] = projector.project(input).nodes;
		expect(opened.p?.collapsed).toBe(false);
		expect(opened.c?.[0].p?.text).toContain(JSON.stringify(args, null, 2));
		expect(opened.c?.[1]).toEqual(before.c?.[0]);
		expect(other.c).toHaveLength(1);
		expect(projector.handleComponentEvent(input.tabId, event)).toBe(true);
		expect(projector.project(input).nodes[0].c).toEqual(before.c);
		projector.clearTab(input.tabId);
		expect(projector.handleComponentEvent(input.tabId, event)).toBe(false);
	});

	it("preserves dedicated targets and their precedence", () => {
		const command = "x".repeat(200);
		expect(liveTool({ command, path: "a" })()).toMatchObject({
			command,
			target: command.slice(0, 160),
			targetKind: "command",
		});
		expect(liveTool({ path: "a", offset: 42, pattern: "b" })()).toMatchObject({ target: "a:42", targetKind: "path" });
		expect(liveTool({ file_path: "a" })()?.target).toBe("a");
		expect(liveTool({ pattern: "b" })()).toMatchObject({ target: "b", targetKind: "pattern" });
	});

	it("reads mutable arguments again on each projection", () => {
		const args = { q: ["a", "b"] };
		const project = liveTool(args);
		expect(project()?.target).toContain('q: ["a", "b"]');
		args.q.push("c");
		expect(project()?.target).toContain('q: ["a", "b", "c"]');
		expect(liveTool({})()?.target).toBeUndefined();
	});

	it("stops before reading fields beyond the visible prefix", () => {
		let reads = 0;
		const project = liveTool({
			content: "x".repeat(1_000_000),
			get tail() {
				reads++;
				return "hidden";
			},
		});
		expect(project()?.target).toContain('{content: "');
		expect(project()?.target).toHaveLength(120);
		expect(reads).toBe(0);
	});

	it("limits array and deep object traversal independently of input size", () => {
		let reads = 0;
		const probe = {
			get value() {
				reads++;
				return 1;
			},
		};
		const items = Array(10_000).fill(0);
		items[9999] = probe;
		const summary = liveTool({ items })()?.target;
		expect(summary).toMatch(/^.{1,120}$/);
		expect(liveTool({ a: { b: { c: { d: { e: probe } } } } })()?.target).toContain("…");
		expect(reads).toBe(0);
	});
});
