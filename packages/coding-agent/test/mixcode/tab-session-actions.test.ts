import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tabSessionFile } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import { listTrash } from "../../src/core/mixcode/session-trash.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { handleNewTab } from "../../src/modes/interactive/mixcode/multi-tab/tab-lifecycle.ts";
import {
	handleDeleteSession,
	parseDeleteSessionArgs,
	type SessionActionHost,
} from "../../src/modes/interactive/mixcode/multi-tab/tab-session-actions.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { createTabClient } from "./helpers/tab-runtime.ts";

let root: string;
let workdir: string;
let sessionDir: string;
let harness: Harness;
const clients: Awaited<ReturnType<typeof createTabClient>>[] = [];

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "pi-tab-session-actions-"));
	workdir = join(root, "project");
	sessionDir = join(root, "sessions");
	mkdirSync(workdir);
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

async function createActionHarness(options?: { confirm?: boolean; vetoNewSession?: boolean }) {
	const client = await createTabClient({ harness, workdir, sessionDir, agentDir: join(root, "agent") });
	clients.push(client);
	const confirms: Array<{ title: string; message: string }> = [];
	const warnings: string[] = [];
	let confirmAnswer = options?.confirm ?? true;
	let vetoNewSession = options?.vetoNewSession ?? false;

	const host: SessionActionHost = {
		...client.host,
		runtimeHost: {
			newSession: async () => {
				if (vetoNewSession) return { cancelled: true };
				return client.manager.getActive().runtime!.newSession();
			},
		},
		showExtensionConfirm: async (title, message) => {
			confirms.push({ title, message });
			return confirmAnswer;
		},
		showDeleteAllSessionsConfirm: async () => true,
		showCloseAllSessionsConfirm: async () => true,
		promptSaveLayoutBeforeClose: async () => "skip",
		saveTabsLayout: async () => true,
		showWarning: (message) => {
			warnings.push(message);
		},
	};

	return {
		client,
		host,
		confirms,
		warnings,
		setConfirmAnswer: (value: boolean) => {
			confirmAnswer = value;
		},
		setVetoNewSession: (value: boolean) => {
			vetoNewSession = value;
		},
	};
}

function persistTabSession(sessionManager: SessionManager, text: string): string {
	sessionManager.appendMessage({ role: "user", content: text, timestamp: 1 });
	sessionManager.appendMessage(fauxAssistantMessage(`reply:${text}`));
	const file = sessionManager.getSessionFile();
	if (!file) throw new Error("Expected session file to be created");
	return file;
}

describe("parseDeleteSessionArgs", () => {
	it("parses empty, legacy yes/y, flags, and targets with spaces", () => {
		expect(parseDeleteSessionArgs("")).toEqual({ kind: "delete", confirm: true });
		expect(parseDeleteSessionArgs("yes")).toEqual({ kind: "delete", confirm: false });
		expect(parseDeleteSessionArgs("Y")).toEqual({ kind: "delete", confirm: false });
		expect(parseDeleteSessionArgs("--yes")).toEqual({ kind: "delete", confirm: false });
		expect(parseDeleteSessionArgs("-y")).toEqual({ kind: "delete", confirm: false });
		expect(parseDeleteSessionArgs("Fix tab")).toEqual({ kind: "delete", confirm: true, target: "Fix tab" });
		expect(parseDeleteSessionArgs("--yes Fix tab")).toEqual({
			kind: "delete",
			confirm: false,
			target: "Fix tab",
		});
		expect(parseDeleteSessionArgs("-y 2")).toEqual({ kind: "delete", confirm: false, target: "2" });
		expect(parseDeleteSessionArgs("--unknown Fix tab")).toEqual({
			kind: "error",
			message: "Usage: /delete-session [--yes|-y] [index|title]",
		});
	});
});

