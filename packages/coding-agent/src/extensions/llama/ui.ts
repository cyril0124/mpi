import {
	type Component,
	Container,
	type Focusable,
	fuzzyFilter,
	getSelectPageIndex,
	Input,
	type SelectItem,
	SelectList,
	Spacer,
	stripTerminalSequences,
	Text,
	type TspEvent,
	type TspNode,
	type TspRenderable,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { ExtensionCommandContext } from "../../core/extensions/types.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { DynamicBorder } from "../../modes/interactive/components/dynamic-border.ts";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { LlamaModelInfo, LlamaProgress } from "./client.ts";
import type { HuggingFaceModel } from "./huggingface.ts";
import {
	classifyLlamaModels,
	compareLlamaEntries,
	type LlamaCatalogEntry,
	llamaModelIsLoaded,
	llamaModelLabel,
} from "./model-kind.ts";

const DOWNLOAD_VALUE = "\0download";
const SEARCH_MAX_VISIBLE = 10;

export type LlamaManagerAction = { type: "model"; model: LlamaModelInfo } | { type: "download" } | { type: "close" };

type InputHandler = Pick<Component, "handleInput" | "capturesViewportInput">;

interface ProgressState extends LlamaProgress {
	title: string;
	model: string;
}

function contextLabel(model: LlamaModelInfo): string | undefined {
	const context = model.meta?.n_ctx ?? model.meta?.n_ctx_train;
	if (context) return context >= 1000 ? `${Math.round(context / 1000)}k` : String(context);
	const args = model.status.args ?? [];
	for (let index = 0; index < args.length - 1; index++) {
		if (args[index] !== "--ctx-size" && args[index] !== "-c" && args[index] !== "-ctx") continue;
		const value = Number(args[index + 1]);
		if (Number.isFinite(value) && value > 0) return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
	}
	return undefined;
}

function modelDescription({ model, kind }: LlamaCatalogEntry): string {
	const details: string[] = [];
	const label = llamaModelLabel(kind);
	if (label) details.push(label);
	const loaded = llamaModelIsLoaded(model);
	if (loaded) details.push("loaded");
	else if (model.status.value !== "unloaded") details.push(model.status.value);
	const context = loaded ? contextLabel(model) : undefined;
	if (context) details.push(`${context} context`);
	return details.join(" · ");
}

function selectTheme(theme: Theme) {
	return {
		selectedPrefix: (text: string) => theme.fg("accent", text),
		selectedText: (text: string) => theme.fg("accent", text),
		description: (text: string) => theme.fg("muted", text),
		scrollInfo: (text: string) => theme.fg("dim", text),
		noMatch: (text: string) => theme.fg("warning", text),
	};
}

function frame(theme: Theme, title: string, body: Component[], footer?: string): Container {
	const container = new Container();
	container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
	container.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
	for (const child of body) container.addChild(child);
	if (footer) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("dim", footer), 1, 0));
	}
	container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
	return container;
}

export interface LlamaUi {
	showModels(serverUrl: string, models: LlamaModelInfo[]): Promise<LlamaManagerAction>;
	select(title: string, options: string[]): Promise<string | undefined>;
	confirm(title: string, message: string): Promise<boolean>;
	connectionError(serverUrl: string, message: string): Promise<"retry" | "close">;
	searchModels(
		search: (query: string, signal: AbortSignal) => Promise<HuggingFaceModel[]>,
	): Promise<string | undefined>;
	showStatus(title: string, message: string): void;
	progress(state: ProgressState): Promise<void>;
	updateProgress(state: ProgressState): void;
}

function compactCount(value: number): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
	if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
	return String(value);
}

