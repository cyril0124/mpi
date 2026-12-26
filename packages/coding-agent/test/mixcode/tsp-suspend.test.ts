import { normalizeTspCapabilities, TspTerminalAdapter, TuiTspRenderer } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { type TspBridgeHost, TspInteractiveBridge } from "../../src/modes/interactive/mixcode/tsp/bridge.ts";

type FakeUi = {
	start: () => void;
	stop: () => void;
	requestRender: (force?: boolean) => void;
};

type HandleCtrlZThis = {
	ui: FakeUi;
	tspHost?: { handleCtrlZ: () => boolean };
};

type ProcessSignalHandler = () => void;

type InteractiveModePrototypeWithHandleCtrlZ = {
	handleCtrlZ(this: HandleCtrlZThis): void;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown;

function callHandleCtrlZ(context: HandleCtrlZThis): void {
	(interactiveModePrototype as InteractiveModePrototypeWithHandleCtrlZ).handleCtrlZ.call(context);
}

describe("TSP Ctrl+Z suspend and resume", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("delegates Ctrl+Z to tspHost when TSP handles suspend", () => {
		const ui: FakeUi = {
			start: vi.fn(),
			stop: vi.fn(),
			requestRender: vi.fn(),
		};
		const tspHandleCtrlZ = vi.fn(() => true);
		const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

		callHandleCtrlZ({ ui, tspHost: { handleCtrlZ: tspHandleCtrlZ } });

		expect(tspHandleCtrlZ).toHaveBeenCalledTimes(1);
		expect(ui.stop).not.toHaveBeenCalled();
		expect(processKillSpy).not.toHaveBeenCalled();
	});

	test("drains TSP suspend acks before sending SIGTSTP and resumes on SIGCONT", async () => {
		let written = "";
		let onInput: ((data: string) => void) | undefined;
		const inner = {
			columns: 80,
			rows: 24,
			kittyProtocolActive: false,
			start: (input: (data: string) => void) => {
				onInput = input;
			},
			stop: vi.fn(),
			drainInput: vi.fn(async () => {}),
			write: (data: string) => {
				written += data;
			},
			moveBy: () => {},
			hideCursor: () => {},
			showCursor: () => {},
			clearLine: () => {},
			clearFromCursor: () => {},
			clearScreen: () => {},
			setTitle: () => {},
			setProgress: () => {},
			setProgramStatus: () => {},
		};
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, term: "tern", apc: 65536, credits: 2, cols: 80 }),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, { surfaceId: "mpi-main" });
		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
		} as unknown as TspBridgeHost);
		renderer.start();
		bridge.attachIfActive();

		let sigcontHandler: ProcessSignalHandler | undefined;
		const keepAliveHandle = setTimeout(() => undefined, 0);
		clearTimeout(keepAliveHandle);
		vi.spyOn(globalThis, "setInterval").mockReturnValue(keepAliveHandle);
		vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
		vi.spyOn(process, "on").mockImplementation(
			((_event: string, _listener: () => void) => process) as typeof process.on,
		);
		vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
			if (event === "SIGCONT") sigcontHandler = listener;
			return process;
		}) as typeof process.once);
		vi.spyOn(process, "removeListener").mockImplementation(
			((_event: string, _listener: () => void) => process) as typeof process.removeListener,
		);
		const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		const onAfterResume = vi.fn();
		const requestRenderSpy = vi.spyOn(renderer, "requestRender");

		expect(bridge.handleCtrlZ({ isShuttingDown: () => false, onAfterResume })).toBe(true);
		expect(written).toContain('["suspend"]');
		expect(processKillSpy).not.toHaveBeenCalled();

		// Emit suspend ack while demux is still attached, matching Tern's reply.
		onInput?.('\x1b_tsp;e;{"ev":"ack","sf":"mpi-main","s":1}\x1b\\');
		await new Promise((resolve) => setTimeout(resolve, 60));

		expect(processKillSpy).toHaveBeenCalledWith(0, "SIGTSTP");
		expect(sigcontHandler).toBeDefined();

		sigcontHandler?.();
		expect(written).toContain('["resume"]');
		expect(onAfterResume).toHaveBeenCalledTimes(1);
		expect(requestRenderSpy).toHaveBeenCalledWith(true);
		renderer.stop();
	});

	test("skips SIGTSTP when renderer stops during drain or shutdown begins", async () => {
		const inner = {
			columns: 80,
			rows: 24,
			kittyProtocolActive: false,
			start: () => {},
			stop: vi.fn(),
			drainInput: vi.fn(async () => {}),
			write: () => {},
			moveBy: () => {},
			hideCursor: () => {},
			showCursor: () => {},
			clearLine: () => {},
			clearFromCursor: () => {},
			clearScreen: () => {},
			setTitle: () => {},
			setProgress: () => {},
			setProgramStatus: () => {},
		};
		const adapter = new TspTerminalAdapter(inner, {
			capabilities: normalizeTspCapabilities({ r: "hello", v: 1, term: "tern", apc: 65536, credits: 2, cols: 80 }),
		});
		const renderer = new TuiTspRenderer(adapter, false, undefined, { surfaceId: "mpi-main" });
		const bridge = new TspInteractiveBridge({
			getUi: () => renderer,
		} as unknown as TspBridgeHost);
		renderer.start();
		bridge.attachIfActive();

		const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		vi.spyOn(bridge, "suspendForExternalCommand").mockResolvedValueOnce(false);
		expect(bridge.handleCtrlZ({ isShuttingDown: () => false })).toBe(true);
		await Promise.resolve();
		await Promise.resolve();
		expect(processKillSpy).not.toHaveBeenCalled();

		let shuttingDown = false;
		vi.spyOn(bridge, "suspendForExternalCommand").mockImplementationOnce(async () => {
			shuttingDown = true;
			return true;
		});
		expect(bridge.handleCtrlZ({ isShuttingDown: () => shuttingDown })).toBe(true);
		await Promise.resolve();
		await Promise.resolve();
		expect(processKillSpy).not.toHaveBeenCalled();
		renderer.stop();
	});
});
