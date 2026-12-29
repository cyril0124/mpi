import { fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	mutateOpenTabs,
	openTabsFilePath,
	readOpenTabs,
	readTabMeta,
	replaceOpenTabSessionIds,
	resolveSessionPath,
	saveTabMeta,
	saveTabMetaAsync,
	stateFilePath,
	withStateLockAsync,
} from "../../src/core/mixcode/multi-tab/mixcode-state.ts";
import type { SharedTabLayout } from "../../src/core/mixcode/multi-tab/shared-tab-layout.ts";
import type { TabManager } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { createTabClient } from "./helpers/tab-runtime.ts";

let root: string;
let workdir: string;
let sessionDir: string;
let harness: Harness;
const clients: Array<{ manager: TabManager; shared: SharedTabLayout }> = [];

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "pi-shared-tabs-"));
	workdir = join(root, "project");
	sessionDir = join(root, "sessions");
	mkdirSync(workdir, { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
	harness = await createHarness();
});

afterEach(async () => {
	for (const client of clients.splice(0)) {
		client.shared.dispose();
		await client.manager.dispose();
	}
	harness?.cleanup();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

async function createClient(sessionPath?: string) {
	const client = await createTabClient({ harness, workdir, sessionDir, agentDir: join(root, "agent"), sessionPath });
	clients.push(client);
	return client;
}

function ids(manager: TabManager): string[] {
	return manager.list().map((tab) => tab.runtime!.session.sessionManager.getSessionId());
}

function storedIds(): string[] {
	const stored = readOpenTabs(workdir);
	if (stored.kind !== "ok") throw new Error(`Expected stored layout, got ${stored.kind}`);
	return stored.snapshot.sessionIds;
}

describe("shared tab runtime integration", () => {
	it("preserves 50 tabs, titles and unread badges written by two concurrent processes", async () => {
		const file = fileURLToPath(new URL("./fixtures/shared-state-writer.ts", import.meta.url));
		const writers = ["a", "b"].map((instance) => {
			const child = fork(file, [workdir, instance], {
				execArgv: ["--experimental-strip-types"],
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			});
			let output = "";
			child.stdout?.on("data", (chunk) => {
				output += String(chunk);
			});
			child.stderr?.on("data", (chunk) => {
				output += String(chunk);
			});
			const ready = new Promise<void>((resolve, reject) => {
				child.once("message", () => resolve());
				child.once("error", reject);
				child.once("exit", (code) => {
					if (code !== 0) reject(new Error(output));
				});
			});
			const done = new Promise<void>((resolve, reject) => {
				child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(output))));
				child.once("error", reject);
			});
			return { child, ready, done };
		});
		try {
			await Promise.all(writers.map((writer) => writer.ready));
			for (const writer of writers) writer.child.send("start");
			await Promise.all(writers.map((writer) => writer.done));
			expect(storedIds()).toHaveLength(50);
			const meta = readTabMeta(workdir);
			for (const instance of ["a", "b"]) {
				for (let index = 0; index < 25; index++) {
					expect(meta.get(`${instance}-${index}`)).toMatchObject({
						title: `${instance}-${index}`,
						unread: index % 2 === 0,
					});
				}
			}
		} finally {
			for (const writer of writers) if (writer.child.exitCode === null) writer.child.kill();
		}
	});
	it("keeps two live managers aligned through empty-tab create, close, replacement and restart", async () => {
		const a = await createClient();
		const original = a.manager.getActive();
		const originalPath = original.runtime!.session.sessionFile!;
		expect(existsSync(originalPath)).toBe(true);
		harness.setResponses([fauxAssistantMessage("Persisted after publication")]);
		await original.runtime!.session.prompt("First turn after publishing an empty session");
		const entries = readFileSync(originalPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string });
		expect(entries.filter((entry) => entry.type === "session")).toHaveLength(1);
		expect(original.runtime!.session.messages.filter((message) => message.role === "user")).toHaveLength(1);
		expect(original.runtime!.session.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
		expect(SessionManager.open(originalPath, sessionDir).getEntries()).toEqual(
			original.runtime!.session.sessionManager.getEntries(),
		);
		const b = await createClient(originalPath);
		const focusedInB = b.manager.getActive().id;
		const research = await a.manager.createTab({ title: "Research" });
		a.manager.rename(research.id, "Research");
		a.manager.setColor(research.id, "red");
		const audit = await b.manager.createTab({ title: "Audit" });
		b.manager.rename(audit.id, "Audit");
		const auditId = audit.runtime.session.sessionManager.getSessionId();
		expect(storedIds()).toEqual([ids(a.manager)[0], ids(a.manager)[1], auditId]);
		await a.shared.reconcileNow();
		await b.shared.reconcileNow();
		expect(ids(a.manager)).toEqual(storedIds());
		expect(ids(b.manager)).toEqual(storedIds());
		expect(b.manager.getActive().id).toBe(audit.id);
		expect(b.manager.list().find((tab) => tab.title === "Research")?.color).toBe("red");
		expect(focusedInB).not.toBe(audit.id);

		await b.manager.closeTab(audit.id);
		await a.shared.reconcileNow();
		expect(ids(a.manager)).not.toContain(auditId);
		expect(a.closedUi).toHaveLength(1);
		const oldResearchId = research.runtime.session.sessionManager.getSessionId();
		await research.runtime.newSession();
		const newResearchId = research.runtime.session.sessionManager.getSessionId();
		expect(newResearchId).not.toBe(oldResearchId);
		expect(storedIds()).toEqual([ids(a.manager)[0], newResearchId]);
		await b.shared.reconcileNow();
		expect(ids(b.manager)).toEqual(storedIds());

		// A focus change alone writes nothing; the layout is published when it changes
		// and once more on shutdown, so publish here the way shutdown does.
		a.manager.activate(original.id);
		a.shared.publish();
		const snapshot = readOpenTabs(workdir);
		expect(snapshot.kind === "ok" && snapshot.snapshot.activeSessionId).toBe(ids(a.manager)[0]);
		const fresh = await createClient(originalPath);
		await fresh.shared.reconcileNow();
		expect(ids(fresh.manager)).toEqual(storedIds());
		expect(a.errors).toEqual([]);
		expect(b.errors).toEqual([]);
		expect(fresh.errors).toEqual([]);
		expect(readFileSync(originalPath, "utf8").split("\n")[0]).toContain(ids(a.manager)[0]);
		a.manager.setColor(original.id, "blue");
		a.manager.setColor(research.id, "red");
		a.manager.groupByColor();
		await b.shared.reconcileNow();
		expect(ids(b.manager)).toEqual(ids(a.manager));
		expect(b.manager.list().map((tab) => tab.color)).toEqual(["red", "blue"]);
	});

	it("merges keep-alive and color across peers without reopening a closed tab", async () => {
		const local = await createClient();
		const initial = local.manager.getActive();
		const peer = await createClient(initial.runtime!.session.sessionFile);
		const worker = await local.manager.createTab({ focus: false });
		const sessionId = worker.runtime.session.sessionManager.getSessionId();
		local.manager.setKeepAlive(worker.id, true);
		await peer.shared.reconcileNow();
		const remote = peer.manager.list()[1]!;
		expect(remote.keepAlive).toBe(true);
		peer.manager.setKeepAlive(remote.id, false);
		local.manager.setColor(worker.id, "red");
		await local.shared.reconcileNow();
		expect(worker.keepAlive).toBeUndefined();
		peer.manager.setKeepAlive(remote.id, true);
		expect(readTabMeta(workdir).get(sessionId)).toMatchObject({ color: "red", keepAlive: true });
		await local.shared.reconcileNow();
		expect(worker.keepAlive).toBe(true);
		await local.manager.closeTab(worker.id);
		await peer.shared.reconcileNow();
		await local.shared.reconcileNow();
		expect(storedIds()).toEqual([initial.runtime!.session.sessionId]);
		expect(readTabMeta(workdir).has(sessionId)).toBe(false);
		expect(peer.manager.size).toBe(1);
		expect(local.manager.size).toBe(1);
		expect([...local.errors, ...peer.errors]).toEqual([]);
	});

	it("restores keep-alive on restart but never transfers it to a replacement session", async () => {
		const local = await createClient();
		const tab = local.manager.getActive();
		local.manager.setKeepAlive(tab.id, true);
		const restarted = await createClient(tab.runtime!.session.sessionFile);
		const restored = restarted.manager.getActive();
		expect(restored.keepAlive).toBe(true);
		await restored.runtime!.switchSession(restored.runtime!.session.sessionFile!);
		expect(restored.keepAlive).toBe(true);
		await restored.runtime!.newSession();
		expect(restored.keepAlive).toBeUndefined();
		expect(readTabMeta(workdir).get(restored.runtime!.session.sessionId)?.keepAlive).toBeUndefined();
		expect([...local.errors, ...restarted.errors]).toEqual([]);
	});

	it("preserves a peer's keep-alive setting when switching to its session before the next poll", async () => {
		const peer = await createClient();
		const local = await createClient(peer.manager.getActive().runtime!.session.sessionFile);
		const target = await peer.manager.createTab({ focus: false });
		const sessionId = target.runtime.session.sessionId;
		peer.manager.setKeepAlive(target.id, true);
		const active = local.manager.getActive();
		await active.runtime!.switchSession(target.runtime.session.sessionFile!);
		expect(active.runtime!.session.sessionId).toBe(sessionId);
		expect(readTabMeta(workdir).get(sessionId)?.keepAlive).toBe(true);
		await local.shared.reconcileNow();
		expect(active.keepAlive).toBe(true);
		local.manager.setKeepAlive(active.id, false);
		await peer.shared.reconcileNow();
		expect(target.keepAlive).toBeUndefined();
		expect([...peer.errors, ...local.errors]).toEqual([]);
	});

	it.each([true, false])("keeps a local edit to keep-alive (%s) while opening a peer tab", async (enabled) => {
		const local = await createClient();
		const active = local.manager.getActive();
		const sessionId = active.runtime!.session.sessionId;
		local.manager.setKeepAlive(active.id, !enabled);
		const peer = await createClient(active.runtime!.session.sessionFile);
		const remote = peer.manager.getActive();
		peer.manager.setColor(remote.id, "blue");
		await peer.manager.createTab({ focus: false });
		const open = local.manager.openSessionTab.bind(local.manager);
		vi.spyOn(local.manager, "openSessionTab").mockImplementationOnce(async (...args) => {
			const opening = open(...args);
			local.manager.setKeepAlive(active.id, enabled);
			return opening;
		});
		await local.shared.reconcileNow();
		await local.shared.flush();
		expect(local.manager.getActive()).toBe(active);
		expect(active.color).toBe("blue");
		expect(active.keepAlive === true).toBe(enabled);
		expect(readTabMeta(workdir).get(sessionId)?.keepAlive === true).toBe(enabled);
		await peer.shared.reconcileNow();
		expect(remote.keepAlive === true).toBe(enabled);
		expect([...peer.errors, ...local.errors]).toEqual([]);
	});

	it("saves multi-step moves without swapping skipped tabs or wrapping at the edge", async () => {
		const { manager } = await createClient();
		const moving = manager.getActive();
		await manager.createTab({ title: "Research" });
		await manager.createTab({ title: "Audit" });
		await manager.createTab({ title: "Review" });
		const [first, second, third, last] = ids(manager);
		manager.activate(moving.id);
		expect(manager.moveActiveTab(2)).toBe(true);
		expect(storedIds()).toEqual([second, third, first, last]);
		expect(manager.moveActiveTab(-99)).toBe(true);
		expect(storedIds()).toEqual([first, second, third, last]);
		expect(manager.moveActiveTab(-2)).toBe(false);
		expect(manager.getActive()).toBe(moving);
	});

	it("publishes adjacent moves without changing the focused tab or its draft", async () => {
		const local = await createClient();
		const first = local.manager.getActive();
		const firstPath = first.runtime!.session.sessionFile!;
		expect(local.manager.moveActiveTab(-1)).toBe(false);
		expect(local.manager.moveActiveTab(1)).toBe(false);
		const middle = await local.manager.createTab({ title: "Research" });
		await local.manager.createTab({ title: "Audit" });
		const [firstId, middleId, lastId] = ids(local.manager);
		const peer = await createClient(firstPath);
		await peer.shared.reconcileNow();
		const peerFocus = peer.manager.getActive();
		local.manager.activate(middle.id);
		local.manager.setDraft(middle.id, "Draft for Research");

		expect(local.manager.moveActiveTab(-1)).toBe(true);
		expect(ids(local.manager)).toEqual([middleId, firstId, lastId]);
		expect(storedIds()).toEqual([middleId, firstId, lastId]);
		expect(local.manager.moveActiveTab(-1)).toBe(false);
		expect(local.manager.moveActiveTab(1)).toBe(true);
		expect(ids(local.manager)).toEqual([firstId, middleId, lastId]);
		expect(local.manager.moveActiveTab(1)).toBe(true);
		expect(local.manager.moveActiveTab(1)).toBe(false);
		const finalOrder = [firstId, lastId, middleId];
		expect(ids(local.manager)).toEqual(finalOrder);
		expect(storedIds()).toEqual(finalOrder);
		expect(local.manager.getActive()).toBe(middle);
		expect(middle.draftInput).toBe("Draft for Research");

		await peer.shared.reconcileNow();
		expect(ids(peer.manager)).toEqual(finalOrder);
		expect(peer.manager.getActive()).toBe(peerFocus);
		const fresh = await createClient(firstPath);
		await fresh.shared.reconcileNow();
		expect(ids(fresh.manager)).toEqual(finalOrder);
		expect([...local.errors, ...peer.errors, ...fresh.errors]).toEqual([]);
	});

	it("moves a tab directly to either end and preserves the order of the other tabs", async () => {
		const local = await createClient();
		const firstPath = local.manager.getActive().runtime!.session.sessionFile!;
		expect(local.manager.moveActiveTab("head")).toBe(false);
		expect(local.manager.moveActiveTab("tail")).toBe(false);
		await local.manager.createTab({ title: "Research" });
		const moving = await local.manager.createTab({ title: "Audit" });
		await local.manager.createTab({ title: "Review" });
		const [firstId, secondId, movingId, lastId] = ids(local.manager);
		const peer = await createClient(firstPath);
		await peer.shared.reconcileNow();
		const peerFocus = peer.manager.getActive();
		local.manager.activate(moving.id);
		local.manager.setDraft(moving.id, "Draft for Audit");

		expect(local.manager.moveActiveTab("head")).toBe(true);
		expect(local.manager.moveActiveTab("head")).toBe(false);
		const headOrder = [movingId, firstId, secondId, lastId];
		expect(ids(local.manager)).toEqual(headOrder);
		expect(storedIds()).toEqual(headOrder);
		await peer.shared.reconcileNow();
		expect(ids(peer.manager)).toEqual(headOrder);

		expect(local.manager.moveActiveTab("tail")).toBe(true);
		expect(local.manager.moveActiveTab("tail")).toBe(false);
		const tailOrder = [firstId, secondId, lastId, movingId];
		expect(ids(local.manager)).toEqual(tailOrder);
		expect(storedIds()).toEqual(tailOrder);
		expect(local.manager.getActive()).toBe(moving);
		expect(moving.draftInput).toBe("Draft for Audit");
		await peer.shared.reconcileNow();
		expect(ids(peer.manager)).toEqual(tailOrder);
		expect(peer.manager.getActive()).toBe(peerFocus);
		const fresh = await createClient(firstPath);
		await fresh.shared.reconcileNow();
		expect(ids(fresh.manager)).toEqual(tailOrder);
		expect([...local.errors, ...peer.errors, ...fresh.errors]).toEqual([]);
	});

	it("keeps a focused tab's cleared badge cleared when the layout is reconciled", async () => {
		const a = await createClient();
		const tab = a.manager.getActive();
		const sessionId = ids(a.manager)[0]!;
		// A finished background turn publishes the badge to the shared state.
		a.manager.setUnread(tab.id, true);
		a.shared.publish();
		expect(readTabMeta(workdir).get(sessionId)?.unread).toBe(true);

		// Focusing clears the badge in memory and in the shared state; the reconcile
		// below must not read the old badge back out of the file.
		a.manager.activate(tab.id);
		expect(tab.unread).toBe(false);
		expect(readTabMeta(workdir).get(sessionId)?.unread).toBe(false);

		await a.shared.reconcileNow();
		expect(tab.unread).toBe(false);
	});

	it("keeps a marked tab's badge when a restart skips the layout restore", async () => {
		const a = await createClient();
		const tab = a.manager.getActive();
		const sessionId = ids(a.manager)[0]!;
		a.manager.markLoaded(tab.id);
		a.manager.markDone(tab.id);
		const sessionPath = tab.runtime!.session.sessionFile!;
		expect(readTabMeta(workdir).get(sessionId)?.unread).toBe(true);

		// The restart opens the same session as its first tab and never runs the layout
		// restore, so the shared layout has to adopt the badge before its first publish.
		const b = await createClient(sessionPath);
		expect(b.manager.getActive().unread).toBe(true);
		expect(readTabMeta(workdir).get(sessionId)?.unread).toBe(true);
	});

	it("records a cloned tab right after its source instead of at the end", async () => {
		const client = await createClient();
		const source = client.manager.getActive();
		const sourceId = ids(client.manager)[0]!;
		harness.setResponses([fauxAssistantMessage("Persisted after publication")]);
		await source.runtime!.session.prompt("First turn after publishing an empty session");
		const beta = await client.manager.createTab({ title: "Beta" });
		const betaId = beta.runtime.session.sessionManager.getSessionId();
		client.manager.activate(source.id);
		expect(storedIds()).toEqual([sourceId, betaId]);

		// A clone lands right after its source in the manager, so the record has to keep that
		// position: the peer poll reads the record and reorders the bar to match it.
		const cloned = await client.manager.cloneTab(source.id);
		const clonedTab = cloned.tab;
		if (!clonedTab) throw new Error("The clone must open");
		const clonedId = clonedTab.runtime.session.sessionManager.getSessionId();
		expect(ids(client.manager)).toEqual([sourceId, clonedId, betaId]);
		expect(storedIds()).toEqual([sourceId, clonedId, betaId]);
		await client.shared.reconcileNow();
		expect(ids(client.manager)).toEqual([sourceId, clonedId, betaId]);
	});

	it("does not erase a peer rename or unread badge when an unchanged local layout publishes", async () => {
		const a = await createClient();
		const sharedId = ids(a.manager)[0]!;
		const b = await createClient(a.manager.getActive().runtime!.session.sessionFile);
		saveTabMeta(workdir, [
			{ sessionId: sharedId, title: "Remote chosen title", workdir, color: "blue", unread: true },
		]);
		b.shared.publish();
		const another = await b.manager.createTab();
		b.manager.setColor(another.id, "green");
		const meta = readTabMeta(workdir).get(sharedId);
		expect(meta).toMatchObject({ title: "Remote chosen title", color: "blue", unread: true });
		b.manager.setColor(b.manager.list()[0]!.id, "magenta");
		expect(readTabMeta(workdir).get(sharedId)).toMatchObject({
			title: "Remote chosen title",
			color: "magenta",
			unread: true,
		});
		await a.shared.reconcileNow();
		expect(ids(a.manager)).toEqual(storedIds());
	});

	it("publishes a layout replacement once and keeps a busy removed tab until idle", async () => {
		const a = await createClient();
		const b = await createClient(a.manager.getActive().runtime!.session.sessionFile);
		const keep = await a.manager.createTab({ title: "Keep" });
		await b.shared.reconcileNow();
		const previous = b.manager.list()[0]!;
		const busy = vi.spyOn(previous.runtime!.session, "isStreaming", "get").mockReturnValue(true);
		await a.shared.transaction(
			async () => {
				await a.manager.closeTab(a.manager.list()[0]!.id);
				a.manager.activate(keep.id);
			},
			{ replace: true },
		);
		await b.shared.reconcileNow();
		expect(b.manager.get(previous.id)).toBeDefined();
		expect(storedIds()).toEqual([keep.runtime.session.sessionManager.getSessionId()]);
		busy.mockRestore();
		await b.shared.reconcileNow();
		expect(ids(b.manager)).toEqual(storedIds());
		expect(b.manager.getActive().runtime!.session.sessionManager.getSessionId()).toBe(storedIds()[0]);
		expect(b.errors).toEqual([]);
	});

	it("keeps a recorded id stable when its session file is gone, instead of growing the layout", async () => {
		const a = await createClient();
		// A recorded id with no session file (a session deleted outside the app, or a
		// file that was never written).
		const ghostId = "019f0000-0000-7000-8000-000000000001";
		mutateOpenTabs(workdir, (ids) => {
			ids.add(ghostId);
		});
		const before = storedIds();

		// The restore rebuilds that tab under its recorded id rather than a fresh id.
		await a.manager.createTab({ title: "ghost", id: ghostId, sessionId: ghostId });
		a.shared.publish();

		expect(storedIds()).toEqual(before);
		expect(resolveSessionPath(sessionDir, ghostId)).toBeDefined();
		clients.splice(clients.indexOf(a), 1);
		a.shared.dispose();
		await a.manager.dispose();

		// The next start restores one tab per recorded id, with no duplicate and no error.
		const b = await createClient(resolveSessionPath(sessionDir, before[0]!));
		await b.shared.reconcileNow();
		expect(ids(b.manager)).toEqual(storedIds());
		expect(new Set(ids(b.manager)).size).toBe(ids(b.manager).length);
		expect(b.errors).toEqual([]);
	});

	it("tells the host to bind a tab it opens for a peer, so its chip leaves the loading state", async () => {
		const a = await createClient();
		const b = await createClient(a.manager.getActive().runtime!.session.sessionFile);
		const peer = await b.manager.createTab({ title: "Peer" });

		await a.shared.reconcileNow();
		expect(a.openedUi).toHaveLength(1);
		expect(a.manager.get(a.openedUi[0]!)).toBeDefined();
		expect(peer.runtime.session.sessionManager.getSessionId()).toBe(
			a.manager.get(a.openedUi[0]!)!.runtime!.session.sessionManager.getSessionId(),
		);
	});

	it("adopts a session file's real id instead of reopening it on every poll", async () => {
		const a = await createClient();
		const realId = "019f0000-0000-7000-8000-00000000000a";
		const fileId = "019f0000-0000-7000-8000-00000000000b";
		// A file whose name id and header id disagree (a repaired empty file).
		const header = SessionManager.create(workdir, sessionDir).getHeader()!;
		writeFileSync(
			join(sessionDir, `2026-09-30T00-00-00-000Z_${fileId}.jsonl`),
			`${JSON.stringify({ ...header, id: realId })}\n`,
		);
		mutateOpenTabs(workdir, (ids) => {
			ids.add(fileId);
		});

		await a.shared.reconcileNow();
		expect(ids(a.manager)).toContain(realId);
		expect(storedIds()).toContain(realId);
		expect(storedIds()).not.toContain(fileId);

		// The adopted id satisfies the shared set, so later polls open nothing.
		const settled = a.manager.size;
		await a.shared.reconcileNow();
		await a.shared.reconcileNow();
		expect(a.manager.size).toBe(settled);
		expect(new Set(ids(a.manager)).size).toBe(ids(a.manager).length);
		expect(a.errors).toEqual([]);
	});

	it("retries a peer tab whose session file is not on disk without inventing another session id", async () => {
		const a = await createClient();
		const unpublished = SessionManager.create(workdir, sessionDir);
		const peerId = unpublished.getSessionId();
		mutateOpenTabs(workdir, (ids) => {
			ids.add(peerId);
		});
		await a.shared.reconcileNow();
		expect(ids(a.manager)).not.toContain(peerId);
		expect(storedIds()).toContain(peerId);
		expect(a.errors.length).toBeGreaterThan(0);
		writeFileSync(unpublished.getSessionFile()!, `${JSON.stringify(unpublished.getHeader())}\n`);
		await a.shared.reconcileNow();
		expect(ids(a.manager)).toEqual(storedIds());
		expect(ids(a.manager).filter((id) => id === peerId)).toHaveLength(1);
	});

	it("coalesces deferred background metadata updates asynchronously and flushes before peer reconciliation", async () => {
		const a = await createClient();
		const tabs = [a.manager.getActive()];
		for (let i = 0; i < 15; i += 1) {
			tabs.push(await a.manager.createTab({ title: `Worker-${i + 1}`, focus: false }));
		}
		// Simulate a burst of background tab completions setting unread badges.
		for (const tab of tabs.slice(1)) {
			a.manager.setUnread(tab.id, true);
			a.shared.schedulePublish();
		}

		// Peer reconciliation must flush pending deferred writes before adopting disk state,
		// so none of the newly set unread badges are clobbered by stale disk contents.
		await a.shared.reconcileNow();

		const meta = readTabMeta(workdir);
		for (const tab of tabs.slice(1)) {
			const sid = tab.runtime!.session.sessionManager.getSessionId();
			expect(tab.unread).toBe(true);
			expect(meta.get(sid)?.unread).toBe(true);
		}
		expect(a.errors).toEqual([]);
	});

	it("defers publish without deadlocking when another in-process async write holds the state lock", async () => {
		const a = await createClient();
		const lockPath = `${stateFilePath(workdir)}.lock`;
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let acquired!: () => void;
		const waitAcquired = new Promise<void>((resolve) => {
			acquired = resolve;
		});

		const otherAsyncWrite = withStateLockAsync(lockPath, async () => {
			acquired();
			await held;
		});
		await waitAcquired;

		// A synchronous layout publish while another async write holds the state lock in this
		// process must defer asynchronously instead of blocking Atomics.wait until timeout.
		const start = Date.now();
		const active = a.manager.getActive();
		a.manager.setColor(active.id, "cyan");
		expect(Date.now() - start).toBeLessThan(1_000);

		release();
		await otherAsyncWrite;
		await a.shared.flush();

		const sid = active.runtime!.session.sessionManager.getSessionId();
		expect(readTabMeta(workdir).get(sid)?.color).toBe("cyan");
		expect(a.errors).toEqual([]);
	});

	it("preserves replace semantics when a replace transaction completes while an async state write is held", async () => {
		const a = await createClient();
		const lockPath = `${stateFilePath(workdir)}.lock`;
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let acquired!: () => void;
		const waitAcquired = new Promise<void>((resolve) => {
			acquired = resolve;
		});

		const active = a.manager.getActive();
		const sid = active.runtime!.session.sessionManager.getSessionId();
		a.manager.setColor(active.id, "blue");

		const otherAsyncWrite = withStateLockAsync(lockPath, async () => {
			acquired();
			await held;
		});
		await waitAcquired;

		// Corrupt/overwrite disk metadata while the lock is held so only a full `replace` write
		// (not a delta check against unchanged metaBaseline) restores `color: "blue"`.
		writeFileSync(stateFilePath(workdir), `${JSON.stringify({ children: [sid], tab_colors: {} })}\n`, "utf-8");

		await a.shared.transaction(async () => {}, { replace: true });
		release();
		await otherAsyncWrite;
		await a.shared.flush();

		expect(readTabMeta(workdir).get(sid)?.color).toBe("blue");
		expect(a.errors).toEqual([]);
	});

	it("keeps the peer's focus when a background flush precedes a deferred tab's canonical rename", async () => {
		const local = await createClient();
		const worker = await local.manager.createTab({ focus: false });
		const recordedId = "restored-alias";
		const session = SessionManager.create(workdir, sessionDir);
		const actualId = session.getSessionId();
		const sessionPath = join(sessionDir, `2026-04-01T00-00-00-000Z_${recordedId}.jsonl`);
		writeFileSync(sessionPath, `${JSON.stringify(session.getHeader())}\n`);
		const deferred = local.manager.registerDeferredTab({
			id: recordedId,
			sessionId: recordedId,
			workdir,
			sessionPath,
			keepAlive: true,
		});
		mutateOpenTabs(workdir, () => {}, recordedId);

		const { recordedSessionId, actualSessionId } = await local.manager.materializeTab(deferred.id);
		expect(actualSessionId).toBe(actualId);
		local.manager.setUnread(worker.id, true);
		local.shared.schedulePublish();
		await local.shared.flush();
		expect(readOpenTabs(workdir)).toMatchObject({ snapshot: { activeSessionId: recordedId } });
		replaceOpenTabSessionIds(workdir, [{ from: recordedSessionId, to: actualSessionId }]);
		local.shared.publish();

		expect(readOpenTabs(workdir)).toMatchObject({
			snapshot: { sessionIds: ids(local.manager), activeSessionId: actualId },
		});
		expect(deferred.keepAlive).toBe(true);
		expect(readTabMeta(workdir).get(actualId)?.keepAlive).toBe(true);
		expect(readTabMeta(workdir).get(worker.runtime.session.sessionManager.getSessionId())?.unread).toBe(true);
		expect(local.errors).toEqual([]);
	});

	it("persists a read before debounce even when the previous local badge was clear", async () => {
		const local = await createClient();
		const worker = await local.manager.createTab({ focus: false });
		const sessionId = worker.runtime.session.sessionManager.getSessionId();
		const peer = await createClient(worker.runtime.session.sessionFile);
		const peerTab = peer.manager.getActive();
		peer.manager.markLoaded(peerTab.id);
		peer.manager.markDone(peerTab.id);
		peer.manager.setColor(peerTab.id, "blue");
		expect(readTabMeta(workdir).get(sessionId)?.unread).toBe(true);
		expect(worker.unread).toBe(false);

		harness.setResponses([fauxAssistantMessage("ready")]);
		await worker.runtime.session.prompt("finish in the background");
		expect(worker.unread).toBe(true);
		local.manager.activate(worker.id);
		await local.shared.reconcileNow();
		expect(worker.unread).toBe(false);
		expect(readTabMeta(workdir).get(sessionId)).toMatchObject({ unread: false, color: "blue" });

		await peer.shared.reconcileNow();
		expect(peerTab.unread).toBe(false);
		peer.manager.markDone(peerTab.id);
		local.manager.rename(worker.id, "Read once");
		expect(readTabMeta(workdir).get(sessionId)).toMatchObject({ unread: true, title: "Read once" });
		expect([...local.errors, ...peer.errors]).toEqual([]);
	});

	it("does not resurrect an unread badge when the user activates a tab while its deferred write is in flight", async () => {
		const a = await createClient();
		const tab2 = await a.manager.createTab({ title: "Worker-1", focus: false });
		const sid2 = tab2.runtime!.session.sessionManager.getSessionId();

		// Hold the state lock so the deferred write triggered by tab2 settling stays in flight.
		const lockPath = `${stateFilePath(workdir)}.lock`;
		let releaseLock!: () => void;
		const lockGate = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		let lockAcquired!: () => void;
		const waitLockAcquired = new Promise<void>((resolve) => {
			lockAcquired = resolve;
		});
		const holder = withStateLockAsync(lockPath, async () => {
			lockAcquired();
			await lockGate;
		});
		await waitLockAcquired;

		// Run a real background turn on tab2 so `agent_settled` sets unread and calls `schedulePublish()`.
		harness.setResponses([fauxAssistantMessage("done")]);
		await tab2.runtime!.session.prompt("finish task");
		expect(tab2.unread).toBe(true);

		// Kick off the deferred async write so it is actively in flight waiting on the lock.
		const inFlightFlush = a.shared.flush();
		await new Promise((resolve) => setTimeout(resolve, 20));

		// While the async write for `unread: true` is still in flight, the user switches to tab2,
		// clearing its unread badge back to the pre-write baseline (`false`).
		a.manager.activate(tab2.id);
		expect(tab2.unread).toBe(false);

		// Finish the in-flight write, drain any follow-up flush, and run peer reconciliation.
		releaseLock();
		await holder;
		await inFlightFlush;
		await a.shared.flush();
		await a.shared.reconcileNow();

		expect(tab2.unread).toBe(false);
		expect(readTabMeta(workdir).get(sid2)?.unread).toBe(false);
		expect(a.errors).toEqual([]);
	});

	it("does not let a sync publish overtake a just-started saveTabMetaAsync and get overwritten by stale data", async () => {
		const a = await createClient();
		const active = a.manager.getActive();
		const sid = active.runtime!.session.sessionManager.getSessionId();

		// Initiate an async write for an older color; synchronously in the same tick, change to a newer color.
		const staleAsyncWrite = saveTabMetaAsync(workdir, [{ sessionId: sid, color: "red" }]);
		a.manager.setColor(active.id, "blue");

		await staleAsyncWrite;
		await a.shared.flush();

		expect(readTabMeta(workdir).get(sid)?.color).toBe("blue");
		expect(a.errors).toEqual([]);
	});

	it("handles real multi-tab background turns, user reads, renames, and concurrent child-process lock contention end to end", async () => {
		const a = await createClient();
		const workers = [];
		for (let i = 0; i < 8; i += 1) {
			workers.push(await a.manager.createTab({ title: `Worker-${i + 1}`, focus: false }));
		}

		// Spawn a real second OS process writing 25 peer tabs under the shared file locks
		// while this instance runs background turns and user interactions concurrently.
		const writerScript = fileURLToPath(new URL("./fixtures/shared-state-writer.ts", import.meta.url));
		const child = fork(writerScript, [workdir, "peer"], {
			execArgv: ["--experimental-strip-types"],
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		});
		let childOutput = "";
		child.stdout?.on("data", (chunk) => {
			childOutput += String(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			childOutput += String(chunk);
		});
		await new Promise<void>((resolve, reject) => {
			child.once("message", () => resolve());
			child.once("exit", (code) => reject(new Error(`child exited before ready (${code}): ${childOutput}`)));
		});
		const childExit = new Promise<void>((resolve, reject) => {
			child.once("exit", (code) => {
				if (code === 0) resolve();
				else reject(new Error(`child failed (${code}): ${childOutput}`));
			});
		});

		// Queue faux responses for all 8 background tabs and start the child writer simultaneously.
		harness.setResponses(workers.map((_, i) => fauxAssistantMessage(`reply-${i + 1}`)));
		child.send("go");

		await Promise.all(workers.map((tab, i) => tab.runtime!.session.prompt(`task-${i + 1}`)));

		// User reads the first 4 completed tabs (clearing unread mid-flight), recolors two,
		// and triggers a deferred session rename on one background tab.
		for (const tab of workers.slice(0, 4)) {
			a.manager.activate(tab.id);
		}
		a.manager.setColor(workers[0]!.id, "cyan");
		a.manager.setColor(workers[5]!.id, "magenta");
		workers[6]!.runtime!.session.setSessionName("Renamed-Worker-7");

		await childExit;

		// Simulate graceful exit: publish final layout + focus, then flush before dispose.
		a.shared.publish();
		a.shared.publishFocus();
		await a.shared.flush();
		await a.shared.reconcileNow();

		const meta = readTabMeta(workdir);
		const stored = readOpenTabs(workdir);
		expect(stored.kind).toBe("ok");
		if (stored.kind === "ok") {
			expect(stored.snapshot.activeSessionId).toBe(workers[3]!.runtime!.session.sessionManager.getSessionId());
		}

		// Read tabs must stay unread=false; untouched finished tabs must stay unread=true.
		for (const tab of workers.slice(0, 4)) {
			const sid = tab.runtime!.session.sessionManager.getSessionId();
			expect(tab.unread).toBe(false);
			expect(meta.get(sid)?.unread).toBe(false);
		}
		for (const tab of workers.slice(4)) {
			const sid = tab.runtime!.session.sessionManager.getSessionId();
			expect(tab.unread).toBe(true);
			expect(meta.get(sid)?.unread).toBe(true);
		}
		expect(meta.get(workers[0]!.runtime!.session.sessionManager.getSessionId())?.color).toBe("cyan");
		expect(meta.get(workers[5]!.runtime!.session.sessionManager.getSessionId())?.color).toBe("magenta");
		expect(meta.get(workers[6]!.runtime!.session.sessionManager.getSessionId())?.title).toBe("Renamed-Worker-7");

		// Peer entries written by the child process must survive without corruption.
		for (let i = 0; i < 25; i += 1) {
			const peerMeta = meta.get(`peer-${i}`);
			expect(peerMeta?.title).toBe(`peer-${i}`);
			expect(peerMeta?.unread).toBe(i % 2 === 0);
		}
	});

	it("retains pendingMetaReplace across a failed async replace so the next publish still restores full metadata", async () => {
		const a = await createClient();
		const tab1 = a.manager.getActive();
		const tab2 = await a.manager.createTab({ title: "Worker-R", focus: false });
		const sid1 = tab1.runtime!.session.sessionManager.getSessionId();
		const sid2 = tab2.runtime!.session.sessionManager.getSessionId();
		a.manager.setColor(tab1.id, "blue");

		const lockPath = `${stateFilePath(workdir)}.lock`;
		let releaseLock!: () => void;
		const lockGate = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		let lockAcquired!: () => void;
		const waitLockAcquired = new Promise<void>((resolve) => {
			lockAcquired = resolve;
		});
		const holder = withStateLockAsync(lockPath, async () => {
			lockAcquired();
			await lockGate;
		});
		await waitLockAcquired;

		// Run a replace transaction while the state lock is held so metadata replacement defers.
		await a.shared.transaction(async () => {}, { replace: true });
		// Wipe disk metadata and temporarily corrupt open_tabs.json so the deferred replace fails.
		const validOpenTabs = readFileSync(openTabsFilePath(workdir), "utf-8");
		writeFileSync(stateFilePath(workdir), `${JSON.stringify({ children: [sid1, sid2], tab_colors: {} })}\n`, "utf-8");
		writeFileSync(openTabsFilePath(workdir), "{corrupt", "utf-8");

		releaseLock();
		await holder;
		await a.shared.flush();
		expect(a.errors.length).toBeGreaterThan(0);
		a.errors.length = 0;

		// Repair open_tabs.json and trigger an ordinary non-replace publish on tab2.
		writeFileSync(openTabsFilePath(workdir), validOpenTabs, "utf-8");
		a.manager.setColor(tab2.id, "green");
		await a.shared.flush();

		expect(readTabMeta(workdir).get(sid2)?.color).toBe("green");
		expect(readTabMeta(workdir).get(sid1)?.color).toBe("blue");
		expect(a.errors).toEqual([]);
	});

	it("waits for an in-process async state lock before canonical session-id rename during peer openTab", async () => {
		const a = await createClient();
		const peer = SessionManager.create(workdir, sessionDir);
		const actualId = peer.getSessionId();
		const legacyId = "legacy-file-id-rename";
		const legacyPath = join(sessionDir, `2026-04-01T00-00-00-000Z_${legacyId}.jsonl`);
		writeFileSync(legacyPath, `${JSON.stringify(peer.getHeader())}\n`, "utf-8");
		mutateOpenTabs(workdir, (ids) => {
			ids.add(legacyId);
		});

		const lockPath = `${stateFilePath(workdir)}.lock`;
		const asyncHolder = withStateLockAsync(lockPath, async () => {
			await new Promise((resolve) => setTimeout(resolve, 60));
		});

		// Peer reconciliation opens the legacy-named file and renames its canonical id in open_tabs.json
		// while another in-process async operation holds the state lock.
		await a.shared.reconcileNow();
		await asyncHolder;

		expect(a.errors).toEqual([]);
		expect(storedIds()).toContain(actualId);
		expect(storedIds()).not.toContain(legacyId);
	});
});