class HuggingFaceSearch extends Container implements Focusable {
	readonly capturesViewportInput: boolean = true;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly search: (query: string, signal: AbortSignal) => Promise<HuggingFaceModel[]>;
	private readonly cache: Map<string, HuggingFaceModel[]>;
	private readonly onSelectModel: (model: string | undefined) => void;
	private readonly input = new Input();
	private readonly resultsContainer = new Container();
	private results: HuggingFaceModel[] = [];
	private filteredResults: HuggingFaceModel[] = [];
	private selectedIndex = 0;
	// Whether the user moved the selection since the query last changed.
	private selectionTouched = false;
	private query = "";
	private status = "Type at least 2 characters";
	private debounce: ReturnType<typeof setTimeout> | undefined;
	private request: AbortController | undefined;
	private closed = false;
	private _focused = false;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		search: (query: string, signal: AbortSignal) => Promise<HuggingFaceModel[]>,
		cache: Map<string, HuggingFaceModel[]>,
		onSelectModel: (model: string | undefined) => void,
	) {
		super();
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.search = search;
		this.cache = cache;
		this.onSelectModel = onSelectModel;
		this.addChild(new Text(theme.fg("dim", "Model name or owner/repository[:quant]"), 1, 0));
		this.addChild(this.input);
		this.addChild(new Spacer(1));
		this.addChild(this.resultsContainer);
		this.updateResults();
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	private updateResults(): void {
		this.resultsContainer.clear();
		const start = Math.max(
			0,
			Math.min(
				this.selectedIndex - Math.floor(SEARCH_MAX_VISIBLE / 2),
				this.filteredResults.length - SEARCH_MAX_VISIBLE,
			),
		);
		const end = Math.min(start + SEARCH_MAX_VISIBLE, this.filteredResults.length);
		for (let index = start; index < end; index++) {
			const model = this.filteredResults[index];
			if (!model) continue;
			const prefix = index === this.selectedIndex ? "→ " : "  ";
			const details = `${compactCount(model.downloads)} downloads`;
			this.resultsContainer.addChild(
				new Text(
					index === this.selectedIndex
						? this.theme.fg("accent", `${prefix}${model.id}  ${details}`)
						: `${prefix}${model.id}${this.theme.fg("muted", `  ${details}`)}`,
					0,
					0,
				),
			);
		}
		if (start > 0 || end < this.filteredResults.length) {
			this.resultsContainer.addChild(
				new Text(this.theme.fg("dim", `  (${this.selectedIndex + 1}/${this.filteredResults.length})`), 0, 0),
			);
		}
		if (this.filteredResults.length === 0) {
			this.resultsContainer.addChild(new Text(this.theme.fg("dim", `  ${this.status}`), 0, 0));
		} else if (this.status === "Searching Hugging Face…") {
			this.resultsContainer.addChild(new Text(this.theme.fg("dim", `  ${this.status}`), 0, 0));
		}
		this.tui.requestRender();
	}

	private filterResults(preferredId?: string): void {
		if (this.query) {
			const matches = new Set(fuzzyFilter(this.results, this.query, (model) => model.id).map((model) => model.id));
			this.filteredResults = this.results.filter((model) => matches.has(model.id));
		} else {
			this.filteredResults = this.results;
		}
		const preferredIndex = preferredId ? this.filteredResults.findIndex((model) => model.id === preferredId) : -1;
		if (preferredIndex >= 0) this.selectedIndex = preferredIndex;
		else this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredResults.length - 1));
		this.updateResults();
	}

	private scheduleSearch(): void {
		if (this.debounce) clearTimeout(this.debounce);
		this.request?.abort();
		this.request = undefined;
		if (this.query.length < 2) {
			this.status = "Type at least 2 characters";
			this.filterResults();
			return;
		}
		const cached = this.cache.get(this.query.toLowerCase());
		if (cached) {
			this.results = cached;
			this.status = cached.length === 0 ? "No GGUF models found" : "";
			this.filterResults();
			return;
		}
		this.status = "Searching Hugging Face…";
		this.filterResults();
		this.debounce = setTimeout(() => void this.runSearch(this.query), 500);
	}

	private async runSearch(query: string): Promise<void> {
		const request = new AbortController();
		this.request = request;
		try {
			const results = await this.search(query, request.signal);
			this.cache.set(query.toLowerCase(), results);
			if (this.closed || request.signal.aborted || this.query !== query) return;
			// Keep the row the user browsed to while the search was in flight; otherwise show the best match.
			const selectedId = this.selectionTouched ? this.filteredResults[this.selectedIndex]?.id : undefined;
			this.results = results;
			this.selectedIndex = 0;
			this.status = results.length === 0 ? "No GGUF models found" : "";
			this.filterResults(selectedId);
		} catch (error) {
			if (this.closed || request.signal.aborted || this.query !== query) return;
			this.results = [];
			this.status = error instanceof Error ? error.message : String(error);
			this.filterResults();
		} finally {
			if (this.request === request) this.request = undefined;
		}
	}

	private close(model: string | undefined): void {
		if (this.closed) return;
		this.closed = true;
		if (this.debounce) clearTimeout(this.debounce);
		this.request?.abort();
		this.onSelectModel(model);
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.up")) {
			if (this.filteredResults.length > 0) {
				this.selectedIndex = this.selectedIndex === 0 ? this.filteredResults.length - 1 : this.selectedIndex - 1;
				this.selectionTouched = true;
				this.updateResults();
			}
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down")) {
			if (this.filteredResults.length > 0) {
				this.selectedIndex = this.selectedIndex === this.filteredResults.length - 1 ? 0 : this.selectedIndex + 1;
				this.selectionTouched = true;
				this.updateResults();
			}
			return;
		}
		const pageIndex = getSelectPageIndex(
			this.keybindings,
			data,
			this.selectedIndex,
			this.filteredResults.length,
			SEARCH_MAX_VISIBLE,
		);
		if (pageIndex !== undefined) {
			if (this.filteredResults.length > 0) {
				this.selectedIndex = pageIndex;
				this.selectionTouched = true;
				this.updateResults();
			}
			return;
		}
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			// A typed owner/repository wins only until the user moves the selection to a result.
			const exact =
				!this.selectionTouched && /^[^/\s]+\/[^:\s]+(?::[^\s:]+)?$/u.test(this.query) ? this.query : undefined;
			const selected = exact ?? this.filteredResults[this.selectedIndex]?.id;
			if (selected) this.close(selected);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.close(undefined);
			return;
		}
		this.input.handleInput(data);
		const query = this.input.getValue().trim();
		if (query === this.query) return;
		this.query = query;
		this.selectionTouched = false;
		this.scheduleSearch();
	}

	getTspSnapshot(): {
		readonly inputValue: string;
		readonly inputCursor: number;
		readonly status: string;
		readonly results: readonly HuggingFaceModel[];
		readonly selectedIndex: number;
		readonly canConfirm: boolean;
	} {
		const snap = this.input.getTspInputSnapshot();
		const exact =
			!this.selectionTouched && /^[^/\s]+\/[^:\s]+(?::[^\s:]+)?$/u.test(this.query) ? this.query : undefined;
		const canConfirm = Boolean(exact ?? this.filteredResults[this.selectedIndex]?.id);
		return {
			inputValue: snap.value,
			inputCursor: snap.cursor,
			status: this.status,
			results: this.filteredResults,
			selectedIndex: this.selectedIndex,
			canConfirm,
		};
	}

	handleTspQueryEdit(from: number, to: number, text: string, cursor?: number, expectedLen?: number): void {
		this.input.applyTspRangeEdit(from, to, text, cursor, expectedLen);
		const query = this.input.getValue().trim();
		if (query === this.query) {
			this.tui.requestRender();
			return;
		}
		this.query = query;
		this.selectionTouched = false;
		this.scheduleSearch();
	}

	handleTspQueryUndo(): void {
		this.input.applyTspUndo();
		const query = this.input.getValue().trim();
		if (query !== this.query) {
			this.query = query;
			this.selectionTouched = false;
			this.scheduleSearch();
		} else {
			this.tui.requestRender();
		}
	}

	handleTspSelect(index: number): void {
		if (this.filteredResults.length === 0) return;
		this.selectedIndex = Math.max(0, Math.min(index, this.filteredResults.length - 1));
		this.selectionTouched = true;
		this.updateResults();
	}

	handleTspActivate(index: number): void {
		const model = this.filteredResults[index];
		if (!model) return;
		this.close(model.id);
	}

	handleTspConfirm(): void {
		const exact =
			!this.selectionTouched && /^[^/\s]+\/[^:\s]+(?::[^\s:]+)?$/u.test(this.query) ? this.query : undefined;
		const selected = exact ?? this.filteredResults[this.selectedIndex]?.id;
		if (selected) this.close(selected);
	}

	handleTspCancel(): void {
		this.close(undefined);
	}
}

