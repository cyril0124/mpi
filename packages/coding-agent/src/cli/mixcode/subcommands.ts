import chalk from "chalk";
import { isCtlCliArgs, runCtlCommand } from "./ctl.ts";
import { isStatusCliArgs, runStatusCommand } from "./status.ts";

/**
 * Dispatch MixCode CLI subcommands (`status`, `ctl`) before `main.ts` overwrites
 * `process.env.MIXCODE_PID`, so child processes launched from an agent tab inherit
 * their parent host's PID.
 */
export async function handleMixcodeCliSubcommand(args: string[]): Promise<boolean> {
	if (!isStatusCliArgs(args) && !isCtlCliArgs(args)) return false;
	try {
		if (isStatusCliArgs(args)) {
			await runStatusCommand(args.slice(1));
		} else {
			await runCtlCommand(args.slice(1));
		}
		return true;
	} catch (error) {
		console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
		process.exit(1);
	}
}
