/**
 * The one list of commands the interactive UI can run, read by the editor's `/`
 * autocomplete and by the command palette so the two cannot drift apart.
 *
 * `CommandSource` is what the list needs from the interactive mode: the session,
 * settings, the skill-command map it fills in, and the helpers the mode owns
 * (command descriptions, login providers, and the tab and widget argument lists).
 */
import { type AutocompleteItem, fuzzyFilter, type SlashCommand } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import { FOLLOW_UP_BATCH_FLAG } from "../../../core/mixcode/follow-up/runtime-follow-up-queue.ts";
import { HOME_LAUNCHER_SLASH_COMMANDS } from "../../../core/mixcode/home/home-state.ts";
import type { SavedTabLayoutSummary } from "../../../core/mixcode/multi-tab/tab-layout-file.ts";
import { TAB_COLOR_NAMES } from "../../../core/mixcode/multi-tab/types.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../../core/slash-commands.ts";
import type { SourceInfo } from "../../../core/source-info.ts";
import type { AuthSelectorProvider } from "../components/oauth-selector.ts";
import { formatAuthSelectorProviderType } from "../components/oauth-selector.ts";
import { getModelSearchPenalty, getModelSearchText } from "../model-search.ts";

export type CommandSource = {
	session: AgentSession;
	settingsManager: AgentSession["settingsManager"];
	skillCommands: Map<string, string>;
	/** Describe a template, extension or skill command, tagging where it came from. */
	describe(description: string | undefined, sourceInfo?: SourceInfo): string | undefined;
	/** Providers offered as `/login` argument completions. */
	loginProviders(): AuthSelectorProvider[];
	/** Open agent tabs offered as `/tab` argument completions; empty without multi-tab. */
	tabArguments(): TabArgumentOption[];
	activeTabTitle?(): string | undefined;
	/** Widget keys of the active tab, offered as `/widgets` argument completions. */
	widgetKeys(): string[];
	/** Saved tab layout files in `<workdir>/.pi/`, offered as `/load-tabs` argument completions. */
	savedTabLayouts?(): SavedTabLayoutSummary[];
	/** When true, restrict commands to the MixCode Home launch allowlist. */
	homeLauncher?: boolean;
};

/** One open agent tab offered as a `/tab` argument completion. */
export type TabArgumentOption = {
	/** 1-based position matching the `/tab <index>` form. */
	index: number;
	title: string;
	/** Short descriptor shown beside the title, e.g. `running · active`. */
	description?: string;
};

type LoginProviderCompletionOption = {
	id: string;
	name: string;
	authTypes: AuthSelectorProvider["authType"][];
	subscription?: boolean;
};

const AUTH_TYPE_ORDER = { oauth: 0, api_key: 1 } satisfies Record<AuthSelectorProvider["authType"], number>;

function createFuzzyAutocompleteItems<T>(
	items: T[],
	prefix: string,
	getSearchText: (item: T) => string,
	toAutocompleteItem: (item: T) => AutocompleteItem,
	getPenalty?: (item: T) => number,
): AutocompleteItem[] | null {
	const filtered = fuzzyFilter(items, prefix, getSearchText, getPenalty);
	if (filtered.length === 0) return null;
	return filtered.map(toAutocompleteItem);
}

/**
 * Attach a plain string-list completion to each named command. `values` is read
 * per keystroke, so the offered values always reflect current state. Throws
 * when a name is not a builtin, so a renamed command fails loudly instead of
 * silently losing its completions.
 */
function attachValueCompletions(commands: SlashCommand[], names: readonly string[], values: () => string[]): void {
	for (const name of names) {
		const command = commands.find((candidate) => candidate.name === name);
		if (!command) throw new Error(`Unknown slash command: ${name}`);
		command.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
			createFuzzyAutocompleteItems(
				values(),
				prefix,
				(value) => value,
				(value) => ({ value, label: value }),
			);
	}
}