const LLAMA_OV_ID = "mpi.llama.ov";
const LLAMA_LIST_ID = "mpi.llama.list";
const LLAMA_ITEM_PREFIX = "mpi.llama.item.";
const LLAMA_SEARCH_INPUT_ID = "mpi.llama.search";
const LLAMA_SEARCH_LIST_ID = "mpi.llama.search.list";
const LLAMA_SEARCH_ITEM_PREFIX = "mpi.llama.search.item.";

type LlamaTspViewState =
	| { readonly kind: "loading"; readonly title: string; readonly message: string }
	| {
			readonly kind: "models";
			readonly serverUrl: string;
			readonly list: SelectList;
			readonly onCancel: () => void;
	  }
	| {
			readonly kind: "select";
			readonly title: string;
			readonly list: SelectList;
			readonly onCancel: () => void;
	  }
	| {
			readonly kind: "search";
			readonly component: HuggingFaceSearch;
	  }
	| {
			readonly kind: "status";
			readonly title: string;
			readonly message: string;
	  }
	| {
			readonly kind: "progress";
			readonly state: ProgressState;
	  };

function llamaModelVisual(item: SelectItem): { readonly icon: string; readonly tone?: string } {
	if (item.value === DOWNLOAD_VALUE) return { icon: "download", tone: "accent" };
	const desc = (item.description ?? "").toLowerCase();
	if (desc.includes("loaded")) return { icon: "check", tone: "success" };
	if (desc.includes("loading")) return { icon: "cpu", tone: "accent" };
	if (desc.includes("failed") || desc.includes("error")) return { icon: "x-circle", tone: "error" };
	return { icon: "cpu" };
}

