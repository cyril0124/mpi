/**
 * The `/mcp` manager view: menus that rebuild while servers connect, a read-only status screen, and
 * the sign-in screen that accepts a pasted redirect URL.
 */

import {
	type Component,
	Container,
	type Focusable,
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
import { AuthUrlComponent } from "../../modes/interactive/components/auth-url.ts";
import { DynamicBorder } from "../../modes/interactive/components/dynamic-border.ts";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import { getSelectListTheme, type Theme } from "../../modes/interactive/theme/theme.ts";

export interface McpMenu {
	title: string;
	/** Shown below the title. */
	details?: string;
	/** Shown below the details in the error color. */
	error?: string;
	items: SelectItem[];
	/** Shown when there are no items. */
	empty?: string;
	/** Value of the item selected when the menu opens. */
	selected?: string;
	/** What the confirm key does, for the key hint. */
	confirmLabel: string;
	/** What the cancel key does, for the key hint. */
	cancelLabel: string;
}

export interface McpUi {
	/**
	 * Show a menu and resolve to the chosen item's value, or undefined when cancelled. `subscribe`
	 * rebuilds the menu on every change, keeping the selected item.
	 */
	menu(build: () => McpMenu, subscribe?: (listener: () => void) => () => void): Promise<string | undefined>;
	/** Show a message while an operation runs. With `onCancel`, the cancel key calls it. */
	status(title: string, message: string, onCancel?: () => void): void;
	/**
	 * Show the authorization URL and wait for a pasted redirect URL. Resolves to undefined when
	 * cancelled or when `signal` aborts (the browser reached the callback).
	 */
	redirectUrl(title: string, authorizationUrl: string, signal: AbortSignal): Promise<string | undefined>;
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

const MAX_VISIBLE_ITEMS = 12;

type InputHandler = Pick<Component, "handleInput" | "capturesViewportInput">;

type McpTspViewState =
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

export class McpManagerView implements McpUi, Component, Focusable, TspRenderable {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private content: Container;
	private inputHandler: InputHandler | undefined;
	private inputTarget: Focusable | undefined;
	private tspState: McpTspViewState;
	private _focused = false;

	constructor(tui: TUI, theme: Theme, keybindings: KeybindingsManager) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.tspState = { kind: "loading", title: "MCP servers", message: "Loading…" };
		this.content = frame(theme, "MCP servers", [new Text(theme.fg("muted", "Loading…"), 1, 1)]);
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
		this.content = content;
		this.inputHandler = inputHandler;
		this.inputTarget = inputTarget;
		if (this.inputTarget) this.inputTarget.focused = this._focused;
		this.tui.requestRender();
	}

	menu(build: () => McpMenu, subscribe?: (listener: () => void) => () => void): Promise<string | undefined> {
		return new Promise((resolve) => {
			let unsubscribe: (() => void) | undefined;
			let settled = false;
			const finish = (value: string | undefined) => {
				if (settled) return;
				settled = true;
				unsubscribe?.();
				resolve(value);
			};
			let selected: string | undefined;
			const render = () => {
				const menu = build();
				const wanted = selected ?? menu.selected;
				const body: Component[] = [];
				if (menu.details) body.push(new Text(this.theme.fg("muted", menu.details), 1, 0));
				if (menu.error) body.push(new Text(this.theme.fg("error", menu.error), 1, 0));
				body.push(new Spacer(1));
				const footer = `${keyHint("tui.select.confirm", menu.confirmLabel)} • ${keyHint("tui.select.cancel", menu.cancelLabel)}`;
				if (menu.items.length === 0) {
					body.push(new Text(this.theme.fg("muted", menu.empty ?? "Nothing to show."), 1, 0));
					this.tspState = { kind: "menu", menu, onCancel: () => finish(undefined) };
					this.setContent(frame(this.theme, menu.title, body, keyHint("tui.select.cancel", menu.cancelLabel)), {
						handleInput: (data) => {
							if (this.keybindings.matches(data, "tui.select.cancel")) finish(undefined);
						},
					});
					return;
				}
				const list = new SelectList(
					menu.items,
					Math.min(menu.items.length, MAX_VISIBLE_ITEMS),
					getSelectListTheme(),
				);
				const index = menu.items.findIndex((item) => item.value === wanted);
				if (index !== -1) list.setSelectedIndex(index);
				selected = list.getSelectedItem()?.value;
				list.onSelectionChange = (item) => {
					selected = item.value;
				};
				list.onSelect = (item) => finish(item.value);
				list.onCancel = () => finish(undefined);
				body.push(list);
				this.tspState = { kind: "menu", menu, list, onCancel: () => finish(undefined) };
				this.setContent(frame(this.theme, menu.title, body, footer), list);
			};
			render();
			unsubscribe = subscribe?.(() => {
				if (!settled) render();
			});
		});
	}

	status(title: string, message: string, onCancel?: () => void): void {
		const body = [new Spacer(1), new Text(this.theme.fg("muted", message), 1, 0)];
		this.tspState = { kind: "status", title, message, ...(onCancel ? { onCancel } : {}) };
		if (!onCancel) {
			this.setContent(frame(this.theme, title, body));
			return;
		}
		this.setContent(frame(this.theme, title, body, keyHint("tui.select.cancel", "cancel")), {
			handleInput: (data) => {
				if (this.keybindings.matches(data, "tui.select.cancel")) onCancel();
			},
		});
	}

	redirectUrl(title: string, authorizationUrl: string, signal: AbortSignal): Promise<string | undefined> {
		return new Promise((resolve) => {
			let settled = false;
			const finish = (value: string | undefined) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			};
			const onAbort = () => finish(undefined);
			if (signal.aborted) {
				finish(undefined);
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
			const input = new Input();
			const link = new AuthUrlComponent(this.tui, authorizationUrl);
			const body: Component[] = [
				new Spacer(1),
				new Text(this.theme.fg("muted", "Approve access in your browser. If it did not open, visit:"), 1, 0),
				link,
				new Spacer(1),
				new Text(
					this.theme.fg("muted", "If the browser runs on another machine, paste the URL it was redirected to:"),
					1,
					0,
				),
				input,
			];
			this.tspState = {
				kind: "redirect-url",
				title,
				authorizationUrl,
				input,
				link,
				onSubmit: (value) => finish(value),
				onCancel: () => finish(undefined),
			};
			this.setContent(
				frame(
					this.theme,
					title,
					body,
					`${keyHint("tui.select.confirm", "submit")} • ${keyHint("tui.select.cancel", "cancel")}`,
				),
				{
					handleInput: (data) => {
						if (this.keybindings.matches(data, "tui.select.confirm")) {
							const value = input.getValue().trim();
							if (value) finish(value);
							return;
						}
						if (this.keybindings.matches(data, "tui.select.cancel")) {
							finish(undefined);
							return;
						}
						if (this.keybindings.matches(data, "app.message.copy")) {
							void link.copy();
							return;
						}
						input.handleInput(data);
					},
				},
				input,
			);
		});
	}

	handleInput(data: string): void {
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
		return this.tspState.kind === "redirect-url" ? MCP_REDIRECT_INPUT_ID : null;
	}

	renderTsp(): TspNode {
		const state = this.tspState;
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

		// Menu state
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
					max: { lines: MAX_VISIBLE_ITEMS },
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

	handleTspEvent(event: TspEvent): boolean {
		const state = this.tspState;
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
				this.tui.requestRender();
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "mcp-confirm" && state.list) {
					state.list.activateTspIndex(state.list.getTspListSnapshot().selectedIndex);
					this.tui.requestRender();
					return true;
				}
				if (event.act === "mcp-cancel" || (event.id === MCP_OV_ID && event.act === "close")) {
					state.onCancel();
					this.tui.requestRender();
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
				this.tui.requestRender();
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
					this.tui.requestRender();
					return true;
				}
				if (event.ev === "undo") {
					state.input.applyTspUndo();
					this.tui.requestRender();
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
					this.tui.requestRender();
					return true;
				}
				if (event.act === "mcp-cancel" || (event.id === MCP_OV_ID && event.act === "close")) {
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

/** Run `manage` in the manager view until it returns. */
export async function showMcpManager(
	ctx: ExtensionCommandContext,
	manage: (ui: McpUi) => Promise<void>,
): Promise<void> {
	await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
		const view = new McpManagerView(tui, theme, keybindings);
		void manage(view).then(
			() => done(),
			(error: unknown) => {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				done();
			},
		);
		return view;
	});
}