const DELETE_SESSION_SKIP_FLAG_WITH_TARGET = /^(--yes|-y)\s+(.*)$/iu;
const DELETE_SESSION_CONFIRM_OPTIONS: readonly AutocompleteItem[] = [
	{ value: "--yes", label: "--yes", description: "Skip confirmation" },
	{ value: "yes", label: "yes", description: "Skip confirmation for active tab" },
	{ value: "y", label: "y", description: "Skip confirmation for active tab" },
];

/**
 * `/delete-session` arguments: an optional `--yes`/`-y` skip flag followed by an open tab,
 * or a bare `yes`/`y` to skip confirmation on the active tab.
 */
function deleteSessionArgumentCompletions(
	tabs: readonly TabArgumentOption[],
	prefix: string,
): AutocompleteItem[] | null {
	const normalized = prefix.trimStart();
	const flagMatch = DELETE_SESSION_SKIP_FLAG_WITH_TARGET.exec(normalized);
	if (flagMatch) {
		const flag = flagMatch[1]!.toLowerCase();
		const targetPrefix = flagMatch[2] ?? "";
		return createFuzzyAutocompleteItems(
			[...tabs],
			targetPrefix,
			(tab) => `${tab.index} ${tab.title}`,
			(tab) => ({
				value: `${flag} ${tab.title}`,
				label: `${tab.index}. ${tab.title}`,
				...(tab.description && { description: tab.description }),
			}),
		);
	}

	const candidates: Array<{ searchText: string; item: AutocompleteItem }> = [
		...tabs.map((tab) => ({
			searchText: `${tab.index} ${tab.title}`,
			item: {
				value: tab.title,
				label: `${tab.index}. ${tab.title}`,
				...(tab.description && { description: tab.description }),
			},
		})),
		...DELETE_SESSION_CONFIRM_OPTIONS.map((item) => ({
			searchText: item.value,
			item,
		})),
	];

	return createFuzzyAutocompleteItems(
		candidates,
		normalized,
		(candidate) => candidate.searchText,
		(candidate) => candidate.item,
	);
}

/**
 * `/widgets` actions, in the order the bare argument list offers them.
 */
const WIDGET_ACTIONS = ["expand", "collapse", "toggle"] as const;

/** The action names as a regex alternation, so both matchers stay in sync with the list. */
const WIDGET_ACTION_ALTERNATION = WIDGET_ACTIONS.join("|");

const WIDGET_ACTION_WITH_KEY = new RegExp(`^(${WIDGET_ACTION_ALTERNATION})\\s+(.*)$`, "u");
const WIDGET_ACTION_ALONE = new RegExp(`^(${WIDGET_ACTION_ALTERNATION})\\s*$`, "u");

const WIDGET_ACTION_DESCRIPTIONS: Record<(typeof WIDGET_ACTIONS)[number], string> = {
	expand: "Expand widgets",
	collapse: "Collapse widgets",
	toggle: "Toggle widgets",
};

/**
 * `/widgets` arguments: an action, then an exact widget key. A key is offered for
 * every action once one is typed; with no action typed, the actions come first.
 */
function widgetArgumentCompletions(widgetKeys: readonly string[], prefix: string): AutocompleteItem[] {
	const normalized = prefix.trimStart();
	const actionMatch = WIDGET_ACTION_WITH_KEY.exec(normalized);
	if (actionMatch) {
		const keyPrefix = actionMatch[2]?.toLowerCase() ?? "";
		return widgetKeys
			.filter((key) => key.toLowerCase().startsWith(keyPrefix))
			.map((key) => ({ value: `${actionMatch[1]} ${key}`, label: key }));
	}
	if (WIDGET_ACTION_ALONE.test(normalized)) {
		return widgetKeys.map((key) => ({ value: `${normalized.trim()} ${key}`, label: key }));
	}
	return WIDGET_ACTIONS.map((action) => ({
		value: action,
		label: action,
		description: WIDGET_ACTION_DESCRIPTIONS[action],
	})).filter((item) => item.value.startsWith(normalized.toLowerCase()));
}

