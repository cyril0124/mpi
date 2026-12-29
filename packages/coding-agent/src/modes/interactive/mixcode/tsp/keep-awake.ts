import { execFile, spawnSync } from "node:child_process";

const TIMEOUT_MS = 500;

export function keepTernPaneAwake(): void {
	const pane = process.env.TERN_PANE;
	if (!pane || !/^\d+$/.test(pane) || !Number.isSafeInteger(Number(pane))) return;
	if (process.env.TMUX || process.env.SSH_TTY || process.env.SSH_CONNECTION || process.env.SSH_CLIENT) return;

	// Hibernation stops the process, including extension timers that produce no terminal output.
	execFile("tern", ["inspect", "--json"], { timeout: TIMEOUT_MS, encoding: "utf8" }, (error, stdout) => {
		if (error) return;
		try {
			const state: unknown = JSON.parse(stdout);
			if (!state || typeof state !== "object" || !("panes" in state) || !Array.isArray(state.panes)) return;
			const canEnable = state.panes.some(
				(entry: unknown) =>
					entry !== null &&
					typeof entry === "object" &&
					"pane" in entry &&
					entry.pane === Number(pane) &&
					"keep_awake" in entry &&
					entry.keep_awake === false,
			);
			if (!canEnable) return;
		} catch {
			return;
		}

		// Do not let process exit race the enable command or undo a pre-existing exemption.
		const setAwake = (value: "on" | "off") =>
			spawnSync("tern", ["keep-awake", pane, value], { timeout: TIMEOUT_MS, stdio: "ignore" });
		if (setAwake("on").status === 0) process.once("exit", () => setAwake("off"));
	});
}
