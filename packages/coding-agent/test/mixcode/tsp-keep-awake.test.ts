import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const moduleUrl = new URL("../../src/modes/interactive/mixcode/tsp/keep-awake.ts", import.meta.url);

it.skipIf(process.platform === "win32").each([
	{ awake: false, sshClient: "", expected: "inspect --json\nkeep-awake 42 on\nkeep-awake 42 off\n" },
	{ awake: true, sshClient: "", expected: "inspect --json\n" },
	{ awake: false, sshClient: "client 1234 22", expected: "" },
])("preserves Tern pane settings (keep_awake=$awake, SSH_CLIENT=$sshClient)", ({ awake, sshClient, expected }) => {
	const dir = mkdtempSync(join(tmpdir(), "mpi-tern-"));
	try {
		const panes = [
			{ pane: 7, keep_awake: false },
			{ pane: 42, keep_awake: awake },
		];
		const cli = `#!/bin/sh
echo "$*" >> commands
echo '${JSON.stringify({ panes })}'`;
		writeFileSync(join(dir, "tern"), cli, { mode: 0o755 });
		writeFileSync(join(dir, "commands"), "");
		const script = `import { keepTernPaneAwake } from "${moduleUrl.href}"; keepTernPaneAwake();`;
		execFileSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: dir,
			env: { PATH: dir, TERN_PANE: "42", SSH_CLIENT: sshClient },
			timeout: 3000,
		});
		const commands = readFileSync(join(dir, "commands"), "utf8");
		expect(commands).toBe(expected);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
