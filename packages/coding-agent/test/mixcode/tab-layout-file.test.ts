import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	defaultTabLayoutsDir,
	listSavedTabLayouts,
	readTabLayoutFile,
	resolveLoadLayoutPath,
	resolveSaveLayoutPath,
	TAB_LAYOUT_FILE_VERSION,
	validateLayoutFileName,
	writeTabLayoutFile,
} from "../../src/core/mixcode/multi-tab/tab-layout-file.ts";

let root: string;
let workdir: string;
let fakeHome: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-tab-layout-file-"));
	workdir = join(root, "project");
	fakeHome = join(root, "home");
	mkdirSync(workdir, { recursive: true });
	mkdirSync(fakeHome, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("tab layout filename and path resolution", () => {
	it("appends .tabs.json for bare names and places them in <workdir>/.pi/", () => {
		expect(validateLayoutFileName("dev")).toEqual({ kind: "ok", fileName: "dev.tabs.json" });
		expect(validateLayoutFileName("dev.tabs.json")).toEqual({ kind: "ok", fileName: "dev.tabs.json" });
		expect(validateLayoutFileName("settings.json")).toEqual({ kind: "ok", fileName: "settings.tabs.json" });
		expect(validateLayoutFileName('"my-tabs"')).toEqual({ kind: "ok", fileName: "my-tabs.tabs.json" });
		expect(resolveSaveLayoutPath(workdir, "dev", fakeHome)).toEqual({
			kind: "ok",
			path: join(workdir, ".pi", "dev.tabs.json"),
		});
		expect(resolveSaveLayoutPath(workdir, "settings", fakeHome)).toEqual({
			kind: "ok",
			path: join(workdir, ".pi", "settings.tabs.json"),
		});
	});

	it("rejects empty names, path separators in bare names, and directory targets", () => {
		expect(validateLayoutFileName("").kind).toBe("invalid");
		expect(validateLayoutFileName(".json").kind).toBe("invalid");
		expect(validateLayoutFileName(".tabs.json").kind).toBe("invalid");
		expect(validateLayoutFileName("..").kind).toBe("invalid");
		expect(validateLayoutFileName("a/b").kind).toBe("invalid");
		expect(resolveSaveLayoutPath(workdir, "./sub/", fakeHome).kind).toBe("invalid");

		const dirTarget = join(workdir, "existing-dir");
		mkdirSync(dirTarget);
		expect(resolveSaveLayoutPath(workdir, "./existing-dir", fakeHome).kind).toBe("invalid");
	});

	it("resolves explicit relative, absolute, and tilde paths directly", () => {
		expect(resolveSaveLayoutPath(workdir, "./layouts/dev.tabs.json", fakeHome)).toEqual({
			kind: "ok",
			path: join(workdir, "layouts", "dev.tabs.json"),
		});
		expect(resolveSaveLayoutPath(workdir, "~/saved/work.tabs.json", fakeHome)).toEqual({
			kind: "ok",
			path: join(fakeHome, "saved", "work.tabs.json"),
		});
		expect(resolveLoadLayoutPath(workdir, "~/saved/work.tabs.json", fakeHome)).toEqual({
			kind: "ok",
			path: join(fakeHome, "saved", "work.tabs.json"),
		});
	});

	it("resolves bare load names from .pi/ first, then falls back to workdir", () => {
		const piDir = defaultTabLayoutsDir(workdir);
		mkdirSync(piDir, { recursive: true });
		const inPi = join(piDir, "sprint.tabs.json");
		writeFileSync(inPi, "{}", "utf-8");
		expect(resolveLoadLayoutPath(workdir, "sprint", fakeHome)).toEqual({ kind: "ok", path: inPi });
		expect(resolveLoadLayoutPath(workdir, "sprint.tabs.json", fakeHome)).toEqual({ kind: "ok", path: inPi });

		const inRoot = join(workdir, "custom.tabs.json");
		writeFileSync(inRoot, "{}", "utf-8");
		expect(resolveLoadLayoutPath(workdir, "custom.tabs.json", fakeHome)).toEqual({ kind: "ok", path: inRoot });
	});
});

describe("tab layout read/write and .pi directory scanning", () => {
	it("roundtrips a valid layout and deduplicates repeated session ids", () => {
		const filePath = join(defaultTabLayoutsDir(workdir), "work.json");
		writeTabLayoutFile(filePath, {
			version: TAB_LAYOUT_FILE_VERSION,
			savedAt: "2026-12-11T08:00:00.000Z",
			workdir,
			activeSessionId: "s-2",
			tabs: [
				{ sessionId: "s-1", workdir, title: "API", color: "blue" },
				{ sessionId: "s-2", workdir, title: "UI", titleLocked: true, color: "green" },
				{ sessionId: "s-1", workdir, title: "Duplicate" },
			],
		});

		expect(existsSync(filePath)).toBe(true);
		const read = readTabLayoutFile(filePath);
		expect(read.kind).toBe("ok");
		if (read.kind !== "ok") return;
		expect(read.layout.activeSessionId).toBe("s-2");
		expect(read.layout.tabs).toHaveLength(2);
		expect(read.layout.tabs[0]).toEqual({ sessionId: "s-1", workdir, title: "API", color: "blue" });
		expect(read.layout.tabs[1]).toEqual({
			sessionId: "s-2",
			workdir,
			title: "UI",
			titleLocked: true,
			color: "green",
		});
	});

	it("rejects missing, malformed, wrong-version, and invalid-color files", () => {
		expect(readTabLayoutFile(join(workdir, "missing.json"))).toEqual({ kind: "missing" });

		const badJson = join(workdir, "bad.json");
		writeFileSync(badJson, "{not-json", "utf-8");
		expect(readTabLayoutFile(badJson).kind).toBe("invalid");

		const badVersion = join(workdir, "v2.json");
		writeFileSync(badVersion, JSON.stringify({ version: 2, savedAt: "2026-12-11", workdir, tabs: [] }), "utf-8");
		expect(readTabLayoutFile(badVersion).kind).toBe("invalid");

		const badColor = join(workdir, "color.json");
		writeFileSync(
			badColor,
			JSON.stringify({
				version: 1,
				savedAt: "2026-12-11T00:00:00.000Z",
				workdir,
				tabs: [{ sessionId: "s-1", workdir, color: "rainbow" }],
			}),
			"utf-8",
		);
		expect(readTabLayoutFile(badColor).kind).toBe("invalid");
	});

	it("lists only valid *.tabs.json layout files sorted newest first and skips settings.json and plain .json", () => {
		const piDir = defaultTabLayoutsDir(workdir);
		mkdirSync(piDir, { recursive: true });
		writeFileSync(join(piDir, "settings.json"), JSON.stringify({ theme: "dark" }), "utf-8");
		writeFileSync(join(piDir, "mcp.json"), JSON.stringify({ servers: {} }), "utf-8");
		writeFileSync(join(piDir, "notes.txt"), "not json", "utf-8");
		writeTabLayoutFile(join(piDir, "plain.json"), {
			version: 1,
			savedAt: "2026-12-11T10:00:00.000Z",
			workdir,
			tabs: [{ sessionId: "x", workdir }],
		});

		writeTabLayoutFile(join(piDir, "older.tabs.json"), {
			version: 1,
			savedAt: "2026-12-10T08:00:00.000Z",
			workdir,
			tabs: [{ sessionId: "a", workdir }],
		});
		writeTabLayoutFile(join(piDir, "newer.tabs.json"), {
			version: 1,
			savedAt: "2026-12-11T09:30:00.000Z",
			workdir,
			tabs: [
				{ sessionId: "a", workdir },
				{ sessionId: "b", workdir },
			],
		});

		const listed = listSavedTabLayouts(piDir);
		expect(listed.map((item) => item.name)).toEqual(["newer.tabs.json", "older.tabs.json"]);
		expect(listed[0]?.tabCount).toBe(2);
		expect(listed[1]?.tabCount).toBe(1);
	});
});
