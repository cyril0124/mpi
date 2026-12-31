import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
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

	it("opens complete arguments on built-in headers without replacing results or grouped Read sections", () => {
		const projector = new TspChatProjector();
		const sessionManager = SessionManager.inMemory();
		const input = {
			session: { sessionManager } as AgentSession,
			tabId: "builtins",
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		};
		const bash = { command: `echo ${"x".repeat(200)}\nprintf 'end'`, timeout: 30 };
		const reads = [{ path: "a.ts", offset: 2, limit: 3 }, { path: "b.ts" }] as const;
		const edit = { path: "a.ts", edits: [{ oldText: "one", newText: "two" }] };
		const grep = { pattern: "", glob: "*.ts", limit: 10 };
		sessionManager.appendMessage(
			fauxAssistantMessage(
				[
					fauxToolCall("bash", bash, { id: "shell" }),
					...reads.map((args, index) => fauxToolCall("read", args, { id: `r${index}` })),
					fauxToolCall("edit", edit, { id: "patch" }),
					fauxToolCall("read", reads[0], { id: "single" }),
					fauxToolCall("grep", grep, { id: "search" }),
					fauxToolCall("ls", {}, { id: "empty" }),
				],
				{ stopReason: "toolUse" },
			),
		);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "shell",
			toolName: "bash",
			content: [{ type: "text", text: "output\n".repeat(201) }],
			isError: false,
			timestamp: Date.now(),
		});
		const tools = () => projector.project(input).nodes.filter((node) => node.k === "tool");
		const before = tools();
		expect(before[0].p?.target).toBe(bash.command.slice(0, 160));
		expect(before[0].c?.[0].k).toBe("ansi");
		expect(before[1].c?.map((child) => child.k)).toEqual(["section", "section"]);
		expect(before[3].p?.role).toBe("omp.tool.read");
		expect(before[5].p?.tools).toBeUndefined();
		for (const [index, args] of [bash, reads, edit, reads[0], grep].entries()) {
			const node = before[index];
			expect(node.p?.tools).toEqual([{ id: "arguments", label: "{ }" }]);
			const action = { ev: "action", act: "arguments", id: node.id } as const;
			expect(projector.handleComponentEvent(input.tabId, action)).toBe(true);
			const opened = tools()[index];
			expect(opened.c?.[0].p?.text).toContain(JSON.stringify(args, null, 2));
			if (index === 0) {
				expect(opened.c?.[1]).toMatchObject(node.c![0]);
				expect(opened.c?.[1].p?.max).toEqual({ h: "6lines" });
			} else {
				expect(opened.c?.slice(1)).toEqual(node.c ?? []);
			}
			expect(projector.handleComponentEvent(input.tabId, action)).toBe(true);
			expect(tools()[index]).toEqual(node);
		}

		input.toolOutputExpanded = true;
		const action = { ev: "action", act: "arguments", id: tools()[0].id } as const;
		expect(projector.handleComponentEvent(input.tabId, action)).toBe(true);
		expect(tools()[0].p?.mark).toBe("arguments-open");
		input.toolOutputExpanded = false;
		expect(tools()[0]).toEqual(before[0]);
	});

	it("keeps the write preview and line count under a custom title", () => {
		const session = {
			sessionManager: SessionManager.inMemory(),
			getToolDefinition: () => ({ renderTspSummary: () => ({ target: "Save notes" }) }),
		} as unknown as AgentSession;
		const tool = {
			toolCallId: "write-1",
			toolName: "write",
			args: { path: "notes.txt", content: "first\nsecond" },
			isPartial: false,
		};
		const [row] = new TspChatProjector().project({
			session,
			tabId: "write",
			activeTools: new Map([[tool.toolCallId, tool]]),
			toolOutputExpanded: true,
			hideThinkingBlock: false,
			context: makeContext(),
		}).nodes;
		expect(row.p).toMatchObject({ target: "Save notes", meta: ["+2"] });
		expect(row.c?.[0]).toMatchObject({ k: "diff", p: { path: "notes.txt" } });
	});

	it("uses an optional extension summary for live calls and history without rewriting arguments", () => {
		const projector = new TspChatProjector();
		const sessionManager = SessionManager.inMemory();
		const args = { location: "Oslo", units: null };
		const tool = { toolCallId: "forecast-1", toolName: "forecast", args, isPartial: true };
		const session = {
			sessionManager,
			getToolDefinition: (name: string) =>
				name === "forecast"
					? {
							renderTspSummary(input: typeof args, ctx: { details?: { celsius: number }; isPartial: boolean }) {
								return {
									target: ctx.isPartial ? `Checking ${input.location}` : `Forecast for ${input.location}`,
									meta: ctx.details ? [`${ctx.details.celsius} °C`] : undefined,
								};
							},
						}
					: undefined,
		} as unknown as AgentSession;
		const input = {
			session,
			tabId: "weather",
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context: makeContext(),
		};
		const live = projector.project({ ...input, activeTools: new Map([[tool.toolCallId, tool]]) });
		expect(live.nodes[0].p).toMatchObject({ name: "forecast", target: "Checking Oslo", status: "running" });
		sessionManager.appendMessage(
			fauxAssistantMessage(fauxToolCall("forecast", args, { id: tool.toolCallId }), { stopReason: "toolUse" }),
		);
		sessionManager.appendMessage({
			role: "toolResult",
			toolName: tool.toolName,
			toolCallId: tool.toolCallId,
			details: { celsius: 9 },
			content: [{ type: "text", text: "Cloudy" }],
			isError: false,
			timestamp: Date.now(),
		});
		const replay = new TspChatProjector();
		const row = replay.project(input).nodes[0];
		expect(row.p).toMatchObject({
			name: "forecast",
			target: "Forecast for Oslo",
			targetKind: "text",
			meta: ["9 °C"],
			status: "done",
		});
		expect(replay.handleComponentEvent(input.tabId, { ev: "action", act: "arguments", id: row.id })).toBe(true);
		expect(replay.project(input).nodes[0].c?.[0].p?.text).toContain(JSON.stringify(args, null, 2));
	});

	it("bounds extension labels and falls back on empty, invalid or throwing summaries", () => {
		const project = (renderTspSummary: () => unknown) => {
			const session = {
				sessionManager: SessionManager.inMemory(),
				getToolDefinition: () => ({ renderTspSummary }),
			} as unknown as AgentSession;
			const tool = {
				toolCallId: "report",
				toolName: "report",
				args: { path: "changes.txt" },
				isPartial: false,
				isError: true,
			};
			return new TspChatProjector().project({
				session,
				tabId: "report",
				toolOutputExpanded: false,
				hideThinkingBlock: false,
				activeTools: new Map([[tool.toolCallId, tool]]),
				context: makeContext(),
			}).nodes[0].p;
		};
		for (const invalid of [undefined, null, {}, { target: " " }, { target: 123 }, { target: "test", meta: [4] }]) {
			expect(project(() => invalid)).toMatchObject({ target: "changes.txt", targetKind: "path", status: "error" });
		}
		expect(
			project(() => {
				throw new Error("bad renderer");
			}),
		).toMatchObject({ target: "changes.txt" });
		const valid = project(() => ({ target: `\x1b[31mReport\n${"a".repeat(300)}`, meta: ["x\ny"] }));
		expect(valid?.target).toHaveLength(120);
		expect(valid?.target).toMatch(/^Report a/);
		expect(valid?.meta).toEqual(["x y"]);
		expect(valid?.status).toBe("error");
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
