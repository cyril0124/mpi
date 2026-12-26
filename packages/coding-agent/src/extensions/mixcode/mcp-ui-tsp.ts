import {
	type Input,
	type SelectList,
	stripTerminalSequences,
	type TspEvent,
	type TspNode,
} from "@earendil-works/pi-tui";
import type { AuthUrlComponent } from "../../modes/interactive/components/auth-url.ts";
import type { McpMenu } from "../mcp/ui.ts";

export type McpTspViewState =
	| { readonly kind: "loading"; readonly title: string; readonly message: string }
	| {
			readonly kind: "menu";
			readonly menu: McpMenu;
			readonly list?: SelectList;
			readonly onCancel: () => void;
	  }
	| {
			readonly kind: "status";
			readonly title: string;
			readonly message: string;
			readonly onCancel?: () => void;
	  }
	| {
			readonly kind: "redirect-url";
			readonly title: string;
			readonly authorizationUrl: string;
			readonly input: Input;
			readonly link: AuthUrlComponent;
			readonly onSubmit: (value: string) => void;
			readonly onCancel: () => void;
	  };

const MCP_OV_ID = "mpi.mcp.ov";
const MCP_LIST_ID = "mpi.mcp.list";
const MCP_ITEM_PREFIX = "mpi.mcp.item.";
const MCP_REDIRECT_INPUT_ID = "mpi.mcp.redirect";

function mcpItemVisual(detail?: string): { readonly icon?: string; readonly tone?: string } {
	if (!detail) return {};
	const plain = stripTerminalSequences(detail).toLowerCase();
	if (/\b(failed|error|disconnected)\b/.test(plain)) return { icon: "x-circle", tone: "error" };
	if (/\b(sign in|auth|expired|login)\b/.test(plain)) return { icon: "key-round", tone: "warning" };
	if (/\b(connecting|reconnecting|loading)\b/.test(plain)) return { icon: "plug", tone: "accent" };
	if (/\b(connected|ready|tools?)\b/.test(plain)) return { icon: "check", tone: "success" };
	return {};
}

export function getMcpTspFocusId(state: McpTspViewState): string | null {
	return state.kind === "redirect-url" ? MCP_REDIRECT_INPUT_ID : null;
}

