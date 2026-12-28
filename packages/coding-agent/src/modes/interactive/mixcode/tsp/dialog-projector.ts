/**
 * Native TSP dialog projector for MixCode & extension modal components:
 * - `ExtensionSelectorComponent` (`ctx.ui.select`, `ctx.ui.confirm`, MCP / branch summary / auth method prompts)
 * - `ExtensionInputComponent` (`ctx.ui.input`)
 * - `ExtensionEditorComponent` (`ctx.ui.editor`)
 * - `QuitConfirmComponent` (`Ctrl+Q`)
 *
 * Projects directly from live TUI component instances mounted in `editorContainer` or
 * `ui.showOverlay()` so multi-tab dialog parking, `AbortSignal`, countdown timers,
 * custom keybindings, and external-editor suspend/resume stay intact while rendering
 * with native Tern `overlay`, `list`, `input`, `editor`, and `button` nodes.
 */

import { isPreferredProvider } from "@earendil-works/pi-ai/providers/preferred";
import {
	type Component,
	getKeybindings,
	type SettingItem,
	stripTerminalSequences,
	type TspEvent,
	type TspNode,
} from "@earendil-works/pi-tui";
import { APP_NAME } from "../../../../config.ts";
import { displayUrl } from "../../../../utils/web-url.ts";
import { BorderedLoader } from "../../components/bordered-loader.ts";
import { ExtensionEditorComponent } from "../../components/extension-editor.ts";
import { ExtensionInputComponent } from "../../components/extension-input.ts";
import { ExtensionSelectorComponent } from "../../components/extension-selector.ts";
import { LoginDialogComponent } from "../../components/login-dialog.ts";
import { ConsoleNotice } from "../../components/mixcode/console/console-notice.ts";
import { ContextLimitSelectorComponent } from "../../components/mixcode/context-limit/context-limit-selector.ts";
import {
	SaveLayoutBeforeCloseComponent,
	TabLayoutNamePromptComponent,
} from "../../components/mixcode/multi-tab/tab-layout-name-prompt.ts";
import { QuitConfirmComponent } from "../../components/mixcode/quit-confirm/quit-confirm.ts";
import { SettingsPanelBody } from "../../components/mixcode/settings/settings-panel.ts";
import { TypedWordConfirmComponent } from "../../components/mixcode/typed-word-confirm/typed-word-confirm.ts";
import { UserMessagePreviewPanel } from "../../components/mixcode/vim-user-messages/user-message-preview-panel.ts";
import {
	type AuthSelectorProvider,
	formatAuthSelectorProviderType,
	OAuthSelectorComponent,
} from "../../components/oauth-selector.ts";
import { ThemeSubmenu, ToggleSettingsSubmenu } from "../../components/settings-selector.ts";
import { SelectSubmenu, SteppedSubmenu } from "../../components/settings-submenu.ts";
import { TrustSelectorComponent } from "../../components/trust-selector.ts";
import { inferModelLogoId, inferProviderLogoId, toTernProviderIcon } from "./provider-icons.ts";

export interface ProjectedNativeDialog {
	readonly node: TspNode;
	readonly focusId?: string;
	handleEvent(event: TspEvent): boolean;
}

const DANGER_TITLE_RE = /\b(delete|remove|discard|destroy|overwrite|reset|purge|drop|quit|kill)\b/i;

function splitHeadingAndBody(
	rawTitle: string,
	extraDescription?: string,
): {
	readonly head: string;
	readonly body?: string;
} {
	const lines = rawTitle.split(/\r?\n/);
	const head = (lines[0] ?? "").trim() || rawTitle.trim();
	const fromTitle = lines.slice(1).join("\n").trim();
	const extra = extraDescription?.trim() ?? "";
	const combined = [fromTitle, extra].filter((part) => part.length > 0).join("\n\n");
	return { head, ...(combined ? { body: combined } : {}) };
}

function isBinaryYesNoConfirm(options: readonly string[]): boolean {
	return (
		options.length === 2 && options[0]!.trim().toLowerCase() === "yes" && options[1]!.trim().toLowerCase() === "no"
	);
}

function findShortcutForOption(
	shortcuts: Readonly<Record<string, string>> | undefined,
	option: string,
): string | undefined {
	if (!shortcuts) return undefined;
	for (const [key, value] of Object.entries(shortcuts)) {
		if (value === option) return key;
	}
	return undefined;
}

