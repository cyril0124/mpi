import { randomUUID } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Chalk } from "chalk";
import { HOME_TAB_ID } from "../home/home-state.ts";
import type { TabStatus } from "../multi-tab/types.ts";

export const INSTANCE_REGISTRY_VERSION = 1;
export const INSTANCE_HEARTBEAT_INTERVAL_MS = 5_000;
export const DEFAULT_INSTANCE_STALE_AFTER_MS = 15_000;

export type InstanceRegistryTabStatus = TabStatus | "Not Ready";
export type InstanceTabState = "waiting-for-input" | "error" | "working" | "finished" | "idle";

export interface ProcessIdentity {
	alive: boolean;
}

export interface InstanceRegistryTabSnapshot {
	index: number;
	sessionId: string;
	title: string;
	workdir: string;
	status: InstanceRegistryTabStatus;
	unreadDone: boolean;
	waitingForInputCount: number;
	lastTool?: string;
	tokensTotal?: number;
	cost?: number;
	contextPercent?: number;
}

export interface InstanceRegistrySnapshot {
	version: typeof INSTANCE_REGISTRY_VERSION;
	pid: number;
	workdir: string;
	activeTabId: string;
	/** Instance (process) start time; fixed for the process lifetime, unlike updatedAt. */
	createdAt: string;
	updatedAt: string;
	tabs: InstanceRegistryTabSnapshot[];
}

export interface InstanceSnapshotState {
	workdir: string;
	activeTabId: string;
	tabs: readonly InstanceRegistryTabSnapshot[];
}

export interface InstanceStatusTab extends InstanceRegistryTabSnapshot {
	active: boolean;
	state: InstanceTabState;
	/**
	 * Last activity of this tab's session (ISO), derived at read time from the
	 * session transcript file by the injected reader. Absent when no reader was
	 * provided or the transcript has no file on this host.
	 */
	lastActivity?: string;
}

export interface InstanceStatusInstance extends Omit<InstanceRegistrySnapshot, "tabs"> {
	tabs: InstanceStatusTab[];
}

export interface InstanceStatusWarning {
	file: string;
	message: string;
}

export interface InstanceStatusReport {
	instances: InstanceStatusInstance[];
	warnings: InstanceStatusWarning[];
}

export interface LoadInstanceStatusOptions {
	now?: Date;
	staleAfterMs?: number;
	processInfo?: (pid: number) => ProcessIdentity;
	workdir?: string;
	/**
	 * Resolve a tab's last activity from its session id and workdir. Omit to skip
	 * the lookup entirely: callers that only need live tabs (`mpi ctl`) must not
	 * pay for transcript stats they never print.
	 */
	readActivity?: (sessionId: string, workdir: string) => Promise<Date | undefined>;
}

export interface CleanupInstanceRegistryResult {
	removed: number[];
	removedFiles: string[];
	warnings: InstanceStatusWarning[];
}

const VALID_TAB_STATUSES = new Set<InstanceRegistryTabStatus>([
	"Not Ready",
	"idle",
	"running",
	"thinking",
	"error",
	"done",
]);

// Host-scoped: the state dir can live on an NFS home shared by many cluster
// nodes, while everything keyed here (pid file names, kill(pid, 0) liveness,
// unix sockets) is only meaningful on the host that wrote it.
export function instanceRegistryDir(rootStateDir: string): string {
	return path.join(rootStateDir, "instances", os.hostname());
}

export function instanceRegistryFile(rootStateDir: string, pid = process.pid): string {
	return path.join(instanceRegistryDir(rootStateDir), `${pid}.json`);
}

export function instanceCtlSocketFile(rootStateDir: string, pid = process.pid): string {
	return path.join(instanceRegistryDir(rootStateDir), `${pid}.sock`);
}

