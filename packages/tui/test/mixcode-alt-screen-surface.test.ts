import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HStack } from "../src/components/h-stack.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { type Component, Container } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const VIEWPORT_WIDTH = 80;
const VIEWPORT_HEIGHT = 16;
const NARROW_WIDTH = 40;

function buildFullscreenLayout(options: { inlineText: () => string; panelText: string; dockText: string }): VStack {
	const tabBar = new Text("TAB-BAR\n────────────────────", 0, 0);

	const document = new Container();
	document.addChild(new Text("Transcript line 1", 0, 0));
	document.addChild(new Text("Transcript line 2", 0, 0));
	const dynamicInlineWidget: Component = {
		render: () => [`INLINE-WIDGET: ${options.inlineText()}`],
		invalidate: () => {},
	};
	document.addChild(dynamicInlineWidget);

	const scrollView = new ScrollView(document, { follow: "end", primary: true });
	const sidePanel: Component = {
		render: () => [`│ ${options.panelText}`],
		invalidate: () => {},
	};
	const content = new HStack(
		[
			{ component: scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: sidePanel, basis: "auto", grow: 0, shrink: 0, minSize: 0 },
		],
		{ gap: 1 },
	);

	const dock = new VStack([
		{ component: new Text(options.dockText, 0, 0), shrink: 1, minSize: 0 },
		{ component: new Text("EDITOR-PROMPT", 0, 0), shrink: 1, minSize: 1 },
		{ component: new Text("FOOTER-BAR", 0, 0), shrink: 1, minSize: 0 },
	]);
	const viewportRoot = new VStack([
		{ component: content, basis: 0, grow: 1, shrink: 1, minSize: 1 },
		{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
	]);

	return new VStack([
		{ component: tabBar, basis: "auto", grow: 0, shrink: 1, minSize: 0 },
		{ component: viewportRoot, basis: 0, grow: 1, shrink: 1, minSize: 1 },
	]);
}

describe("TUI renderLiveSurface", () => {
	it("captures the fullscreen viewport layout including flex scroll body, widgets, editor, and footer", () => {
		const terminal = new VirtualTerminal(VIEWPORT_WIDTH, VIEWPORT_HEIGHT);
		const tui = new TuiAltScreen(terminal);
		let inlineState = "STATE-V1";
		const layoutRoot = buildFullscreenLayout({
			inlineText: () => inlineState,
			panelText: "SIDE-PANEL",
			dockText: "DOCK-WIDGET",
		});
		tui.setLayoutRoot(layoutRoot);

		// Baseline: layoutRoot.render(width) has no viewport height, so flex children collapse.
		const collapsedText = stripTerminalSequences(tui.render(VIEWPORT_WIDTH).join("\n"));
		assert.match(collapsedText, /TAB-BAR/);
		assert.doesNotMatch(collapsedText, /INLINE-WIDGET/);

		// Pre-start snapshot lays out at the terminal height.
		const preStartText = stripTerminalSequences(tui.renderLiveSurface(VIEWPORT_WIDTH).join("\n"));
		assert.match(preStartText, /TAB-BAR/);
		assert.match(preStartText, /Transcript line 2/);
		assert.match(preStartText, /INLINE-WIDGET: STATE-V1/);
		assert.match(preStartText, /SIDE-PANEL/);
		assert.match(preStartText, /DOCK-WIDGET/);
		assert.match(preStartText, /EDITOR-PROMPT/);
		assert.match(preStartText, /FOOTER-BAR/);

		tui.start();
		try {
			const overlay: Component = {
				render: () => ["OVERLAY-MODAL"],
				invalidate: () => {},
			};
			tui.showOverlay(overlay);

			// Active snapshot flushes mutated state and excludes overlays so renderVisibleOverlays stays separate.
			inlineState = "STATE-V2";
			const liveLines = tui.renderLiveSurface(VIEWPORT_WIDTH);
			assert.equal(liveLines.length, VIEWPORT_HEIGHT);
			const liveText = stripTerminalSequences(liveLines.join("\n"));
			assert.match(liveText, /INLINE-WIDGET: STATE-V2/);
			assert.match(liveText, /SIDE-PANEL/);
			assert.match(liveText, /EDITOR-PROMPT/);
			assert.doesNotMatch(liveText, /OVERLAY-MODAL/);
			assert.match(stripTerminalSequences(tui.renderVisibleOverlays(100).join("\n")), /OVERLAY-MODAL/);

			// Narrow width lays out a standalone frame bounded by the requested column count.
			const narrowLines = tui.renderLiveSurface(NARROW_WIDTH);
			assert.equal(narrowLines.length, VIEWPORT_HEIGHT);
			for (const line of narrowLines) {
				assert.ok(
					visibleWidth(line) <= NARROW_WIDTH,
					`expected line width <= ${NARROW_WIDTH}, got ${visibleWidth(line)}`,
				);
			}
			const narrowText = stripTerminalSequences(narrowLines.join("\n"));
			assert.match(narrowText, /INLINE-WIDGET: STATE-V2/);
			assert.match(narrowText, /FOOTER-BAR/);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("preserves regular TuiMainScreen rendering via renderLiveSurface", () => {
		const terminal = new VirtualTerminal(VIEWPORT_WIDTH, 12);
		const tui = new TuiMainScreen(terminal);
		tui.addChild(new Text("MAIN-HEADER", 0, 0));
		tui.addChild(new Text("MAIN-WIDGET", 0, 0));
		tui.addChild(new Text("MAIN-FOOTER", 0, 0));

		const text = stripTerminalSequences(tui.renderLiveSurface(VIEWPORT_WIDTH).join("\n"));
		assert.match(text, /MAIN-HEADER/);
		assert.match(text, /MAIN-WIDGET/);
		assert.match(text, /MAIN-FOOTER/);
	});
});