describe("/delete-session target and lifecycle behavior", () => {
	it("deletes a background tab by exact title (including spaces) without moving focus", async () => {
		const { client, host, confirms } = await createActionHarness();
		const activeTab = client.manager.getActive();
		const activeFile = persistTabSession(activeTab.runtime!.session.sessionManager, "active");

		const bgTab = await handleNewTab(client.host, "Fix tab", false);
		expect(bgTab).toBeDefined();
		const bgFile = persistTabSession(bgTab!.runtime!.session.sessionManager, "background");
		expect(existsSync(bgFile)).toBe(true);

		await handleDeleteSession(host, "Fix tab");

		expect(confirms).toHaveLength(1);
		expect(confirms[0]!.message).toContain('Delete session "Fix tab"?');
		expect(confirms[0]!.message).toContain(bgFile);
		expect(existsSync(bgFile)).toBe(false);
		expect(existsSync(activeFile)).toBe(true);
		expect(client.manager.list().map((tab) => tab.title)).toEqual(["Agent-01"]);
		expect(client.manager.getActive().id).toBe(activeTab.id);
		expect(client.displayedTabId).toBe(activeTab.id);
		expect(client.closedUi).toContain(bgTab!.id);
		expect((await listTrash()).map((entry) => entry.originalPath)).toContain(bgFile);
	});

	it("deletes a background tab by 1-based index and skips confirmation with --yes/-y", async () => {
		const { client, host, confirms } = await createActionHarness();
		const activeTab = client.manager.getActive();
		persistTabSession(activeTab.runtime!.session.sessionManager, "active");

		const tabTwo = await handleNewTab(client.host, "Alpha task", false);
		const tabThree = await handleNewTab(client.host, "Beta task", false);
		const fileTwo = persistTabSession(tabTwo!.runtime!.session.sessionManager, "alpha");
		const fileThree = persistTabSession(tabThree!.runtime!.session.sessionManager, "beta");

		await handleDeleteSession(host, "--yes 2");
		expect(confirms).toHaveLength(0);
		expect(existsSync(fileTwo)).toBe(false);
		expect(client.manager.list().map((tab) => tab.title)).toEqual(["Agent-01", "Beta task"]);
		expect(client.manager.getActive().id).toBe(activeTab.id);

		await handleDeleteSession(host, "-y Beta task");
		expect(confirms).toHaveLength(0);
		expect(existsSync(fileThree)).toBe(false);
		expect(client.manager.list().map((tab) => tab.title)).toEqual(["Agent-01"]);
		expect(client.manager.getActive().id).toBe(activeTab.id);
	});

	it("recovers a displaced session file across directories even after a missing-cwd failure", async () => {
		const { client, host, confirms } = await createActionHarness();
		const original = SessionManager.create(workdir);
		const file = persistTabSession(original, "saved");
		const id = original.getSessionId();
		const tab = client.manager.registerDeferredTab({
			id,
			sessionId: id,
			workdir: join(root, "gone"),
			title: "marx",
		});
		await expect(client.manager.materializeTab(id)).rejects.toThrow("working directory does not exist");
		expect(tabSessionFile(tab)).toBe(file);

		await handleDeleteSession(host, "marx");
		expect(confirms[0]?.message).toContain(file);
		expect(client.manager.get(id)).toBeUndefined();
		expect((await listTrash()).map((entry) => entry.originalPath)).toContain(file);
	});

	it("allows retrying materializeTab after updating a missing deferred workdir", async () => {
		const { client } = await createActionHarness();
		const original = SessionManager.create(workdir);
		const file = persistTabSession(original, "recovered");
		const id = original.getSessionId();
		const tab = client.manager.registerDeferredTab({
			id,
			sessionId: id,
			workdir: join(root, "gone"),
			title: "RetryTab",
		});
		await expect(client.manager.materializeTab(id)).rejects.toThrow("working directory does not exist");

		tab.deferred = { ...tab.deferred!, workdir };
		const result = await client.manager.materializeTab(id);
		expect(result.tab.runtime.session.sessionManager.getSessionFile()).toBe(file);
		expect(result.tab.runtime.cwd).toBe(workdir);
	});

	it("can cancel or remove an orphan deferred tab without deleting a file", async () => {
		const { client, host, confirms, setConfirmAnswer } = await createActionHarness({ confirm: false });
		const tab = client.manager.registerDeferredTab({
			id: "lost",
			sessionId: "lost",
			workdir: join(root, "gone"),
			title: "Lost",
		});
		await handleDeleteSession(host, "Lost");
		expect(confirms[0]?.message).toContain("Remove only the tab");
		expect(client.manager.get(tab.id)).toBe(tab);

		setConfirmAnswer(true);
		await handleDeleteSession(host, "Lost");
		expect(client.manager.get(tab.id)).toBeUndefined();
		expect(client.closedUi).toContain(tab.id);
		expect(await listTrash()).toHaveLength(0);
	});

	it("deletes a deferred background tab without materializing its runtime", async () => {
		const { client, host } = await createActionHarness();
		const activeTab = client.manager.getActive();
		persistTabSession(activeTab.runtime!.session.sessionManager, "active");

		const deferredSession = SessionManager.create(workdir, sessionDir);
		const deferredFile = persistTabSession(deferredSession, "deferred");
		const deferredTab = client.manager.registerDeferredTab({
			id: deferredSession.getSessionId(),
			sessionId: deferredSession.getSessionId(),
			workdir,
			sessionPath: deferredFile,
			title: "Dormant Tab",
		});
		expect(deferredTab.runtime).toBeUndefined();
		expect(tabSessionFile(deferredTab)).toBe(deferredFile);

		await handleDeleteSession(host, "--yes Dormant Tab");

		expect(existsSync(deferredFile)).toBe(false);
		expect(client.manager.list().map((tab) => tab.title)).toEqual(["Agent-01"]);
		expect(client.manager.getActive().id).toBe(activeTab.id);
		expect(client.closedUi).toContain(deferredTab.id);
	});

	it("keeps legacy bare, yes, and y behavior on the active tab including single-tab replacement", async () => {
		const { client, host, confirms, setVetoNewSession } = await createActionHarness();
		const firstTab = client.manager.getActive();
		const firstFile = persistTabSession(firstTab.runtime!.session.sessionManager, "first");

		// When an extension vetoes newSession on the last tab, the file stays untouched.
		setVetoNewSession(true);
		await handleDeleteSession(host, "yes");
		expect(confirms).toHaveLength(0);
		expect(existsSync(firstFile)).toBe(true);

		// Once allowed, bare `y` replaces the single tab's session and trashes the old file.
		setVetoNewSession(false);
		await handleDeleteSession(host, "y");
		expect(existsSync(firstFile)).toBe(false);
		expect(client.manager.list()).toHaveLength(1);
		expect(client.manager.getActive().id).toBe(firstTab.id);
	});

	it("cancels deletion when confirmation is declined", async () => {
		const { client, host, confirms } = await createActionHarness({ confirm: false });
		persistTabSession(client.manager.getActive().runtime!.session.sessionManager, "active");
		const bgTab = await handleNewTab(client.host, "Keep me", false);
		const bgFile = persistTabSession(bgTab!.runtime!.session.sessionManager, "keep");

		await handleDeleteSession(host, "Keep me");

		expect(confirms).toHaveLength(1);
		expect(existsSync(bgFile)).toBe(true);
		expect(client.manager.list().map((tab) => tab.title)).toEqual(["Agent-01", "Keep me"]);
	});

	it("reports unknown targets, invalid indexes, unsaved sessions, and busy tabs before confirming", async () => {
		const { client, host, confirms } = await createActionHarness();
		persistTabSession(client.manager.getActive().runtime!.session.sessionManager, "active");
		const unsavedTab = client.manager.registerDeferredTab({
			id: "unsaved-tab",
			sessionId: "unsaved-session",
			workdir,
			title: "Unsaved",
		});
		expect(tabSessionFile(unsavedTab)).toBeUndefined();

		await handleDeleteSession(host, "No such tab");
		await handleDeleteSession(host, "9");
		await handleDeleteSession(host, "Unsaved");
		await handleDeleteSession(host, "--bogus");

		// Mark a background tab as running a bash command; it must be rejected before confirmation.
		const busyTab = await handleNewTab(client.host, "Busy tab", false);
		const busyFile = persistTabSession(busyTab!.runtime!.session.sessionManager, "busy");
		Object.defineProperty(busyTab!.runtime!.session, "isBashRunning", { value: true, configurable: true });
		await handleDeleteSession(host, "Busy tab");

		expect(confirms).toHaveLength(0);
		expect(existsSync(busyFile)).toBe(true);
		expect(client.errors).toEqual([
			"Unknown tab: No such tab",
			"No tab at index 9",
			'Session "Unsaved" has not been saved yet; nothing to delete.',
			"Usage: /delete-session [--yes|-y] [index|title]",
			"Cannot delete a session while a bash command is still running",
		]);
	});
});
