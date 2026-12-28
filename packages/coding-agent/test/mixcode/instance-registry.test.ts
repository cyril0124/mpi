import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	cleanupInstanceRegistry,
	createInstanceSnapshot,
	formatInstanceStatusJson,
	formatInstanceStatusTable,
	instanceCtlSocketFile,
	instanceRegistryDir,
	instanceRegistryFile,
	loadLiveInstanceStatus,
	removeInstanceSnapshotSync,
	writeCurrentInstanceSnapshot,
	writeInstanceSnapshot,
} from "../../src/core/mixcode/ctl/instance-registry.ts";
import { createSessionActivityReader } from "../../src/core/mixcode/ctl/session-activity.ts";
import { HOME_TAB_ID } from "../../src/core/mixcode/home/home-state.ts";
import { getDefaultSessionDirPath } from "../../src/core/session-manager.ts";

describe("instance-registry", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mpi-registry-test-"));
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("writes atomic snapshots, filters live/stale/dead instances, and skips activity reads when omitted", async () => {
		const now = new Date("2026-12-07T12:00:30.000Z");
		const fresh = new Date("2026-12-07T12:00:25.000Z");
		const stale = new Date("2026-12-07T12:00:00.000Z");

		await writeCurrentInstanceSnapshot(
			tmpDir,
			{
				workdir: "/repo/alpha/",
				activeTabId: "sess-1",
				tabs: [
					{
						index: 0,
						sessionId: "sess-1",
						title: "Agent-01",
						workdir: "/repo/alpha",
						status: "running",
						unreadDone: false,
						waitingForInputCount: 0,
					},
					{
						index: 1,
						sessionId: "sess-2",
						title: "Agent-02",
						workdir: "/repo/alpha",
						status: "idle",
						unreadDone: false,
						waitingForInputCount: 1,
					},
				],
			},
			{ pid: 1001, now: fresh, createdAt: "2026-12-07T11:00:00.000Z" },
		);

		// Stale instance (alive PID but heartbeat older than 15s)
		await writeInstanceSnapshot(
			tmpDir,
			createInstanceSnapshot(
				{
					workdir: "/repo/alpha",
					activeTabId: "sess-stale",
					tabs: [
						{
							index: 0,
							sessionId: "sess-stale",
							title: "Stale",
							workdir: "/repo/alpha",
							status: "idle",
							unreadDone: false,
							waitingForInputCount: 0,
						},
					],
				},
				{ pid: 1002, now: stale, createdAt: "2026-12-07T11:00:00.000Z" },
			),
		);

		// Dead instance (fresh timestamp, dead PID)
		await writeInstanceSnapshot(
			tmpDir,
			createInstanceSnapshot(
				{
					workdir: "/repo/beta",
					activeTabId: "sess-dead",
					tabs: [
						{
							index: 0,
							sessionId: "sess-dead",
							title: "Dead",
							workdir: "/repo/beta",
							status: "idle",
							unreadDone: false,
							waitingForInputCount: 0,
						},
					],
				},
				{ pid: 1003, now: fresh, createdAt: "2026-12-07T11:00:00.000Z" },
			),
		);

		const alivePids = new Set([1001, 1002]);
		const report = await loadLiveInstanceStatus(tmpDir, {
			now,
			processInfo: (pid) => ({ alive: alivePids.has(pid) }),
		});
		expect(report.instances).toHaveLength(1);
		expect(report.instances[0]?.pid).toBe(1001);
		expect(report.instances[0]?.tabs.map((t) => [t.title, t.state, t.active, t.lastActivity])).toEqual([
			["Agent-01", "working", true, undefined],
			["Agent-02", "waiting-for-input", false, undefined],
		]);
	});

	it("cleans up stale json, dead sockets, and dead temp files while preserving live entries", async () => {
		const now = new Date("2026-12-07T12:00:30.000Z");
		const fresh = new Date("2026-12-07T12:00:25.000Z");
		const stale = new Date("2026-12-07T12:00:00.000Z");

		await writeInstanceSnapshot(
			tmpDir,
			createInstanceSnapshot(
				{ workdir: "/repo/a", activeTabId: "s1", tabs: [] },
				{ pid: 2001, now: fresh, createdAt: fresh.toISOString() },
			),
		);
		await writeInstanceSnapshot(
			tmpDir,
			createInstanceSnapshot(
				{ workdir: "/repo/a", activeTabId: "s2", tabs: [] },
				{ pid: 2002, now: stale, createdAt: stale.toISOString() },
			),
		);
		const dir = instanceRegistryDir(tmpDir);
		await fs.writeFile(instanceCtlSocketFile(tmpDir, 2001), "");
		await fs.writeFile(instanceCtlSocketFile(tmpDir, 2003), "");
		await fs.writeFile(path.join(dir, "2003.json.2003.dead.tmp"), "");

		const alivePids = new Set([2001, 2002]);
		const cleanup = await cleanupInstanceRegistry(tmpDir, {
			now,
			processInfo: (pid) => ({ alive: alivePids.has(pid) }),
		});

		expect(cleanup.removed).toEqual([2002]);
		const remaining = (await fs.readdir(dir)).sort();
		expect(remaining).toEqual(["2001.json", "2001.sock"]);

		removeInstanceSnapshotSync(tmpDir, 2001);
		expect(await fs.readdir(dir)).toEqual([]);
	});

	it("distinguishes focus: 'home' from a tab literally titled 'home' in table and JSON formats", async () => {
		const now = new Date("2026-12-07T12:05:00.000Z");
		await writeCurrentInstanceSnapshot(
			tmpDir,
			{
				workdir: "/repo/x",
				activeTabId: HOME_TAB_ID,
				tabs: [
					{
						index: 0,
						sessionId: "sess-a",
						title: "home",
						workdir: "/repo/x",
						status: "done",
						unreadDone: true,
						waitingForInputCount: 0,
					},
				],
			},
			{ pid: 3001, now, createdAt: "2026-12-07T12:00:00.000Z" },
		);
		await writeCurrentInstanceSnapshot(
			tmpDir,
			{
				workdir: "/repo/y",
				activeTabId: "sess-b",
				tabs: [
					{
						index: 0,
						sessionId: "sess-b",
						title: "home",
						workdir: "/repo/y",
						status: "Not Ready",
						unreadDone: false,
						waitingForInputCount: 0,
					},
				],
			},
			{ pid: 3002, now, createdAt: "2026-12-07T12:00:00.000Z" },
		);

		const report = await loadLiveInstanceStatus(tmpDir, {
			now,
			processInfo: () => ({ alive: true }),
			readActivity: async (sessionId) => (sessionId === "sess-a" ? new Date("2026-12-07T12:04:00.000Z") : undefined),
		});

		const json = JSON.parse(formatInstanceStatusJson(report)) as {
			instances: Array<{
				pid: number;
				focus?: string;
				activeTabTitle?: string;
				tabs: Array<{ state: string; status: string; lastActivity?: string }>;
			}>;
		};
		expect(json.instances[0]).toMatchObject({ pid: 3001, focus: "home" });
		expect(json.instances[0]?.activeTabTitle).toBeUndefined();
		expect(json.instances[0]?.tabs[0]).toMatchObject({
			state: "finished",
			status: "done",
			lastActivity: "2026-12-07T12:04:00.000Z",
		});

		expect(json.instances[1]).toMatchObject({ pid: 3002, focus: "tab", activeTabTitle: "home" });
		expect(json.instances[1]?.tabs[0]).toMatchObject({ state: "idle", status: "Not Ready" });

		const table = formatInstanceStatusTable(report, now);
		expect(table).toContain("PID 3001");
		expect(table).toContain("focus: home");
		expect(table).toContain("  *  idle");
		expect(table).not.toContain(
			`PID 3002${" ".repeat(2)}workdir: /repo/y  started: 2026-12-07 12:00  last: -  focus: home`,
		);
		expect(instanceRegistryFile(tmpDir, 3001)).toContain(os.hostname());
	});

	it("aligns wide states and CJK titles by visible width and applies ANSI colors only when requested", async () => {
		const now = new Date("2026-12-07T12:05:00.000Z");
		await writeCurrentInstanceSnapshot(
			tmpDir,
			{
				workdir: "/repo/align",
				activeTabId: "sess-1",
				tabs: [
					{
						index: 0,
						sessionId: "sess-1",
						title: "中文标签",
						workdir: "/repo/align",
						status: "running",
						unreadDone: false,
						waitingForInputCount: 0,
					},
					{
						index: 1,
						sessionId: "sess-2",
						title: "Agent-02",
						workdir: "/repo/align",
						status: "idle",
						unreadDone: false,
						waitingForInputCount: 1,
					},
				],
			},
			{ pid: 4001, now, createdAt: "2026-12-07T12:00:00.000Z" },
		);

		const report = await loadLiveInstanceStatus(tmpDir, {
			now,
			processInfo: () => ({ alive: true }),
		});

		const plain = formatInstanceStatusTable(report, { now, color: false });
		expect(stripTerminalSequences(plain)).toBe(plain);
		const lines = plain.split("\n");
		const headerCol = visibleWidth(lines[1]!.slice(0, lines[1]!.indexOf("SESSION")));
		const row1Col = visibleWidth(lines[2]!.slice(0, lines[2]!.indexOf("sess-1")));
		const row2Col = visibleWidth(lines[3]!.slice(0, lines[3]!.indexOf("sess-2")));
		expect(row1Col).toBe(headerCol);
		expect(row2Col).toBe(headerCol);

		const colored = formatInstanceStatusTable(report, { now, color: true });
		expect(colored).not.toBe(plain);
		expect(stripTerminalSequences(colored)).toBe(plain);
	});

	it("reads session activity from transcript mtime and returns undefined when absent", async () => {
		const agentDir = path.join(tmpDir, "agent");
		const workdir = path.join(tmpDir, "work");
		const sessionDir = getDefaultSessionDirPath(workdir, agentDir);
		await fs.mkdir(sessionDir, { recursive: true });
		const transcriptPath = path.join(sessionDir, "2026-12-07T10-00-00-000Z_sess-live.jsonl");
		await fs.writeFile(transcriptPath, '{"type":"session"}\n', "utf-8");
		const expectedMtime = new Date("2026-12-07T11:22:33.000Z");
		await fs.utimes(transcriptPath, expectedMtime, expectedMtime);

		const reader = createSessionActivityReader(agentDir);
		const found = await reader("sess-live", workdir);
		expect(found?.toISOString()).toBe(expectedMtime.toISOString());
		expect(await reader("sess-missing", workdir)).toBeUndefined();
		expect(await reader("sess-live", path.join(tmpDir, "no-such-workdir"))).toBeUndefined();
	});

	it("preserves the last tool and usage metrics when reading a tab snapshot", async () => {
		const now = new Date("2026-12-07T12:00:30.000Z");
		await writeCurrentInstanceSnapshot(
			tmpDir,
			{
				workdir: "/repo/telemetry",
				activeTabId: "sess-1",
				tabs: [
					{
						index: 0,
						sessionId: "sess-1",
						title: "Worker-01",
						workdir: "/repo/telemetry",
						status: "running",
						unreadDone: false,
						waitingForInputCount: 0,
						lastTool: "bash: bun test",
						tokensTotal: 12450,
						cost: 0.0425,
						contextPercent: 18.5,
					},
				],
			},
			{ pid: 4099, now, createdAt: "2026-12-07T12:00:00.000Z" },
		);

		const report = await loadLiveInstanceStatus(tmpDir, {
			now,
			processInfo: () => ({ alive: true }),
		});
		expect(report.instances).toHaveLength(1);
		expect(report.instances[0]?.tabs[0]).toMatchObject({
			sessionId: "sess-1",
			lastTool: "bash: bun test",
			tokensTotal: 12450,
			cost: 0.0425,
			contextPercent: 18.5,
		});
	});
});
