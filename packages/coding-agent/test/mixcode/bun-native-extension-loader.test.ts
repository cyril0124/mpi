import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	isBunNativeExtensionLoaderAvailable,
	loadBunNativeExtensionModule,
	warmBunNativeExtensionModules,
} from "../../src/core/mixcode/bun-native-extension-loader.ts";

const PACKAGE_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const LOADER_MODULE = join(PACKAGE_ROOT, "src/core/extensions/loader.ts");
const VIRTUAL_MODULES = join(PACKAGE_ROOT, "src/core/extensions/virtual-modules.ts");

function hasBun(): boolean {
	try {
		execFileSync("bun", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const roots: string[] = [];

function makeFixtureDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	while (roots.length > 0) {
		const dir = roots.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("bun-native-extension-loader", () => {
	it("falls back cleanly under Node where Bun.plugin is absent", async () => {
		expect(isBunNativeExtensionLoaderAvailable()).toBe(false);
		await expect(warmBunNativeExtensionModules(["/nonexistent.ts"], "/", async () => ({}))).resolves.toBeUndefined();
		const result = await loadBunNativeExtensionModule("/nonexistent.ts", async () => ({}));
		expect(result).toEqual({ kind: "fallback" });
	});

	it.skipIf(!hasBun())(
		"loads extensions natively on Bun with host virtual modules, deterministic order, and jiti reload fallback",
		() => {
			const root = makeFixtureDir("bun-native-ext-");
			const cwd = join(root, "project");
			mkdirSync(cwd, { recursive: true });

			const helperPath = join(root, "helper.ts");
			writeFileSync(helperPath, `export const version = "v1";\n`, "utf-8");

			const ext1Path = join(root, "ext1.ts");
			writeFileSync(
				ext1Path,
				`
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";
import { version } from "./helper.ts";

const state = (globalThis.__bunNativeLoaderProbe ??= { order: [], loads: 0, factories: 0 });
state.loads += 1;
state.piCodingAgent = piCodingAgent;
state.piTui = piTui;
state.helperVersions = [...(state.helperVersions ?? []), version];

export default function () {
	state.factories += 1;
	state.order.push("ext1:" + version);
}
`,
				"utf-8",
			);

			const ext2Path = join(root, "ext2.cjs");
			writeFileSync(
				ext2Path,
				`
const piCodingAgent = require("@earendil-works/pi-coding-agent");
const state = (globalThis.__bunNativeLoaderProbe ??= { order: [], loads: 0, factories: 0 });
state.cjsCodingAgent = piCodingAgent;
module.exports = function () {
	state.order.push("ext2");
};
`,
				"utf-8",
			);

			const probeScript = join(root, "probe.ts");
			writeFileSync(
				probeScript,
				`
import { writeFileSync } from "node:fs";
import { clearExtensionCache, loadExtensions, loadExtensionsCached } from ${JSON.stringify(LOADER_MODULE)};
import { VIRTUAL_MODULES } from ${JSON.stringify(VIRTUAL_MODULES)};

const cwd = ${JSON.stringify(cwd)};
const ext1 = ${JSON.stringify(ext1Path)};
const ext2 = ${JSON.stringify(ext2Path)};
const helper = ${JSON.stringify(helperPath)};

const first = await loadExtensionsCached([ext1, ext2], cwd);
const second = await loadExtensionsCached([ext1, ext2], cwd);

writeFileSync(helper, 'export const version = "v2";\\n', "utf-8");
clearExtensionCache();
const reloaded = await loadExtensionsCached([ext1], cwd);

const uncachedA = await loadExtensions([ext1], cwd);
const uncachedB = await loadExtensions([ext1], cwd);

const probe = (globalThis as Record<string, any>).__bunNativeLoaderProbe;
console.log(JSON.stringify({
	firstErrors: first.errors,
	secondErrors: second.errors,
	reloadedErrors: reloaded.errors,
	uncachedErrors: [...uncachedA.errors, ...uncachedB.errors],
	esmCodingAgentMatchesHost: probe.piCodingAgent.getAgentDir === (VIRTUAL_MODULES["@earendil-works/pi-coding-agent"] as any).getAgentDir,
	esmTuiMatchesHost: probe.piTui.Text === (VIRTUAL_MODULES["@earendil-works/pi-tui"] as any).Text,
	cjsCodingAgentMatchesHost: probe.cjsCodingAgent.getAgentDir === (VIRTUAL_MODULES["@earendil-works/pi-coding-agent"] as any).getAgentDir,
	loads: probe.loads,
	factories: probe.factories,
	order: probe.order,
	helperVersions: probe.helperVersions,
}));
`,
				"utf-8",
			);

			const output = execFileSync("bun", [probeScript], {
				cwd: PACKAGE_ROOT,
				encoding: "utf-8",
				env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent") },
			}).trim();
			const parsed = JSON.parse(output.split("\n").pop()!);

			expect(parsed.firstErrors).toEqual([]);
			expect(parsed.secondErrors).toEqual([]);
			expect(parsed.reloadedErrors).toEqual([]);
			expect(parsed.uncachedErrors).toEqual([]);
			expect(parsed.esmCodingAgentMatchesHost).toBe(true);
			expect(parsed.esmTuiMatchesHost).toBe(true);
			expect(parsed.cjsCodingAgentMatchesHost).toBe(true);
			// 1 native startup load + 1 reload via jiti + 2 uncached loads via jiti.
			expect(parsed.loads).toBe(4);
			// Cached second pass reruns the factory without re-evaluating the module.
			expect(parsed.factories).toBe(5);
			expect(parsed.order).toEqual(["ext1:v1", "ext2", "ext1:v1", "ext2", "ext1:v2", "ext1:v2", "ext1:v2"]);
			expect(parsed.helperVersions).toEqual(["v1", "v2", "v2", "v2"]);
		},
		30_000,
	);
});