export function createInstanceSnapshot(
	state: InstanceSnapshotState,
	options: { now?: Date; pid?: number; createdAt?: string } = {},
): InstanceRegistrySnapshot {
	const pid = options.pid ?? process.pid;
	return {
		version: INSTANCE_REGISTRY_VERSION,
		pid,
		workdir: normalizeWorkdir(state.workdir),
		activeTabId: state.activeTabId,
		// Derive from uptime so heartbeats rewrite the same value, not the write time.
		createdAt: options.createdAt ?? new Date(Date.now() - process.uptime() * 1000).toISOString(),
		updatedAt: (options.now ?? new Date()).toISOString(),
		tabs: state.tabs
			.slice()
			.sort((a, b) => a.index - b.index)
			.map((tab) => ({
				index: tab.index,
				sessionId: tab.sessionId,
				title: tab.title,
				workdir: normalizeWorkdir(tab.workdir),
				status: tab.status,
				unreadDone: tab.unreadDone,
				waitingForInputCount: tab.waitingForInputCount,
				...(tab.lastTool !== undefined ? { lastTool: tab.lastTool } : {}),
				...(tab.tokensTotal !== undefined ? { tokensTotal: tab.tokensTotal } : {}),
				...(tab.cost !== undefined ? { cost: tab.cost } : {}),
				...(tab.contextPercent !== undefined ? { contextPercent: tab.contextPercent } : {}),
			})),
	};
}

export async function writeCurrentInstanceSnapshot(
	rootStateDir: string,
	state: InstanceSnapshotState,
	options: { now?: Date; pid?: number; createdAt?: string } = {},
): Promise<void> {
	await writeInstanceSnapshot(rootStateDir, createInstanceSnapshot(state, options));
}

export async function writeInstanceSnapshot(rootStateDir: string, snapshot: InstanceRegistrySnapshot): Promise<void> {
	const filePath = instanceRegistryFile(rootStateDir, snapshot.pid);
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	await fs.writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, "utf-8");
	await fs.rename(temp, filePath);
}

export function removeInstanceSnapshotSync(rootStateDir: string, pid = process.pid): void {
	fsSync.rmSync(instanceRegistryFile(rootStateDir, pid), { force: true });
	fsSync.rmSync(instanceCtlSocketFile(rootStateDir, pid), { force: true });
}

export async function loadLiveInstanceStatus(
	rootStateDir: string,
	options: LoadInstanceStatusOptions = {},
): Promise<InstanceStatusReport> {
	const now = options.now ?? new Date();
	const warnings: InstanceStatusWarning[] = [];
	const instances: InstanceStatusInstance[] = [];
	for (const filePath of await listRegistryFiles(rootStateDir)) {
		const parsed = await readSnapshotFile(filePath);
		if (parsed.warning) {
			warnings.push(parsed.warning);
			continue;
		}
		const snapshot = parsed.snapshot;
		if (!snapshot) continue;
		if (options.workdir && normalizeWorkdir(snapshot.workdir) !== normalizeWorkdir(options.workdir)) {
			continue;
		}
		if (!snapshotIsLive(snapshot, now, options)) continue;
		instances.push(await resolveStatusInstance(snapshot, options.readActivity));
	}
	instances.sort((a, b) => a.workdir.localeCompare(b.workdir) || a.pid - b.pid);
	return { instances, warnings };
}

export async function cleanupInstanceRegistry(
	rootStateDir: string,
	options: LoadInstanceStatusOptions = {},
): Promise<CleanupInstanceRegistryResult> {
	const now = options.now ?? new Date();
	const removed: number[] = [];
	const removedFiles: string[] = [];
	const warnings: InstanceStatusWarning[] = [];
	for (const filePath of await listRegistryFiles(rootStateDir)) {
		const parsed = await readSnapshotFile(filePath);
		if (parsed.warning) {
			warnings.push(parsed.warning);
			continue;
		}
		const snapshot = parsed.snapshot;
		if (!snapshot) continue;
		if (snapshotIsLive(snapshot, now, options)) continue;
		await fs.rm(filePath, { force: true });
		removed.push(snapshot.pid);
		removedFiles.push(filePath);
	}
	// Sweep ctl sockets and atomic-write temps left behind by SIGKILLed instances.
	const pidAlive = (pid: number) => (options.processInfo?.(pid) ?? currentProcessIdentity(pid)).alive;
	const dir = instanceRegistryDir(rootStateDir);
	for (const name of await listRegistryDirNames(rootStateDir)) {
		const owner = /^(\d+)\.sock$/.exec(name) ?? /^\d+\.json\.(\d+)\.[^.]+\.tmp$/.exec(name);
		if (!owner || pidAlive(Number(owner[1]))) continue;
		const filePath = path.join(dir, name);
		await fs.rm(filePath, { force: true });
		removedFiles.push(filePath);
	}
	return { removed, removedFiles, warnings };
}

export function formatDisplayWorkdir(workdir: string, home = os.homedir()): string {
	if (workdir === home) return "~";
	if (workdir.startsWith(`${home}/`) || (process.platform === "win32" && workdir.startsWith(`${home}\\`))) {
		return `~${workdir.slice(home.length)}`;
	}
	return workdir;
}