export class LlamaView implements LlamaUi, Component, Focusable, TspRenderable {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly searchCache = new Map<string, HuggingFaceModel[]>();
	private content: Container;
	private inputHandler: InputHandler | undefined;
	private inputTarget: Focusable | undefined;
	private progressPromise: Promise<void> | undefined;
	private progressResolver: (() => void) | undefined;
	private showingProgress = false;
	private tspState: LlamaTspViewState;
	private _focused = false;

	constructor(tui: TUI, theme: Theme, keybindings: KeybindingsManager) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.tspState = { kind: "loading", title: "llama.cpp models", message: "Loading…" };
		this.content = frame(theme, "llama.cpp models", [new Text(theme.fg("muted", "Loading…"), 1, 1)]);
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		if (this.inputTarget) this.inputTarget.focused = value;
	}

	get capturesViewportInput(): boolean {
		return this.inputHandler?.capturesViewportInput === true;
	}

	private setContent(content: Container, inputHandler?: InputHandler, inputTarget?: Focusable): void {
		if (this.inputTarget) this.inputTarget.focused = false;
		this.progressPromise = undefined;
		this.progressResolver = undefined;
		this.showingProgress = false;
		this.content = content;
		this.inputHandler = inputHandler;
		this.inputTarget = inputTarget;
		if (this.inputTarget) this.inputTarget.focused = this._focused;
		this.tui.requestRender();
	}

	showModels(serverUrl: string, models: LlamaModelInfo[]): Promise<LlamaManagerAction> {
		const sorted = classifyLlamaModels(models).sort(compareLlamaEntries);
		const byId = new Map(sorted.map((entry) => [entry.model.id, entry.model]));
		const items: SelectItem[] = [
			...sorted.map((entry) => ({
				value: entry.model.id,
				label: entry.model.id,
				description: modelDescription(entry),
			})),
			{ value: DOWNLOAD_VALUE, label: "Download model…", description: "Hugging Face owner/repository[:quant]" },
		];
		return new Promise((resolve) => {
			const list = new SelectList(items, Math.min(items.length, 12), selectTheme(this.theme), {
				minPrimaryColumnWidth: 36,
				maxPrimaryColumnWidth: 56,
			});
			list.onSelect = (item) => {
				if (item.value === DOWNLOAD_VALUE) resolve({ type: "download" });
				else {
					const model = byId.get(item.value);
					if (model) resolve({ type: "model", model });
				}
			};
			list.onCancel = () => resolve({ type: "close" });
			this.tspState = { kind: "models", serverUrl, list, onCancel: () => resolve({ type: "close" }) };
			this.setContent(
				frame(
					this.theme,
					"llama.cpp models",
					[new Text(this.theme.fg("dim", serverUrl), 1, 0), new Spacer(1), list],
					`${keyHint("tui.select.confirm", "load/unload/download")} • ${keyHint("tui.select.cancel", "close")}`,
				),
				list,
			);
		});
	}

	select(title: string, options: string[]): Promise<string | undefined> {
		return new Promise((resolve) => {
			const list = new SelectList(
				options.map((option) => ({ value: option, label: option })),
				Math.min(options.length, 12),
				selectTheme(this.theme),
			);
			list.onSelect = (item) => resolve(item.value);
			list.onCancel = () => resolve(undefined);
			this.tspState = { kind: "select", title, list, onCancel: () => resolve(undefined) };
			this.setContent(
				frame(
					this.theme,
					title,
					[new Spacer(1), list],
					`${keyHint("tui.select.confirm", "select")} • ${keyHint("tui.select.cancel", "cancel")}`,
				),
				list,
			);
		});
	}

	async confirm(title: string, message: string): Promise<boolean> {
		return (await this.select(`${title}\n${message}`, ["Yes", "No"])) === "Yes";
	}

	async connectionError(serverUrl: string, message: string): Promise<"retry" | "close"> {
		const choice = await this.select(`llama.cpp unavailable\n${serverUrl}\n\n${message}`, ["Retry", "Close"]);
		return choice === "Retry" ? "retry" : "close";
	}

	searchModels(
		search: (query: string, signal: AbortSignal) => Promise<HuggingFaceModel[]>,
	): Promise<string | undefined> {
		return new Promise((resolve) => {
			const component = new HuggingFaceSearch(
				this.tui,
				this.theme,
				this.keybindings,
				search,
				this.searchCache,
				resolve,
			);
			this.tspState = { kind: "search", component };
			this.setContent(
				frame(
					this.theme,
					"Download model",
					[new Spacer(1), component],
					`${keyHint("tui.select.confirm", "select")} • ${keyHint("tui.select.cancel", "back")}`,
				),
				component,
				component,
			);
		});
	}

	showStatus(title: string, message: string): void {
		this.tspState = { kind: "status", title, message };
		this.setContent(frame(this.theme, title, [new Spacer(1), new Text(this.theme.fg("muted", message), 1, 0)]));
	}

	progress(state: ProgressState): Promise<void> {
		if (!this.progressPromise) {
			this.progressPromise = new Promise((resolve) => {
				this.progressResolver = resolve;
			});
		}
		this.showingProgress = true;
		this.updateProgress(state);
		return this.progressPromise;
	}

	updateProgress(state: ProgressState): void {
		if (!this.showingProgress) return;
		this.tspState = { kind: "progress", state: { ...state } };
		const body = [
			new Text(this.theme.fg("text", state.model), 1, 0),
			new Spacer(1),
			new Text(this.theme.fg("muted", state.message), 1, 0),
		];
		if (state.ratio !== undefined) {
			const available = 40;
			const filled = Math.round(Math.max(0, Math.min(1, state.ratio)) * available);
			body.push(
				new Text(
					this.theme.fg(
						"accent",
						`${"█".repeat(filled)}${"─".repeat(available - filled)} ${Math.round(state.ratio * 100)}%`,
					),
					1,
					0,
				),
			);
		}
		if (state.detail) body.push(new Text(this.theme.fg("dim", state.detail), 1, 0));
		this.content = frame(this.theme, state.title, body, keyHint("tui.select.cancel", "stop"));
		this.inputHandler = undefined;
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (this.progressResolver && this.keybindings.matches(data, "tui.select.cancel")) {
			const resolve = this.progressResolver;
			this.progressPromise = undefined;
			this.progressResolver = undefined;
			resolve();
			return;
		}
		this.inputHandler?.handleInput?.(data);
		this.tui.requestRender();
	}

	render(width: number): string[] {
		return this.content
			.render(width)
			.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "") : line));
	}

	invalidate(): void {
		this.content.invalidate();
	}

	getTspFocusId(): string | null {
		return this.tspState.kind === "search" ? LLAMA_SEARCH_INPUT_ID : null;
	}

	renderTsp(): TspNode {
		const state = this.tspState;
		const closeId = `${LLAMA_OV_ID}.close`;
		const footId = `${LLAMA_OV_ID}.foot`;

		if (state.kind === "loading" || state.kind === "status") {
			return {
				id: LLAMA_OV_ID,
				k: "overlay",
				p: {
					anchor: "center",
					size: "sm",
					modal: true,
					icon: "cpu",
					head: state.title,
					role: "mpi.dlg.loader",
				},
				c: [
					{
						id: `${LLAMA_OV_ID}.spin`,
						k: "spinner",
						p: { label: state.message, role: "mpi.dlg.loader.spin" },
					},
					{
						id: `${LLAMA_OV_ID}.prog`,
						k: "progress",
						p: { role: "mpi.dlg.loader.bar" },
					},
				],
			};
		}

		if (state.kind === "progress") {
			const ratio = state.state.ratio;
			const pct = ratio !== undefined ? `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%` : undefined;
			return {
				id: LLAMA_OV_ID,
				k: "overlay",
				p: {
					anchor: "center",
					size: "sm",
					modal: true,
					icon: "download",
					head: state.state.title,
					...(pct ? { meta: pct } : {}),
					end: closeId,
					foot: footId,
					role: "mpi.dlg.loader",
					actions: { outside: "llama-stop" },
				},
				c: [
					{
						id: closeId,
						k: "button",
						p: {
							icon: "x",
							size: "sm",
							variant: "quiet",
							aria: "Stop",
							title: "Stop (Esc)",
							actions: { click: "llama-stop" },
						},
					},
					{
						id: `${LLAMA_OV_ID}.model`,
						k: "text",
						p: { text: state.state.model, role: "mpi.dlg.body" },
					},
					{
						id: `${LLAMA_OV_ID}.msg`,
						k: "text",
						p: { text: state.state.message, tone: "muted", role: "mpi.dlg.desc" },
					},
					{
						id: `${LLAMA_OV_ID}.prog`,
						k: "progress",
						p: {
							...(ratio !== undefined ? { value: Math.max(0, Math.min(1, ratio)) } : {}),
							...(pct ? { label: pct } : {}),
							role: "mpi.dlg.loader.bar",
						},
					},
					...(state.state.detail
						? [
								{
									id: `${LLAMA_OV_ID}.detail`,
									k: "text",
									p: { text: state.state.detail, tone: "dim", role: "mpi.dlg.hint" },
								} satisfies TspNode,
							]
						: []),
					{
						id: footId,
						k: "row",
						p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
						c: [
							{
								id: `${LLAMA_OV_ID}.stop`,
								k: "button",
								p: {
									text: "Stop",
									variant: "danger",
									keys: ["esc"],
									actions: { click: "llama-stop" },
								},
							},
						],
					},
				],
			};
		}

		if (state.kind === "search") {
			const snap = state.component.getTspSnapshot();
			const bodyChildren: TspNode[] = [
				{
					id: `${LLAMA_OV_ID}.search.desc`,
					k: "text",
					p: {
						text: "Model name or owner/repository[:quant]",
						tone: "muted",
						role: "mpi.dlg.desc",
					},
				},
				{
					id: LLAMA_SEARCH_INPUT_ID,
					k: "input",
					p: {
						text: snap.inputValue,
						cursor: snap.inputCursor,
						placeholder: "Search Hugging Face GGUF models…",
						role: "mpi.dlg.input",
					},
				},
			];
			if (snap.results.length === 0) {
				bodyChildren.push({
					id: `${LLAMA_OV_ID}.search.empty`,
					k: "empty",
					p: { title: snap.status || "No GGUF models found" },
				});
			} else {
				if (snap.status) {
					bodyChildren.push({
						id: `${LLAMA_OV_ID}.search.status`,
						k: "text",
						p: { text: snap.status, tone: "dim", role: "mpi.dlg.hint" },
					});
				}
				bodyChildren.push({
					id: LLAMA_SEARCH_LIST_ID,
					k: "list",
					p: {
						role: "mpi.dlg.list",
						selected: `${LLAMA_SEARCH_ITEM_PREFIX}${snap.selectedIndex}`,
						max: { lines: SEARCH_MAX_VISIBLE },
					},
					c: snap.results.map(
						(model, idx): TspNode => ({
							id: `${LLAMA_SEARCH_ITEM_PREFIX}${idx}`,
							k: "item",
							p: {
								label: model.id,
								value: `${compactCount(model.downloads)} downloads`,
								icon: "download",
							},
						}),
					),
				});
			}
			return {
				id: LLAMA_OV_ID,
				k: "overlay",
				p: {
					anchor: "center",
					size: "md",
					modal: true,
					icon: "download",
					head: "Download model",
					...(snap.results.length > 0 ? { meta: `${snap.selectedIndex + 1} / ${snap.results.length}` } : {}),
					end: closeId,
					foot: footId,
					role: "mpi.dlg.llama",
					actions: { outside: "llama-cancel" },
				},
				c: [
					{
						id: closeId,
						k: "button",
						p: {
							icon: "x",
							size: "sm",
							variant: "quiet",
							aria: "Back",
							title: "Back (Esc)",
							actions: { click: "llama-cancel" },
						},
					},
					...bodyChildren,
					{
						id: footId,
						k: "row",
						p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
						c: [
							{
								id: `${LLAMA_OV_ID}.back`,
								k: "button",
								p: {
									text: "Back",
									variant: "quiet",
									keys: ["esc"],
									actions: { click: "llama-cancel" },
								},
							},
							{
								id: `${LLAMA_OV_ID}.confirm`,
								k: "button",
								p: {
									text: "Select",
									variant: "primary",
									keys: ["enter"],
									disabled: !snap.canConfirm,
									actions: { click: "llama-confirm" },
								},
							},
						],
					},
				],
			};
		}

		if (state.kind === "models") {
			const snap = state.list.getTspListSnapshot();
			return {
				id: LLAMA_OV_ID,
				k: "overlay",
				p: {
					anchor: "center",
					size: "md",
					modal: true,
					icon: "cpu",
					head: "llama.cpp models",
					meta: state.serverUrl,
					end: closeId,
					foot: footId,
					role: "mpi.dlg.llama",
					actions: { outside: "llama-cancel" },
				},
				c: [
					{
						id: closeId,
						k: "button",
						p: {
							icon: "x",
							size: "sm",
							variant: "quiet",
							aria: "Close",
							title: "Close (Esc)",
							actions: { click: "llama-cancel" },
						},
					},
					{
						id: LLAMA_LIST_ID,
						k: "list",
						p: {
							role: "mpi.dlg.list",
							selected: snap.items.length > 0 ? `${LLAMA_ITEM_PREFIX}${snap.selectedIndex}` : undefined,
							max: { lines: 12 },
							empty: "No models",
						},
						c: snap.items.map((item, idx): TspNode => {
							const visual = llamaModelVisual(item);
							return {
								id: `${LLAMA_ITEM_PREFIX}${idx}`,
								k: "item",
								p: {
									label: stripTerminalSequences(item.label),
									...(item.description ? { detail: stripTerminalSequences(item.description) } : {}),
									icon: visual.icon,
									...(visual.tone ? { tone: visual.tone } : {}),
								},
							};
						}),
					},
					{
						id: footId,
						k: "row",
						p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
						c: [
							{
								id: `${LLAMA_OV_ID}.close-btn`,
								k: "button",
								p: {
									text: "Close",
									variant: "quiet",
									keys: ["esc"],
									actions: { click: "llama-cancel" },
								},
							},
							{
								id: `${LLAMA_OV_ID}.confirm`,
								k: "button",
								p: {
									text: "Select",
									variant: "primary",
									keys: ["enter"],
									disabled: snap.items.length === 0,
									actions: { click: "llama-confirm" },
								},
							},
						],
					},
				],
			};
		}

		// Select / confirm / connectionError state
		const snap = state.list.getTspListSnapshot();
		const titleLines = state.title.split(/\r?\n/);
		const head = (titleLines[0] ?? "").trim() || "llama.cpp";
		const body = titleLines.slice(1).join("\n").trim();
		const isBinary = snap.items.length === 2;
		if (isBinary) {
			const first = snap.items[0]!;
			const second = snap.items[1]!;
			const isDanger = /\b(stop|delete|remove|unload|cancel)\b/i.test(head);
			return {
				id: LLAMA_OV_ID,
				k: "overlay",
				p: {
					anchor: "center",
					size: "sm",
					modal: true,
					icon: isDanger ? "warn" : "cpu",
					head,
					end: closeId,
					foot: footId,
					role: "mpi.dlg.confirm",
					actions: { outside: "llama-cancel" },
				},
				c: [
					{
						id: closeId,
						k: "button",
						p: {
							icon: "x",
							size: "sm",
							variant: "quiet",
							aria: "Cancel",
							title: "Cancel (Esc)",
							actions: { click: "llama-cancel" },
						},
					},
					...(body
						? [
								{
									id: `${LLAMA_OV_ID}.body`,
									k: "text",
									p: { text: body, role: "mpi.dlg.body" },
								} satisfies TspNode,
							]
						: []),
					{
						id: footId,
						k: "row",
						p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
						c: [
							{
								id: `${LLAMA_OV_ID}.opt1`,
								k: "button",
								p: {
									text: second.label,
									variant: snap.selectedIndex === 1 ? "default" : "quiet",
									keys: ["esc"],
									...(snap.selectedIndex === 1 ? { mark: "focused" } : {}),
									actions: { click: "llama-activate:1" },
								},
							},
							{
								id: `${LLAMA_OV_ID}.opt0`,
								k: "button",
								p: {
									text: first.label,
									variant: isDanger ? "danger" : "primary",
									keys: ["enter"],
									...(snap.selectedIndex === 0 ? { mark: "focused" } : {}),
									actions: { click: "llama-activate:0" },
								},
							},
						],
					},
				],
			};
		}

		return {
			id: LLAMA_OV_ID,
			k: "overlay",
			p: {
				anchor: "center",
				size: "md",
				modal: true,
				icon: "cpu",
				head,
				...(snap.items.length > 0 ? { meta: `${snap.selectedIndex + 1} / ${snap.items.length}` } : {}),
				end: closeId,
				foot: footId,
				role: "mpi.dlg.llama",
				actions: { outside: "llama-cancel" },
			},
			c: [
				{
					id: closeId,
					k: "button",
					p: {
						icon: "x",
						size: "sm",
						variant: "quiet",
						aria: "Cancel",
						title: "Cancel (Esc)",
						actions: { click: "llama-cancel" },
					},
				},
				...(body
					? [
							{
								id: `${LLAMA_OV_ID}.desc`,
								k: "text",
								p: { text: body, tone: "muted", role: "mpi.dlg.desc" },
							} satisfies TspNode,
						]
					: []),
				{
					id: LLAMA_LIST_ID,
					k: "list",
					p: {
						role: "mpi.dlg.list",
						selected: snap.items.length > 0 ? `${LLAMA_ITEM_PREFIX}${snap.selectedIndex}` : undefined,
						max: { lines: 10 },
					},
					c: snap.items.map(
						(item, idx): TspNode => ({
							id: `${LLAMA_ITEM_PREFIX}${idx}`,
							k: "item",
							p: {
								label: stripTerminalSequences(item.label),
								...(item.description ? { detail: stripTerminalSequences(item.description) } : {}),
							},
						}),
					),
				},
				{
					id: footId,
					k: "row",
					p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
					c: [
						{
							id: `${LLAMA_OV_ID}.cancel`,
							k: "button",
							p: {
								text: "Cancel",
								variant: "quiet",
								keys: ["esc"],
								actions: { click: "llama-cancel" },
							},
						},
						{
							id: `${LLAMA_OV_ID}.confirm`,
							k: "button",
							p: {
								text: "Select",
								variant: "primary",
								keys: ["enter"],
								disabled: snap.items.length === 0,
								actions: { click: "llama-confirm" },
							},
						},
					],
				},
			],
		};
	}

	handleTspEvent(event: TspEvent): boolean {
		const state = this.tspState;
		if (state.kind === "progress") {
			if (
				event.ev === "action" &&
				(event.act === "llama-stop" || (event.id === LLAMA_OV_ID && event.act === "close"))
			) {
				if (this.progressResolver) {
					const resolve = this.progressResolver;
					this.progressPromise = undefined;
					this.progressResolver = undefined;
					resolve();
					this.tui.requestRender();
				}
				return true;
			}
			return false;
		}
		if (state.kind === "search") {
			if (event.id === LLAMA_SEARCH_INPUT_ID) {
				if (
					event.ev === "edit" &&
					typeof event.from === "number" &&
					typeof event.to === "number" &&
					typeof event.text === "string"
				) {
					state.component.handleTspQueryEdit(
						event.from,
						event.to,
						event.text,
						typeof event.cursor === "number" ? event.cursor : undefined,
						typeof event.len === "number" ? event.len : undefined,
					);
					return true;
				}
				if (event.ev === "undo") {
					state.component.handleTspQueryUndo();
					return true;
				}
			}
			if (event.id === LLAMA_SEARCH_LIST_ID && (event.ev === "select" || event.ev === "activate")) {
				if (typeof event.item !== "string" || !event.item.startsWith(LLAMA_SEARCH_ITEM_PREFIX)) return false;
				const idx = Number.parseInt(event.item.slice(LLAMA_SEARCH_ITEM_PREFIX.length), 10);
				if (!Number.isInteger(idx) || idx < 0) return false;
				if (event.ev === "activate" || idx === state.component.getTspSnapshot().selectedIndex) {
					state.component.handleTspActivate(idx);
				} else {
					state.component.handleTspSelect(idx);
				}
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "llama-confirm") {
					state.component.handleTspConfirm();
					return true;
				}
				if (event.act === "llama-cancel" || (event.id === LLAMA_OV_ID && event.act === "close")) {
					state.component.handleTspCancel();
					return true;
				}
			}
			return false;
		}
		if (state.kind === "models" || state.kind === "select") {
			if (event.id === LLAMA_LIST_ID && (event.ev === "select" || event.ev === "activate")) {
				if (typeof event.item !== "string" || !event.item.startsWith(LLAMA_ITEM_PREFIX)) return false;
				const idx = Number.parseInt(event.item.slice(LLAMA_ITEM_PREFIX.length), 10);
				if (!Number.isInteger(idx) || idx < 0) return false;
				if (event.ev === "activate" || idx === state.list.getTspListSnapshot().selectedIndex) {
					state.list.activateTspIndex(idx);
				} else {
					state.list.selectTspIndex(idx);
				}
				this.tui.requestRender();
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "llama-activate:0") {
					state.list.activateTspIndex(0);
					this.tui.requestRender();
					return true;
				}
				if (event.act === "llama-activate:1") {
					state.list.activateTspIndex(1);
					this.tui.requestRender();
					return true;
				}
				if (event.act === "llama-confirm") {
					state.list.activateTspIndex(state.list.getTspListSnapshot().selectedIndex);
					this.tui.requestRender();
					return true;
				}
				if (event.act === "llama-cancel" || (event.id === LLAMA_OV_ID && event.act === "close")) {
					state.onCancel();
					this.tui.requestRender();
					return true;
				}
			}
			return false;
		}
		return false;
	}
}

