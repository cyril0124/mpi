/**
 * Thin adapter factory creating a {@link TspInteractiveBridge} from an
 * `InteractiveMode` host context.
 */

import {
	isTspTerminalAdapter,
	ProcessTerminal,
	probeTspSupport,
	type Terminal,
	TspTerminalAdapter,
	TuiTspRenderer,
} from "@earendil-works/pi-tui";

export async function probeAndWrapTspTerminal(
	terminal: Terminal | undefined,
	options?: { readonly app?: string; readonly ver?: string },
): Promise<TspTerminalAdapter | undefined> {
	if (terminal && isTspTerminalAdapter(terminal)) return terminal;
	// Only auto-probe when using the default live process stdio (avoid probing mock test terminals).
	if (terminal !== undefined) return undefined;
	const probe = await probeTspSupport({
		app: options?.app ?? "mpi",
		ver: options?.ver,
	});
	if (!probe.supported || !probe.capabilities) {
		if (probe.pendingInput) process.stdin.unshift(probe.pendingInput, "utf8");
		return undefined;
	}
	return new TspTerminalAdapter(new ProcessTerminal(), {
		capabilities: probe.capabilities,
		tmuxPaneToRestore: probe.tmuxPaneToRestore,
		pendingInput: probe.pendingInput,
	});
}

export function createTspRendererFromAdapter(
	adapter: TspTerminalAdapter,
	showHardwareCursor: boolean,
	logDirectory: string,
	title = "mpi",
): TuiTspRenderer {
	return new TuiTspRenderer(adapter, showHardwareCursor, logDirectory, {
		title,
		chat: true,
		font: "sans",
	});
}
