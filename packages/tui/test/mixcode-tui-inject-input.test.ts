import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Component } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

describe("TUI injectInput and renderVisibleOverlays", () => {
	it("routes injectInput through input listeners and the focused component", () => {
		const terminal = new VirtualTerminal(80, 24);
		const tui = new TuiMainScreen(terminal);
		const received: string[] = [];
		const target: Component = {
			render: () => ["input"],
			invalidate: () => {},
			handleInput: (data) => {
				received.push(data);
			},
		};
		tui.addChild(target);
		tui.setFocus(target);

		const removeListener = tui.addInputListener((data) => {
			if (data === "x") return { consume: true };
			if (data === "a") return { data: "A" };
			return undefined;
		});

		tui.injectInput("x");
		tui.injectInput("a");
		tui.injectInput("\r");
		removeListener();

		assert.deepEqual(received, ["A", "\r"]);
	});

	it("renders visible overlays and skips hidden overlays", () => {
		const terminal = new VirtualTerminal(80, 24);
		const tui = new TuiMainScreen(terminal);
		const visibleOverlay: Component = {
			render: (width) => [`overlay:${width}`],
			invalidate: () => {},
		};
		const hiddenOverlay: Component = {
			render: () => ["hidden"],
			invalidate: () => {},
		};

		const h1 = tui.showOverlay(visibleOverlay);
		const h2 = tui.showOverlay(hiddenOverlay);
		h2.setHidden(true);

		assert.deepEqual(tui.renderVisibleOverlays(100), ["overlay:100"]);

		h1.hide();
		assert.deepEqual(tui.renderVisibleOverlays(100), []);
	});
});