export function renderMcpTsp(state: McpTspViewState, maxVisibleItems: number): TspNode {
	const closeId = `${MCP_OV_ID}.close`;
	const footId = `${MCP_OV_ID}.foot`;

	if (state.kind === "loading" || state.kind === "status") {
		const cancellable = state.kind === "status" && state.onCancel !== undefined;
		return {
			id: MCP_OV_ID,
			k: "overlay",
			p: {
				anchor: "center",
				size: "sm",
				modal: true,
				icon: "plug",
				head: state.title,
				...(cancellable ? { end: closeId, foot: footId, actions: { outside: "mcp-cancel" } } : {}),
				role: "mpi.dlg.loader",
			},
			c: [
				...(cancellable
					? [
							{
								id: closeId,
								k: "button",
								p: {
									icon: "x",
									size: "sm",
									variant: "quiet",
									aria: "Cancel",
									title: "Cancel (Esc)",
									actions: { click: "mcp-cancel" },
								},
							} satisfies TspNode,
						]
					: []),
				{
					id: `${MCP_OV_ID}.spin`,
					k: "spinner",
					p: { label: state.message, role: "mpi.dlg.loader.spin" },
				},
				{
					id: `${MCP_OV_ID}.prog`,
					k: "progress",
					p: { role: "mpi.dlg.loader.bar" },
				},
				...(cancellable
					? [
							{
								id: footId,
								k: "row",
								p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
								c: [
									{
										id: `${MCP_OV_ID}.cancel`,
										k: "button",
										p: {
											text: "Cancel",
											variant: "quiet",
											keys: ["esc"],
											actions: { click: "mcp-cancel" },
										},
									},
								],
							} satisfies TspNode,
						]
					: []),
			],
		};
	}

	if (state.kind === "redirect-url") {
		const snap = state.input.getTspInputSnapshot();
		return {
			id: MCP_OV_ID,
			k: "overlay",
			p: {
				anchor: "center",
				size: "md",
				modal: true,
				icon: "key-round",
				head: state.title,
				end: closeId,
				foot: footId,
				role: "mpi.dlg.login",
				actions: { outside: "mcp-cancel" },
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
						actions: { click: "mcp-cancel" },
					},
				},
				{
					id: `${MCP_OV_ID}.hint1`,
					k: "text",
					p: {
						text: "Approve access in your browser. If it did not open, visit:",
						tone: "muted",
						role: "mpi.dlg.desc",
					},
				},
				{
					id: `${MCP_OV_ID}.urlrow`,
					k: "row",
					p: { align: "center", gap: "sm", role: "mpi.dlg.url-box" },
					c: [
						{
							id: `${MCP_OV_ID}.url`,
							k: "text",
							p: {
								text: state.authorizationUrl,
								tone: "accent",
								role: "mpi.dlg.url-text",
								grow: 1,
							},
						},
						{
							id: `${MCP_OV_ID}.copy`,
							k: "button",
							p: {
								icon: "copy",
								text: "Copy URL",
								size: "sm",
								variant: "quiet",
								actions: { click: "mcp-copy-url" },
							},
						},
					],
				},
				{
					id: `${MCP_OV_ID}.hint2`,
					k: "text",
					p: {
						text: "If the browser runs on another machine, paste the URL it was redirected to:",
						tone: "muted",
						role: "mpi.dlg.desc",
					},
				},
				{
					id: MCP_REDIRECT_INPUT_ID,
					k: "input",
					p: {
						text: snap.value,
						cursor: snap.cursor,
						placeholder: "Paste redirect URL…",
						role: "mpi.dlg.input",
					},
				},
				{
					id: footId,
					k: "row",
					p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
					c: [
						{
							id: `${MCP_OV_ID}.cancel`,
							k: "button",
							p: {
								text: "Cancel",
								variant: "quiet",
								keys: ["esc"],
								actions: { click: "mcp-cancel" },
							},
						},
						{
							id: `${MCP_OV_ID}.submit`,
							k: "button",
							p: {
								text: "Submit",
								variant: "primary",
								keys: ["enter"],
								disabled: snap.value.trim().length === 0,
								actions: { click: "mcp-submit" },
							},
						},
					],
				},
			],
		};
	}

	const listSnap = state.list?.getTspListSnapshot();
	const items = listSnap?.items ?? state.menu.items;
	const selectedIndex = listSnap?.selectedIndex ?? 0;
	const bodyChildren: TspNode[] = [];
	if (state.menu.details) {
		bodyChildren.push({
			id: `${MCP_OV_ID}.details`,
			k: "text",
			p: { text: stripTerminalSequences(state.menu.details), tone: "muted", role: "mpi.dlg.desc" },
		});
	}
	if (state.menu.error) {
		bodyChildren.push({
			id: `${MCP_OV_ID}.error`,
			k: "text",
			p: { text: stripTerminalSequences(state.menu.error), tone: "error", role: "mpi.dlg.warn" },
		});
	}
	if (items.length === 0) {
		bodyChildren.push({
			id: `${MCP_OV_ID}.empty`,
			k: "empty",
			p: { title: state.menu.empty ?? "Nothing to show." },
		});
	} else {
		bodyChildren.push({
			id: MCP_LIST_ID,
			k: "list",
			p: {
				role: "mpi.dlg.list",
				selected: `${MCP_ITEM_PREFIX}${selectedIndex}`,
				max: { lines: maxVisibleItems },
			},
			c: items.map((item, idx): TspNode => {
				const label = stripTerminalSequences(item.label);
				const detail = item.description ? stripTerminalSequences(item.description) : undefined;
				const visual = mcpItemVisual(detail);
				return {
					id: `${MCP_ITEM_PREFIX}${idx}`,
					k: "item",
					p: {
						label,
						...(detail ? { detail } : {}),
						...(visual.icon ? { icon: visual.icon } : {}),
						...(visual.tone ? { tone: visual.tone } : {}),
					},
				};
			}),
		});
	}
	const cancelTitle = state.menu.cancelLabel.charAt(0).toUpperCase() + state.menu.cancelLabel.slice(1);
	const confirmTitle = state.menu.confirmLabel.charAt(0).toUpperCase() + state.menu.confirmLabel.slice(1);
	return {
		id: MCP_OV_ID,
		k: "overlay",
		p: {
			anchor: "center",
			size: "md",
			modal: true,
			icon: "plug",
			head: state.menu.title,
			...(items.length > 0 ? { meta: `${selectedIndex + 1} / ${items.length}` } : {}),
			end: closeId,
			foot: footId,
			role: "mpi.dlg.mcp",
			actions: { outside: "mcp-cancel" },
		},
		c: [
			{
				id: closeId,
				k: "button",
				p: {
					icon: "x",
					size: "sm",
					variant: "quiet",
					aria: cancelTitle,
					title: `${cancelTitle} (Esc)`,
					actions: { click: "mcp-cancel" },
				},
			},
			...bodyChildren,
			{
				id: footId,
				k: "row",
				p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: [
					{
						id: `${MCP_OV_ID}.cancel`,
						k: "button",
						p: {
							text: cancelTitle,
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "mcp-cancel" },
						},
					},
					...(items.length > 0
						? [
								{
									id: `${MCP_OV_ID}.confirm`,
									k: "button",
									p: {
										text: confirmTitle,
										variant: "primary",
										keys: ["enter"],
										actions: { click: "mcp-confirm" },
									},
								} satisfies TspNode,
							]
						: []),
				],
			},
		],
	};
}