function projectExtensionSelectorDialog(comp: ExtensionSelectorComponent, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const { head, body } = splitHeadingAndBody(snap.title, snap.description);
	const countdownMeta = snap.remainingSeconds !== undefined ? `${snap.remainingSeconds}s` : undefined;
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;

	if (isBinaryYesNoConfirm(snap.options)) {
		const isDanger = DANGER_TITLE_RE.test(head) || (body !== undefined && DANGER_TITLE_RE.test(body));
		const yesLabel = snap.options[0]!;
		const noLabel = snap.options[1]!;
		const yesKey = findShortcutForOption(snap.keyShortcuts, yesLabel);
		const noKey = findShortcutForOption(snap.keyShortcuts, noLabel);
		const size: "sm" | "md" = body && (body.length > 100 || body.includes("\n")) ? "md" : "sm";

		const node: TspNode = {
			id: baseId,
			k: "overlay",
			p: {
				anchor: "center",
				size,
				modal: true,
				icon: isDanger ? "warn" : "help",
				head: head || "Confirm",
				...(countdownMeta ? { meta: countdownMeta } : {}),
				end: closeId,
				foot: footId,
				role: "mpi.dlg.confirm",
				actions: { outside: "dlg-cancel" },
			},
			c: [
				{
					id: closeId,
					k: "button",
					p: {
						icon: "x",
						size: "sm",
						variant: "quiet",
						aria: "Close dialog",
						title: "Cancel (Esc)",
						actions: { click: "dlg-cancel" },
					},
				},
				{
					id: `${baseId}.body`,
					k: "text",
					p: {
						text: body || "Confirm this action?",
						role: "mpi.dlg.body",
					},
				},
				{
					id: footId,
					k: "row",
					p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
					c: [
						{
							id: `${baseId}.no`,
							k: "button",
							p: {
								text: noLabel,
								variant: snap.selectedIndex === 1 ? "default" : "quiet",
								...(noKey ? { keys: [noKey] } : { keys: ["esc"] }),
								...(snap.selectedIndex === 1 ? { mark: "focused" } : {}),
								actions: { click: "dlg-activate:1" },
							},
						},
						{
							id: `${baseId}.yes`,
							k: "button",
							p: {
								text: yesLabel,
								variant: isDanger ? "danger" : "primary",
								...(yesKey ? { keys: [yesKey] } : { keys: ["enter"] }),
								...(snap.selectedIndex === 0 ? { mark: "focused" } : {}),
								actions: { click: "dlg-activate:0" },
							},
						},
					],
				},
			],
		};

		return {
			node,
			handleEvent(event) {
				if (event.ev !== "action" || typeof event.act !== "string") return false;
				if (event.act === "dlg-activate:0") {
					comp.handleTspActivate(0);
					return true;
				}
				if (event.act === "dlg-activate:1") {
					comp.handleTspActivate(1);
					return true;
				}
				if (event.act === "dlg-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
				return false;
			},
		};
	}

	const listId = `${baseId}.list`;
	const itemPrefix = `${baseId}.opt.`;
	const maxOptionLen = snap.options.reduce((max, opt) => Math.max(max, opt.length), 0);
	const size: "md" | "lg" = maxOptionLen > 60 ? "lg" : "md";
	const meta =
		countdownMeta ?? (snap.options.length > 0 ? `${snap.selectedIndex + 1} / ${snap.options.length}` : undefined);

	const bodyChildren: TspNode[] = [];
	if (body) {
		bodyChildren.push({
			id: `${baseId}.desc`,
			k: "text",
			p: { text: body, tone: "muted", role: "mpi.dlg.desc" },
		});
	}
	bodyChildren.push({
		id: listId,
		k: "list",
		p: {
			role: "mpi.dlg.list",
			selected: snap.options.length > 0 ? `${itemPrefix}${snap.selectedIndex}` : undefined,
			max: { lines: 12 },
			empty: "No options",
		},
		c: snap.options.map((option, idx): TspNode => {
			const shortcut = findShortcutForOption(snap.keyShortcuts, option);
			return {
				id: `${itemPrefix}${idx}`,
				k: "item",
				p: {
					label: option,
					...(shortcut ? { hint: [shortcut] } : {}),
				},
			};
		}),
	});

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size,
			modal: true,
			icon: "list",
			head: head || "Select an option",
			...(meta ? { meta } : {}),
			end: closeId,
			foot: footId,
			role: "mpi.dlg.select",
			actions: { outside: "dlg-cancel" },
		},
		c: [
			{
				id: closeId,
				k: "button",
				p: {
					icon: "x",
					size: "sm",
					variant: "quiet",
					aria: "Close dialog",
					title: "Cancel (Esc)",
					actions: { click: "dlg-cancel" },
				},
			},
			...bodyChildren,
			{
				id: footId,
				k: "row",
				p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: [
					{
						id: `${baseId}.cancel`,
						k: "button",
						p: {
							text: "Cancel",
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "dlg-cancel" },
						},
					},
					{
						id: `${baseId}.confirm`,
						k: "button",
						p: {
							text: "Select",
							variant: "primary",
							keys: ["enter"],
							disabled: snap.options.length === 0,
							actions: { click: "dlg-confirm" },
						},
					},
				],
			},
		],
	};

	const parseOptionIndex = (itemId: unknown): number | undefined => {
		if (typeof itemId !== "string" || !itemId.startsWith(itemPrefix)) return undefined;
		const parsed = Number.parseInt(itemId.slice(itemPrefix.length), 10);
		return Number.isInteger(parsed) && parsed >= 0 && parsed < snap.options.length ? parsed : undefined;
	};

	return {
		node,
		handleEvent(event) {
			if (event.id === listId && event.ev === "select") {
				const idx = parseOptionIndex(event.item);
				if (idx === undefined) return false;
				// Clicking the already-highlighted row activates it (matching Tern pickers);
				// clicking another row moves selection so the user can inspect before confirming.
				if (idx === comp.getTspSnapshot().selectedIndex) {
					comp.handleTspActivate(idx);
				} else {
					comp.handleTspSelect(idx);
				}
				return true;
			}
			if (event.id === listId && event.ev === "activate") {
				const idx = parseOptionIndex(event.item);
				if (idx === undefined) return false;
				comp.handleTspActivate(idx);
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "dlg-confirm") {
					comp.handleTspActivate(comp.getTspSnapshot().selectedIndex);
					return true;
				}
				if (event.act === "dlg-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

function projectExtensionInputDialog(comp: ExtensionInputComponent, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const { head, body } = splitHeadingAndBody(snap.title, snap.description);
	const countdownMeta = snap.remainingSeconds !== undefined ? `${snap.remainingSeconds}s` : undefined;
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const fieldId = `${baseId}.field`;

	const bodyChildren: TspNode[] = [];
	if (body) {
		bodyChildren.push({
			id: `${baseId}.desc`,
			k: "text",
			p: { text: body, tone: "muted", role: "mpi.dlg.desc" },
		});
	}
	bodyChildren.push({
		id: fieldId,
		k: "input",
		p: {
			text: snap.value,
			cursor: snap.cursor,
			placeholder: snap.placeholder ?? "Enter value…",
			role: "mpi.dlg.input",
		},
	});

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "md",
			modal: true,
			icon: "pen",
			head: head || "Input",
			...(countdownMeta ? { meta: countdownMeta } : {}),
			end: closeId,
			foot: footId,
			role: "mpi.dlg.input-sheet",
			actions: { outside: "dlg-cancel" },
		},
		c: [
			{
				id: closeId,
				k: "button",
				p: {
					icon: "x",
					size: "sm",
					variant: "quiet",
					aria: "Close dialog",
					title: "Cancel (Esc)",
					actions: { click: "dlg-cancel" },
				},
			},
			...bodyChildren,
			{
				id: footId,
				k: "row",
				p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: [
					{
						id: `${baseId}.cancel`,
						k: "button",
						p: {
							text: "Cancel",
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "dlg-cancel" },
						},
					},
					{
						id: `${baseId}.submit`,
						k: "button",
						p: {
							text: "Submit",
							variant: "primary",
							keys: ["enter"],
							actions: { click: "dlg-submit" },
						},
					},
				],
			},
		],
	};

	return {
		node,
		focusId: fieldId,
		handleEvent(event) {
			if (event.id === fieldId) {
				if (
					event.ev === "edit" &&
					typeof event.from === "number" &&
					typeof event.to === "number" &&
					typeof event.text === "string"
				) {
					const cursor = typeof event.cursor === "number" ? event.cursor : undefined;
					const expectedLen = typeof event.len === "number" ? event.len : undefined;
					comp.handleTspEdit(event.from, event.to, event.text, cursor, expectedLen);
					return true;
				}
				if (event.ev === "undo") {
					comp.handleTspUndo();
					return true;
				}
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "dlg-submit") {
					comp.handleTspSubmit();
					return true;
				}
				if (event.act === "dlg-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

function projectExtensionEditorDialog(comp: ExtensionEditorComponent, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const { head, body } = splitHeadingAndBody(snap.title, snap.description);
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const fieldId = `${baseId}.field`;

	const bodyChildren: TspNode[] = [];
	if (body) {
		bodyChildren.push({
			id: `${baseId}.desc`,
			k: "text",
			p: { text: body, tone: "muted", role: "mpi.dlg.desc" },
		});
	}
	bodyChildren.push({
		id: fieldId,
		k: "editor",
		p: {
			text: snap.text,
			cursor: snap.cursor,
			placeholder: "Enter text…",
			maxLines: 14,
			role: "mpi.dlg.editor",
		},
	});
	if (snap.externalEditorError) {
		bodyChildren.push({
			id: `${baseId}.err`,
			k: "row",
			p: { gap: "xs", align: "center", role: "mpi.dlg.warn" },
			c: [
				{ id: `${baseId}.err.ic`, k: "icon", p: { name: "warn", tone: "warning" } },
				{ id: `${baseId}.err.t`, k: "text", p: { text: snap.externalEditorError, tone: "warning" } },
			],
		});
	}

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "lg",
			modal: true,
			icon: "doc",
			head: head || "Edit Text",
			end: closeId,
			foot: footId,
			role: "mpi.dlg.editor-sheet",
			actions: { outside: "dlg-cancel" },
		},
		c: [
			{
				id: closeId,
				k: "button",
				p: {
					icon: "x",
					size: "sm",
					variant: "quiet",
					aria: "Close editor",
					title: "Cancel (Esc)",
					actions: { click: "dlg-cancel" },
				},
			},
			...bodyChildren,
			{
				id: footId,
				k: "row",
				p: { align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: [
					{
						id: `${baseId}.ext`,
						k: "button",
						p: {
							text: "External editor",
							icon: "open",
							variant: "quiet",
							keys: getKeybindings()
								.getKeys("app.editor.external")[0]
								?.split(/\+(?=.)/),
							actions: { click: "dlg-external-editor" },
						},
					},
					{
						id: `${baseId}.hint`,
						k: "text",
						p: { text: "⇧⏎ newline", tone: "dim", role: "mpi.dlg.hint", wrap: "none" },
					},
					{ id: `${baseId}.sp`, k: "spacer", p: { size: "xs", grow: 1 } },
					{
						id: `${baseId}.cancel`,
						k: "button",
						p: {
							text: "Cancel",
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "dlg-cancel" },
						},
					},
					{
						id: `${baseId}.submit`,
						k: "button",
						p: {
							text: "Submit",
							variant: "primary",
							keys: ["enter"],
							actions: { click: "dlg-submit" },
						},
					},
				],
			},
		],
	};

	return {
		node,
		focusId: fieldId,
		handleEvent(event) {
			if (event.id === fieldId) {
				if (
					event.ev === "edit" &&
					typeof event.from === "number" &&
					typeof event.to === "number" &&
					typeof event.text === "string"
				) {
					const cursor = typeof event.cursor === "number" ? event.cursor : undefined;
					const expectedLen = typeof event.len === "number" ? event.len : undefined;
					comp.handleTspEdit(event.from, event.to, event.text, cursor, expectedLen);
					return true;
				}
				if (event.ev === "undo") {
					comp.handleTspUndo();
					return true;
				}
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "dlg-external-editor") {
					comp.handleTspExternalEditor();
					return true;
				}
				if (event.act === "dlg-submit") {
					comp.handleTspSubmit();
					return true;
				}
				if (event.act === "dlg-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

function projectQuitConfirmDialog(comp: QuitConfirmComponent, baseId: string): ProjectedNativeDialog {
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "sm",
			modal: true,
			icon: "power",
			head: `Quit ${APP_NAME}`,
			end: closeId,
			foot: footId,
			role: "mpi.dlg.quit",
			actions: { outside: "quit-cancel" },
		},
		c: [
			{
				id: closeId,
				k: "button",
				p: {
					icon: "x",
					size: "sm",
					variant: "quiet",
					aria: "Close dialog",
					title: "Cancel (Esc)",
					actions: { click: "quit-cancel" },
				},
			},
			{
				id: `${baseId}.body`,
				k: "text",
				p: {
					text: "Are you sure you want to quit?",
					role: "mpi.dlg.body",
				},
			},
			{
				id: footId,
				k: "row",
				p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: [
					{
						id: `${baseId}.cancel`,
						k: "button",
						p: {
							text: "Cancel",
							variant: "quiet",
							keys: ["n", "esc"],
							actions: { click: "quit-cancel" },
						},
					},
					{
						id: `${baseId}.confirm`,
						k: "button",
						p: {
							text: "Quit",
							variant: "danger",
							keys: ["y"],
							actions: { click: "quit-confirm" },
						},
					},
				],
			},
		],
	};

	return {
		node,
		handleEvent(event) {
			if (event.ev !== "action" || typeof event.act !== "string") return false;
			if (event.act === "quit-confirm") {
				comp.confirm();
				return true;
			}
			if (event.act === "quit-cancel" || (event.id === baseId && event.act === "close")) {
				comp.cancel();
				return true;
			}
			return false;
		},
	};
}

function projectBorderedLoaderDialog(comp: BorderedLoader, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "sm",
			modal: true,
			icon: "clock",
			head: "Working",
			...(snap.cancellable ? { end: closeId, foot: footId, actions: { outside: "loader-cancel" } } : {}),
			role: "mpi.dlg.loader",
		},
		c: [
			...(snap.cancellable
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
								actions: { click: "loader-cancel" },
							},
						} satisfies TspNode,
					]
				: []),
			{
				id: `${baseId}.spin`,
				k: "spinner",
				p: { label: snap.message || "Working…", role: "mpi.dlg.loader.spin" },
			},
			{
				id: `${baseId}.prog`,
				k: "progress",
				p: { role: "mpi.dlg.loader.bar" },
			},
			...(snap.cancellable
				? [
						{
							id: footId,
							k: "row",
							p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
							c: [
								{
									id: `${baseId}.cancel`,
									k: "button",
									p: {
										text: "Cancel",
										variant: "quiet",
										keys: ["esc"],
										actions: { click: "loader-cancel" },
									},
								},
							],
						} satisfies TspNode,
					]
				: []),
		],
	};

	return {
		node,
		handleEvent(event) {
			if (
				snap.cancellable &&
				event.ev === "action" &&
				(event.act === "loader-cancel" || (event.id === baseId && event.act === "close"))
			) {
				comp.handleTspCancel();
				return true;
			}
			return false;
		},
	};
}

