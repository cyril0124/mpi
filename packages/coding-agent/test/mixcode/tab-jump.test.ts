import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { tabColorPaint } from "../../src/modes/interactive/components/mixcode/multi-tab/tab-bar.ts";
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
	it("renders the /color assignment on the tab title without overriding its contrast with status foreground", () => {
		const jump = new TabJumpComponent(
			[
				{ id: "tab-1", title: "colored", status: "error", unread: false, color: "cyan" },
				{ id: "tab-2", title: "plain", status: "idle", unread: false },
			],
			"tab-1",
			5,
			() => {},
			() => {},
		);
		const rendered = jump.render(80);
		const coloredRow = rendered.find((line) => stripTerminalSequences(line).includes("colored"));
		const plainRow = rendered.find((line) => stripTerminalSequences(line).includes("plain"));
		const cyanPaint = tabColorPaint("cyan")("colored");
		const openIndex = cyanPaint.indexOf("colored");
		const cyanPrefix = cyanPaint.slice(0, openIndex);

		expect(coloredRow).toBeDefined();
		expect(plainRow).toBeDefined();
		expect(coloredRow).toContain(`${cyanPrefix}colored`);
		expect(plainRow).not.toContain(cyanPrefix);

		jump.handleInput("col");
		const filteredRow = jump.render(80).find((line) => stripTerminalSequences(line).includes("colored"));
		expect(filteredRow).toBeDefined();
		expect(filteredRow).toContain(`${cyanPrefix}ored`);
		expect(filteredRow).not.toContain(`${cyanPrefix}colored`);
	});
});
