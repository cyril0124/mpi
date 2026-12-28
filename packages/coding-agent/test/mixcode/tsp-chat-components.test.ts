import { resolve } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	Markdown,
	MouseRegion,
	normalizeTspCapabilities,
	Text,
	type TspEvent,
	type TspNode,
	type TspRenderContext,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { TspChatProjector } from "../../src/modes/interactive/mixcode/tsp/chat-projector.ts";
import { getMarkdownTheme, initTheme } from "../../src/modes/interactive/theme/theme.ts";

initTheme("dark", false);

function chat() {
	const sessionManager = SessionManager.inMemory("/tmp/chat-components");
	const context: TspRenderContext = {
		cols: 48,
		rows: 30,
		dark: true,
		reduceMotion: false,
		hour12: false,
		capabilities: normalizeTspCapabilities({
			r: "hello",
			v: 1,
			cols: 48,
			kinds: ["col", "text", "md", "rows", "image", "button", "list", "item"],
		}),
		registerBlob: () => "picture",
	};
	return {
		sessionManager,
		input: {
			session: { sessionManager } as AgentSession,
			tabId: "chat",
			toolOutputExpanded: false,
			hideThinkingBlock: false,
			context,
		},
	};
}

function report(): Container {
	const result = new Container();
	result.addChild(new Text("Summary", 0, 0));
	result.addChild(new Markdown("**Complete**", 0, 0, getMarkdownTheme()));
	return result;
}

function descendants(node: TspNode): TspNode[] {
	return (node.c ?? []).flatMap((child) => [child, ...descendants(child)]);
}

function click(node: TspNode): TspEvent {
	const actions = node.p?.actions as { click: string };
	expect(actions.click).toBe("component-click");
	return { ev: "action", sf: "s", id: node.id, act: actions.click };
}