function isBooleanSettingItem(item: SettingItem): boolean {
	return item.values?.length === 2 && item.values[0] === "true" && item.values[1] === "false";
}

function settingRowIcon(id: string): string | undefined {
	if (id === "light-theme") return "sun";
	if (id === "dark-theme") return "moon";
	if (id === "apply") return "check";
	if (id === "single-mode") return "sliders";
	return undefined;
}

function projectSettingsPanelBodyDialog(
	body: SettingsPanelBody,
	baseId: string,
	meta: { readonly title: string; readonly description?: string; readonly icon?: string },
): ProjectedNativeDialog {
	const snap = body.getTspBodySnapshot();
	if (snap.submenu) {
		const nested = projectNativeSelectorDialog(snap.submenu, baseId);
		if (nested) return nested;
	}

	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const backLabel = snap.cancelLabel === "back" ? "Back" : "Close";
	const allBoolean = snap.items.length > 0 && snap.items.every(isBooleanSettingItem);

	if (allBoolean) {
		const switchPrefix = `${baseId}.sw.`;
		const enabledCount = snap.items.filter((item) => item.currentValue === "true").length;
		const bodyChildren: TspNode[] = [];
		if (meta.description) {
			bodyChildren.push({
				id: `${baseId}.desc`,
				k: "text",
				p: { text: meta.description, tone: "muted", role: "mpi.dlg.desc" },
			});
		}
		bodyChildren.push({
			id: `${baseId}.switches`,
			k: "col",
			p: { role: "mpi.dlg.switch-list", gap: "none" },
			c: snap.items.map(
				(item, idx): TspNode => ({
					id: `${switchPrefix}${item.id}`,
					k: "switch",
					p: {
						label: item.label,
						...(item.description ? { hint: item.description } : {}),
						on: item.currentValue === "true",
						...(idx === snap.selectedIndex ? { mark: "selected" } : {}),
					},
				}),
			),
		});

		const node: TspNode = {
			id: baseId,
			k: "overlay",
			p: {
				anchor: "center",
				size: "md",
				modal: true,
				icon: meta.icon ?? "sliders",
				head: meta.title,
				meta: `${enabledCount} / ${snap.items.length} on`,
				end: closeId,
				foot: footId,
				role: "mpi.dlg.settings-sub",
				actions: { outside: "sub-cancel" },
			},
			c: [
				{
					id: closeId,
					k: "button",
					p: {
						icon: "x",
						size: "sm",
						variant: "quiet",
						aria: backLabel,
						title: `${backLabel} (Esc)`,
						actions: { click: "sub-cancel" },
					},
				},
				...bodyChildren,
				{
					id: footId,
					k: "row",
					p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
					c: [
						{
							id: `${baseId}.back`,
							k: "button",
							p: {
								text: backLabel,
								variant: "primary",
								keys: ["esc"],
								actions: { click: "sub-cancel" },
							},
						},
					],
				},
			],
		};

		return {
			node,
			handleEvent(event) {
				if (
					event.ev === "change" &&
					typeof event.id === "string" &&
					event.id.startsWith(switchPrefix) &&
					typeof event.value === "boolean"
				) {
					const settingId = event.id.slice(switchPrefix.length);
					body.handleTspSetBoolean(settingId, event.value);
					return true;
				}
				if (
					event.ev === "action" &&
					(event.act === "sub-cancel" || (event.id === baseId && event.act === "close"))
				) {
					body.handleTspCancel();
					return true;
				}
				return false;
			},
		};
	}

	const listId = `${baseId}.list`;
	const itemPrefix = `${baseId}.opt.`;
	const bodyChildren: TspNode[] = [];
	if (meta.description) {
		bodyChildren.push({
			id: `${baseId}.desc`,
			k: "text",
			p: { text: meta.description, tone: "muted", role: "mpi.dlg.desc" },
		});
	}
	bodyChildren.push({
		id: listId,
		k: "list",
		p: {
			role: "mpi.dlg.list",
			selected: snap.items.length > 0 ? `${itemPrefix}${snap.selectedIndex}` : undefined,
			max: { lines: 12 },
			empty: "No items",
		},
		c: snap.items.map((item, idx): TspNode => {
			const icon = settingRowIcon(item.id);
			return {
				id: `${itemPrefix}${idx}`,
				k: "item",
				p: {
					label: item.label,
					...(item.description ? { detail: item.description } : {}),
					...(item.currentValue ? { value: item.currentValue } : {}),
					...(icon ? { icon } : {}),
					...(item.id === "apply" ? { tone: "accent" } : {}),
				},
			};
		}),
	});

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "md",
			modal: true,
			icon: meta.icon ?? "sliders",
			head: meta.title,
			end: closeId,
			foot: footId,
			role: "mpi.dlg.settings-sub",
			actions: { outside: "sub-cancel" },
		},
		c: [
			{
				id: closeId,
				k: "button",
				p: {
					icon: "x",
					size: "sm",
					variant: "quiet",
					aria: backLabel,
					title: `${backLabel} (Esc)`,
					actions: { click: "sub-cancel" },
				},
			},
			...bodyChildren,
			{
				id: footId,
				k: "row",
				p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: [
					{
						id: `${baseId}.back`,
						k: "button",
						p: {
							text: backLabel,
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "sub-cancel" },
						},
					},
					{
						id: `${baseId}.confirm`,
						k: "button",
						p: {
							text: "Select",
							variant: "primary",
							keys: ["enter"],
							disabled: snap.items.length === 0,
							actions: { click: "sub-confirm" },
						},
					},
				],
			},
		],
	};

	const parseIndex = (itemId: unknown): number | undefined => {
		if (typeof itemId !== "string" || !itemId.startsWith(itemPrefix)) return undefined;
		const parsed = Number.parseInt(itemId.slice(itemPrefix.length), 10);
		return Number.isInteger(parsed) && parsed >= 0 && parsed < snap.items.length ? parsed : undefined;
	};

	return {
		node,
		handleEvent(event) {
			if (event.id === listId && (event.ev === "select" || event.ev === "activate")) {
				const idx = parseIndex(event.item);
				if (idx === undefined) return false;
				if (event.ev === "activate" || idx === body.getTspBodySnapshot().selectedIndex) {
					body.handleTspActivateIndex(idx);
				} else {
					body.handleTspSelectIndex(idx);
				}
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "sub-confirm") {
					body.handleTspActivateIndex(body.getTspBodySnapshot().selectedIndex);
					return true;
				}
				if (event.act === "sub-cancel" || (event.id === baseId && event.act === "close")) {
					body.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

const MODEL_PROVIDER_LABEL_RE = /^(.+?)\s+\[([^\]]+)\]$/;

function projectSelectSubmenuDialog(
	comp: SelectSubmenu,
	baseId: string,
	options?: { readonly icon?: string },
): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const searchId = `${baseId}.search`;
	const listId = `${baseId}.list`;
	const itemPrefix = `${baseId}.opt.`;

	const bodyChildren: TspNode[] = [];
	if (snap.description) {
		bodyChildren.push({
			id: `${baseId}.desc`,
			k: "text",
			p: { text: stripTerminalSequences(snap.description), tone: "muted", role: "mpi.dlg.desc" },
		});
	}
	if (snap.searchable) {
		bodyChildren.push({
			id: searchId,
			k: "input",
			p: {
				text: snap.query,
				cursor: snap.queryCursor,
				placeholder: "Type to filter…",
				role: "mpi.dlg.input",
			},
		});
	}
	const hasCheckedItem = snap.items.some((item) => stripTerminalSequences(item.label).startsWith("✓ "));
	const isThemeList = options?.icon === "palette";

	bodyChildren.push({
		id: listId,
		k: "list",
		p: {
			role: "mpi.dlg.list",
			selected: snap.items.length > 0 ? `${itemPrefix}${snap.selectedIndex}` : undefined,
			max: { lines: 11 },
			empty: "No matching options",
		},
		c: snap.items.map((item, idx): TspNode => {
			const cleanLabel = stripTerminalSequences(item.label);
			const cleanDesc = item.description ? stripTerminalSequences(item.description) : undefined;
			const checked = cleanLabel.startsWith("✓ ");
			const strippedLabel = (checked ? cleanLabel.slice(2) : cleanLabel).trim();
			const modelMatch = snap.searchable ? MODEL_PROVIDER_LABEL_RE.exec(strippedLabel) : null;
			if (modelMatch) {
				const modelId = modelMatch[1]!.trim();
				const provider = modelMatch[2]!.trim();
				const logo = toTernProviderIcon(inferModelLogoId({ provider, id: modelId })) ?? "sparkle";
				return {
					id: `${itemPrefix}${idx}`,
					k: "item",
					p: {
						label: modelId,
						detail: provider,
						...(cleanDesc ? { value: cleanDesc, tone: "accent" } : {}),
						icon: logo,
					},
				};
			}
			const fallbackIcon = checked
				? "check"
				: isThemeList
					? item.value === "/"
						? "repeat"
						: item.value === "system"
							? "monitor"
							: "palette"
					: hasCheckedItem
						? (options?.icon ?? "sliders")
						: undefined;
			return {
				id: `${itemPrefix}${idx}`,
				k: "item",
				p: {
					label: strippedLabel || cleanLabel,
					...(cleanDesc ? { detail: cleanDesc } : {}),
					...(fallbackIcon ? { icon: fallbackIcon } : {}),
					...(checked ? { tone: "accent", value: "active" } : {}),
				},
			};
		}),
	});

	const meta =
		snap.query.length > 0
			? `${snap.items.length} / ${snap.totalCount}`
			: snap.items.length > 0
				? `${snap.selectedIndex + 1} / ${snap.items.length}`
				: undefined;

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "md",
			modal: true,
			icon: options?.icon ?? "sliders",
			head: stripTerminalSequences(snap.title) || "Select",
			...(meta ? { meta } : {}),
			end: closeId,
			foot: footId,
			role: "mpi.dlg.settings-sub",
			actions: { outside: "sub-cancel" },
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
					actions: { click: "sub-cancel" },
				},
			},
			...bodyChildren,
			{
				id: footId,
				k: "row",
				p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: [
					{
						id: `${baseId}.back`,
						k: "button",
						p: {
							text: "Back",
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "sub-cancel" },
						},
					},
					{
						id: `${baseId}.confirm`,
						k: "button",
						p: {
							text: "Select",
							variant: "primary",
							keys: ["enter"],
							disabled: snap.items.length === 0,
							actions: { click: "sub-confirm" },
						},
					},
				],
			},
		],
	};

	const parseIndex = (itemId: unknown): number | undefined => {
		if (typeof itemId !== "string" || !itemId.startsWith(itemPrefix)) return undefined;
		const parsed = Number.parseInt(itemId.slice(itemPrefix.length), 10);
		return Number.isInteger(parsed) && parsed >= 0 && parsed < snap.items.length ? parsed : undefined;
	};

	return {
		node,
		...(snap.searchable ? { focusId: searchId } : {}),
		handleEvent(event) {
			if (snap.searchable && event.id === searchId) {
				if (
					event.ev === "edit" &&
					typeof event.from === "number" &&
					typeof event.to === "number" &&
					typeof event.text === "string"
				) {
					comp.handleTspQueryEdit(
						event.from,
						event.to,
						event.text,
						typeof event.cursor === "number" ? event.cursor : undefined,
						typeof event.len === "number" ? event.len : undefined,
					);
					return true;
				}
				if (event.ev === "undo") {
					comp.handleTspQueryUndo();
					return true;
				}
			}
			if (event.id === listId && (event.ev === "select" || event.ev === "activate")) {
				const idx = parseIndex(event.item);
				if (idx === undefined) return false;
				if (event.ev === "activate" || idx === comp.getTspSnapshot().selectedIndex) {
					comp.handleTspActivate(idx);
				} else {
					comp.handleTspSelect(idx);
				}
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "sub-confirm") {
					comp.handleTspActivate(comp.getTspSnapshot().selectedIndex);
					return true;
				}
				if (event.act === "sub-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

function projectContextLimitDialog(comp: ContextLimitSelectorComponent, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const fieldId = `${baseId}.custom`;
	const listId = `${baseId}.list`;
	const itemPrefix = `${baseId}.opt.`;
	const windowLabel =
		snap.modelContextWindow >= 1000
			? `${Math.round(snap.modelContextWindow / 1000)}k window`
			: `${snap.modelContextWindow} tokens`;

	if (snap.customMode) {
		const bodyChildren: TspNode[] = [
			{
				id: `${baseId}.desc`,
				k: "text",
				p: { text: "Enter context limit (e.g. 32k, 40000)", tone: "muted", role: "mpi.dlg.desc" },
			},
			{
				id: fieldId,
				k: "input",
				p: {
					text: snap.customValue,
					cursor: snap.customCursor,
					placeholder: "e.g. 32k or 40000",
					role: "mpi.dlg.input",
				},
			},
		];
		if (snap.errorMessage) {
			bodyChildren.push({
				id: `${baseId}.err`,
				k: "text",
				p: { text: snap.errorMessage, tone: "error", role: "mpi.dlg.warn" },
			});
		}

		const node: TspNode = {
			id: baseId,
			k: "overlay",
			p: {
				anchor: "center",
				size: "sm",
				modal: true,
				icon: "gauge",
				head: "Set Context Limit",
				meta: windowLabel,
				end: closeId,
				foot: footId,
				role: "mpi.dlg.input-sheet",
				actions: { outside: "ctx-cancel" },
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
						title: "Cancel (Esc)",
						actions: { click: "ctx-cancel" },
					},
				},
				...bodyChildren,
				{
					id: footId,
					k: "row",
					p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
					c: [
						{
							id: `${baseId}.back`,
							k: "button",
							p: {
								text: "Back",
								variant: "quiet",
								keys: ["esc"],
								actions: { click: "ctx-back" },
							},
						},
						{
							id: `${baseId}.apply`,
							k: "button",
							p: {
								text: "Apply",
								variant: "primary",
								keys: ["enter"],
								actions: { click: "ctx-submit" },
							},
						},
					],
				},
			],
		};

		return {
			node,
			focusId: fieldId,
			handleEvent(event) {
				if (event.id === fieldId) {
					if (
						event.ev === "edit" &&
						typeof event.from === "number" &&
						typeof event.to === "number" &&
						typeof event.text === "string"
					) {
						comp.handleTspCustomEdit(
							event.from,
							event.to,
							event.text,
							typeof event.cursor === "number" ? event.cursor : undefined,
							typeof event.len === "number" ? event.len : undefined,
						);
						return true;
					}
					if (event.ev === "undo") {
						comp.handleTspCustomUndo();
						return true;
					}
				}
				if (event.ev === "action" && typeof event.act === "string") {
					if (event.act === "ctx-submit") {
						comp.handleTspSubmitCustom();
						return true;
					}
					if (event.act === "ctx-back") {
						comp.handleTspBack();
						return true;
					}
					if (event.act === "ctx-cancel" || (event.id === baseId && event.act === "close")) {
						comp.handleTspCancel();
						return true;
					}
				}
				return false;
			},
		};
	}

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "sm",
			modal: true,
			icon: "gauge",
			head: "Set Context Limit",
			meta: windowLabel,
			end: closeId,
			foot: footId,
			role: "mpi.dlg.select",
			actions: { outside: "ctx-cancel" },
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
					title: "Cancel (Esc)",
					actions: { click: "ctx-cancel" },
				},
			},
			{
				id: listId,
				k: "list",
				p: {
					role: "mpi.dlg.list",
					selected: snap.items.length > 0 ? `${itemPrefix}${snap.selectedIndex}` : undefined,
					max: { lines: 10 },
				},
				c: snap.items.map(
					(item, idx): TspNode => ({
						id: `${itemPrefix}${idx}`,
						k: "item",
						p: {
							label: stripTerminalSequences(item.label),
							...(item.description ? { value: stripTerminalSequences(item.description) } : {}),
							icon: item.value === "custom" ? "pen" : item.value === "reset" ? "repeat" : "gauge",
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
						id: `${baseId}.cancel`,
						k: "button",
						p: {
							text: "Cancel",
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "ctx-cancel" },
						},
					},
					{
						id: `${baseId}.apply`,
						k: "button",
						p: {
							text: "Select",
							variant: "primary",
							keys: ["enter"],
							disabled: snap.items.length === 0,
							actions: { click: "ctx-confirm" },
						},
					},
				],
			},
		],
	};

	const parseIndex = (itemId: unknown): number | undefined => {
		if (typeof itemId !== "string" || !itemId.startsWith(itemPrefix)) return undefined;
		const parsed = Number.parseInt(itemId.slice(itemPrefix.length), 10);
		return Number.isInteger(parsed) && parsed >= 0 && parsed < snap.items.length ? parsed : undefined;
	};

	return {
		node,
		handleEvent(event) {
			if (event.id === listId && (event.ev === "select" || event.ev === "activate")) {
				const idx = parseIndex(event.item);
				if (idx === undefined) return false;
				if (event.ev === "activate" || idx === comp.getTspSnapshot().selectedIndex) {
					comp.handleTspActivate(idx);
				} else {
					comp.handleTspSelect(idx);
				}
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "ctx-confirm") {
					comp.handleTspActivate(comp.getTspSnapshot().selectedIndex);
					return true;
				}
				if (event.act === "ctx-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

function formatPlainAuthStatus(provider: AuthSelectorProvider): { readonly text: string; readonly tone?: string } {
	const { status } = provider;
	if (!status) return { text: "not configured", tone: "muted" };
	if (status.kind === "unresolved") return { text: "key unresolved", tone: "error" };
	if (status.type !== provider.authType) {
		return {
			text: `${formatAuthSelectorProviderType(status.type, provider.subscription)} configured`,
			tone: "warning",
		};
	}
	if (!status.source || status.source === "OAuth" || status.source === "stored credential") {
		return { text: "✓ configured", tone: "success" };
	}
	const source = /^[A-Z][A-Z0-9_]*(?:, [A-Z][A-Z0-9_]*)*$/.test(status.source)
		? `env: ${status.source}`
		: status.source;
	return { text: `✓ ${source}`, tone: "success" };
}

function projectOAuthSelectorDialog(comp: OAuthSelectorComponent, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const searchId = `${baseId}.search`;
	const listId = `${baseId}.list`;
	const itemPrefix = `${baseId}.opt.`;
	const isLogin = snap.mode === "login";

	const emptyText =
		snap.totalCount === 0
			? isLogin
				? "No providers available"
				: "No providers logged in. Use /login first."
			: "No matching providers";

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "md",
			modal: true,
			icon: isLogin ? "log-in" : "log-out",
			head: isLogin ? "Configure Provider" : "Logout Provider",
			meta:
				snap.query.length > 0
					? `${snap.providers.length} / ${snap.totalCount}`
					: `${snap.totalCount} provider${snap.totalCount === 1 ? "" : "s"}`,
			end: closeId,
			foot: footId,
			role: "mpi.dlg.oauth",
			actions: { outside: "oauth-cancel" },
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
					title: "Cancel (Esc)",
					actions: { click: "oauth-cancel" },
				},
			},
			{
				id: searchId,
				k: "input",
				p: {
					text: snap.query,
					cursor: snap.queryCursor,
					placeholder: "Filter providers…",
					role: "mpi.dlg.input",
				},
			},
			{
				id: listId,
				k: "list",
				p: {
					role: "mpi.dlg.list",
					selected: snap.providers.length > 0 ? `${itemPrefix}${snap.selectedIndex}` : undefined,
					max: { lines: 10 },
					empty: emptyText,
				},
				c: snap.providers.map((provider, idx): TspNode => {
					const status = formatPlainAuthStatus(provider);
					const typeLabel = snap.showAuthTypeLabels
						? formatAuthSelectorProviderType(provider.authType, provider.subscription)
						: undefined;
					const icon = toTernProviderIcon(inferProviderLogoId(provider.id)) ?? "key-round";
					const label = isPreferredProvider(provider.id) ? `${provider.name} ✦` : provider.name;
					return {
						id: `${itemPrefix}${idx}`,
						k: "item",
						p: {
							label,
							...(typeLabel ? { detail: typeLabel } : {}),
							value: status.text,
							icon,
							...(status.tone && status.tone !== "muted" ? { tone: status.tone } : {}),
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
						id: `${baseId}.cancel`,
						k: "button",
						p: {
							text: "Cancel",
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "oauth-cancel" },
						},
					},
					{
						id: `${baseId}.confirm`,
						k: "button",
						p: {
							text: isLogin ? "Configure" : "Logout",
							variant: isLogin ? "primary" : "danger",
							keys: ["enter"],
							disabled: snap.providers.length === 0,
							actions: { click: "oauth-confirm" },
						},
					},
				],
			},
		],
	};

	const parseIndex = (itemId: unknown): number | undefined => {
		if (typeof itemId !== "string" || !itemId.startsWith(itemPrefix)) return undefined;
		const parsed = Number.parseInt(itemId.slice(itemPrefix.length), 10);
		return Number.isInteger(parsed) && parsed >= 0 && parsed < snap.providers.length ? parsed : undefined;
	};

	return {
		node,
		focusId: searchId,
		handleEvent(event) {
			if (event.id === searchId) {
				if (
					event.ev === "edit" &&
					typeof event.from === "number" &&
					typeof event.to === "number" &&
					typeof event.text === "string"
				) {
					comp.handleTspQueryEdit(
						event.from,
						event.to,
						event.text,
						typeof event.cursor === "number" ? event.cursor : undefined,
						typeof event.len === "number" ? event.len : undefined,
					);
					return true;
				}
				if (event.ev === "undo") {
					comp.handleTspQueryUndo();
					return true;
				}
			}
			if (event.id === listId && (event.ev === "select" || event.ev === "activate")) {
				const idx = parseIndex(event.item);
				if (idx === undefined) return false;
				if (event.ev === "activate" || idx === comp.getTspSnapshot().selectedIndex) {
					comp.handleTspActivate(idx);
				} else {
					comp.handleTspSelect(idx);
				}
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "oauth-confirm") {
					comp.handleTspActivate(comp.getTspSnapshot().selectedIndex);
					return true;
				}
				if (event.act === "oauth-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

function projectLoginDialog(comp: LoginDialogComponent, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const fieldId = `${baseId}.field`;
	const providerIcon = toTernProviderIcon(inferProviderLogoId(snap.providerId)) ?? "key-round";

	const bodyChildren: TspNode[] = [];

	if (snap.details.length > 0) {
		bodyChildren.push({
			id: `${baseId}.details`,
			k: "text",
			p: {
				text: snap.details.map((line) => stripTerminalSequences(line)).join("\n"),
				role: "mpi.dlg.body",
			},
		});
	}

	if (snap.authUrl) {
		bodyChildren.push({
			id: `${baseId}.authurl`,
			k: "row",
			p: { align: "center", gap: "sm", role: "mpi.dlg.url-box" },
			c: [
				{
					id: `${baseId}.authurl.t`,
					k: "text",
					p: { text: snap.authUrl, tone: "accent", role: "mpi.dlg.url-text", grow: 1 },
				},
				{
					id: `${baseId}.authurl.cp`,
					k: "button",
					p: {
						icon: "copy",
						text: "Copy URL",
						size: "sm",
						variant: "quiet",
						actions: { click: "login-copy-url" },
					},
				},
			],
		});
	}

	if (snap.instructions) {
		bodyChildren.push({
			id: `${baseId}.inst`,
			k: "text",
			p: { text: snap.instructions, tone: "warning", role: "mpi.dlg.warn" },
		});
	}

	if (snap.deviceCode) {
		bodyChildren.push(
			{
				id: `${baseId}.devurl`,
				k: "row",
				p: { align: "center", gap: "sm", role: "mpi.dlg.url-box" },
				c: [
					{
						id: `${baseId}.devurl.t`,
						k: "text",
						p: { text: snap.deviceCode.verificationUri, tone: "accent", role: "mpi.dlg.url-text", grow: 1 },
					},
				],
			},
			{
				id: `${baseId}.devcode`,
				k: "row",
				p: { align: "center", gap: "sm", role: "mpi.dlg.code-box" },
				c: [
					{
						id: `${baseId}.devcode.col`,
						k: "col",
						p: { gap: "xs", grow: 1 },
						c: [
							{
								id: `${baseId}.devcode.lbl`,
								k: "text",
								p: { text: "Verification code", role: "mpi.dlg.code-label" },
							},
							{
								id: `${baseId}.devcode.val`,
								k: "text",
								p: { text: snap.deviceCode.userCode, role: "mpi.dlg.code-value" },
							},
						],
					},
					{
						id: `${baseId}.devcode.cp`,
						k: "button",
						p: {
							icon: "copy",
							text: "Copy",
							size: "sm",
							variant: "quiet",
							actions: { click: "login-copy-code" },
						},
					},
				],
			},
		);
		if (snap.deviceCode.status) {
			bodyChildren.push({
				id: `${baseId}.devstatus`,
				k: "text",
				p: { text: snap.deviceCode.status, tone: "dim", role: "mpi.dlg.hint" },
			});
		}
	}

	for (let i = 0; i < snap.infos.length; i++) {
		const info = snap.infos[i]!;
		bodyChildren.push({
			id: `${baseId}.info.${i}`,
			k: "text",
			p: { text: info.message, role: "mpi.dlg.body" },
		});
		for (let j = 0; j < info.links.length; j++) {
			const link = info.links[j]!;
			const safeUrl = displayUrl(link.url);
			bodyChildren.push({
				id: `${baseId}.info.${i}.l.${j}`,
				k: "text",
				p: {
					text: link.label ? `${link.label}: ${safeUrl}` : safeUrl,
					tone: "accent",
					role: "mpi.dlg.url-text",
				},
			});
		}
	}

	for (let i = 0; i < snap.submittedValues.length; i++) {
		const raw = snap.submittedValues[i] ?? "";
		const masked = raw.length > 0 ? "•".repeat(Math.min(12, Math.max(4, raw.length))) : "(empty)";
		bodyChildren.push({
			id: `${baseId}.sub.${i}`,
			k: "text",
			p: { text: `Submitted: ${masked}`, tone: "muted", role: "mpi.dlg.hint" },
		});
	}

	if (snap.waiting) {
		bodyChildren.push({
			id: `${baseId}.wait`,
			k: "spinner",
			p: { label: snap.waiting, role: "mpi.dlg.loader.spin" },
		});
	}

	if (snap.progress.length > 0) {
		bodyChildren.push({
			id: `${baseId}.progress`,
			k: "text",
			p: { text: snap.progress.join("\n"), tone: "dim", role: "mpi.dlg.hint" },
		});
	}

	if (snap.awaitingInput) {
		if (snap.prompt?.message) {
			bodyChildren.push({
				id: `${baseId}.prompt`,
				k: "text",
				p: { text: snap.prompt.message, tone: "muted", role: "mpi.dlg.desc" },
			});
		}
		bodyChildren.push({
			id: fieldId,
			k: "input",
			p: {
				text: snap.inputValue,
				cursor: snap.inputCursor,
				placeholder: snap.prompt?.placeholder ?? "Paste code or redirect URL…",
				role: "mpi.dlg.input",
			},
		});
	}

	if (bodyChildren.length === 0) {
		bodyChildren.push({
			id: `${baseId}.init`,
			k: "spinner",
			p: { label: "Preparing authentication…", role: "mpi.dlg.loader.spin" },
		});
	}

	const footerButtons: TspNode[] = [
		{
			id: `${baseId}.cancel`,
			k: "button",
			p: {
				text: snap.closeOnly ? "Close" : "Cancel",
				variant: snap.closeOnly ? "primary" : "quiet",
				keys: ["esc"],
				actions: { click: "login-cancel" },
			},
		},
	];
	if (snap.awaitingInput) {
		footerButtons.push({
			id: `${baseId}.submit`,
			k: "button",
			p: {
				text: "Submit",
				variant: "primary",
				keys: ["enter"],
				actions: { click: "login-submit" },
			},
		});
	} else if (snap.deviceCode?.canActivate) {
		footerButtons.push({
			id: `${baseId}.activate`,
			k: "button",
			p: {
				icon: "open",
				text: "Open & Copy Code",
				variant: "primary",
				keys: ["enter"],
				actions: { click: "login-activate-device" },
			},
		});
	}

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "md",
			modal: true,
			icon: providerIcon,
			head: snap.title,
			end: closeId,
			foot: footId,
			role: "mpi.dlg.login",
			actions: { outside: "login-cancel" },
		},
		c: [
			{
				id: closeId,
				k: "button",
				p: {
					icon: "x",
					size: "sm",
					variant: "quiet",
					aria: "Cancel login",
					title: "Cancel (Esc)",
					actions: { click: "login-cancel" },
				},
			},
			...bodyChildren,
			{
				id: footId,
				k: "row",
				p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: footerButtons,
			},
		],
	};

	return {
		node,
		...(snap.awaitingInput ? { focusId: fieldId } : {}),
		handleEvent(event) {
			if (snap.awaitingInput && event.id === fieldId) {
				if (
					event.ev === "edit" &&
					typeof event.from === "number" &&
					typeof event.to === "number" &&
					typeof event.text === "string"
				) {
					comp.handleTspEdit(
						event.from,
						event.to,
						event.text,
						typeof event.cursor === "number" ? event.cursor : undefined,
						typeof event.len === "number" ? event.len : undefined,
					);
					return true;
				}
				if (event.ev === "undo") {
					comp.handleTspUndo();
					return true;
				}
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "login-copy-url") {
					comp.handleTspCopyAuthUrl();
					return true;
				}
				if (event.act === "login-copy-code") {
					comp.handleTspCopyDeviceCode();
					return true;
				}
				if (event.act === "login-activate-device") {
					comp.handleTspActivateDeviceCode();
					return true;
				}
				if (event.act === "login-submit") {
					comp.handleTspSubmit();
					return true;
				}
				if (event.act === "login-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

function projectTrustSelectorDialog(comp: TrustSelectorComponent, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const listId = `${baseId}.list`;
	const itemPrefix = `${baseId}.opt.`;

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "md",
			modal: true,
			icon: "shield-alert",
			head: "Project Trust",
			meta: snap.projectTrusted ? "trusted" : "untrusted",
			end: closeId,
			foot: footId,
			role: "mpi.dlg.trust",
			actions: { outside: "trust-cancel" },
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
					title: "Cancel (Esc)",
					actions: { click: "trust-cancel" },
				},
			},
			{
				id: `${baseId}.kv`,
				k: "kv",
				p: {
					role: "mpi.dlg.kv",
					items: [
						{ k: "Directory", v: snap.cwd },
						{ k: "Saved decision", v: snap.savedDecisionText },
						{ k: "Current session", v: snap.projectTrusted ? "trusted" : "untrusted" },
					],
				},
			},
			{
				id: listId,
				k: "list",
				p: {
					role: "mpi.dlg.list",
					selected: snap.options.length > 0 ? `${itemPrefix}${snap.selectedIndex}` : undefined,
					max: { lines: 8 },
				},
				c: snap.options.map(
					(opt, idx): TspNode => ({
						id: `${itemPrefix}${idx}`,
						k: "item",
						p: {
							label: opt.label,
							icon: opt.isSaved ? "check" : opt.trusted ? "shield" : "slash-circle",
							...(opt.isSaved ? { value: "saved", tone: "accent" } : {}),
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
						id: `${baseId}.cancel`,
						k: "button",
						p: {
							text: "Cancel",
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "trust-cancel" },
						},
					},
					{
						id: `${baseId}.save`,
						k: "button",
						p: {
							text: "Save",
							variant: "primary",
							keys: ["enter"],
							disabled: snap.options.length === 0,
							actions: { click: "trust-confirm" },
						},
					},
				],
			},
		],
	};

	const parseIndex = (itemId: unknown): number | undefined => {
		if (typeof itemId !== "string" || !itemId.startsWith(itemPrefix)) return undefined;
		const parsed = Number.parseInt(itemId.slice(itemPrefix.length), 10);
		return Number.isInteger(parsed) && parsed >= 0 && parsed < snap.options.length ? parsed : undefined;
	};

	return {
		node,
		handleEvent(event) {
			if (event.id === listId && (event.ev === "select" || event.ev === "activate")) {
				const idx = parseIndex(event.item);
				if (idx === undefined) return false;
				if (event.ev === "activate" || idx === comp.getTspSnapshot().selectedIndex) {
					comp.handleTspActivate(idx);
				} else {
					comp.handleTspSelect(idx);
				}
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "trust-confirm") {
					comp.handleTspActivate(comp.getTspSnapshot().selectedIndex);
					return true;
				}
				if (event.act === "trust-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

function projectUserMessagePreviewOverlay(comp: UserMessagePreviewPanel, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const listId = `${baseId}.list`;
	const itemPrefix = `${baseId}.msg.`;
	const total = snap.lines.length;
	const meta = total > 0 ? `${Math.min(total, Math.max(1, snap.highlightedIndex + 1))} / ${total}` : undefined;

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "bottom",
			size: "sm",
			modal: false,
			icon: "message",
			head: "User Messages",
			...(meta ? { meta } : {}),
			role: "mpi.dlg.vim-preview",
		},
		c: [
			{
				id: listId,
				k: "list",
				p: {
					role: "mpi.dlg.list",
					selected: total > 0 ? `${itemPrefix}${snap.highlightedIndex}` : undefined,
					max: { lines: 10 },
					empty: "No user messages",
				},
				c: snap.lines.map(
					(line, idx): TspNode => ({
						id: `${itemPrefix}${idx}`,
						k: "item",
						p: {
							label: stripTerminalSequences(line).trim(),
							...(idx === snap.highlightedIndex ? { tone: "accent" } : {}),
						},
					}),
				),
			},
		],
	};

	return {
		node,
		handleEvent() {
			return false;
		},
	};
}

const CONSOLE_NOTICE_MAX_LINES = 14;

function projectConsoleNoticeOverlay(comp: ConsoleNotice, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const allLines = stripTerminalSequences(snap.text).split(/\r?\n/);
	const hiddenCount = Math.max(0, allLines.length - CONSOLE_NOTICE_MAX_LINES);
	const visibleText = allLines.slice(hiddenCount).join("\n");

	const bodyChildren: TspNode[] = [];
	if (hiddenCount > 0) {
		bodyChildren.push({
			id: `${baseId}.more`,
			k: "text",
			p: {
				text: `${hiddenCount} earlier ${hiddenCount === 1 ? "line" : "lines"} hidden · Copy captures all ${allLines.length} lines`,
				tone: "dim",
				role: "mpi.dlg.hint",
			},
		});
	}
	bodyChildren.push({
		id: `${baseId}.body`,
		k: "text",
		p: {
			text: visibleText,
			role: "mpi.dlg.console-body",
		},
	});

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "bottom",
			size: "md",
			modal: false,
			icon: "terminal",
			head: "Console Notice",
			meta: `${allLines.length} ${allLines.length === 1 ? "line" : "lines"}`,
			...(snap.hasDismiss ? { end: closeId } : {}),
			foot: footId,
			role: "mpi.dlg.console-notice",
		},
		c: [
			...(snap.hasDismiss
				? [
						{
							id: closeId,
							k: "button",
							p: {
								icon: "x",
								size: "sm",
								variant: "quiet",
								aria: "Dismiss notice",
								title: "Close (Esc)",
								actions: { click: "notice-dismiss" },
							},
						} satisfies TspNode,
					]
				: []),
			...bodyChildren,
			{
				id: footId,
				k: "row",
				p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: [
					{
						id: `${baseId}.copy`,
						k: "button",
						p: {
							icon: "copy",
							text: "Copy",
							size: "sm",
							variant: "quiet",
							keys: ["c"],
							disabled: !snap.hasCopy,
							actions: { click: "notice-copy" },
						},
					},
					{
						id: `${baseId}.dismiss`,
						k: "button",
						p: {
							text: "Close",
							size: "sm",
							variant: "quiet",
							keys: ["esc"],
							disabled: !snap.hasDismiss,
							actions: { click: "notice-dismiss" },
						},
					},
				],
			},
		],
	};

	return {
		node,
		handleEvent(event) {
			if (event.ev !== "action" || typeof event.act !== "string") return false;
			if (event.act === "notice-copy") {
				comp.handleTspCopy();
				return true;
			}
			if (event.act === "notice-dismiss" || (event.id === baseId && event.act === "close")) {
				comp.handleTspDismiss();
				return true;
			}
			return false;
		},
	};
}

function projectTypedWordConfirmDialog(comp: TypedWordConfirmComponent, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const fieldId = `${baseId}.word`;
	const cleanBody = snap.body
		.map((line) => stripTerminalSequences(line))
		.join("\n")
		.trim();

	const bodyChildren: TspNode[] = [];
	if (cleanBody) {
		bodyChildren.push({
			id: `${baseId}.body`,
			k: "text",
			p: { text: cleanBody, role: "mpi.dlg.body" },
		});
	}
	bodyChildren.push(
		{
			id: `${baseId}.prompt`,
			k: "text",
			p: {
				text: `Type ${snap.word.toUpperCase()} to confirm (${snap.input.length}/${snap.word.length})`,
				tone: "warning",
				role: "mpi.dlg.typed-word",
			},
		},
		{
			id: fieldId,
			k: "input",
			p: {
				text: snap.input,
				cursor: snap.input.length,
				placeholder: `Type "${snap.word}"…`,
				role: "mpi.dlg.input",
			},
		},
	);

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "md",
			modal: true,
			icon: "warn",
			head: snap.title,
			end: closeId,
			foot: footId,
			role: "mpi.dlg.typed-confirm",
			actions: { outside: "typed-cancel" },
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
					actions: { click: "typed-cancel" },
				},
			},
			...bodyChildren,
			{
				id: footId,
				k: "row",
				p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: [
					{
						id: `${baseId}.cancel`,
						k: "button",
						p: {
							text: "Cancel",
							variant: "quiet",
							keys: ["n", "esc"],
							actions: { click: "typed-cancel" },
						},
					},
					{
						id: `${baseId}.confirm`,
						k: "button",
						p: {
							text: "Confirm",
							variant: "danger",
							disabled: snap.input !== snap.word,
							actions: { click: "typed-confirm" },
						},
					},
				],
			},
		],
	};

	return {
		node,
		focusId: fieldId,
		handleEvent(event) {
			if (
				event.id === fieldId &&
				event.ev === "edit" &&
				typeof event.from === "number" &&
				typeof event.to === "number" &&
				typeof event.text === "string"
			) {
				comp.handleTspEdit(event.from, event.to, event.text);
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "typed-confirm") {
					comp.handleTspConfirm();
					return true;
				}
				if (event.act === "typed-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

function projectTabLayoutNamePromptDialog(comp: TabLayoutNamePromptComponent, baseId: string): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const fieldId = `${baseId}.field`;

	const bodyChildren: TspNode[] = [
		{
			id: `${baseId}.desc`,
			k: "text",
			p: {
				text: `Save to ${snap.directoryLabel}/<name>.tabs.json`,
				tone: "muted",
				role: "mpi.dlg.desc",
			},
		},
		{
			id: fieldId,
			k: "input",
			p: {
				text: snap.value,
				cursor: snap.cursor,
				placeholder: "layout-name",
				role: "mpi.dlg.input",
			},
		},
	];
	if (snap.errorMessage) {
		bodyChildren.push({
			id: `${baseId}.err`,
			k: "text",
			p: { text: snap.errorMessage, tone: "error", role: "mpi.dlg.warn" },
		});
	}

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "sm",
			modal: true,
			icon: "save",
			head: "Save Tabs Layout",
			end: closeId,
			foot: footId,
			role: "mpi.dlg.input-sheet",
			actions: { outside: "layout-name-cancel" },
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
					actions: { click: "layout-name-cancel" },
				},
			},
			...bodyChildren,
			{
				id: footId,
				k: "row",
				p: { justify: "end", align: "center", gap: "sm", role: "mpi.dlg.foot" },
				c: [
					{
						id: `${baseId}.cancel`,
						k: "button",
						p: {
							text: "Cancel",
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "layout-name-cancel" },
						},
					},
					{
						id: `${baseId}.save`,
						k: "button",
						p: {
							text: "Save",
							variant: "primary",
							keys: ["enter"],
							actions: { click: "layout-name-submit" },
						},
					},
				],
			},
		],
	};

	return {
		node,
		focusId: fieldId,
		handleEvent(event) {
			if (event.id === fieldId) {
				if (
					event.ev === "edit" &&
					typeof event.from === "number" &&
					typeof event.to === "number" &&
					typeof event.text === "string"
				) {
					comp.handleTspEdit(
						event.from,
						event.to,
						event.text,
						typeof event.cursor === "number" ? event.cursor : undefined,
						typeof event.len === "number" ? event.len : undefined,
					);
					return true;
				}
				if (event.ev === "undo") {
					comp.handleTspUndo();
					return true;
				}
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "layout-name-submit") {
					comp.handleTspSubmit();
					return true;
				}
				if (event.act === "layout-name-cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspCancel();
					return true;
				}
			}
			return false;
		},
	};
}

