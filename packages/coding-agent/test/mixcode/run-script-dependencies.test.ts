import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

const BASE_MTIME_MS = 0;
const LOCKFILE_INITIAL_MS = 1_000;
const LOCKFILE_UPDATED_MS = 2_000;
const BUILD_MARKER_MS = 5_000;

interface LauncherProbe {
	path: string;
	content: string;
	mode: number;
}

interface LauncherCall {
	bin: "bun" | "npm";
	args: string[];
	cwd: string;
}

function createLauncherFixture(options: { callerName: string; withLockfile?: boolean }) {
	const root = mkdtempSync(join(tmpdir(), "pi-launcher-dependencies-"));
	writeFileSync(join(root, "package.json"), JSON.stringify({ type: "commonjs" }));

	const workspace = join(root, "workspace");
	const caller = join(root, options.callerName);
	const bin = join(root, "bin");
	const records = join(root, "calls.jsonl");
	const script = join(workspace, "run.sh");
	const lockfile = join(workspace, "package-lock.json");
	const stamp = join(workspace, "node_modules/.mixcode-install-stamp");
	const entry = join(workspace, "packages/coding-agent/dist/bun/cli.js");
	const marker = join(workspace, "packages/coding-agent/dist/bundle/cli.js");
	const compiler = join(workspace, "node_modules/.bin/tsc");
	const declarations = join(workspace, "node_modules/typebox/build/index.d.mts");
	const probes: LauncherProbe[] = [
		{ path: compiler, content: "#!/bin/sh\nexit 0\n", mode: 0o755 },
		{ path: join(workspace, "node_modules/typebox/build/index.mjs"), content: "export {};\n", mode: 0o644 },
		{ path: declarations, content: "export {};\n", mode: 0o644 },
	];

	for (const directory of [workspace, caller, bin, join(workspace, "scripts"), dirname(entry), dirname(marker)]) {
		mkdirSync(directory, { recursive: true });
	}
	writeFileSync(script, readFileSync(new URL("../../../../run.sh", import.meta.url)));
	writeFileSync(join(workspace, "package.json"), readFileSync(new URL("../../../../package.json", import.meta.url)));
	writeFileSync(entry, "export {};\n");
	writeFileSync(marker, "export {};\n");
	utimesSync(script, new Date(BASE_MTIME_MS), new Date(BASE_MTIME_MS));
	utimesSync(join(workspace, "package.json"), new Date(BASE_MTIME_MS), new Date(BASE_MTIME_MS));
	utimesSync(marker, new Date(BUILD_MARKER_MS), new Date(BUILD_MARKER_MS));

	if (options.withLockfile) {
		writeFileSync(lockfile, "{}\n");
		utimesSync(lockfile, new Date(LOCKFILE_INITIAL_MS), new Date(LOCKFILE_INITIAL_MS));
	}

	for (const probe of probes) {
		mkdirSync(dirname(probe.path), { recursive: true });
		writeFileSync(probe.path, probe.content);
		chmodSync(probe.path, probe.mode);
	}

	const writeStub = (name: "bun" | "npm") => {
		const target = join(bin, name);
		writeFileSync(
			target,
			String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const probes = ${JSON.stringify(probes)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(records)}, JSON.stringify({ bin: ${JSON.stringify(name)}, args, cwd: process.cwd() }) + "\n");
if (${JSON.stringify(name)} === "npm" && args[0] === "install") {
  for (const probe of probes) { fs.writeFileSync(probe.path, probe.content); fs.chmodSync(probe.path, probe.mode); }
}
`,
		);
		chmodSync(target, 0o755);
	};
	writeStub("bun");
	writeStub("npm");

	const run = (args: string[]) => {
		const result = spawnSync("bash", [script, ...args], {
			cwd: caller,
			encoding: "utf8",
			timeout: 10_000,
			env: {
				...process.env,
				PATH: `${bin}:${process.env.PATH ?? ""}`,
				PI_DEV: "0",
				SKIP_MODEL_HYDRATE: "1",
				NODE_OPTIONS: "",
				BASH_ENV: "",
			},
		});
		expect(result.error).toBeUndefined();
		expect(result.status, result.stderr).toBe(0);
	};

	const readCalls = (): LauncherCall[] =>
		readFileSync(records, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as LauncherCall);

	return {
		root,
		workspace,
		caller,
		entry,
		lockfile,
		stamp,
		compiler,
		declarations,
		run,
		readCalls,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

it.skipIf(process.platform === "win32")(
	"reuses complete installs without shx and repairs missing required probes once",
	() => {
		const fixture = createLauncherFixture({ callerName: "caller with spaces" });
		try {
			const args = ["--model", "test/model", "argument with spaces"];
			for (const missing of [undefined, undefined, fixture.compiler, undefined, fixture.declarations, undefined]) {
				if (missing) rmSync(missing);
				fixture.run(args);
			}

			const launch = { bin: "bun", args: [fixture.entry, ...args], cwd: fixture.caller };
			const install = {
				bin: "npm",
				args: ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
				cwd: fixture.workspace,
			};
			expect(fixture.readCalls()).toEqual([launch, launch, install, launch, launch, install, launch, launch]);
			expect(existsSync(join(fixture.workspace, "node_modules/.bin/shx"))).toBe(false);
		} finally {
			fixture.cleanup();
		}
	},
);

it.skipIf(process.platform === "win32")(
	"reinstalls once when package-lock.json is newer than the install stamp",
	() => {
		const fixture = createLauncherFixture({ callerName: "caller", withLockfile: true });
		try {
			fixture.run(["--version"]);
			fixture.run(["--version"]);
			expect(existsSync(fixture.stamp)).toBe(true);

			// Keep lockfile older than BUILD_MARKER_MS so run.sh tests only the install gate, not rebuild.
			utimesSync(fixture.stamp, new Date(LOCKFILE_INITIAL_MS), new Date(LOCKFILE_INITIAL_MS));
			utimesSync(fixture.lockfile, new Date(LOCKFILE_UPDATED_MS), new Date(LOCKFILE_UPDATED_MS));
			fixture.run(["--version"]);
			fixture.run(["--version"]);

			const launch = { bin: "bun", args: [fixture.entry, "--version"], cwd: fixture.caller };
			const install = {
				bin: "npm",
				args: ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
				cwd: fixture.workspace,
			};
			expect(fixture.readCalls()).toEqual([install, launch, launch, install, launch, launch]);
		} finally {
			fixture.cleanup();
		}
	},
);
