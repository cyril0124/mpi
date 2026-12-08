import * as os from "node:os";
import * as path from "node:path";
import { cwd } from "node:process";
import { getAgentDir } from "../../config.ts";
import {
	formatInstanceStatusJson,
	formatInstanceStatusTable,
	loadLiveInstanceStatus,
} from "../../core/mixcode/ctl/instance-registry.ts";
import { createSessionActivityReader } from "../../core/mixcode/ctl/session-activity.ts";
import { mixcodeRootStateDir } from "../../core/mixcode/multi-tab/mixcode-state.ts";

const STATUS_HELP = `Usage: mpi status [--json] [--workdir <path>]

Options:
  --json              Emit machine-readable JSON output
  --workdir <path>    Filter to live instances in this workdir
  --help, -h          Show this help message
`;

/** Expand leading `~` or `~/` against the current home directory. */
export function expandTilde(input: string): string {
	if (input === "~") return os.homedir();
	if (input.startsWith("~/") || (process.platform === "win32" && input.startsWith("~\\"))) {
		return path.join(os.homedir(), input.slice(2));
	}
	return input;
}

/** Check if CLI argv targets the status subcommand. */
export function isStatusCliArgs(args: string[]): boolean {
	return args[0] === "status";
}

/** Parse `--workdir <path>` / `--workdir=<path>` and resolve against `baseWorkdir`. */
export function takeWorkdirFlag(
	arg: string | undefined,
	next: () => string | undefined,
	baseWorkdir: string,
): string | undefined {
	if (arg === "--workdir") {
		const value = next();
		if (!value) throw new Error("--workdir requires a path");
		return path.resolve(baseWorkdir, expandTilde(value));
	}
	if (arg?.startsWith("--workdir=")) {
		const value = arg.slice("--workdir=".length);
		if (!value) throw new Error("--workdir requires a path");
		return path.resolve(baseWorkdir, expandTilde(value));
	}
	return undefined;
}

export interface StatusCliOptions {
	json?: boolean;
	workdir?: string;
	help?: boolean;
}

/** Parse CLI arguments after `status`. */
export function parseStatusArgs(args: string[], fallbackWorkdir = cwd()): StatusCliOptions {
	const baseWorkdir = path.resolve(fallbackWorkdir);
	let json = false;
	let workdir: string | undefined;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--help" || arg === "-h") return { help: true };
		if (arg === "--json") {
			json = true;
			continue;
		}
		const parsedWorkdir = takeWorkdirFlag(arg, () => args[++index], baseWorkdir);
		if (parsedWorkdir !== undefined) {
			workdir = parsedWorkdir;
			continue;
		}
		throw new Error(`Unknown status option: ${arg}`);
	}
	return { json, workdir };
}

/** Execute the `status` command and write formatted output to stdout. */
export async function runStatusCommand(rawArgs: string[] = []): Promise<void> {
	const options = parseStatusArgs(rawArgs);
	if (options.help) {
		process.stdout.write(STATUS_HELP);
		return;
	}
	const report = await loadLiveInstanceStatus(mixcodeRootStateDir(), {
		workdir: options.workdir,
		readActivity: createSessionActivityReader(getAgentDir()),
	});
	const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
	const output = options.json ? formatInstanceStatusJson(report) : formatInstanceStatusTable(report, { color });
	process.stdout.write(`${output}\n`);
}
