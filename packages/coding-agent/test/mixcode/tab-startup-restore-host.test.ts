import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import {
	AgentSessionRuntime,
	type AgentSessionRuntimeDiagnostic,
	type CreateAgentSessionRuntimeFactory,
} from "../../src/core/agent-session-runtime.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import * as tabState from "../../src/core/mixcode/multi-tab/mixcode-state.ts";
import { type AgentTab, tabSessionId } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import { listTrash, moveToTrash } from "../../src/core/mixcode/session-trash.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { TabController } from "../../src/modes/interactive/mixcode/multi-tab/tab-controller.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import * as syntaxHighlight from "../../src/utils/syntax-highlight.ts";
import * as toolsManager from "../../src/utils/tools-manager.ts";
import { createHarness, type Harness } from "../suite/harness.ts";

function deferred(): { promise: Promise<void>; resolve(): void } {
	let resolve: () => void = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-startup-host-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
	vi.spyOn(toolsManager, "ensureTool").mockResolvedValue(undefined);
	vi.spyOn(syntaxHighlight, "loadAllHighlightLanguages").mockResolvedValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

async function createStartupHost(tuiMode: "regular" | "fullscreen" = "regular", storage: "disk" | "memory" = "disk") {
	const workdir = join(root, "project");
	const sessionDir = join(root, "sessions");
	mkdirSync(workdir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	const trace: string[] = [];
	const harnesses: Harness[] = [];
	const bindActions = new Map<string, (ui: ExtensionUIContext, manager: SessionManager) => Promise<void>>();
	const createGates = new Map<string, Promise<void>>();
	const eventActions = new Map<string, (message: string) => void>();
	const diagnostics = new Map<string, AgentSessionRuntimeDiagnostic[]>();
	const failedIds = new Set<string>();
	const terminal = new VirtualTerminal(110, 50);
	const write = terminal.write.bind(terminal);
	vi.spyOn(terminal, "write").mockImplementation((data) => {
		if (stripAnsi(data).includes("MixCode / HOME")) trace.push("paint:home");
		write(data);
	});
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager }) => {
		const id = sessionManager.getSessionId();
		trace.push(`create:${id}`);
		await createGates.get(id);
		if (failedIds.has(id)) throw new Error(`planned restore failure: ${id}`);
		const harness = await createHarness({
			sessionManager,
			extensionFactories: [
				(pi) => {
					eventActions.set(id, (message) => pi.events.emit("tab-error", message));
					pi.events.on("tab-error", (message) => {
						throw new Error(String(message));
					});
					pi.on("session_start", async (_event, ctx) => {
						trace.push(`bind:${id}`);
						await bindActions.get(id)?.(ctx.ui, sessionManager);
						trace.push(`ready:${sessionManager.getSessionId()}`);
					});
				},
			],
		});
		harnesses.push(harness);
		return {
			session: harness.session,
			services: {
				cwd,
				agentDir: join(root, "agent"),
				modelRuntime: harness.session.modelRuntime,
				settingsManager: harness.settingsManager,
				resourceLoader: harness.session.resourceLoader,
				diagnostics: [],
			},
			extensionsResult: harness.session.resourceLoader.getExtensions(),
			diagnostics: diagnostics.get(id) ?? [],
		};
	};
	const initial = await createRuntime({
		cwd: workdir,
		agentDir: join(root, "agent"),
		sessionManager:
			storage === "memory" ? SessionManager.inMemory(workdir) : SessionManager.create(workdir, sessionDir),
	});
	const runtime = new AgentSessionRuntime(initial.session, initial.services, createRuntime);
	const mode = new InteractiveMode(runtime, { terminal, tuiMode, createRuntime });
	const tabs = Reflect.get(mode, "tabs") as TabController;
	expect(tabs).toBeInstanceOf(TabController);
	const manager = tabs.manager!;
	const shared = tabs.sharedLayout!;
	const ui = Reflect.get(mode, "ui") as TUI;
	const start = shared.start.bind(shared);
	const peerStart = vi.spyOn(shared, "start").mockImplementation(() => {
		trace.push("peer:start");
		start();
	});
	const warnings: string[] = [];
	const warning = Reflect.get(mode, "showWarning").bind(mode) as (message: string) => void;
	Reflect.set(mode, "showWarning", (message: string) => {
		warnings.push(message);
		warning(message);
	});
	// Process lifetime belongs to the test runner, not to an interactive signal handler.
	Reflect.set(mode, "registerSignalHandlers", () => {});
	const initialId = initial.session.sessionManager.getSessionId();
	const initialTabId = manager.getActive().id;
	function saveSession(
		recordedId: string,
		actualId = recordedId,
		directory = sessionDir,
		conversation = false,
	): string {
		mkdirSync(directory, { recursive: true });
		const saved = SessionManager.inMemory(workdir, { id: actualId });
		if (conversation) {
			saved.appendMessage({ role: "user", content: `KEEP-${actualId}`, timestamp: 1 });
			saved.appendMessage(fauxAssistantMessage(`ANSWER-${actualId}`));
		}
		const file = join(directory, `2026-01-01T00-00-00-000Z_${recordedId}.jsonl`);
		const entries = [saved.getHeader(), ...saved.getEntries()];
		writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
		return file;
	}
	async function capture(): Promise<string> {
		ui.requestRender();
		await terminal.waitForRender();
		return terminal.getViewport().map(stripAnsi).join("\n");
	}
	async function dispose(): Promise<void> {
		mode.stop();
		await tabs.dispose(runtime);
		for (const harness of harnesses) harness.cleanup();
	}
	return {
		mode,
		manager,
		shared,
		ui,
		terminal,
		trace,
		workdir,
		sessionDir,
		initialId,
		initialTabId,
		bindActions,
		createGates,
		eventActions,
		diagnostics,
		activate: Reflect.get(mode, "activateTab").bind(mode) as (tab: AgentTab) => Promise<void>,
		activateHome: Reflect.get(mode, "activateHome").bind(mode) as () => Promise<void>,
		bind: Reflect.get(mode, "bindTabExtensions").bind(mode) as (tab: AgentTab) => Promise<void>,
		failedIds,
		peerStart,
		warnings,
		saveSession,
		capture,
		dispose,
	};
}

