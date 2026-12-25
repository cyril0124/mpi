import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHomeSelection } from "../../src/core/mixcode/home/home-state.ts";
import { readOpenTabs } from "../../src/core/mixcode/multi-tab/mixcode-state.ts";
import { tabSessionId } from "../../src/core/mixcode/multi-tab/tab-manager.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { handleNewTab } from "../../src/modes/interactive/mixcode/multi-tab/tab-lifecycle.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { createTabClient } from "./helpers/tab-runtime.ts";

let root: string;
let workdir: string;
let sessionDir: string;
let harness: Harness;
const clients: Awaited<ReturnType<typeof createTabClient>>[] = [];

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "pi-tab-lifecycle-"));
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

async function client() {
	const result = await createTabClient({ harness, workdir, sessionDir, agentDir: join(root, "agent") });
	clients.push(result);
	return result;
}

/**
 * `/new-session --no-focus` creates a tab without moving the screen, so the tab in front
 * keeps focus. Restoring that focus is not a focus change for the user: the badge
 * `/mark-done` set has to survive it, or it is gone from the bar and from the layout
 * published on disk.
 */
describe("create a background tab", () => {
	it("keeps the done badge of the tab it restores focus to", async () => {
		const a = await client();
		const marked = a.manager.getActive();
		a.manager.markLoaded(marked.id);
		a.manager.markDone(marked.id);
		expect(marked.status).toBe("done");
		expect(marked.unread).toBe(true);

		const created = await handleNewTab(a.host, "B", false);

		expect(created).toBeDefined();
		expect(a.manager.list()).toHaveLength(2);
		// Focus stays on the tab that was on screen before the creation.
		expect(a.manager.getActive().id).toBe(marked.id);
		// Its badge survives the restored focus.
		expect(marked.status).toBe("done");
		expect(marked.unread).toBe(true);
	});
});

describe("adjacent new-session placement", () => {
	it("places new tabs right after the anchor tab and syncs that order to open_tabs.json and peers", async () => {
		const a = await client();
		const first = a.manager.getActive();
		const middle = (await handleNewTab(a.host, "Middle", true))!;
		const last = (await handleNewTab(a.host, "Last", true))!;
		const peer = await createTabClient({
			harness,
			workdir,
			sessionDir,
			agentDir: join(root, "agent"),
			sessionPath: first.runtime!.session.sessionFile!,
		});
		clients.push(peer);
		await peer.shared.reconcileNow();
		expect(peer.manager.list().map((tab) => tabSessionId(tab))).toEqual(
			a.manager.list().map((tab) => tabSessionId(tab)),
		);

		a.manager.activate(middle.id);
		const adjacent = await handleNewTab(a.host, "NextToMiddle", true, { afterTabId: middle.id });
		expect(adjacent).toBeDefined();
		expect(a.manager.list().map((tab) => tab.title)).toEqual(["Agent-01", "Middle", "NextToMiddle", "Last"]);
		expect(a.manager.getActive().id).toBe(adjacent!.id);

		const storedAfterFocused = readOpenTabs(workdir);
		expect(storedAfterFocused.kind).toBe("ok");
		if (storedAfterFocused.kind === "ok") {
			expect(storedAfterFocused.snapshot.sessionIds).toEqual(a.manager.list().map((tab) => tabSessionId(tab)));
		}

		await peer.shared.reconcileNow();
		expect(peer.manager.list().map((tab) => tabSessionId(tab))).toEqual(
			a.manager.list().map((tab) => tabSessionId(tab)),
		);

		// `--no-focus` also places right after the anchor while keeping focus on it.
		a.manager.activate(first.id);
		const bgAdjacent = await handleNewTab(a.host, "BgNextToFirst", false, { afterTabId: first.id });
		expect(bgAdjacent).toBeDefined();
		expect(a.manager.list().map((tab) => tab.title)).toEqual([
			"Agent-01",
			"BgNextToFirst",
			"Middle",
			"NextToMiddle",
			"Last",
		]);
		expect(a.manager.getActive().id).toBe(first.id);

		const storedAfterBg = readOpenTabs(workdir);
		expect(storedAfterBg.kind).toBe("ok");
		if (storedAfterBg.kind === "ok") {
			expect(storedAfterBg.snapshot.sessionIds).toEqual(a.manager.list().map((tab) => tabSessionId(tab)));
		}
		expect(last.id).toBeDefined();
	});

	it("anchors InteractiveMode.handleNewTab to the active agent tab, but appends from Home or explicit append", async () => {
		const createTab = vi.fn(async () => {});
		const host = {};
		const homeSelection = createHomeSelection();
		const forkCommands = { homeCommandDepth: 0 };
		const mode = Object.assign(Object.create(InteractiveMode.prototype), {
			homeSelection,
			forkCommands,
			tabManager: { getActive: () => ({ id: "tab-active" }) },
			tabs: { createTab },
			tabLifecycleHost: () => host,
		}) as {
			handleNewTab(title?: string, focus?: boolean, options?: { append?: boolean }): Promise<void>;
		};

		await mode.handleNewTab("Inline", true);
		expect(createTab).toHaveBeenLastCalledWith(host, "Inline", true, { afterTabId: "tab-active" });

		// Home active appends to the end.
		homeSelection.active = true;
		await mode.handleNewTab("FromHome", true);
		expect(createTab).toHaveBeenLastCalledWith(host, "FromHome", true, { afterTabId: undefined });

		// Home command dispatch (e.g. Agents `+ New session` button after attaching) also appends.
		homeSelection.active = false;
		forkCommands.homeCommandDepth = 1;
		await mode.handleNewTab("FromHomeCmd", true);
		expect(createTab).toHaveBeenLastCalledWith(host, "FromHomeCmd", true, { afterTabId: undefined });

		// Explicit append (used by background `mpi ctl` `/new-session`) appends even from an agent tab.
		forkCommands.homeCommandDepth = 0;
		await mode.handleNewTab("FromCtl", false, { append: true });
		expect(createTab).toHaveBeenLastCalledWith(host, "FromCtl", false, { afterTabId: undefined });
	});
});