function projectSaveLayoutBeforeCloseDialog(
	comp: SaveLayoutBeforeCloseComponent,
	baseId: string,
): ProjectedNativeDialog {
	const snap = comp.getTspSnapshot();
	const closeId = `${baseId}.close`;
	const footId = `${baseId}.foot`;
	const listId = `${baseId}.list`;
	const itemPrefix = `${baseId}.opt.`;

	const node: TspNode = {
		id: baseId,
		k: "overlay",
		p: {
			anchor: "center",
			size: "md",
			modal: true,
			icon: "save",
			head: "Save Tabs Layout?",
			meta: `${snap.tabCount} ${snap.tabCount === 1 ? "tab" : "tabs"}`,
			end: closeId,
			foot: footId,
			role: "mpi.dlg.save-close",
			actions: { outside: "save-close:cancel" },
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
					actions: { click: "save-close:cancel" },
				},
			},
			{
				id: `${baseId}.desc`,
				k: "text",
				p: {
					text: `Save the current ${snap.tabCount} open tabs to a .tabs.json file before closing?`,
					tone: "muted",
					role: "mpi.dlg.desc",
				},
			},
			{
				id: listId,
				k: "list",
				p: {
					role: "mpi.dlg.list",
					selected: `${itemPrefix}${snap.selectedIndex}`,
					max: { lines: 5 },
				},
				c: snap.options.map((opt, idx): TspNode => {
					const icon = opt.value === "save" ? "save" : opt.value === "skip" ? "x" : "arrow-left";
					const hint = opt.value === "save" ? ["y"] : opt.value === "skip" ? ["n"] : ["esc"];
					return {
						id: `${itemPrefix}${idx}`,
						k: "item",
						p: {
							label: opt.label,
							icon,
							hint,
							...(opt.value === "save" ? { tone: "accent" } : {}),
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
						id: `${baseId}.cancel`,
						k: "button",
						p: {
							text: "Cancel",
							variant: "quiet",
							keys: ["esc"],
							actions: { click: "save-close:cancel" },
						},
					},
					{
						id: `${baseId}.skip`,
						k: "button",
						p: {
							text: "Close without saving",
							variant: "default",
							keys: ["n"],
							actions: { click: "save-close:skip" },
						},
					},
					{
						id: `${baseId}.save`,
						k: "button",
						p: {
							text: "Save & Close",
							variant: "primary",
							keys: ["y"],
							actions: { click: "save-close:save" },
						},
					},
				],
			},
		],
	};

	const parseIndex = (itemId: unknown): number | undefined => {
		if (typeof itemId !== "string" || !itemId.startsWith(itemPrefix)) return undefined;
		const parsed = Number.parseInt(itemId.slice(itemPrefix.length), 10);
		return Number.isInteger(parsed) && parsed >= 0 && parsed < snap.options.length ? parsed : undefined;
	};

	return {
		node,
		handleEvent(event) {
			if (event.id === listId && (event.ev === "select" || event.ev === "activate")) {
				const idx = parseIndex(event.item);
				if (idx === undefined) return false;
				const current = comp.getTspSnapshot();
				if (event.ev === "activate" || idx === current.selectedIndex) {
					comp.handleTspChoose(current.options[idx]!.value);
				} else {
					comp.handleTspSelect(idx);
				}
				return true;
			}
			if (event.ev === "action" && typeof event.act === "string") {
				if (event.act === "save-close:save") {
					comp.handleTspChoose("save");
					return true;
				}
				if (event.act === "save-close:skip") {
					comp.handleTspChoose("skip");
					return true;
				}
				if (event.act === "save-close:cancel" || (event.id === baseId && event.act === "close")) {
					comp.handleTspChoose("cancel");
					return true;
				}
			}
			return false;
		},
	};
}