describe("InteractiveMode tab diagnostic ownership", () => {
	// #11264: pi.events errors use the owning extension runner even if focus moved after binding.
	test("an Events error waits for its owning tab and survives a same-tab return from Home", async () => {
		const host = await createStartupHost();
		try {
			await host.mode.init();
			const a = host.manager.getActive();
			const b = await host.manager.createTab({ title: "B" });
			await host.activate(b);
			await host.bind(b);
			const emitA = host.eventActions.get(host.initialId)!;
			emitA("EVENTS-ERROR-FROM-A");
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(await host.capture()).not.toContain("EVENTS-ERROR-FROM-A");
			await host.activate(a);
			const error = 'Extension "<inline:1>" error: EVENTS-ERROR-FROM-A';
			expect((await host.capture()).split(error)).toHaveLength(2);
			await host.activateHome();
			emitA("EVENTS-ERROR-FROM-HOME");
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(await host.capture()).not.toContain("EVENTS-ERROR-FROM-HOME");
			await host.activate(a);
			expect((await host.capture()).split("EVENTS-ERROR-FROM-HOME")).toHaveLength(2);
			await host.activate(b);
			expect(await host.capture()).not.toContain("EVENTS-ERROR-FROM-");
			await host.activate(a);
			expect((await host.capture()).split(error)).toHaveLength(2);
		} finally {
			await host.dispose();
		}
	});

	test("new, restored, resumed and replaced runtimes report diagnostics once on their own tab", async () => {
		const host = await createStartupHost();
		try {
			const restoredId = randomUUID();
			const resumedId = randomUUID();
			const newId = randomUUID();
			const restored = { type: "warning", message: "DIAGNOSTIC-RESTORED" } as const;
			const resumed = { type: "error", message: "DIAGNOSTIC-RESUMED" } as const;
			const fresh = { type: "warning", message: "DIAGNOSTIC-NEW" } as const;
			const freshInfo = { type: "info", message: "DIAGNOSTIC-NEW-INFO" } as const;
			const modelInfo = { type: "info", message: "DIAGNOSTIC-NEW-MODEL" } as const;
			host.saveSession(restoredId);
			const resumePath = host.saveSession(resumedId);
			host.diagnostics.set(restoredId, [restored]);
			host.diagnostics.set(resumedId, [resumed]);
			host.diagnostics.set(newId, [fresh, freshInfo, modelInfo]);
			tabState.writeOpenTabs(host.workdir, [restoredId], restoredId);
			await host.mode.init();
			expect(await host.capture()).not.toContain(restored.message);
			const a = host.manager.getActive();
			await host.activate(a);
			expect((await host.capture()).split(restored.message)).toHaveLength(2);

			const b = await host.manager.createTab({ title: "B", sessionId: newId });
			await host.activate(b);
			await host.bind(b);
			const freshOutput = await host.capture();
			expect(freshOutput.split(`Warning: ${fresh.message} `)).toHaveLength(2);
			expect(freshOutput.split(freshInfo.message)).toHaveLength(2);
			expect(freshOutput.split(modelInfo.message)).toHaveLength(2);
			expect(freshOutput).not.toContain(restored.message);

			const c = await host.manager.openSessionTab(resumePath, { title: "C" });
			await host.activate(c);
			await host.bind(c);
			expect((await host.capture()).split(resumed.message)).toHaveLength(2);
			expect(await host.capture()).not.toContain(fresh.message);

			const replacementId = randomUUID();
			const replacementPath = host.saveSession(replacementId, replacementId, host.sessionDir, true);
			const replacement = { type: "error", message: "DIAGNOSTIC-REPLACEMENT" } as const;
			host.diagnostics.set(replacementId, [fresh, replacement]);
			// Replacing B while C is mounted must keep C's transcript and its live diagnostic.
			await b.runtime.switchSession(replacementPath);
			const current = await host.capture();
			expect(current).toContain(resumed.message);
			expect(current).not.toContain(replacement.message);
			await host.activate(b);
			const replaced = await host.capture();
			expect(replaced).toContain("KEEP-");
			expect(replaced.split(replacement.message)).toHaveLength(2);
			expect(replaced).not.toContain(fresh.message);
			await host.activate(a);
			expect(await host.capture()).not.toContain(replacement.message);
			await host.activate(b);
			expect((await host.capture()).split(replacement.message)).toHaveLength(2);

			const focusedId = randomUUID();
			const focusedPath = host.saveSession(focusedId);
			const focused = { type: "warning", message: "DIAGNOSTIC-FOCUSED-REPLACEMENT" } as const;
			host.diagnostics.set(focusedId, [fresh, replacement, focused]);
			await b.runtime.switchSession(focusedPath);
			const focusedOutput = await host.capture();
			expect(focusedOutput.split(focused.message)).toHaveLength(2);
			expect(focusedOutput).not.toContain(replacement.message);
			await host.activate(c);
			expect(await host.capture()).not.toContain(focused.message);
			await host.activate(b);
			expect((await host.capture()).split(focused.message)).toHaveLength(2);
		} finally {
			await host.dispose();
		}
	});
});

