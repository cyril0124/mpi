import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
	type CommandSource,
	collectSlashCommands,
	type TabArgumentOption,
} from "../../src/modes/interactive/mixcode/command-list.ts";

/**
 * Argument completions, driven through the real autocomplete provider: the
 * editor text goes in, the items the user would see come out. This is the only
 * place that checks the command names in `command-list.ts` still match the
 * builtins, since a renamed command silently drops its completions.
 */

const TABS: TabArgumentOption[] = [
	{ index: 1, title: "Agent-01", description: "idle · active" },
	{ index: 2, title: "Fix tab", description: "running" },
];

function makeSource(
	tabs: TabArgumentOption[] = TABS,
	widgets: string[] = [],
	models: Array<{ id: string; provider: string; name?: string; label?: string; rank?: number }> = [],
	savedLayouts: Array<{ name: string; path: string; tabCount: number; savedAt: string }> = [],
): CommandSource {
	const session = {
		scopedModels: [],
		modelRuntime: { getAvailableSnapshot: () => models },
		promptTemplates: [],
		extensionRunner: { getRegisteredCommands: () => [] },
		resourceLoader: { getSkills: () => ({ skills: [] }) },
	} as unknown as CommandSource["session"];
	const settingsManager = {
		getEnableSkillCommands: () => false,
	} as unknown as CommandSource["settingsManager"];
	return {
		session,
		settingsManager,
		skillCommands: new Map(),
		describe: (description) => description,
		loginProviders: () => [],
		tabArguments: () => tabs,
		widgetKeys: () => widgets,
		savedTabLayouts: () => savedLayouts,
	};
}

function complete(
	text: string,
	source: CommandSource = makeSource(),
): Promise<{ items: { value: string; label: string; description?: string }[] } | null> {
	const provider = new CombinedAutocompleteProvider(collectSlashCommands(source), process.cwd(), null);
	return provider.getSuggestions([text], 0, text.length, { signal: new AbortController().signal });
}

async function values(text: string, source?: CommandSource): Promise<string[] | null> {
	const suggestions = await complete(text, source);
	return suggestions?.items.map((item) => item.value) ?? null;
}

/** Rank within the candidates is the fuzzy scorer's business; membership is not. */
async function valueSet(text: string, source?: CommandSource): Promise<string[] | null> {
	return (await values(text, source))?.sort() ?? null;
}