/**
 * Project a recognized `editorContainer` dialog component into a native Tern `overlay`.
 * Returns `undefined` for unrecognized components so they keep the `rows` cell-grid fallback.
 */
export function projectNativeSelectorDialog(comp: Component, baseId: string): ProjectedNativeDialog | undefined {
	if (comp instanceof ExtensionSelectorComponent) {
		return projectExtensionSelectorDialog(comp, baseId);
	}
	if (comp instanceof ExtensionInputComponent) {
		return projectExtensionInputDialog(comp, baseId);
	}
	if (comp instanceof ExtensionEditorComponent) {
		return projectExtensionEditorDialog(comp, baseId);
	}
	if (comp instanceof BorderedLoader) {
		return projectBorderedLoaderDialog(comp, baseId);
	}
	if (comp instanceof ToggleSettingsSubmenu) {
		const snap = comp.getTspSnapshot();
		return projectSettingsPanelBodyDialog(snap.body, baseId, {
			title: snap.title,
			description: snap.description,
			icon: "sliders",
		});
	}
	if (comp instanceof SteppedSubmenu) {
		const active = comp.getTspActiveComponent();
		if (active instanceof SelectSubmenu) {
			return projectSelectSubmenuDialog(active, baseId, { icon: "brain" });
		}
		return projectNativeSelectorDialog(active, baseId);
	}
	if (comp instanceof ThemeSubmenu) {
		const snap = comp.getTspSnapshot();
		if (snap.activeComponent instanceof SelectSubmenu) {
			return projectSelectSubmenuDialog(snap.activeComponent, baseId, { icon: "palette" });
		}
		if (snap.activeComponent instanceof SettingsPanelBody) {
			return projectSettingsPanelBodyDialog(snap.activeComponent, baseId, {
				title: snap.title,
				description: snap.description,
				icon: "palette",
			});
		}
		return undefined;
	}
	if (comp instanceof SelectSubmenu) {
		return projectSelectSubmenuDialog(comp, baseId);
	}
	if (comp instanceof ContextLimitSelectorComponent) {
		return projectContextLimitDialog(comp, baseId);
	}
	if (comp instanceof OAuthSelectorComponent) {
		return projectOAuthSelectorDialog(comp, baseId);
	}
	if (comp instanceof LoginDialogComponent) {
		return projectLoginDialog(comp, baseId);
	}
	if (comp instanceof TrustSelectorComponent) {
		return projectTrustSelectorDialog(comp, baseId);
	}
	return undefined;
}

/**
 * Project a recognized `ui.showOverlay()` dialog component into a native Tern `overlay`.
 * Returns `undefined` for unrecognized overlays so they keep the `rows` fallback.
 */
export function projectNativeTrackedOverlay(comp: Component, baseId: string): ProjectedNativeDialog | undefined {
	if (comp instanceof QuitConfirmComponent) {
		return projectQuitConfirmDialog(comp, baseId);
	}
	if (comp instanceof UserMessagePreviewPanel) {
		return projectUserMessagePreviewOverlay(comp, baseId);
	}
	if (comp instanceof ConsoleNotice) {
		return projectConsoleNoticeOverlay(comp, baseId);
	}
	if (comp instanceof TypedWordConfirmComponent) {
		return projectTypedWordConfirmDialog(comp, baseId);
	}
	if (comp instanceof TabLayoutNamePromptComponent) {
		return projectTabLayoutNamePromptDialog(comp, baseId);
	}
	if (comp instanceof SaveLayoutBeforeCloseComponent) {
		return projectSaveLayoutBeforeCloseDialog(comp, baseId);
	}
	return undefined;
}