export function handleMcpTspEvent(state: McpTspViewState, event: TspEvent, requestRender: () => void): boolean {
	if (state.kind === "menu") {
		if (event.id === MCP_LIST_ID && (event.ev === "select" || event.ev === "activate")) {
			if (typeof event.item !== "string" || !event.item.startsWith(MCP_ITEM_PREFIX)) return false;
			const idx = Number.parseInt(event.item.slice(MCP_ITEM_PREFIX.length), 10);
			if (!Number.isInteger(idx) || idx < 0 || !state.list) return false;
			if (event.ev === "activate" || idx === state.list.getTspListSnapshot().selectedIndex) {
				state.list.activateTspIndex(idx);
			} else {
				state.list.selectTspIndex(idx);
			}
			requestRender();
			return true;
		}
		if (event.ev === "action" && typeof event.act === "string") {
			if (event.act === "mcp-confirm" && state.list) {
				state.list.activateTspIndex(state.list.getTspListSnapshot().selectedIndex);
				requestRender();
				return true;
			}
			if (event.act === "mcp-cancel" || (event.id === MCP_OV_ID && event.act === "close")) {
				state.onCancel();
				requestRender();
				return true;
			}
		}
		return false;
	}
	if (state.kind === "status") {
		if (
			state.onCancel &&
			event.ev === "action" &&
			(event.act === "mcp-cancel" || (event.id === MCP_OV_ID && event.act === "close"))
		) {
			state.onCancel();
			requestRender();
			return true;
		}
		return false;
	}
	if (state.kind === "redirect-url") {
		if (event.id === MCP_REDIRECT_INPUT_ID) {
			if (
				event.ev === "edit" &&
				typeof event.from === "number" &&
				typeof event.to === "number" &&
				typeof event.text === "string"
			) {
				state.input.applyTspRangeEdit(
					event.from,
					event.to,
					event.text,
					typeof event.cursor === "number" ? event.cursor : undefined,
					typeof event.len === "number" ? event.len : undefined,
				);
				requestRender();
				return true;
			}
			if (event.ev === "undo") {
				state.input.applyTspUndo();
				requestRender();
				return true;
			}
		}
		if (event.ev === "action" && typeof event.act === "string") {
			if (event.act === "mcp-copy-url") {
				void state.link.copy();
				return true;
			}
			if (event.act === "mcp-submit") {
				const val = state.input.getValue().trim();
				if (val) state.onSubmit(val);
				requestRender();
				return true;
			}
			if (event.act === "mcp-cancel" || (event.id === MCP_OV_ID && event.act === "close")) {
				state.onCancel();
				requestRender();
				return true;
			}
		}
		return false;
	}
	return false;
}