describe("builtin argument completions", () => {
	it("completes /color with the named tab colors and clear", async () => {
		expect(await valueSet("/color r")).toEqual(["clear", "gray", "green", "red"]);
		expect(await valueSet("/color cl")).toEqual(["clear"]);
	});

	it("returns nothing for an unknown /color argument", async () => {
		expect(await values("/color zzz")).toBeNull();
	});

	it("completes only the supported /keep-alive arguments", async () => {
		expect(await values("/keep-alive ")).toEqual(["on", "off", "list"]);
		expect(await values("/keep-alive li")).toEqual(["list"]);
		expect(await values("/keep-alive invalid")).toBeNull();
	});

	it("completes /tab with open tab titles", async () => {
		expect(await values("/tab ")).toEqual(["Agent-01", "Fix tab"]);
		expect(await values("/tab fix")).toEqual(["Fix tab"]);
	});

	it("completes the confirmation argument of /close-session", async () => {
		expect(await valueSet("/close-session ")).toEqual(["y", "yes"]);
	});

	it("completes /delete-session with open tabs and skip-confirmation flags", async () => {
		expect(await values("/delete-session ")).toEqual(["Agent-01", "Fix tab", "--yes", "yes", "y"]);
		expect(await complete("/delete-session fix")).toMatchObject({
			items: [{ value: "Fix tab", label: "2. Fix tab", description: "running" }],
		});
		expect(await values("/delete-session 2")).toEqual(["Fix tab"]);
		expect(await values("/delete-session --yes ")).toEqual(["--yes Agent-01", "--yes Fix tab"]);
		expect(await complete("/delete-session -y fix")).toMatchObject({
			items: [{ value: "-y Fix tab", label: "2. Fix tab", description: "running" }],
		});
		expect(await valueSet("/delete-session y")).toEqual(["--yes", "y", "yes"]);
	});

	it("keeps /delete-session confirmation completions when multi-tab is unavailable", async () => {
		expect(await values("/delete-session ", makeSource([]))).toEqual(["--yes", "yes", "y"]);
		expect(await values("/delete-session --yes ", makeSource([]))).toBeNull();
	});

	it("leaves commands without candidates alone", async () => {
		expect(await values("/bug ")).toBeNull();
	});

	it("completes /rename with the live tab title without rebuilding commands", () => {
		let title: string | undefined = "Agent-01";
		const commands = collectSlashCommands({ ...makeSource(), activeTabTitle: () => title });
		const rename = commands.find((command) => command.name === "rename")!;
		expect(rename.getArgumentCompletions!("")).toEqual([{ value: "Agent-01", label: "Agent-01" }]);
		title = "Fix tab";
		expect(rename.getArgumentCompletions!("fix")).toEqual([{ value: "Fix tab", label: "Fix tab" }]);
		expect(rename.getArgumentCompletions!("agent")).toBeNull();
		title = undefined;
		expect(rename.getArgumentCompletions!("")).toBeNull();
	});

	it("drops tab completions when multi-tab is unavailable", async () => {
		expect(await values("/tab ", makeSource([]))).toBeNull();
	});

	it("completes /load-tabs with saved layout files in .pi/", async () => {
		const source = makeSource(
			TABS,
			[],
			[],
			[
				{
					name: "dev.tabs.json",
					path: "/repo/.pi/dev.tabs.json",
					tabCount: 3,
					savedAt: "2026-12-11T06:00:00.000Z",
				},
				{
					name: "debug.tabs.json",
					path: "/repo/.pi/debug.tabs.json",
					tabCount: 1,
					savedAt: "2026-12-10T06:00:00.000Z",
				},
			],
		);
		expect(await values("/load-tabs ", source)).toEqual(["dev.tabs.json", "debug.tabs.json"]);
		expect(await values("/load-tabs dev", source)).toEqual(["dev.tabs.json"]);
		expect(await values("/load-tabs ", makeSource())).toBeNull();
	});

	it("ranks and labels /model and /compact completions using model rank and label", async () => {
		const source = makeSource(
			TABS,
			[],
			[
				{ id: "qwen3-8b-draft", provider: "llama.cpp", name: "Qwen3 8B Draft", label: "draft for qwen3", rank: 4 },
				{ id: "qwen3-8b", provider: "llama.cpp", name: "Qwen3 8B", label: "models-dir", rank: 1 },
				{ id: "claude-sonnet", provider: "anthropic", name: "Claude Sonnet" },
			],
		);

		const modelResult = await complete("/model qwen3", source);
		expect(modelResult?.items).toEqual([
			{ value: "llama.cpp/qwen3-8b", label: "qwen3-8b", description: "llama.cpp · models-dir" },
			{ value: "llama.cpp/qwen3-8b-draft", label: "qwen3-8b-draft", description: "llama.cpp · draft for qwen3" },
		]);

		const labelSearch = await complete("/model models-dir", source);
		expect(labelSearch?.items.map((item) => item.value)).toEqual(["llama.cpp/qwen3-8b"]);

		const compactResult = await complete("/compact qwen3", source);
		expect(compactResult?.items.map((item) => item.value)).toEqual([
			"llama.cpp/qwen3-8b",
			"llama.cpp/qwen3-8b-draft",
		]);
		expect(await complete("/model claude", source)).toMatchObject({
			items: [{ value: "anthropic/claude-sonnet", label: "claude-sonnet", description: "anthropic" }],
		});
	});
});