export function formatRelativeTime(iso: string | undefined, now = new Date()): string {
	if (iso === undefined) return "-";
	const time = Date.parse(iso);
	if (!Number.isFinite(time)) return "-";
	const seconds = Math.max(0, Math.round((now.getTime() - time) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
	return `${Math.floor(seconds / 86_400)}d`;
}

function latestActivity(instance: InstanceStatusInstance): string | undefined {
	let latest: string | undefined;
	for (const tab of instance.tabs) {
		if (tab.lastActivity === undefined) continue;
		if (latest === undefined || tab.lastActivity > latest) latest = tab.lastActivity;
	}
	return latest;
}

function instanceFocusOf(instance: InstanceStatusInstance): "home" | "tab" | undefined {
	if (instance.activeTabId === HOME_TAB_ID) return "home";
	return instance.tabs.some((tab) => tab.active) ? "tab" : undefined;
}

export function activeTabTitleOf(instance: InstanceStatusInstance): string | undefined {
	return instance.tabs.find((tab) => tab.active)?.title ?? (instance.activeTabId === HOME_TAB_ID ? "home" : undefined);
}

export function formatInstanceStatusJson(report: InstanceStatusReport): string {
	const data = {
		instances: report.instances.map((instance) => {
			// Focus is an enum, never a title: a tab named "home" yields focus "tab".
			const focus = instanceFocusOf(instance);
			const activeTabTitle = focus === "tab" ? instance.tabs.find((tab) => tab.active)?.title : undefined;
			return {
				pid: instance.pid,
				workdir: formatDisplayWorkdir(instance.workdir),
				createdAt: instance.createdAt,
				...(focus !== undefined ? { focus } : {}),
				...(activeTabTitle !== undefined ? { activeTabTitle } : {}),
				tabs: instance.tabs.map((tab) => ({
					state: tab.state,
					status: tab.status,
					tabTitle: tab.title,
					sessionId: tab.sessionId,
					...(tab.lastActivity !== undefined ? { lastActivity: tab.lastActivity } : {}),
				})),
			};
		}),
	};
	return JSON.stringify(data, null, 2);
}

export interface FormatInstanceStatusTableOptions {
	now?: Date;
	color?: boolean;
}

function padRightVisible(text: string, targetWidth: number): string {
	const pad = Math.max(0, targetWidth - visibleWidth(text));
	return pad === 0 ? text : `${text}${" ".repeat(pad)}`;
}

function styleTabState(state: InstanceTabState, padded: string, c: InstanceType<typeof Chalk>): string {
	switch (state) {
		case "working":
			return c.cyan(padded);
		case "waiting-for-input":
			return c.yellow(padded);
		case "error":
			return c.red(padded);
		case "finished":
			return c.green(padded);
		case "idle":
			return c.dim(padded);
	}
}

export function formatInstanceStatusTable(
	report: InstanceStatusReport,
	nowOrOptions: Date | FormatInstanceStatusTableOptions = new Date(),
): string {
	const now = nowOrOptions instanceof Date ? nowOrOptions : (nowOrOptions.now ?? new Date());
	const c = nowOrOptions instanceof Date ? undefined : nowOrOptions.color ? new Chalk({ level: 1 }) : undefined;
	if (report.instances.length === 0) return c ? c.dim("No live mpi instances.") : "No live mpi instances.";

	const allTabs = report.instances.flatMap((instance) => instance.tabs);
	const stateWidth = allTabs.reduce((max, tab) => Math.max(max, visibleWidth(tab.state)), visibleWidth("STATE"));
	const statusWidth = allTabs.reduce((max, tab) => Math.max(max, visibleWidth(tab.status)), visibleWidth("STATUS"));
	const titleWidth = allTabs.reduce((max, tab) => Math.max(max, visibleWidth(tab.title)), visibleWidth("TAB_TITLE"));
	const lastWidth = allTabs.reduce(
		(max, tab) => Math.max(max, visibleWidth(formatRelativeTime(tab.lastActivity, now))),
		visibleWidth("LAST"),
	);

	const headerRow = [
		"  A",
		padRightVisible("STATE", stateWidth),
		padRightVisible("STATUS", statusWidth),
		padRightVisible("TAB_TITLE", titleWidth),
		padRightVisible("LAST", lastWidth),
		"SESSION",
	].join("  ");

	const groups: string[] = [];
	for (const instance of report.instances) {
		const workdir = formatDisplayWorkdir(instance.workdir);
		const started = formatLocalDateTime(instance.createdAt);
		const last = formatRelativeTime(latestActivity(instance), now);
		const isHomeFocus = instance.activeTabId === HOME_TAB_ID;
		const instanceHeader = c
			? [
					c.bold(`PID ${instance.pid}`),
					`${c.dim("workdir:")} ${workdir}`,
					`${c.dim("started:")} ${started}`,
					`${c.dim("last:")} ${last}`,
					...(isHomeFocus ? [c.yellow("focus: home")] : []),
				].join("  ")
			: `PID ${instance.pid}  workdir: ${workdir}  started: ${started}  last: ${last}${isHomeFocus ? "  focus: home" : ""}`;
		const lines = [
			instanceHeader,
			c ? c.dim(headerRow) : headerRow,
			...instance.tabs.map((tab) =>
				formatStatusTabRow(tab, { stateWidth, statusWidth, titleWidth, lastWidth, now, color: c }),
			),
		];
		groups.push(lines.join("\n"));
	}
	const legend = "  (* = focused tab)";
	return `${groups.join("\n\n")}\n\n${c ? c.dim(legend) : legend}`;
}

export function currentProcessIdentity(pid = process.pid): ProcessIdentity {
	return { alive: pidIsAlive(pid) };
}

function formatStatusTabRow(
	tab: InstanceStatusTab,
	layout: {
		stateWidth: number;
		statusWidth: number;
		titleWidth: number;
		lastWidth: number;
		now: Date;
		color?: InstanceType<typeof Chalk>;
	},
): string {
	const c = layout.color;
	const activeMark = tab.active ? "*" : " ";
	const stateCell = padRightVisible(tab.state, layout.stateWidth);
	const statusCell = padRightVisible(tab.status, layout.statusWidth);
	const titleCell = padRightVisible(tab.title, layout.titleWidth);
	const lastCell = padRightVisible(formatRelativeTime(tab.lastActivity, layout.now), layout.lastWidth);
	return [
		`  ${c && tab.active ? c.cyan.bold(activeMark) : activeMark}`,
		c ? styleTabState(tab.state, stateCell, c) : stateCell,
		c ? c.dim(statusCell) : statusCell,
		c && tab.active ? c.bold(titleCell) : titleCell,
		lastCell,
		c ? c.dim(tab.sessionId) : tab.sessionId,
	].join("  ");
}

function formatLocalDateTime(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "?";
	const two = (n: number) => `${n}`.padStart(2, "0");
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

async function resolveStatusInstance(
	snapshot: InstanceRegistrySnapshot,
	readActivity?: LoadInstanceStatusOptions["readActivity"],
): Promise<InstanceStatusInstance> {
	const tabs = await Promise.all(
		snapshot.tabs
			.slice()
			.sort((a, b) => a.index - b.index)
			.map((tab) => resolveStatusTab(tab, snapshot.activeTabId, readActivity)),
	);
	return { ...snapshot, tabs };
}

async function resolveStatusTab(
	tab: InstanceRegistryTabSnapshot,
	activeTabId: string,
	readActivity: LoadInstanceStatusOptions["readActivity"],
): Promise<InstanceStatusTab> {
	const resolved: InstanceStatusTab = {
		...tab,
		active: tab.sessionId === activeTabId,
		state: deriveTabState(tab),
	};
	if (!readActivity) return resolved;
	let activity: Date | undefined;
	try {
		activity = await readActivity(tab.sessionId, tab.workdir);
	} catch {
		activity = undefined;
	}
	if (activity) resolved.lastActivity = activity.toISOString();
	return resolved;
}

function deriveTabState(tab: InstanceRegistryTabSnapshot): InstanceTabState {
	if (tab.waitingForInputCount > 0) return "waiting-for-input";
	if (tab.status === "error") return "error";
	if (tab.status === "running" || tab.status === "thinking") return "working";
	if (tab.status === "done" || tab.unreadDone) return "finished";
	return "idle";
}

function snapshotIsLive(snapshot: InstanceRegistrySnapshot, now: Date, options: LoadInstanceStatusOptions): boolean {
	const updatedAt = Date.parse(snapshot.updatedAt);
	if (!Number.isFinite(updatedAt)) return false;
	const staleAfterMs = options.staleAfterMs ?? DEFAULT_INSTANCE_STALE_AFTER_MS;
	if (now.getTime() - updatedAt > staleAfterMs) return false;
	const identity = options.processInfo?.(snapshot.pid) ?? currentProcessIdentity(snapshot.pid);
	return identity.alive;
}

async function listRegistryDirNames(rootStateDir: string): Promise<string[]> {
	try {
		return await fs.readdir(instanceRegistryDir(rootStateDir));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

async function listRegistryFiles(rootStateDir: string): Promise<string[]> {
	const dir = instanceRegistryDir(rootStateDir);
	// Name-only filter avoids Dirent.isFile()/lstat races against atomic-write temps on NFS.
	return (await listRegistryDirNames(rootStateDir))
		.filter((name) => /^\d+\.json$/.test(name))
		.map((name) => path.join(dir, name));
}

async function readSnapshotFile(filePath: string): Promise<{
	snapshot?: InstanceRegistrySnapshot;
	warning?: InstanceStatusWarning;
}> {
	try {
		const raw = await fs.readFile(filePath, "utf-8");
		return { snapshot: parseSnapshot(JSON.parse(raw), filePath) };
	} catch (error) {
		return {
			warning: { file: filePath, message: error instanceof Error ? error.message : String(error) },
		};
	}
}

function parseSnapshot(value: unknown, filePath: string): InstanceRegistrySnapshot {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Invalid instance registry file: ${filePath}`);
	}
	const raw = value as Record<string, unknown>;
	if (raw.version !== INSTANCE_REGISTRY_VERSION) {
		throw new Error(`Unsupported instance registry version in ${filePath}`);
	}
	return {
		version: INSTANCE_REGISTRY_VERSION,
		pid: numberField(raw, "pid", filePath),
		workdir: normalizeWorkdir(stringField(raw, "workdir", filePath)),
		activeTabId: stringField(raw, "activeTabId", filePath),
		createdAt: stringField(raw, "createdAt", filePath),
		updatedAt: stringField(raw, "updatedAt", filePath),
		tabs: arrayField(raw, "tabs", filePath).map((tab, index) => parseTabSnapshot(tab, filePath, index)),
	};
}

function parseTabSnapshot(value: unknown, filePath: string, index: number): InstanceRegistryTabSnapshot {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Invalid tab entry ${index} in ${filePath}`);
	}
	const raw = value as Record<string, unknown>;
	const status = stringField(raw, "status", filePath);
	if (!VALID_TAB_STATUSES.has(status as InstanceRegistryTabStatus)) {
		throw new Error(`Invalid tab status '${status}' in ${filePath}`);
	}
	const tab: InstanceRegistryTabSnapshot = {
		index: numberField(raw, "index", filePath),
		sessionId: stringField(raw, "sessionId", filePath),
		title: stringField(raw, "title", filePath),
		workdir: normalizeWorkdir(stringField(raw, "workdir", filePath)),
		status: status as InstanceRegistryTabStatus,
		unreadDone: booleanField(raw, "unreadDone", filePath),
		waitingForInputCount: numberField(raw, "waitingForInputCount", filePath),
	};
	if (typeof raw.lastTool === "string" && raw.lastTool.trim()) tab.lastTool = raw.lastTool;
	for (const key of ["tokensTotal", "cost", "contextPercent"] as const) {
		const metric = raw[key];
		if (typeof metric === "number" && Number.isFinite(metric) && metric >= 0) tab[key] = metric;
	}
	return tab;
}

function stringField(raw: Record<string, unknown>, key: string, filePath: string): string {
	const value = raw[key];
	if (typeof value !== "string") throw new Error(`Invalid '${key}' in ${filePath}`);
	return value;
}

function numberField(raw: Record<string, unknown>, key: string, filePath: string): number {
	const value = raw[key];
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`Invalid '${key}' in ${filePath}`);
	}
	return value;
}

function booleanField(raw: Record<string, unknown>, key: string, filePath: string): boolean {
	const value = raw[key];
	if (typeof value !== "boolean") throw new Error(`Invalid '${key}' in ${filePath}`);
	return value;
}

function arrayField(raw: Record<string, unknown>, key: string, filePath: string): unknown[] {
	const value = raw[key];
	if (!Array.isArray(value)) throw new Error(`Invalid '${key}' in ${filePath}`);
	return value;
}

function pidIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function normalizeWorkdir(workdir: string): string {
	const trimmed = workdir.trim();
	return trimmed === "/" ? "/" : trimmed.replace(/\/+$/, "");
}
