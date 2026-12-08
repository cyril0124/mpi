import { describe, expect, it } from "vitest";
import { encodeSendKeys } from "../../src/cli/mixcode/ctl-keys.ts";

describe("ctl-keys", () => {
	it("encodes named keys, ctrl sequences, meta sequences, and literal mode", () => {
		expect(encodeSendKeys(["Enter"])).toBe("\r");
		expect(encodeSendKeys(["Escape"])).toBe("\x1b");
		expect(encodeSendKeys(["Esc", "Tab", "BSpace", "Space"])).toBe("\x1b\t\x7f ");
		expect(encodeSendKeys(["Up", "Down", "Right", "Left"])).toBe("\x1b[A\x1b[B\x1b[C\x1b[D");
		expect(encodeSendKeys(["C-c", "C-p", "C-Space"])).toBe("\x03\x10\x00");
		expect(encodeSendKeys(["M-x", "M-Enter"])).toBe("\x1bx\x1b\r");
		expect(encodeSendKeys(["hello", "Enter"])).toBe("hello\r");
		expect(encodeSendKeys(["Enter", "C-c"], { literal: true })).toBe("EnterC-c");
	});

	it("rejects unknown ctrl tokens", () => {
		expect(() => encodeSendKeys(["C-1"])).toThrow(/Unknown send-keys token/);
		expect(() => encodeSendKeys(["C-foo"])).toThrow(/Unknown send-keys token/);
	});
});