export async function showLlamaUi(ctx: ExtensionCommandContext, run: (ui: LlamaUi) => Promise<void>): Promise<void> {
	await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
		const view = new LlamaView(tui, theme, keybindings);
		void run(view).then(
			() => done(),
			(error: unknown) => {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				done();
			},
		);
		return view;
	});
}

export async function runWithProgress<T>(
	ui: LlamaUi,
	options: {
		title: string;
		model: string;
		initialMessage: string;
		cancelTitle: string;
		cancelMessage: string;
		run(signal: AbortSignal, update: (progress: LlamaProgress) => void): Promise<T>;
		cancel(): Promise<void>;
	},
): Promise<{ cancelled: true } | { cancelled: false; value: T }> {
	const controller = new AbortController();
	const state: ProgressState = { title: options.title, model: options.model, message: options.initialMessage };
	const settled = options
		.run(controller.signal, (progress) => {
			Object.assign(state, progress);
			ui.updateProgress(state);
		})
		.then(
			(value) => ({ ok: true as const, value }),
			(error: unknown) => ({ ok: false as const, error }),
		);
	let completed = false;
	settled.finally(() => {
		completed = true;
	});

	while (!completed) {
		const outcome = await Promise.race([
			settled.then(() => "settled" as const),
			ui.progress(state).then(() => "stop" as const),
		]);
		if (outcome === "settled") break;
		const stop = await ui.confirm(options.cancelTitle, options.cancelMessage);
		if (!stop || completed) continue;
		try {
			await options.cancel();
		} finally {
			controller.abort(new Error("Cancelled"));
		}
		await settled;
		return { cancelled: true };
	}

	const result = await settled;
	if (!result.ok) throw result.error;
	return { cancelled: false, value: result.value };
}