function getLoginProviderCompletionOptions(
	providerOptions: readonly AuthSelectorProvider[],
): LoginProviderCompletionOption[] {
	const byId = new Map<string, LoginProviderCompletionOption>();
	for (const provider of providerOptions) {
		const existing = byId.get(provider.id);
		if (existing) {
			if (!existing.authTypes.includes(provider.authType)) {
				existing.authTypes.push(provider.authType);
				existing.authTypes.sort((a, b) => AUTH_TYPE_ORDER[a] - AUTH_TYPE_ORDER[b]);
			}
			continue;
		}
		byId.set(provider.id, {
			id: provider.id,
			name: provider.name,
			authTypes: [provider.authType],
			subscription: provider.subscription,
		});
	}
	return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function getLoginProviderSearchText(provider: LoginProviderCompletionOption): string {
	const authTypes = provider.authTypes
		.map((authType) => `${authType} ${formatAuthSelectorProviderType(authType)}`)
		.join(" ");
	return `${provider.id} ${provider.name} ${authTypes}`;
}

function formatLoginProviderCompletionDescription(provider: LoginProviderCompletionOption): string {
	const authTypes = provider.authTypes.map((t) => formatAuthSelectorProviderType(t, provider.subscription)).join("/");
	return provider.name === provider.id ? authTypes : `${provider.name} · ${authTypes}`;
}

/**
 * Every command the UI can run: builtins, prompt templates, extension commands
 * (never shadowing a builtin) and skill commands.
 */
export function collectSlashCommands(source: CommandSource): SlashCommand[] {
	const slashCommands: SlashCommand[] = BUILTIN_SLASH_COMMANDS.map((command) => ({
		name: command.name,
		description: command.description,
		...(command.argumentHint && { argumentHint: command.argumentHint }),
	}));

	for (const name of ["model", "compact"]) {
		const command = slashCommands.find((candidate) => candidate.name === name);
		if (!command) continue;
		command.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
			if (name === "compact" && /\s/.test(prefix.trimStart())) return null;
			const models =
				source.session.scopedModels.length > 0
					? source.session.scopedModels.map((s) => s.model)
					: source.session.modelRuntime.getAvailableSnapshot();

			return createFuzzyAutocompleteItems(
				[...models],
				prefix,
				getModelSearchText,
				(model) => ({
					value: `${model.provider}/${model.id}`,
					label: model.id,
					description: model.label ? `${model.provider} · ${model.label}` : model.provider,
				}),
				getModelSearchPenalty,
			);
		};
	}

	const thinkingCommand = slashCommands.find((command) => command.name === "thinking");
	if (thinkingCommand) {
		thinkingCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
			return createFuzzyAutocompleteItems(
				source.session.getAvailableThinkingLevels(),
				prefix,
				(level) => level,
				(level) => ({
					value: level,
					label: level,
				}),
			);
		};
	}

	const loginCommand = slashCommands.find((command) => command.name === "login");
	if (loginCommand) {
		loginCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
			const providers = getLoginProviderCompletionOptions(source.loginProviders());
			return createFuzzyAutocompleteItems(providers, prefix, getLoginProviderSearchText, (provider) => ({
				value: provider.id,
				label: provider.id,
				description: formatLoginProviderCompletionDescription(provider),
			}));
		};
	}

	attachValueCompletions(slashCommands, ["rename"], () => {
		const title = source.activeTabTitle?.();
		return title ? [title] : [];
	});
	attachValueCompletions(slashCommands, ["color"], () => [...TAB_COLOR_NAMES, "clear"]);
	attachValueCompletions(slashCommands, ["keep-alive"], () => ["on", "off", "list"]);
	attachValueCompletions(slashCommands, ["close-session"], () => ["yes", "y"]);

	const deleteSessionCommand = slashCommands.find((command) => command.name === "delete-session");
	if (deleteSessionCommand) {
		deleteSessionCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
			deleteSessionArgumentCompletions(source.tabArguments(), prefix);
	}

	// `/follow-up`: offer the batch flag while the argument is still an
	// incomplete flag token; any other text already names its message.
	const followUpCommand = slashCommands.find((command) => command.name === "follow-up");
	if (followUpCommand) {
		followUpCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
			const text = prefix.trim();
			const incompleteFlag =
				text !== FOLLOW_UP_BATCH_FLAG &&
				text.startsWith("-") &&
				!/\s/.test(text) &&
				FOLLOW_UP_BATCH_FLAG.startsWith(text);
			if (text !== "" && !incompleteFlag) return null;
			return [
				{
					value: FOLLOW_UP_BATCH_FLAG,
					label: FOLLOW_UP_BATCH_FLAG,
					description: "Merge with adjacent batch follow-ups into one round",
				},
			];
		};
	}

	const tabCommand = slashCommands.find((command) => command.name === "tab");
	if (tabCommand) {
		tabCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
			createFuzzyAutocompleteItems(
				source.tabArguments(),
				prefix,
				(tab) => `${tab.index} ${tab.title}`,
				(tab) => ({
					value: tab.title,
					label: `${tab.index}. ${tab.title}`,
					...(tab.description && { description: tab.description }),
				}),
			);
	}

	const loadTabsCommand = slashCommands.find((command) => command.name === "load-tabs");
	if (loadTabsCommand) {
		loadTabsCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
			createFuzzyAutocompleteItems(
				source.savedTabLayouts?.() ?? [],
				prefix,
				(layout) => layout.name,
				(layout) => ({
					value: layout.name,
					label: layout.name,
					description: `${layout.tabCount} ${layout.tabCount === 1 ? "tab" : "tabs"}`,
				}),
			);
	}

	const widgetsCommand = slashCommands.find((command) => command.name === "widgets");
	if (widgetsCommand) {
		widgetsCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
			const completions = widgetArgumentCompletions(source.widgetKeys(), prefix);
			return completions.length > 0 ? completions : null;
		};
	}

	// On the Home launch surface, keep only allowlisted builtins so neither `/`
	// autocomplete nor the command palette offers session-scoped commands.
	if (source.homeLauncher) {
		return slashCommands.filter((command) => HOME_LAUNCHER_SLASH_COMMANDS.has(command.name));
	}

	// Convert prompt templates to SlashCommand format for autocomplete
	const templateCommands: SlashCommand[] = source.session.promptTemplates.map((cmd) => ({
		name: cmd.name,
		description: source.describe(cmd.description, cmd.sourceInfo),
		...(cmd.argumentHint && { argumentHint: cmd.argumentHint }),
	}));

	// Convert extension commands to SlashCommand format
	const builtinCommandNames = new Set(slashCommands.map((c) => c.name));
	const extensionCommands: SlashCommand[] = source.session.extensionRunner
		.getRegisteredCommands()
		.filter((cmd) => !builtinCommandNames.has(cmd.name))
		.map((cmd) => ({
			name: cmd.invocationName,
			description: source.describe(cmd.description, cmd.sourceInfo),
			getArgumentCompletions: cmd.getArgumentCompletions,
		}));

	// Build skill commands from session.skills (if enabled)
	source.skillCommands.clear();
	const skillCommandList: SlashCommand[] = [];
	if (source.settingsManager.getEnableSkillCommands()) {
		for (const skill of source.session.resourceLoader.getSkills().skills) {
			const commandName = `skill:${skill.name}`;
			source.skillCommands.set(commandName, skill.filePath);
			skillCommandList.push({
				name: commandName,
				description: source.describe(skill.description, skill.sourceInfo),
			});
		}
	}

	return [...slashCommands, ...templateCommands, ...extensionCommands, ...skillCommandList];
}
