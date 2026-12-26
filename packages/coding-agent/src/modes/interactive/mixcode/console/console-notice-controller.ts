import {
	type Component,
	type Container,
	type OverlayHandle,
	type OverlayOptions,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "../../../../core/keybindings.ts";
import { getConsoleHistory } from "../../../../core/mixcode/console/console-tui-bridge.ts";
import { resolveOutputEditor } from "../../../../core/mixcode/console/output-editor.ts";
import { copyToClipboard } from "../../../../utils/clipboard.ts";
import { DynamicBorder } from "../../components/dynamic-border.ts";
import { ConsoleNotice, consoleNoticeOverlayOptions } from "../../components/mixcode/console/console-notice.ts";
import { type ExternalEditorResult, editInExternalEditor } from "../../external-editor.ts";
import { theme } from "../../theme/theme.ts";

export interface ConsoleNoticeEntry {
	readonly component: ConsoleNotice;
	readonly handle: OverlayHandle;
	readonly unsubscribe: () => void;
	readonly width: number;
}

export interface ShowConsoleNoticeHost {
	getNotice(): ConsoleNoticeEntry | undefined;
	setNotice(next: ConsoleNoticeEntry | undefined): void;
	showOverlay(component: Component, options: OverlayOptions): OverlayHandle;
	addInputListener(listener: (data: string) => { consume: boolean } | undefined): () => void;
	handleNoticeKey(data: string): { consume: boolean } | undefined;
	hideNotice(): void;
	showError(message: string): void;
}

export interface ConsoleNoticeKeyHost {
	readonly notice: ConsoleNoticeEntry | undefined;
	readonly hasBlockingSurface: boolean;
	readonly isInterruptibleRun: boolean;
	readonly keybindings: KeybindingsManager;
	readonly editorTextLength: () => number;
	readonly hideNotice: () => void;
	readonly showError: (message: string) => void;
}

export interface ExternalEditorHost {
	readonly isTspActive: () => boolean;
	readonly suspendTsp: () => Promise<boolean>;
	readonly resumeTsp: () => void;
	readonly stopUi: () => void;
	readonly startUi: () => void;
	readonly requestFullRender: () => void;
}

export function showConsoleNotice(host: ShowConsoleNoticeHost, line: string): void {
	const open = host.getNotice();
	if (open) {
		open.component.append(line);
		const options = consoleNoticeOverlayOptions(open.component.getText());
		// Re-show the panel only when it has to grow: the text update above is enough
		// otherwise, and hiding and showing it on every line would flicker.
		if (options.width !== open.width) {
			open.handle.hide();
			host.setNotice({ ...open, handle: host.showOverlay(open.component, options) });
		}
		return;
	}
	const component = new ConsoleNotice(line, {
		onCopy: () => {
			void copyToClipboard(component.getText()).catch((error: unknown) => {
				host.showError(`Copying the notice failed: ${error instanceof Error ? error.message : String(error)}`);
			});
		},
		onDismiss: () => host.hideNotice(),
	});
	const options = consoleNoticeOverlayOptions(line);
	const unsubscribe = host.addInputListener((data) => host.handleNoticeKey(data));
	host.setNotice({
		component,
		handle: host.showOverlay(component, options),
		unsubscribe,
		width: Number(options.width),
	});
}

export function handleConsoleNoticeKey(host: ConsoleNoticeKeyHost, data: string): { consume: boolean } | undefined {
	const open = host.notice;
	if (!open) return undefined;
	if (host.hasBlockingSurface) return undefined;
	if (host.isInterruptibleRun && host.keybindings.matches(data, "app.interrupt")) return undefined;
	if (host.keybindings.matches(data, "app.notice.dismiss")) {
		host.hideNotice();
		return { consume: true };
	}
	if (host.editorTextLength() > 0) return undefined;
	if (host.keybindings.matches(data, "app.notice.copy")) {
		void copyToClipboard(open.component.getText()).catch((error: unknown) => {
			host.showError(`Copying the notice failed: ${error instanceof Error ? error.message : String(error)}`);
		});
		return { consume: true };
	}
	return undefined;
}

export function hideConsoleNotice(
	getNotice: () => ConsoleNoticeEntry | undefined,
	setNotice: (next: ConsoleNoticeEntry | undefined) => void,
	requestRender: () => void,
): void {
	const open = getNotice();
	if (!open) return;
	setNotice(undefined);
	open.unsubscribe();
	open.handle.hide();
	requestRender();
}

export async function runExternalEditorWithTui(
	host: ExternalEditorHost,
	editor: string,
	text: string,
): Promise<ExternalEditorResult> {
	const tspActive = host.isTspActive();
	const tspSuspended = tspActive ? await host.suspendTsp() : false;
	if (!tspActive) host.stopUi();
	try {
		return await editInExternalEditor({ command: editor, content: text });
	} finally {
		if (tspSuspended) host.resumeTsp();
		else if (!tspActive) host.startUi();
		host.requestFullRender();
	}
}

export async function showInspectionOutput(
	host: {
		readonly configuredEditor: string | undefined;
		readonly runExternalEditor: (editor: string, text: string) => Promise<ExternalEditorResult>;
		readonly showError: (message: string) => void;
		readonly renderOutputBlock: (title: string | undefined, text: string) => void;
	},
	text: string,
	options: { title?: string } = {},
): Promise<void> {
	const editor = resolveOutputEditor(host.configuredEditor);
	if (editor) {
		const result = await host.runExternalEditor(editor, text);
		if (result.status === "failed") host.showError(`External editor "${editor}" exited with an error.`);
		return;
	}
	host.renderOutputBlock(options.title, text);
}

export async function handleConsoleHistoryCommand(
	showOutput: (text: string, options: { title?: string }) => Promise<void>,
): Promise<void> {
	const history = getConsoleHistory();
	const text = history.length > 0 ? history.join("\n") : "No console history in this process.";
	await showOutput(text, { title: "Console History" });
}

export function renderOutputBlock(
	chatContainer: Container,
	outputPad: number,
	requestRender: () => void,
	title: string | undefined,
	text: string,
): void {
	chatContainer.addChild(new Spacer(1));
	chatContainer.addChild(new DynamicBorder());
	if (title !== undefined) {
		chatContainer.addChild(new Text(theme.bold(theme.fg("accent", title)), 1, 0));
		chatContainer.addChild(new Spacer(1));
	}
	chatContainer.addChild(new Text(text, outputPad, 0));
	chatContainer.addChild(new DynamicBorder());
	requestRender();
}
