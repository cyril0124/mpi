/**
 * Semantic Tern icon resolvers for TSP pickers, autocomplete menus, chat cards,
 * Agents Board, and composer/footer chrome.
 *
 * Every icon name emitted here belongs to Tern's built-in 208-icon set, Tern's
 * Material Icon Theme `mi-*` catalog, or Tern's `provider:<id>` brand logos.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { inferModelLogoId, toTernProviderIcon } from "./provider-icons.ts";

/** Map a slash command name (without leading `/`) to a semantic Tern icon. */
export function resolveSlashCommandIcon(rawName: string): string {
	const name = rawName.replace(/^\//, "").trim().toLowerCase();
	switch (name) {
		case "settings":
			return "sliders";
		case "model":
		case "scoped-models":
			return "sparkle";
		case "thinking":
			return "brain";
		case "tree":
		case "fork":
			return "branch";
		case "clone":
			return "copy";
		case "copy":
			return "clipboard";
		case "export":
			return "open";
		case "import":
			return "download";
		case "share":
			return "share";
		case "bug":
			return "bug";
		case "name":
		case "rename":
			return "pen";
		case "session":
			return "chart";
		case "changelog":
			return "newspaper";
		case "hotkeys":
			return "keyboard";
		case "console-history":
			return "terminal";
		case "palette":
			return "search";
		case "jump":
		case "tabs":
		case "tab":
			return "layers";
		case "save-tabs":
			return "save";
		case "load-tabs":
			return "folder-open";
		case "move-tab-left":
		case "move-tab-head":
			return "arrow-left";
		case "move-tab-right":
		case "move-tab-tail":
			return "arrow-right";
		case "color":
		case "group-colored-tabs":
			return "palette";
		case "mark-done":
			return "check";
		case "vim":
			return "app-vim";
		case "toggle-zen-mode":
			return "minimize";
		case "toggle-compact-mode":
			return "shrink";
		case "toggle-inline-widgets":
		case "widgets":
			return "sidebar";
		case "compact":
			return "wand";
		case "context-limit":
			return "gauge";
		case "batch":
			return "play";
		case "follow-up":
			return "forward";
		case "resume":
			return "history";
		case "resume-trash":
		case "delete-session":
		case "delete-all-sessions":
			return "trash";
		case "new":
		case "new-session":
			return "plus";
		case "reset":
		case "reload":
			return "revert";
		case "close-session":
		case "close-all-sessions":
			return "x";
		case "workdir":
			return "folder";
		case "editor":
			return "file-code";
		case "trust":
			return "shield";
		case "login":
			return "log-in";
		case "logout":
			return "log-out";
		case "load-extension":
			return "puzzle";
		case "quit":
			return "power";
		default:
			break;
	}
	if (name.startsWith("skill:")) return "lightbulb";
	if (name.startsWith("prompt:")) return "prompt";
	if (name.includes("git") || name.includes("diff")) return "branch";
	if (name.includes("model")) return "sparkle";
	if (name.includes("think")) return "brain";
	if (name.includes("tab")) return "layers";
	if (name.includes("session") || name.includes("resume")) return "history";
	if (name.includes("delete") || name.includes("trash")) return "trash";
	if (name.includes("save")) return "save";
	if (name.includes("search") || name.includes("find") || name.includes("fzf")) return "search";
	if (name.includes("widget") || name.includes("panel")) return "sidebar";
	if (name.includes("auth") || name.includes("key") || name.includes("login")) return "key";
	if (name.includes("loop") || name.includes("cron")) return "repeat";
	if (name.includes("goal") || name.includes("plan")) return "pin";
	if (name.includes("subagent") || name.includes("agent")) return "users";
	if (name.includes("mcp")) return "plug";
	return "terminal";
}

/** Map a thinking level to a distinct Tern icon + tone for picker rows. */
export function resolveThinkingLevelIcon(level: ThinkingLevel | string): {
	readonly icon: string;
	readonly tone?: "muted" | "info" | "accent" | "warning" | "error";
} {
	switch (level) {
		case "off":
			return { icon: "slash-circle", tone: "muted" };
		case "minimal":
			return { icon: "minus", tone: "muted" };
		case "low":
			return { icon: "lightbulb", tone: "info" };
		case "medium":
			return { icon: "sparkle", tone: "accent" };
		case "high":
			return { icon: "brain", tone: "warning" };
		case "xhigh":
			return { icon: "bolt", tone: "error" };
		case "max":
			return { icon: "flame", tone: "error" };
		default:
			return { icon: "brain" };
	}
}

/** Map a session tree entry type / message role to a semantic Tern icon and tone. */
export function resolveTreeEntryIcon(
	entryType: string,
	messageRole?: string,
): {
	readonly icon: string;
	readonly tone?: "user" | "accent" | "muted" | "warning" | "info";
} {
	if (entryType === "compaction") return { icon: "wand", tone: "info" };
	if (entryType === "branch_summary") return { icon: "branch", tone: "accent" };
	if (entryType === "model_change") return { icon: "sparkle", tone: "muted" };
	if (entryType === "thinking_level_change") return { icon: "brain", tone: "muted" };
	if (entryType === "label") return { icon: "tag", tone: "accent" };
	if (entryType === "custom_message" || entryType === "custom") return { icon: "puzzle", tone: "muted" };
	if (entryType === "session_info") return { icon: "info", tone: "muted" };
	if (entryType === "context_edit") return { icon: "scissors", tone: "warning" };
	if (entryType === "message") {
		switch (messageRole) {
			case "user":
				return { icon: "user", tone: "user" };
			case "assistant":
				return { icon: "sparkle", tone: "accent" };
			case "toolResult":
				return { icon: "wrench", tone: "muted" };
			case "bashExecution":
				return { icon: "terminal", tone: "warning" };
			default:
				return { icon: "message", tone: "muted" };
		}
	}
	return { icon: "note", tone: "muted" };
}

/** Verified Material Icon Theme `mi-*` file icons shipped inside Tern. */
const FILE_EXT_ICONS: Readonly<Record<string, string>> = {
	ts: "mi-typescript",
	mts: "mi-typescript",
	cts: "mi-typescript",
	tsx: "mi-typescript",
	js: "mi-javascript",
	mjs: "mi-javascript",
	cjs: "mi-javascript",
	jsx: "mi-javascript",
	py: "mi-python",
	rs: "mi-rust",
	go: "mi-go",
	json: "mi-json",
	jsonc: "mi-json",
	jsonl: "mi-json",
	md: "mi-markdown",
	mdx: "mi-markdown",
	yml: "mi-yaml",
	yaml: "mi-yaml",
	toml: "mi-toml",
	css: "mi-css",
	html: "mi-html",
	htm: "mi-html",
	svg: "mi-svg",
	pdf: "mi-pdf",
	lua: "mi-lua",
	cpp: "mi-cpp",
	cc: "mi-cpp",
	cxx: "mi-cpp",
	hpp: "mi-cpp",
	hh: "mi-cpp",
	kt: "mi-kotlin",
	kts: "mi-kotlin",
	rb: "mi-ruby",
	php: "mi-php",
	vue: "mi-vue",
	svelte: "mi-svelte",
	zip: "mi-zip",
	tar: "mi-zip",
	gz: "mi-zip",
	nix: "mi-nix",
	sql: "mi-database",
	sqlite: "mi-database",
	db: "mi-database",
	v: "mi-verilog",
	sv: "mi-verilog",
	svh: "mi-verilog",
	vh: "mi-verilog",
	graphql: "mi-graphql",
	gql: "mi-graphql",
	prisma: "mi-prisma",
	zig: "mi-zig",
	dart: "mi-dart",
	lock: "mi-lock",
	diff: "mi-diff",
	patch: "mi-diff",
	sh: "mi-console",
	bash: "mi-console",
	zsh: "mi-console",
	fish: "mi-console",
	png: "file-image",
	jpg: "file-image",
	jpeg: "file-image",
	gif: "file-image",
	webp: "file-image",
	bmp: "file-image",
	ico: "file-image",
	c: "file-code",
	h: "file-code",
	java: "file-code",
	swift: "file-code",
	scala: "file-code",
	xml: "file-code",
};

const SPECIAL_FILE_ICONS: Readonly<Record<string, string>> = {
	dockerfile: "mi-docker",
	makefile: "mi-makefile",
	gnumakefile: "mi-makefile",
	".gitignore": "mi-git",
	".gitattributes": "mi-git",
	".gitmodules": "mi-git",
	"package.json": "mi-nodejs",
	"bun.lock": "mi-bun",
	"bun.lockb": "mi-bun",
};

/** Resolve a Tern Material file/folder icon for a path (directories end with `/`). */
export function resolvePathIcon(rawPath: string): string {
	const cleaned = rawPath
		.replace(/^@/, "")
		.replace(/^["']|["']$/g, "")
		.trim();
	if (!cleaned) return "file";
	if (cleaned.endsWith("/")) {
		const folder = cleaned.slice(0, -1).split("/").at(-1)?.toLowerCase();
		if (folder === "src") return "mi-folder-src";
		if (folder === "test" || folder === "tests" || folder === "__tests__") return "mi-folder-test";
		if (folder === "docs" || folder === "doc") return "mi-folder-docs";
		if (folder === "scripts") return "mi-folder-scripts";
		if (folder === "packages") return "mi-folder-packages";
		return "mi-folder";
	}
	const base = cleaned.split("/").at(-1)?.toLowerCase() ?? "";
	if (SPECIAL_FILE_ICONS[base]) return SPECIAL_FILE_ICONS[base]!;
	if (base.endsWith(".d.ts")) return "mi-typescript-def";
	const dot = base.lastIndexOf(".");
	if (dot > 0 && dot < base.length - 1) {
		const ext = base.slice(dot + 1);
		if (FILE_EXT_ICONS[ext]) return FILE_EXT_ICONS[ext]!;
	}
	return "mi-file";
}

/** Infer a semantic Tern icon for a composer autocomplete candidate (slash command, `@` file/folder, etc.). */
export function resolveAutocompleteItemIcon(
	item: { readonly value: string; readonly label: string },
	editorText: string,
	cursorOffset: number,
): string | undefined {
	const prefix = editorText.slice(0, cursorOffset);
	const label = item.label.trim();
	const value = item.value.trim();

	// Slash commands (leading `/` at start of line or label starts with `/`).
	if (label.startsWith("/") || /^\s*\/\S*$/.test(prefix)) {
		return resolveSlashCommandIcon(label.startsWith("/") ? label : value);
	}
	// `$` skill references (e.g. `$show-svg`).
	if (label.startsWith("$") || value.startsWith("$") || /(?:^|\s)\$\S*$/.test(prefix)) {
		return "lightbulb";
	}
	// `@` file/directory mentions or path completions.
	if (value.startsWith("@") || /(?:^|\s)@\S*$/.test(prefix) || value.endsWith("/") || label.endsWith("/")) {
		return resolvePathIcon(value.startsWith("@") ? value : label);
	}
	// If value looks like a file path with a slash or extension.
	if (value.includes("/") || /\.[a-z0-9]{1,6}$/i.test(value)) {
		return resolvePathIcon(value);
	}
	return undefined;
}

/**
 * Resolve a Tern `provider:<id>` brand icon from a `"provider/model"` or `"model"` string
 * (used in Agents Board cards, footer segments, and tab previews).
 */
export function resolveModelStringIcon(modelSpec: string | undefined): string | undefined {
	if (!modelSpec || modelSpec === "-" || modelSpec === "unknown" || modelSpec === "unknown/unknown") {
		return undefined;
	}
	const slash = modelSpec.indexOf("/");
	const ref =
		slash > 0
			? { provider: modelSpec.slice(0, slash), id: modelSpec.slice(slash + 1) }
			: { provider: "", id: modelSpec };
	return toTernProviderIcon(inferModelLogoId(ref));
}
