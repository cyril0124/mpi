import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import {
	TabJumpComponent,
	type TabJumpEntry,
} from "../../src/modes/interactive/components/mixcode/multi-tab/tab-jump.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

function plain(lines: string[]): string {
	return lines.map((line) => stripTerminalSequences(line)).join("\n");
}

describe("TabJumpComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("filters with Kitty CSI-u and modifyOtherKeys shifted characters, Shift+Backspace, and ignores C1 controls", () => {
		const entries: TabJumpEntry[] = [
			{ id: "tab-1", title: "API:Server", status: "idle", unread: false },
			{ id: "tab-2", title: "notes", status: "idle", unread: false },
		];
		const activated: string[] = [];
		const jump = new TabJumpComponent(
			entries,
			"tab-1",
			10,
			(id) => activated.push(id),
			() => {},
		);

		jump.handleInput("\x1b[65;2u"); // Kitty CSI-u Shift+A -> "A"
		jump.handleInput("\x1b[27;2;80~"); // modifyOtherKeys Shift+P -> "P"
		jump.handleInput("\x1b[27;2;58~"); // modifyOtherKeys ":"
		jump.handleInput("\u0085"); // C1 control must be ignored
		let rendered = plain(jump.render(80));
		expect(rendered).toContain("AP:");
		expect(rendered).toContain("API:Server");
		expect(rendered).not.toContain("notes");

		jump.handleInput("\x1b[127;2u"); // Kitty Shift+Backspace
		jump.handleInput("\x1b[27;2;127~"); // modifyOtherKeys Shift+Backspace
		jump.handleInput("\x7f"); // Backspace
		rendered = plain(jump.render(80));
		expect(rendered).toContain("API:Server");
		expect(rendered).toContain("notes");

		jump.handleInput("\r");
		expect(activated).toEqual(["tab-1"]);
	});
});
