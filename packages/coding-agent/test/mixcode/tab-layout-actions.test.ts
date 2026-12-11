import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { createHomeSelection } from "../../src/core/mixcode/home/home-state.ts";
import { readOpenTabs, readTabMeta } from "../../src/core/mixcode/multi-tab/mixcode-state.ts";
import {
	defaultTabLayoutsDir,
	readTabLayoutFile,
	writeTabLayoutFile,
} from "../../src/core/mixcode/multi-tab/tab-layout-file.ts";
import { isTabLoaded, tabSessionFile, tabSessionId } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import { moveToTrash } from "../../src/core/mixcode/session-trash.ts";
import {
	handleLoadTabs,
	handleSaveTabs,
	type TabLayoutActionHost,
} from "../../src/modes/interactive/mixcode/multi-tab/tab-layout-actions.ts";
import {
	handleCloseAllSessions,
	type SessionActionHost,
} from "../../src/modes/interactive/mixcode/multi-tab/tab-session-actions.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { createTabClient } from "./helpers/tab-runtime.ts";

let root: string;
let workdir: string;
let otherWorkdir: string;
let sessionDir: string;
let agentDir: string;
let harness: Harness;
const clients: Awaited<ReturnType<typeof createTabClient>>[] = [];

beforeEach(async () => {
	initTheme("dark");
	setKeybindings(KeybindingsManager.create());
	root = mkdtempSync(join(tmpdir(), "pi-tab-layout-actions-"));
	workdir = join(root, "project");
	otherWorkdir = join(root, "other-repo");
	sessionDir = join(root, "sessions");
	agentDir = join(root, "agent");
	mkdirSync(workdir, { recursive: true });
	mkdirSync(otherWorkdir, { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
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

async function makeClient() {
	const client = await createTabClient({ harness, workdir, sessionDir, agentDir });
	clients.push(client);
	return client;
}

function makeLayoutHost(
	client: Awaited<ReturnType<typeof createTabClient>>,
	overrides: Partial<TabLayoutActionHost> = {},
): TabLayoutActionHost {
	const terminal = new VirtualTerminal(100, 30);
	const ui = new TuiMainScreen(terminal);
	const homeSelection = createHomeSelection();
	return {
		tabManager: client.manager,
		sharedTabLayout: client.shared,
		tabsWorkdir: workdir,
		sessionDir,
		homeSelection,
		ui,
		quitConfirmWidth: 72,
		saveComposerDraft: () => client.host.saveComposerDraft(),
		leaveHome: () => {
			homeSelection.active = false;
			homeSelection.surface = "none";
		},
		enqueueTabSwitch: (run) => client.enqueue(run),
		switchActiveTab: async (tab) => {
			if (!tab.runtime) {
				await client.manager.materializeTab(tab.id);
			}
			await client.switchActiveTab(tab);
		},
		bindTabExtensions: async (tab) => {
			client.manager.markLoaded(tab.id);
		},
		disposeTabUi: (id) => client.disposeTabUi(id),
		projectTrustContext: (cwd) => ({
			cwd,
			mode: "tui",
			hasUI: false,
			ui: {
				select: async () => undefined,
				confirm: async () => false,
				input: async () => undefined,
				notify: () => {},
			},
		}),
		homeRoster: () =>
			client.manager.list().map((tab) => ({
				id: tab.id,
				status: tab.status,
				unread: tab.unread,
			})),
		setExtensionDialogBlock: (_status, promise) => promise,
		showError: (msg) => client.host.showError(msg),
		showWarning: (msg) => client.host.showWarning(msg),
		showStatus: (msg) => client.host.showStatus(msg),
		...overrides,
	};
}

describe("/save-tabs and /load-tabs end-to-end workflows", () => {
	it("prompts for filename when /save-tabs is called without args and saves to .pi/<name>.tabs.json", async () => {
		const client = await makeClient();
		const tab1 = client.manager.getActive();
		client.manager.rename(tab1.id, "Backend");
		client.manager.setColor(tab1.id, "blue");

		const tab2 = await client.manager.createTab({ title: "Frontend", workdir: otherWorkdir });
		client.manager.setColor(tab2.id, "green");

		const terminal = new VirtualTerminal(90, 28);
		const ui = new TuiMainScreen(terminal);
		ui.start();
		const host = makeLayoutHost(client, { ui });

		const savePromise = handleSaveTabs(host, "");
		await terminal.waitForRender();
		for (const ch of "workspace-a") terminal.sendInput(ch);
		terminal.sendInput("\r");

		const saved = await savePromise;
		ui.stop();

		expect(saved).toBe(true);
		const expectedPath = join(defaultTabLayoutsDir(workdir), "workspace-a.tabs.json");
		expect(existsSync(expectedPath)).toBe(true);

		const read = readTabLayoutFile(expectedPath);
		expect(read.kind).toBe("ok");
		if (read.kind !== "ok") return;
		expect(read.layout.activeSessionId).toBe(tabSessionId(tab2));
		expect(read.layout.tabs).toHaveLength(2);
		expect(read.layout.tabs[0]).toMatchObject({
			sessionId: tabSessionId(tab1),
			workdir,
			title: "Backend",
			color: "blue",
		});
		expect(read.layout.tabs[1]).toMatchObject({
			sessionId: tabSessionId(tab2),
			workdir: otherWorkdir,
			title: "Frontend",
			color: "green",
		});
		// Empty sessions must have their session files flushed so they can be restored later.
		expect(existsSync(tabSessionFile(tab1)!)).toBe(true);
		expect(existsSync(tabSessionFile(tab2)!)).toBe(true);
	});

	it("restores layout: reuses open tab, eagerly loads active tab, defers others, skips trashed, closes extras without deleting files, and replaces shared layout", async () => {
		const client = await makeClient();
		const tabA = client.manager.getActive();
		client.manager.rename(tabA.id, "Alpha");
		client.manager.setColor(tabA.id, "cyan");

		const tabB = await client.manager.createTab({ title: "Beta", workdir: otherWorkdir });
		client.manager.setColor(tabB.id, "yellow");

		const tabC = await client.manager.createTab({ title: "Gamma", workdir });
		client.manager.lockTitle(tabC.id, "Gamma");
		client.manager.setColor(tabC.id, "magenta");

		const tabTrashed = await client.manager.createTab({ title: "Deleted", workdir });

		const sidA = tabSessionId(tabA);
		const sidB = tabSessionId(tabB);
		const sidC = tabSessionId(tabC);
		const sidTrashed = tabSessionId(tabTrashed);
		const trashedFile = tabSessionFile(tabTrashed)!;

		// Save layout with active = Beta.
		client.manager.activate(tabB.id);
		const host = makeLayoutHost(client);
		expect(await handleSaveTabs(host, "full")).toBe(true);
		expect(existsSync(join(defaultTabLayoutsDir(workdir), "full.tabs.json"))).toBe(true);

		// Move Deleted session to trash after saving, and close Beta/Gamma/Deleted while opening an extra tab.
		await client.manager.closeTab(tabB.id);
		await client.manager.closeTab(tabC.id);
		await client.manager.closeTab(tabTrashed.id);
		moveToTrash(trashedFile, { sessionId: sidTrashed, title: "Deleted" });

		const tabExtra = await client.manager.createTab({ title: "Extra", workdir });
		const extraSessionFile = tabSessionFile(tabExtra)!;
		expect(existsSync(extraSessionFile)).toBe(true);

		// Mutate Alpha locally to verify restore re-applies saved title/color while reusing its runtime.
		client.manager.rename(tabA.id, "Alpha-Renamed");
		client.manager.setColor(tabA.id, "red");
		const reusedRuntime = tabA.runtime;

		// Restore via /load-tabs full.
		await handleLoadTabs(host, "full");

		const restored = client.manager.list();
		expect(restored.map((t) => tabSessionId(t))).toEqual([sidA, sidB, sidC]);
		expect(restored.map((t) => t.title)).toEqual(["Alpha", "Beta", "Gamma"]);
		expect(restored.map((t) => t.color)).toEqual(["cyan", "yellow", "magenta"]);
		expect(restored[2]?.titleLocked).toBe(true);

		// Alpha kept its live runtime; Beta is active and loaded; Gamma is registered deferred; Extra's file stays on disk.
		expect(restored[0]?.runtime).toBe(reusedRuntime);
		expect(tabSessionId(client.manager.getActive())).toBe(sidB);
		expect(isTabLoaded(restored[1]!)).toBe(true);
		expect(isTabLoaded(restored[2]!)).toBe(false);
		expect(existsSync(extraSessionFile)).toBe(true);

		// Shared layout was replaced cleanly.
		const openTabs = readOpenTabs(workdir);
		expect(openTabs.kind).toBe("ok");
		if (openTabs.kind === "ok") {
			expect(openTabs.snapshot.sessionIds).toEqual([sidA, sidB, sidC]);
			expect(openTabs.snapshot.activeSessionId).toBe(sidB);
		}
		const meta = readTabMeta(workdir);
		expect(meta.get(sidA)?.color).toBe("cyan");
		expect(meta.get(sidC)?.titleLocked).toBe(true);
		expect(client.status.at(-1)).toContain("skipped 1 deleted session");
	});

	it("refuses /load-tabs without mutating tabs when an extra tab to be closed is busy", async () => {
		const client = await makeClient();
		const tabA = client.manager.getActive();
		const sidA = tabSessionId(tabA);
		const layoutFile = join(defaultTabLayoutsDir(workdir), "only-a.tabs.json");
		writeTabLayoutFile(layoutFile, {
			version: 1,
			savedAt: "2026-12-11T10:00:00.000Z",
			workdir,
			activeSessionId: sidA,
			tabs: [{ sessionId: sidA, workdir, title: "A" }],
		});

		const tabBusy = await client.manager.createTab({ title: "Busy", workdir });
		vi.spyOn(tabBusy.runtime!.session, "isStreaming", "get").mockReturnValue(true);

		const host = makeLayoutHost(client);
		await handleLoadTabs(host, "only-a");

		expect(client.manager.list()).toHaveLength(2);
		expect(client.errors.some((err) => String(err).includes("Cannot load tab layout"))).toBe(true);
		expect(client.errors.some((err) => String(err).includes("Busy (the agent is streaming)"))).toBe(true);
	});

	it("opens picker when /load-tabs has no arguments and loads the chosen file", async () => {
		const client = await makeClient();
		const tab1 = client.manager.getActive();
		client.manager.rename(tab1.id, "One");
		const tab2 = await client.manager.createTab({ title: "Two", workdir });

		const host = makeLayoutHost(client);
		expect(await handleSaveTabs(host, "pick-me")).toBe(true);
		await client.manager.closeTab(tab2.id);
		expect(client.manager.list()).toHaveLength(1);

		const terminal = new VirtualTerminal(100, 30);
		const ui = new TuiMainScreen(terminal);
		ui.start();
		const pickerHost = makeLayoutHost(client, { ui });

		const loadPromise = handleLoadTabs(pickerHost, "");
		await terminal.waitForRender();
		// pick-me.json is the first layout in .pi/; pressing Enter loads it.
		terminal.sendInput("\r");
		await loadPromise;
		ui.stop();

		expect(client.manager.list().map((t) => t.title)).toEqual(["One", "Two"]);
	});
});

describe("/close-all-sessions save-before-close prompt", () => {
	function makeSessionHost(
		client: Awaited<ReturnType<typeof createTabClient>>,
		options: {
			confirmClose?: boolean;
			saveChoice?: "save" | "skip" | "cancel";
			saveResult?: boolean;
			onSave?: () => Promise<boolean>;
		},
	): SessionActionHost {
		return {
			...client.host,
			runtimeHost: { newSession: async () => ({ cancelled: false }) },
			showDeleteAllSessionsConfirm: async () => false,
			showCloseAllSessionsConfirm: async () => options.confirmClose ?? true,
			promptSaveLayoutBeforeClose: async () => options.saveChoice ?? "skip",
			saveTabsLayout: options.onSave ?? (async () => options.saveResult ?? true),
		};
	}

	it("saves layout and closes other tabs when user chooses save", async () => {
		const client = await makeClient();
		const tab1 = client.manager.getActive();
		client.manager.rename(tab1.id, "Keep");
		await client.manager.createTab({ title: "Other", workdir });
		client.manager.activate(tab1.id);

		const layoutHost = makeLayoutHost(client, {
			promptLayoutName: async () => "before-close.tabs.json",
		});
		const sessionHost = makeSessionHost(client, {
			saveChoice: "save",
			onSave: () => handleSaveTabs(layoutHost, ""),
		});

		await handleCloseAllSessions(sessionHost);

		expect(client.manager.list().map((t) => t.title)).toEqual(["Keep"]);
		const savedPath = join(defaultTabLayoutsDir(workdir), "before-close.tabs.json");
		expect(existsSync(savedPath)).toBe(true);
		const read = readTabLayoutFile(savedPath);
		expect(read.kind).toBe("ok");
		if (read.kind === "ok") {
			expect(read.layout.tabs.map((t) => t.title)).toEqual(["Keep", "Other"]);
		}
	});

	it("aborts closing when user cancels save filename prompt or chooses cancel", async () => {
		const client = await makeClient();
		await client.manager.createTab({ title: "Other", workdir });

		const cancelSaveHost = makeSessionHost(client, {
			saveChoice: "save",
			saveResult: false,
		});
		await handleCloseAllSessions(cancelSaveHost);
		expect(client.manager.list()).toHaveLength(2);

		const cancelChoiceHost = makeSessionHost(client, {
			saveChoice: "cancel",
		});
		await handleCloseAllSessions(cancelChoiceHost);
		expect(client.manager.list()).toHaveLength(2);
	});

	it("closes other tabs without saving when user chooses skip", async () => {
		const client = await makeClient();
		const tab1 = client.manager.getActive();
		await client.manager.createTab({ title: "Other", workdir });
		client.manager.activate(tab1.id);

		const saveSpy = vi.fn(async () => true);
		const skipHost = makeSessionHost(client, {
			saveChoice: "skip",
			onSave: saveSpy,
		});
		await handleCloseAllSessions(skipHost);

		expect(saveSpy).not.toHaveBeenCalled();
		expect(client.manager.list()).toHaveLength(1);
	});
});