describe("TSP chat extension components", () => {
	it("keeps native code controls when a streamed fence settles and links grouped reads to the session directory", () => {
		const { sessionManager, input } = chat();
		const projector = new TspChatProjector();
		const text = "```ts\nconst size = 32;\n```";
		const message = fauxAssistantMessage([fauxText(text)]);
		const live = projector.project({ ...input, streamingMessage: message });
		expect(live.nodes.flatMap(descendants).find((node) => node.k === "md")?.p).toMatchObject({
			icons: true,
			stream: true,
			text,
		});
		sessionManager.appendMessage(message);
		sessionManager.appendMessage(
			fauxAssistantMessage(
				[
					fauxToolCall("read", { path: "src/a #1%.ts", offset: 8, limit: 3 }, { id: "r1" }),
					fauxToolCall("read", { path: "lib/a.ts" }, { id: "r2" }),
				],
				{ stopReason: "toolUse" },
			),
		);
		const settled = projector.project(input);
		expect(settled.nodes.flatMap(descendants).find((node) => node.k === "md")?.p).toMatchObject({
			icons: true,
			text,
		});
		expect(settled.nodes.find((node) => node.k === "tool")?.c?.[0]?.p?.head).toEqual([
			{ t: "src/a #1%.ts:8-10", href: `${resolve(sessionManager.getCwd(), "src/a %231%25.ts")}:8-10` },
		]);
	});

	it("keeps each message's clicked instance across cache hits, streamed replies and tab switches", () => {
		const { sessionManager, input } = chat();
		sessionManager.appendCustomMessageEntry("counter", "first", true);
		sessionManager.appendCustomMessageEntry("counter", "second", true);
		const renderer = vi.fn(() => {
			let count = 0;
			const body = new Container();
			body.addChild(new Text("Counter", 0, 0));
			body.addChild(
				new MouseRegion({ render: () => [`Clicks ${count}`], invalidate() {} }, (event) => {
					if (event.type !== "click") return;
					count++;
					return { handled: true };
				}),
			);
			return body;
		});
		const session = {
			sessionManager,
			extensionRunner: { getMessageRenderer: () => renderer },
		} as unknown as AgentSession;
		const projector = new TspChatProjector();
		const frame = { ...input, session };
		const first = projector.project(frame);
		expect(projector.project(frame)).toBe(first);
		const row = (node: TspNode) => descendants(node).find((child) => child.k === "rows")!;
		const event = click(row(first.nodes[1]!));
		projector.project({ ...frame, tabId: "other" });
		expect(projector.handleComponentEvent("other", event)).toBe(false);
		const streaming = { ...frame, streamingMessage: fauxAssistantMessage([fauxText("reply")]) };
		expect(projector.project(streaming).nodes[1]).toBe(first.nodes[1]);
		expect(projector.handleComponentEvent("chat", event)).toBe(true);
		const changed = projector.project(streaming);
		expect(changed.nodes[0]).toBe(first.nodes[0]);
		expect(row(changed.nodes[1]!).p?.lines).toEqual(["Clicks 1"]);
		sessionManager.appendCustomMessageEntry("counter", "third", true);
		const appended = projector.project(frame);
		expect(projector.handleComponentEvent("chat", click(row(appended.nodes[1]!)))).toBe(true);
		expect(row(projector.project(frame).nodes[1]!).p?.lines).toEqual(["Clicks 2"]);
		expect(renderer).toHaveBeenCalledTimes(5);
		projector.clearTab("chat");
		expect(projector.handleComponentEvent("chat", event)).toBe(false);
	});

	it("dispatches only rendered IDs to explicit hooks and drops the live tail on a prefix cache hit", () => {
		const { input, sessionManager } = chat();
		sessionManager.appendMessage(fauxAssistantMessage([fauxText("prefix")]));
		const call = fauxToolCall("inspect", {}, { id: "one.part" });
		const handler = vi.fn(() => true);
		const body = Object.assign(new Text("fallback"), {
			renderTsp: () => ({
				id: "choices",
				k: "list",
				c: [{ id: "choice", k: "item", p: { actions: { click: "activate" } } }],
			}),
			handleTspEvent: handler,
		});
		const projector = new TspChatProjector();
		const original = projector.project(input);
		const stream = projector.project({
			...input,
			streamingMessage: fauxAssistantMessage([call]),
			resolveFinishedTool: () => ({
				toolCallId: call.id,
				toolName: call.name,
				args: {},
				isPartial: false,
				customComponent: body,
			}),
		});
		const list = stream.nodes.at(-1)!.c![0]!;
		const item = list.c![0]!;
		const event = { ev: (item.p?.actions as { click: string }).click, sf: "s", id: list.id, item: item.id };
		expect(projector.handleComponentEvent("chat", { ...event, id: `${list.id}.missing` })).toBe(false);
		expect(projector.handleComponentEvent("chat", event)).toBe(true);
		expect(handler).toHaveBeenCalledExactlyOnceWith({ ev: "activate", sf: "s", id: "choices", item: "choice" });
		expect(projector.project(input)).toBe(original);
		expect(projector.handleComponentEvent("chat", event)).toBe(false);
	});

	it("routes partial and settled result rows to the latest renderer, not the tool's fold handler", () => {
		const { sessionManager, input } = chat();
		const call = fauxToolCall("inspect", {}, { id: "one" });
		sessionManager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
		const clicksByResult: number[] = [];
		const renderResult = () => {
			const index = clicksByResult.length;
			clicksByResult.push(0);
			return {
				render: () => [`Count ${clicksByResult[index]}`],
				invalidate() {},
				handleMouse(event: TuiMouseEvent) {
					if (event.type !== "click") return;
					clicksByResult[index]!++;
					return { handled: true };
				},
			};
		};
		const wrapper = new ToolExecutionComponent(
			call.name,
			call.id,
			{},
			{},
			{ renderResult },
			{ requestRender: vi.fn() } as unknown as TUI,
			sessionManager.getCwd(),
		);
		const projector = new TspChatProjector();
		const tool = { toolCallId: call.id, toolName: call.name, args: {}, isPartial: true, customComponent: wrapper };
		const running = { ...input, activeTools: new Map([[call.id, tool]]) };
		const result = { content: [fauxText("done")], isError: false };
		const row = (frame: typeof input) =>
			descendants(projector.project(frame).nodes[0]!).find((child) => child.k === "rows" && child.p?.actions)!;
		expect(descendants(projector.project(running).nodes[0]!).some((node) => node.p?.actions)).toBe(false);
		for (const text of ["starting", "working"]) {
			wrapper.updateResult({ ...result, content: [fauxText(text)] }, true);
			expect(projector.handleComponentEvent("chat", click(row(running)))).toBe(true);
			expect(row(running).p?.lines).toEqual(["Count 1"]);
		}
		wrapper.updateResult(result);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			timestamp: 300,
			...result,
		});
		const settled = { ...input, resolveCustomToolComponent: () => wrapper };
		const projected = projector.project(settled);
		expect(projector.project(settled)).toBe(projected);
		const event = click(row(settled));
		expect(projector.handleComponentEvent("chat", event)).toBe(true);
		expect(row(settled).p?.lines).toEqual(["Count 1"]);
		expect(clicksByResult).toEqual([1, 1, 1]);
		projector.project(input);
		expect(projector.handleComponentEvent("chat", event)).toBe(false);
	});

	it("scopes the same native text and Markdown tree to each displayed message", () => {
		const { sessionManager, input } = chat();
		const first = sessionManager.appendCustomMessageEntry("report", "payload", true);
		sessionManager.appendCustomMessageEntry("report", "hidden", false);
		const second = sessionManager.appendCustomMessageEntry("report", "payload", true);
		const session = {
			sessionManager,
			extensionRunner: { getMessageRenderer: () => report },
		} as unknown as AgentSession;
		const result = new TspChatProjector().project({ ...input, session });
		expect(result.settleIds).toEqual([`t.chat.e.${first}`, `t.chat.e.${second}`]);
		expect(result.nodes).toHaveLength(2);
		for (const node of result.nodes) {
			expect(node).toMatchObject({ k: "col", p: { role: "mpi.custom-message", chatPart: "note" } });
			const children = descendants(node);
			expect(children.every((child) => child.id.startsWith(`${node.id}.`))).toBe(true);
			expect(children.filter((child) => child.k !== "col")).toMatchObject([
				{ k: "text", p: { text: "Summary" } },
				{ k: "md", p: { text: "**Complete**" } },
			]);
		}
	});

	it("keeps the call and result inside the running tool and retains its image on settle", () => {
		const { sessionManager, input } = chat();
		const call = fauxToolCall("inspect", {}, { id: "one" });
		sessionManager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
		const wrapper = new ToolExecutionComponent(
			call.name,
			call.id,
			{},
			{},
			{ renderCall: () => new Text("Inspect files", 0, 0), renderResult: report },
			{ requestRender: vi.fn() } as unknown as TUI,
			sessionManager.getCwd(),
		);
		wrapper.updateResult({ content: [fauxText("partial")], isError: false }, true);
		const projector = new TspChatProjector();
		const tool = { toolCallId: call.id, toolName: call.name, args: {}, isPartial: true, customComponent: wrapper };
		const running = projector.project({ ...input, activeTools: new Map([[call.id, tool]]) }).nodes[0]!;
		expect(running).toMatchObject({
			id: "t.chat.tool.one",
			k: "tool",
			p: { status: "running", collapsed: true, preview: { lines: 24 } },
		});
		const body = descendants(running);
		expect(body.every((child) => child.id.startsWith("t.chat.tool.one."))).toBe(true);
		expect(new Set(body.map((child) => child.id)).size).toBe(body.length);
		expect(body.filter((child) => child.k === "text" || child.k === "md")).toMatchObject([
			{ k: "text", p: { text: "Inspect files" } },
			{ k: "text", p: { text: "Summary" } },
			{ k: "md", p: { text: "**Complete**" } },
		]);

		const image = { type: "image" as const, mimeType: "image/png", data: "AQID" };
		const result = { content: [fauxText("done"), image], isError: false };
		wrapper.updateResult(result);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			timestamp: 300,
			...result,
		});
		const settled = projector.project({ ...input, resolveCustomToolComponent: () => wrapper }).nodes[0]!;
		expect(settled).toMatchObject({ id: running.id, k: "tool", p: { status: "done", preview: { lines: 6 } } });
		expect(descendants(settled).find((child) => child.k === "md")?.p?.text).toBe("**Complete**");
		expect(settled.c?.at(-1)).toMatchObject({ k: "image", p: { blob: "picture", actions: { click: "zoom" } } });
	});

	it("prefers explicit wrapper, result and eligible call hooks before generic projection or trimmed rows", () => {
		const { input } = chat();
		const project = (customComponent: Component, resultText?: string) => {
			const tool = {
				toolCallId: "one",
				toolName: "inspect",
				args: {},
				isPartial: true,
				customComponent,
				resultText,
			};
			return new TspChatProjector().project({ ...input, activeTools: new Map([["one", tool]]) }).nodes[0]?.c;
		};
		const hook = (id: string) => () => ({ id, k: "badge", p: { text: id } });
		const wrapper = {
			render: (width: number) => [" ", `call ${width}`, "", "result", " "],
			invalidate() {},
			callRendererComponent: Object.assign(new Text("call"), { renderTsp: hook("call") }),
			resultRendererComponent: report(),
		};
		const explicit = { ...wrapper, resultRendererComponent: Object.assign(report(), { renderTsp: hook("result") }) };
		const outer = { ...explicit, renderTsp: hook("wrapper") };
		expect(project(outer)).toMatchObject([{ id: "t.chat.tool.one.wrapper" }]);
		expect(project(explicit)).toMatchObject([{ id: "t.chat.tool.one.result" }]);
		expect(project(wrapper)).toMatchObject([{ id: "t.chat.tool.one.call" }]);
		const unsupported = { ...wrapper, resultRendererComponent: { render: () => ["opaque"], invalidate() {} } };
		expect(project(unsupported, "done")).toMatchObject([
			{ k: "rows", p: { lines: ["call 40", "", "result"], cols: 40 } },
		]);
	});

	it("flushes pending ToolExecutionComponent arg and invalidation updates before projecting standard children", () => {
		const { sessionManager, input } = chat();
		const call = fauxToolCall("inspect", { step: 1 }, { id: "one" });
		sessionManager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
		let rev = 0;
		const wrapper = new ToolExecutionComponent(
			call.name,
			call.id,
			{ step: 1 },
			{},
			{
				renderCall: (args) => new Text(`step ${(args as { step: number }).step} r${rev}`, 0, 0),
			},
			{ requestRender: vi.fn() } as unknown as TUI,
			sessionManager.getCwd(),
		);
		const project = (args: { step: number }) => {
			const tool = { toolCallId: call.id, toolName: call.name, args, isPartial: true, customComponent: wrapper };
			return descendants(
				new TspChatProjector().project({ ...input, activeTools: new Map([[call.id, tool]]) }).nodes[0]!,
			).find((node) => node.k === "text")?.p?.text;
		};

		expect(project({ step: 1 })).toBe("step 1 r0");
		wrapper.updateArgs({ step: 2 });
		expect(project({ step: 2 })).toBe("step 2 r0");

		rev = 1;
		wrapper.invalidate();
		expect(project({ step: 2 })).toBe("step 2 r1");
	});
});
