import {
	type SelectItem,
	type SelectList,
	stripTerminalSequences,
	type TspEvent,
	type TspNode,
} from "@earendil-works/pi-tui";
import type { LlamaProgress } from "../llama/client.ts";
import type { HuggingFaceModel } from "../llama/huggingface.ts";

export interface LlamaProgressTspState extends LlamaProgress {
	readonly title: string;
	readonly model: string;
}

export interface LlamaSearchTspSnapshot {
	readonly inputValue: string;
	readonly inputCursor: number;
	readonly status: string;
	readonly results: readonly HuggingFaceModel[];
	readonly selectedIndex: number;
	readonly canConfirm: boolean;
}

export interface LlamaSearchTspTarget {
	getTspSnapshot(): LlamaSearchTspSnapshot;
	handleTspQueryEdit(from: number, to: number, text: string, cursor?: number, expectedLen?: number): void;
	handleTspQueryUndo(): void;
	handleTspSelect(index: number): void;
	handleTspActivate(index: number): void;
	handleTspConfirm(): void;
	handleTspCancel(): void;
}

export type LlamaTspViewState =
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
			readonly component: LlamaSearchTspTarget;
	  }
	| {
			readonly kind: "status";
			readonly title: string;
			readonly message: string;
	  }
	| {
			readonly kind: "progress";
			readonly state: LlamaProgressTspState;
	  };

const LLAMA_OV_ID = "mpi.llama.ov";
const LLAMA_LIST_ID = "mpi.llama.list";
const LLAMA_ITEM_PREFIX = "mpi.llama.item.";
const LLAMA_SEARCH_INPUT_ID = "mpi.llama.search";
const LLAMA_SEARCH_LIST_ID = "mpi.llama.search.list";
const LLAMA_SEARCH_ITEM_PREFIX = "mpi.llama.search.item.";

function compactCount(value: number): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
	if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
	return String(value);
}

function llamaModelVisual(item: SelectItem, downloadValue: string): { readonly icon: string; readonly tone?: string } {
	if (item.value === downloadValue) return { icon: "download", tone: "accent" };
	const desc = (item.description ?? "").toLowerCase();
	if (desc.includes("loaded")) return { icon: "check", tone: "success" };
	if (desc.includes("loading")) return { icon: "cpu", tone: "accent" };
	if (desc.includes("failed") || desc.includes("error")) return { icon: "x-circle", tone: "error" };
	return { icon: "cpu" };
}

export function getLlamaTspFocusId(state: LlamaTspViewState): string | null {
	return state.kind === "search" ? LLAMA_SEARCH_INPUT_ID : null;
}

export function renderLlamaTsp(
	state: LlamaTspViewState,
	options: { readonly downloadValue: string; readonly searchMaxVisible: number },
): TspNode {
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
					max: { lines: options.searchMaxVisible },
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
						const visual = llamaModelVisual(item, options.downloadValue);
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

export function handleLlamaTspEvent(
	state: LlamaTspViewState,
	event: TspEvent,
	handlers: { readonly requestRender: () => void; readonly onStopProgress: () => void },
): boolean {
	if (state.kind === "progress") {
		if (
			event.ev === "action" &&
			(event.act === "llama-stop" || (event.id === LLAMA_OV_ID && event.act === "close"))
		) {
			handlers.onStopProgress();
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
			handlers.requestRender();
			return true;
		}
		if (event.ev === "action" && typeof event.act === "string") {
			if (event.act === "llama-activate:0") {
				state.list.activateTspIndex(0);
				handlers.requestRender();
				return true;
			}
			if (event.act === "llama-activate:1") {
				state.list.activateTspIndex(1);
				handlers.requestRender();
				return true;
			}
			if (event.act === "llama-confirm") {
				state.list.activateTspIndex(state.list.getTspListSnapshot().selectedIndex);
				handlers.requestRender();
				return true;
			}
			if (event.act === "llama-cancel" || (event.id === LLAMA_OV_ID && event.act === "close")) {
				state.onCancel();
				handlers.requestRender();
				return true;
			}
		}
		return false;
	}
	return false;
}
