import { normalizeTspCapabilities, TspTerminalAdapter, TuiTspRenderer } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { type TspBridgeHost, TspInteractiveBridge } from "../src/modes/interactive/mixcode/tsp/bridge.ts";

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

function callHandleCtrlZ(context: HandleCtrlZThis): void {
	(interactiveModePrototype as InteractiveModePrototypeWithHandleCtrlZ).handleCtrlZ.call(context);
}

const interactiveModePrototype = InteractiveMode.prototype as unknown;

describe("InteractiveMode.handleCtrlZ", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("shows a status message and skips suspend on Windows", () => {
		const ui: FakeUi = {
			start: vi.fn(),
			stop: vi.fn(),
			requestRender: vi.fn(),
		};
		const showStatus = vi.fn();
		const context: HandleCtrlZThis & { showStatus: (message: string) => void } = { ui, showStatus };
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", {
			configurable: true,
			value: "win32",
		});
		const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
		const processOnSpy = vi.spyOn(process, "on");
		const processOnceSpy = vi.spyOn(process, "once");
		const processKillSpy = vi.spyOn(process, "kill");

		try {
			callHandleCtrlZ(context);
		} finally {
			if (platformDescriptor) {
				Object.defineProperty(process, "platform", platformDescriptor);
			}
		}

		expect(showStatus).toHaveBeenCalledWith("Suspend to background is not supported on Windows");
		expect(ui.stop).not.toHaveBeenCalled();
		expect(setIntervalSpy).not.toHaveBeenCalled();
		expect(processOnSpy).not.toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(processOnceSpy).not.toHaveBeenCalledWith("SIGCONT", expect.any(Function));
		expect(processKillSpy).not.toHaveBeenCalled();
	});

	test("keeps the process alive while suspended and restores the TUI on SIGCONT", () => {
		const ui: FakeUi = {
			start: vi.fn(),
			stop: vi.fn(),
			requestRender: vi.fn(),
		};
		const context: HandleCtrlZThis = { ui };
		const keepAliveHandle = setTimeout(() => undefined, 0);
		clearTimeout(keepAliveHandle);

		let sigintHandler: ProcessSignalHandler | undefined;
		let sigcontHandler: ProcessSignalHandler | undefined;

		const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(keepAliveHandle);
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
		const processOnSpy = vi.spyOn(process, "on").mockImplementation(((event: string, listener: () => void) => {
			if (event === "SIGINT") {
				sigintHandler = listener;
			}
			return process;
		}) as typeof process.on);
		const processOnceSpy = vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
			if (event === "SIGCONT") {
				sigcontHandler = listener;
			}
			return process;
		}) as typeof process.once);
		const removeListenerSpy = vi
			.spyOn(process, "removeListener")
			.mockImplementation(((_event: string, _listener: () => void) => process) as typeof process.removeListener);
		const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

		callHandleCtrlZ(context);

		expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 2 ** 30);
		expect(processOnSpy).toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(processOnceSpy).toHaveBeenCalledWith("SIGCONT", expect.any(Function));
		expect(ui.stop).toHaveBeenCalledTimes(1);
		expect(processKillSpy).toHaveBeenCalledWith(0, "SIGTSTP");
		expect(sigintHandler).toBeDefined();
		expect(sigcontHandler).toBeDefined();

		sigcontHandler?.();

		expect(clearIntervalSpy).toHaveBeenCalledWith(keepAliveHandle);
		expect(removeListenerSpy).toHaveBeenCalledWith("SIGINT", sigintHandler);
		expect(ui.start).toHaveBeenCalledTimes(1);
		expect(ui.requestRender).toHaveBeenCalledWith(true);
	});

	test("cleans up the temporary handlers if suspension fails", () => {
		const ui: FakeUi = {
			start: vi.fn(),
			stop: vi.fn(),
			requestRender: vi.fn(),
		};
		const context: HandleCtrlZThis = { ui };
		const keepAliveHandle = setTimeout(() => undefined, 0);
		clearTimeout(keepAliveHandle);
		const suspendError = new Error("suspend failed");

		const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(keepAliveHandle);
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
		vi.spyOn(process, "on").mockImplementation(
			((_event: string, _listener: () => void) => process) as typeof process.on,
		);
		const removeListenerSpy = vi
			.spyOn(process, "removeListener")
			.mockImplementation(((_event: string, _listener: () => void) => process) as typeof process.removeListener);
		vi.spyOn(process, "once").mockImplementation(
			((_event: string, _listener: () => void) => process) as typeof process.once,
		);
		vi.spyOn(process, "kill").mockImplementation(() => {
			throw suspendError;
		});

		expect(() => callHandleCtrlZ(context)).toThrow(suspendError);
		expect(ui.stop).toHaveBeenCalledTimes(1);
		expect(setIntervalSpy).toHaveBeenCalledTimes(1);
		expect(clearIntervalSpy).toHaveBeenCalledWith(keepAliveHandle);
		expect(removeListenerSpy).toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(ui.start).not.toHaveBeenCalled();
		expect(ui.requestRender).not.toHaveBeenCalled();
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