describe("InteractiveMode startup restore contract", () => {
	test("Keep alive starts extensions behind Home, skips disabled tabs and shares the bind with a foreground visit", async () => {
		const host = await createStartupHost();
		const active = randomUUID();
		const scheduled = randomUUID();
		const lazy = randomUUID();
		const later = randomUUID();
		const gate = deferred();
		try {
			const ids = [scheduled, lazy, later, active];
			for (const id of ids) host.saveSession(id);
			tabState.writeOpenTabs(host.workdir, ids, active);
			tabState.saveTabMeta(host.workdir, [
				{ sessionId: scheduled, keepAlive: true, unread: true },
				{ sessionId: later, keepAlive: true },
			]);
			host.createGates.set(scheduled, gate.promise);
			await host.mode.init();
			await vi.waitFor(() => expect(host.trace).toContain(`create:${scheduled}`));
			expect(host.trace.indexOf("peer:start")).toBeLessThan(host.trace.indexOf(`create:${scheduled}`));
			expect(await host.capture()).toContain("MixCode / HOME");
			host.manager.setKeepAlive(later, false);
			gate.resolve();
			await vi.waitFor(() => expect(host.trace).toContain(`ready:${scheduled}`));
			expect(host.manager.getActive().id).toBe(active);
			expect(host.manager.get(scheduled)?.unread).toBe(true);
			expect(host.manager.get(lazy)?.runtime).toBeUndefined();
			expect(host.manager.get(later)?.runtime).toBeUndefined();
			expect(await host.capture()).toContain("MixCode / HOME");
			host.manager.setKeepAlive(later, true);
			await vi.waitFor(() => expect(host.trace).toContain(`ready:${later}`));
			expect(host.manager.getActive().id).toBe(active);
			host.manager.setKeepAlive(later, false);
			expect(host.manager.get(later)?.runtime).toBeDefined();
			await host.activate(host.manager.get(scheduled)!);
			expect(host.trace.filter((event) => event === `bind:${scheduled}`)).toHaveLength(1);
			expect(host.manager.get(lazy)?.runtime).toBeUndefined();
		} finally {
			gate.resolve();
			await host.dispose();
		}
	});

	test("--no-session rejects Keep alive from both the command and the tab menu", async () => {
		const host = await createStartupHost("regular", "memory");
		try {
			await host.mode.init();
			const active = host.manager.getActive();
			await host.activate(active);
			const editor = Reflect.get(host.mode, "defaultEditor") as { onSubmit(text: string): Promise<void> };
			await editor.onSubmit("/keep-alive on");
			expect(active.keepAlive).toBeUndefined();
			expect(host.warnings.at(-1)).toContain("--no-session");
			const tabs = Reflect.get(host.mode, "tabs") as TabController;
			tabs.showTabMenu(host.ui, active.id);
			host.terminal.sendInput("\r");
			expect(host.ui.hasCapturingOverlay()).toBe(false);
			expect(active.keepAlive).toBeUndefined();
			expect(existsSync(tabState.openTabsFilePath(host.workdir))).toBe(false);
		} finally {
			await host.dispose();
		}
	});

	test("the tab menu targets a deferred session without stealing focus and ignores a closed target", async () => {
		const host = await createStartupHost();
		const worker = randomUUID();
		const active = randomUUID();
		try {
			host.saveSession(worker);
			host.saveSession(active);
			tabState.writeOpenTabs(host.workdir, [worker, active], active);
			await host.mode.init();
			const tabs = Reflect.get(host.mode, "tabs") as TabController;
			tabs.showTabMenu(host.ui, worker);
			const frame = await host.capture();
			expect(frame).toContain("Keep alive");
			expect(frame).toContain(`╭ ${host.manager.get(worker)!.title} `);
			host.terminal.sendInput("\r");
			await vi.waitFor(() => expect(host.trace).toContain(`ready:${worker}`));
			expect(host.manager.getActive().id).toBe(active);
			expect(tabState.readTabMeta(host.workdir).get(worker)?.keepAlive).toBe(true);
			tabs.showTabMenu(host.ui, worker);
			await host.manager.closeTab(worker);
			host.terminal.sendInput("\r");
			expect(host.ui.hasCapturingOverlay()).toBe(false);
			expect(host.manager.get(worker)).toBeUndefined();
			expect(host.manager.get(active)?.keepAlive).toBeFalsy();
		} finally {
			await host.dispose();
		}
	});

	test("a blocked keep-alive directory cannot prompt or prevent another session from starting", async () => {
		const host = await createStartupHost();
		const active = randomUUID();
		const missing = randomUUID();
		const denied = randomUUID();
		const scheduled = randomUUID();
		try {
			const ids = [active, missing, denied, scheduled];
			const restricted = join(root, "untrusted");
			mkdirSync(restricted);
			new ProjectTrustStore(join(root, "agent")).set(restricted, false);
			for (const id of ids) host.saveSession(id);
			tabState.writeOpenTabs(host.workdir, ids, active);
			tabState.saveTabMeta(host.workdir, [
				{ sessionId: missing, keepAlive: true, workdir: join(root, "missing") },
				{ sessionId: denied, keepAlive: true, workdir: restricted },
				{ sessionId: scheduled, keepAlive: true },
			]);
			await host.mode.init();
			await vi.waitFor(() => expect(host.trace).toContain(`ready:${scheduled}`));
			expect(host.manager.get(missing)?.runtime).toBeUndefined();
			expect(host.manager.get(denied)?.runtime).toBeUndefined();
			expect(host.manager.getActive().id).toBe(active);
			expect(host.warnings.filter((message) => message.includes("Keep alive"))).toHaveLength(2);
		} finally {
			await host.dispose();
		}
	});

	test("Home precedes slow binds, background tabs stay deferred until visited, and canonical ids are published once", async () => {
		const host = await createStartupHost();
		const slowC = deferred();
		const recordedA = randomUUID();
		const actualA = randomUUID();
		const b = randomUUID();
		const actualB = randomUUID();
		const c = randomUUID();
		let initialization: Promise<void> | undefined;
		let answer: ((value: string) => void) | undefined;
		try {
			host.saveSession(recordedA, actualA);
			host.saveSession(b);
			host.saveSession(c);
			tabState.writeOpenTabs(host.workdir, [recordedA, b, c], c);
			tabState.saveTabMeta(host.workdir, [
				{ sessionId: recordedA, title: "Agent-03", titleLocked: true, color: "blue", unread: true },
				{ sessionId: c, title: "Notes", color: "green", unread: true },
			]);
			const initialLayout = readFileSync(tabState.openTabsFilePath(host.workdir), "utf8");
			const rewrites = vi.spyOn(tabState, "replaceOpenTabSessionIds");
			host.bindActions.set(c, async () => {
				await slowC.promise;
			});
			host.bindActions.set(b, async (context, sessionManager) => {
				await context.custom<string>(
					(_ui, _theme, _keys, done) => {
						answer = done;
						return { render: () => ["RESTORE-QUESTION-B"], invalidate() {} };
					},
					{ blocked: { kind: "question", message: "Restore B" } },
				);
				// A local bind adopts a session id only after its parked question is answered.
				sessionManager.newSession({ id: actualB });
			});
			initialization = host.mode.init();
			await vi.waitFor(() => expect(host.trace).toContain(`bind:${c}`));
			expect(host.trace.indexOf("paint:home")).toBeGreaterThanOrEqual(0);
			expect(host.trace.indexOf("paint:home")).toBeLessThan(host.trace.indexOf(`bind:${c}`));
			expect(await host.capture()).toContain("MixCode / HOME");
			expect(host.trace).not.toContain(`create:${actualA}`);
			expect(host.trace).not.toContain(`create:${b}`);
			expect(host.peerStart).not.toHaveBeenCalled();
			expect(readFileSync(tabState.openTabsFilePath(host.workdir), "utf8")).toBe(initialLayout);

			slowC.resolve();
			await initialization;
			expect(host.peerStart).toHaveBeenCalledOnce();
			expect(host.trace.indexOf(`ready:${c}`)).toBeLessThan(host.trace.indexOf("peer:start"));
			expect(host.manager.list().map((tab) => tab.id)).toEqual([recordedA, b, c]);
			// Only the initial transient tab and active tab `c` were created during startup; A and B are deferred.
			expect(host.trace.filter((event) => event.startsWith("create:"))).toEqual([
				`create:${host.initialId}`,
				`create:${c}`,
			]);
			expect(host.trace.filter((event) => event.startsWith("bind:"))).toEqual([
				`bind:${host.initialId}`,
				`bind:${c}`,
			]);
			expect(host.manager.list().map((tab) => tab.title)).toEqual(["Agent-03", "Agent-01", "Notes"]);
			expect(host.manager.get(recordedA)).toMatchObject({
				color: "blue",
				titleLocked: true,
				unread: true,
				loading: false,
				runtime: undefined,
			});
			expect(host.manager.get(b)).toMatchObject({ loading: false, runtime: undefined });
			expect(host.manager.get(c)).toMatchObject({ color: "green", unread: true, loading: false });
			expect(host.manager.getActive().id).toBe(c);
			expect(host.manager.get(host.initialTabId)).toBeUndefined();
			expect(await host.capture()).toContain("MixCode / HOME");
			expect(tabState.readOpenTabs(host.workdir)).toMatchObject({
				kind: "ok",
				snapshot: { version: 1, sessionIds: [recordedA, b, c], activeSessionId: c },
			});

			// Visiting deferred tab A materializes it on demand and publishes its canonical id once.
			await host.activate(host.manager.get(recordedA)!);
			await vi.waitFor(() => expect(host.manager.get(recordedA)?.loading).toBe(false));
			expect(host.manager.get(recordedA)?.runtime).toBeDefined();
			expect(rewrites.mock.calls).toEqual([[host.workdir, [{ from: recordedA, to: actualA }]]]);
			expect(tabState.readOpenTabs(host.workdir)).toMatchObject({
				kind: "ok",
				snapshot: { version: 1, sessionIds: [actualA, b, c] },
			});

			// Visiting deferred tab B materializes it on demand and parks on its session_start question.
			await host.activate(host.manager.get(b)!);
			await vi.waitFor(() => expect(answer).toBeDefined());
			expect(host.manager.get(b)?.loading).toBe(true);
			answer!("resume");
			await vi.waitFor(() => expect(host.manager.get(b)?.loading).toBe(false));
			await host.shared.reconcileNow();
			await host.shared.reconcileNow();
			expect(host.manager.list().map((tab) => tabSessionId(tab))).toEqual([actualA, actualB, c]);
			expect(host.trace.filter((event) => event.startsWith("create:"))).toHaveLength(4);
			expect(host.warnings).toEqual([]);
		} finally {
			slowC.resolve();
			answer?.("cleanup");
			await initialization;
			await host.dispose();
		}
	});

	test("trash matching uses the original directory and preserves conversation-bearing shadows and stored formats", async () => {
		const host = await createStartupHost();
		try {
			const deleted = randomUUID();
			const foreign = randomUUID();
			const recovered = randomUUID();
			const original = host.saveSession(deleted);
			moveToTrash(original, { sessionId: deleted, title: "Deleted" });
			const placeholder = host.saveSession(deleted);
			const foreignFile = host.saveSession(foreign, foreign, join(root, "other-sessions"));
			moveToTrash(foreignFile, { sessionId: foreign, title: "Other project" });
			host.saveSession(foreign);
			const recoveredFile = host.saveSession(recovered);
			moveToTrash(recoveredFile, { sessionId: recovered, title: "Recovered conversation" });
			host.saveSession(recovered, recovered, host.sessionDir, true);
			const conversation = readFileSync(recoveredFile, "utf8");
			expect(tabState.resolveSessionPath(host.sessionDir, recovered)).toBe(recoveredFile);
			tabState.writeOpenTabs(host.workdir, [deleted, foreign, recovered], foreign);
			tabState.saveTabMeta(host.workdir, [
				{ sessionId: foreign, title: "Keep local", color: "magenta", unread: true },
			]);
			const statePath = tabState.stateFilePath(host.workdir);
			const metadata = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
			writeFileSync(statePath, JSON.stringify({ ...metadata, foreign_extension: { keep: "untouched" } }));
			await host.mode.init();
			expect(host.manager.list().map((tab) => tab.id)).toEqual([foreign]);
			expect(host.manager.get(foreign)).toMatchObject({
				title: "Keep local",
				color: "magenta",
				unread: true,
				loading: false,
			});
			expect(existsSync(placeholder)).toBe(false);
			expect(readFileSync(recoveredFile, "utf8")).toBe(conversation);
			expect((await listTrash()).filter((entry) => entry.sessionId === deleted)).toHaveLength(2);
			expect(host.trace.filter((event) => event.startsWith("create:"))).toEqual([
				`create:${host.initialId}`,
				`create:${foreign}`,
			]);
			const membership = JSON.parse(readFileSync(tabState.openTabsFilePath(host.workdir), "utf8")) as Record<
				string,
				unknown
			>;
			expect(Object.keys(membership).sort()).toEqual(["activeSessionId", "sessionIds", "updatedAt", "version"]);
			expect(membership).toMatchObject({ version: 1, sessionIds: [foreign], activeSessionId: foreign });
			const persisted = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
			expect(persisted).toMatchObject({
				children: [foreign],
				tab_titles: { [foreign]: "Keep local" },
				tab_colors: { [foreign]: "magenta" },
				unseen_done: [foreign],
				foreign_extension: { keep: "untouched" },
			});
			expect(host.warnings).toEqual([]);
		} finally {
			await host.dispose();
		}
	});

	test("failed restores retain the fresh tab and clear loading placeholders before peer startup", async () => {
		const host = await createStartupHost();
		try {
			const failed = [randomUUID(), randomUUID()];
			for (const id of failed) {
				host.saveSession(id);
				host.failedIds.add(id);
			}
			tabState.writeOpenTabs(host.workdir, failed, failed[1]);
			await host.mode.init();
			expect(host.manager.list().map((tab) => tab.id)).toEqual([host.initialTabId]);
			expect(host.manager.getActive().loading).toBe(false);
			// Active candidate failed[1] is tried first, then falls back to failed[0].
			expect(host.trace.filter((event) => event.startsWith("create:"))).toEqual([
				`create:${host.initialId}`,
				`create:${failed[1]}`,
				`create:${failed[0]}`,
			]);
			expect(host.warnings).toEqual([`Could not restore tabs: planned restore failure: ${failed[1]}`]);
			expect(host.peerStart).toHaveBeenCalledOnce();
			expect(host.trace.indexOf(`create:${failed[0]}`)).toBeLessThan(host.trace.indexOf("peer:start"));
			const model: () => { tabs: unknown[] } = Reflect.get(host.mode, "getTabBarModel").bind(host.mode);
			expect(model().tabs).toHaveLength(1);
			expect(await host.capture()).toContain("MixCode / HOME");
			expect(tabState.readOpenTabs(host.workdir)).toMatchObject({
				kind: "ok",
				snapshot: { version: 1, sessionIds: [...failed, host.initialId] },
			});
		} finally {
			await host.dispose();
		}
	});

	test("switching to a restored tab during startup loading keeps focus, clears its unread badge, and keeps Tab/Shift+Tab working", async () => {
		const host = await createStartupHost();
		const bindB = deferred();
		const a = randomUUID();
		const b = randomUUID();
		const c = randomUUID();
		let initialization: Promise<void> | undefined;
		try {
			host.saveSession(a);
			host.saveSession(b);
			host.saveSession(c);
			tabState.writeOpenTabs(host.workdir, [a, b, c], b);
			tabState.saveTabMeta(host.workdir, [
				{ sessionId: a, title: "Alpha", unread: true },
				{ sessionId: b, title: "Beta", unread: true },
				{ sessionId: c, title: "Gamma", unread: true },
			]);
			host.bindActions.set(b, async () => {
				await bindB.promise;
			});

			const cycleTab = Reflect.get(host.mode, "cycleTab").bind(host.mode) as (delta: number) => void;
			const homeSelection = Reflect.get(host.mode, "homeSelection") as { active: boolean };
			const activeTabIdForUi = (): string | undefined => Reflect.get(host.mode, "activeTabIdForUi");
			const flushSwitchQueue = (): Promise<void> =>
				(Reflect.get(host.mode, "enqueueTabSwitch") as (run: () => Promise<void>) => Promise<void>).call(
					host.mode,
					async () => {},
				);

			initialization = host.mode.init();
			await vi.waitFor(() => expect(host.trace).toContain(`bind:${b}`));
			expect(homeSelection.active).toBe(true);

			// Tab from Home enters the already-built Beta tab while Alpha and Gamma are still unloaded.
			cycleTab(1);
			await flushSwitchQueue();
			expect(homeSelection.active).toBe(false);
			expect(activeTabIdForUi()).toBe(b);
			expect(host.manager.getActive().id).toBe(b);

			// Pressing Tab again while Alpha and Gamma are still placeholder chips cycles cleanly back to Home.
			cycleTab(1);
			await flushSwitchQueue();
			expect(homeSelection.active).toBe(true);

			// Return to Beta and stay on it while restore finishes.
			cycleTab(1);
			await flushSwitchQueue();
			expect(homeSelection.active).toBe(false);
			expect(activeTabIdForUi()).toBe(b);
			expect(host.manager.getActive().id).toBe(b);

			bindB.resolve();
			await initialization;

			// Restore completion must keep focus on Beta, clear its unread badge, and keep A/C deferred with unread intact.
			expect(homeSelection.active).toBe(false);
			expect(activeTabIdForUi()).toBe(b);
			expect(host.manager.getActive().id).toBe(b);
			expect(host.manager.get(b)?.unread).toBe(false);
			expect(host.manager.get(a)?.unread).toBe(true);
			expect(host.manager.get(c)?.unread).toBe(true);
			expect(host.manager.get(a)?.runtime).toBeUndefined();
			expect(host.manager.get(c)?.runtime).toBeUndefined();

			// Forward cycling from Beta materializes Gamma on demand and clears Gamma's unread badge.
			cycleTab(1);
			await flushSwitchQueue();
			expect(activeTabIdForUi()).toBe(c);
			expect(host.manager.getActive().id).toBe(c);
			expect(host.manager.get(c)?.runtime).toBeDefined();
			expect(host.manager.get(c)?.unread).toBe(false);

			// Forward cycling from Gamma wraps back to Home, then enters Alpha (materializing Alpha on demand).
			cycleTab(1);
			await flushSwitchQueue();
			expect(homeSelection.active).toBe(true);
			cycleTab(1);
			await flushSwitchQueue();
			expect(activeTabIdForUi()).toBe(a);
			expect(host.manager.getActive().id).toBe(a);
			expect(host.manager.get(a)?.runtime).toBeDefined();
			expect(host.manager.get(a)?.unread).toBe(false);

			// Shift+Tab from Alpha returns to Home cleanly.
			cycleTab(-1);
			await flushSwitchQueue();
			expect(homeSelection.active).toBe(true);
		} finally {
			bindB.resolve();
			await initialization;
			await host.dispose();
		}
	});

	test("returning from Home to an already-mounted tab syncs manager focus after restore moved it behind Home", async () => {
		const host = await createStartupHost();
		const bindB = deferred();
		const a = randomUUID();
		const b = randomUUID();
		let initialization: Promise<void> | undefined;
		try {
			host.saveSession(a);
			host.saveSession(b);
			tabState.writeOpenTabs(host.workdir, [a, b], b);
			host.bindActions.set(b, async () => {
				await bindB.promise;
			});

			const cycleTab = Reflect.get(host.mode, "cycleTab").bind(host.mode) as (delta: number) => void;
			const homeSelection = Reflect.get(host.mode, "homeSelection") as { active: boolean };
			const activeTabIdForUi = (): string | undefined => Reflect.get(host.mode, "activeTabIdForUi");
			const flushSwitchQueue = (): Promise<void> =>
				(Reflect.get(host.mode, "enqueueTabSwitch") as (run: () => Promise<void>) => Promise<void>).call(
					host.mode,
					async () => {},
				);

			initialization = host.mode.init();
			await vi.waitFor(() => expect(host.trace).toContain(`bind:${b}`));

			// Visit Beta while it is still binding, then return to Home before restore finishes.
			await host.activate(host.manager.get(b)!);
			expect(activeTabIdForUi()).toBe(b);
			await host.activateHome();
			expect(homeSelection.active).toBe(true);

			bindB.resolve();
			await initialization;

			// Restore finished on Home with Beta selected in manager and Alpha deferred.
			expect(homeSelection.active).toBe(true);
			expect(host.manager.getActive().id).toBe(b);
			expect(host.manager.get(a)?.runtime).toBeUndefined();

			// Activating Beta from Home returns cleanly to Beta.
			await host.activate(host.manager.get(b)!);
			expect(homeSelection.active).toBe(false);
			expect(activeTabIdForUi()).toBe(b);
			expect(host.manager.getActive().id).toBe(b);

			// Shift+Tab from Beta moves to Alpha (materializing it), then Shift+Tab returns to Home.
			cycleTab(-1);
			await flushSwitchQueue();
			expect(activeTabIdForUi()).toBe(a);
			expect(host.manager.getActive().id).toBe(a);
			cycleTab(-1);
			await flushSwitchQueue();
			expect(homeSelection.active).toBe(true);
		} finally {
			bindB.resolve();
			await initialization;
			await host.dispose();
		}
	});

	test("cold start without persisted tabs lands on centered Home and switches to Agents cleanly", async () => {
		const host = await createStartupHost();
		try {
			await host.mode.init();
			const homeSelection = Reflect.get(host.mode, "homeSelection") as { active: boolean; surface: string };
			expect(homeSelection.active).toBe(true);
			expect(homeSelection.surface).toBe("home");

			const homeFrame = await host.capture();
			expect(homeFrame).toContain(" HOME ");
			expect(homeFrame).toContain("MixCode / HOME");
			expect(homeFrame).toContain("Ask MixCode to build, fix, or explain...");
			expect(homeFrame).toContain("[ Agents (1) ]");

			const activateAgents = Reflect.get(host.mode, "activateAgents").bind(host.mode) as () => Promise<void>;
			await activateAgents();
			expect(homeSelection.active).toBe(true);
			expect(homeSelection.surface).toBe("agents");

			const agentsFrame = await host.capture();
			expect(agentsFrame).toContain("Home › AGENTS");
			expect(agentsFrame).toContain(" AGENTS (1) ");
			expect(agentsFrame).toContain("[ ← Home ]");
			expect(agentsFrame).toContain("←: Home");
		} finally {
			await host.dispose();
		}
	});

	test("fullscreen layout centers editor on Home, hides editor on Agents, and pins editor at the bottom on Agent tabs", async () => {
		const host = await createStartupHost("fullscreen");
		try {
			await host.mode.init();

			const editorTopRow = (frame: string): number => frame.split("\n").findLastIndex((line) => line.includes("╭"));

			const homeFrame = await host.capture();
			const homeEditorRow = editorTopRow(homeFrame);
			expect(homeEditorRow).toBeGreaterThan(8);
			expect(homeEditorRow).toBeLessThan(35);

			const activateAgents = Reflect.get(host.mode, "activateAgents").bind(host.mode) as () => Promise<void>;
			await activateAgents();
			const agentsFrame = await host.capture();
			const agentsLines = agentsFrame.split("\n");
			const agentsRoundedBorders = agentsLines.filter((line) => line.includes("╭"));
			expect(agentsRoundedBorders).toHaveLength(1);
			expect(agentsRoundedBorders[0]).toContain("╭─ Agents");
			expect(agentsFrame).not.toContain("Send to ");
			expect(agentsFrame).not.toContain("Describe your next change");
			// Without the bottom composer, the Agents frame stretches all the way to the bottom row (row 49 of 50).
			const agentsBottomRow = agentsLines.findLastIndex((line) => line.includes("╰"));
			expect(agentsBottomRow).toBeGreaterThanOrEqual(48);
			// The split divider stays intact down to the footer rule above the bottom border (left + center + right bars).
			expect(agentsLines[agentsBottomRow - 3]!.match(/│/g)).toHaveLength(3);

			await host.activate(host.manager.getActive());
			const tabFrame = await host.capture();
			const tabEditorRow = editorTopRow(tabFrame);
			expect(tabEditorRow).toBeGreaterThanOrEqual(44);
		} finally {
			await host.dispose();
		}
	});
});
