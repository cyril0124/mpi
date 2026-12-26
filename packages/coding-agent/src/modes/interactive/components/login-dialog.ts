import type { AuthInfoLink, OAuthDeviceCodeInfo } from "@earendil-works/pi-ai";
import {
	Container,
	type Focusable,
	getKeybindings,
	hyperlink,
	Input,
	replaceControlCharacters,
	Spacer,
	Text,
	TruncatedText,
	type TUI,
} from "@earendil-works/pi-tui";
import { copyToClipboard } from "../../../utils/clipboard.ts";
import { openBrowser } from "../../../utils/open-browser.ts";
import { displayUrl, webUrl } from "../../../utils/web-url.ts";
import { theme } from "../theme/theme.ts";
import { AuthUrlComponent } from "./auth-url.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint } from "./keybinding-hints.ts";

/** `text` as a terminal hyperlink to `url` when that is a web URL, else plain `text`. */
function webLink(text: string, url: string): string {
	const target = webUrl(url);
	return target === undefined ? text : hyperlink(text, target);
}

export interface LoginDialogTspSnapshot {
	readonly title: string;
	readonly providerId: string;
	readonly authUrl?: string;
	readonly instructions?: string;
	readonly deviceCode?: {
		readonly verificationUri: string;
		readonly userCode: string;
		readonly status?: string;
		readonly canActivate: boolean;
		readonly actionLabel?: string;
	};
	readonly details: readonly string[];
	readonly infos: readonly { readonly message: string; readonly links: readonly AuthInfoLink[] }[];
	readonly waiting?: string;
	readonly progress: readonly string[];
	readonly prompt?: {
		readonly message: string;
		readonly placeholder?: string;
		readonly manual: boolean;
	};
	readonly submittedValues: readonly string[];
	readonly inputValue: string;
	readonly inputCursor: number;
	readonly awaitingInput: boolean;
	readonly closeOnly: boolean;
}

/**
 * Login dialog component - replaces editor during OAuth login flow
 */
export class LoginDialogComponent extends Container implements Focusable {
	private readonly titleText: string;
	private readonly providerId: string;
	private contentContainer: Container;
	private input: Input;
	private tui: TUI;
	/** The shown sign-in URL, which `app.message.copy` copies. */
	private authUrl?: AuthUrlComponent;
	private tspAuthUrl?: string;
	private tspInstructions?: string;
	private tspDeviceCode?: {
		verificationUri: string;
		userCode: string;
		status?: string;
		actionLabel?: string;
	};
	private tspDetails: string[] = [];
	private tspInfos: { message: string; links: readonly AuthInfoLink[] }[] = [];
	private tspWaiting?: string;
	private tspProgress: string[] = [];
	private tspPrompt?: { message: string; placeholder?: string; manual: boolean };
	private tspSubmittedValues: string[] = [];
	private tspCloseOnly = false;
	private abortController = new AbortController();
	private inputResolver?: (value: string) => void;
	private inputRejecter?: (error: Error) => void;
	private deviceCodeAction?: { info: OAuthDeviceCodeInfo; hint: Container };
	private deviceCodeHint?: Container;
	private onComplete: (success: boolean, message?: string) => void;

	// Focusable implementation - propagate to input for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		tui: TUI,
		providerId: string,
		onComplete: (success: boolean, message?: string) => void,
		providerNameOverride?: string,
		titleOverride?: string,
	) {
		super();
		this.tui = tui;
		this.providerId = providerId;
		this.onComplete = onComplete;

		const providerName = providerNameOverride || providerId;
		const title = titleOverride ?? `Login to ${providerName}`;
		this.titleText = title;

		// Top border
		this.addChild(new DynamicBorder());

		// Title
		this.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));

		// Dynamic content area
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		// Input (always present, used when needed)
		this.input = new Input();
		this.input.onSubmit = () => {
			if (this.inputResolver) {
				const value = this.input.getValue();
				this.replaceInputWithSubmittedText(value);
				this.inputResolver(value);
				this.inputResolver = undefined;
				this.inputRejecter = undefined;
			}
		};
		this.input.onEscape = () => {
			this.cancel();
		};

		// Bottom border
		this.addChild(new DynamicBorder());
	}

	get signal(): AbortSignal {
		return this.abortController.signal;
	}

	private replaceInputWithSubmittedText(value: string): void {
		this.tspSubmittedValues.push(value);
		this.tspPrompt = undefined;
		this.contentContainer.children = this.contentContainer.children.map((child) =>
			child === this.input ? new Text(`> ${value}`, 0, 0) : child,
		);
	}

	private clearTspViewState(): void {
		this.tspAuthUrl = undefined;
		this.tspInstructions = undefined;
		this.tspDeviceCode = undefined;
		this.tspDetails = [];
		this.tspInfos = [];
		this.tspWaiting = undefined;
		this.tspProgress = [];
		this.tspPrompt = undefined;
		this.tspSubmittedValues = [];
		this.tspCloseOnly = false;
	}

	private clearDeviceCodeAction(): void {
		if (this.deviceCodeHint) {
			this.contentContainer.removeChild(this.deviceCodeHint);
		}
		this.deviceCodeHint = undefined;
		this.deviceCodeAction = undefined;
	}

	private cancel(): void {
		this.clearDeviceCodeAction();
		this.abortController.abort();
		if (this.inputRejecter) {
			this.inputRejecter(new Error("Login cancelled"));
			this.inputResolver = undefined;
			this.inputRejecter = undefined;
		}
		this.onComplete(false, "Login cancelled");
	}

	/**
	 * Called by onAuth callback - show URL and optional instructions
	 */
	showAuth(url: string, instructions?: string): void {
		this.clearDeviceCodeAction();
		this.clearTspViewState();
		this.contentContainer.clear();
		this.contentContainer.addChild(new Spacer(1));
		const target = webUrl(url);
		const shownUrl = target ?? replaceControlCharacters(url);
		this.tspAuthUrl = shownUrl;
		this.tspInstructions = instructions;
		this.authUrl = new AuthUrlComponent(this.tui, shownUrl);
		this.contentContainer.addChild(this.authUrl);

		if (instructions) {
			this.contentContainer.addChild(new Spacer(1));
			this.contentContainer.addChild(new Text(theme.fg("warning", instructions), 1, 0));
		}

		if (target !== undefined) openBrowser(target);
		this.tui.requestRender();
	}

	/**
	 * Called by onDeviceCode callback - show URL and user code.
	 */
	showDeviceCode(info: OAuthDeviceCodeInfo): void {
		this.authUrl = undefined;
		info = {
			...info,
			openBrowserOnConfirm: info.openBrowserOnConfirm ?? true,
			copyCodeOnConfirm: info.copyCodeOnConfirm ?? true,
		};
		this.clearDeviceCodeAction();
		this.clearTspViewState();
		this.contentContainer.clear();
		this.contentContainer.addChild(new Spacer(1));
		const shownUrl = displayUrl(info.verificationUri);
		this.contentContainer.addChild(new Text(theme.fg("accent", webLink(shownUrl, shownUrl)), 1, 0));

		const clickHint = process.platform === "darwin" ? "Cmd+click to open" : "Ctrl+click to open";
		this.contentContainer.addChild(new Text(theme.fg("dim", webLink(clickHint, info.verificationUri)), 1, 0));
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(new Text(theme.fg("warning", `Enter code: ${info.userCode}`), 1, 0));

		let actionLabel: string | undefined;
		if (!this.signal.aborted && (info.openBrowserOnConfirm || info.copyCodeOnConfirm)) {
			actionLabel = info.openBrowserOnConfirm
				? info.copyCodeOnConfirm
					? "to open browser and copy code"
					: "to open browser"
				: "to copy code";
			// Reuse this single row for progress/result text, including in narrow terminals.
			const hint = new Container();
			hint.addChild(new TruncatedText(`(${keyHint("tui.select.confirm", actionLabel)})`, 1, 0));
			this.contentContainer.addChild(hint);
			this.deviceCodeHint = hint;
			this.deviceCodeAction = { info, hint };
		}
		this.tspDeviceCode = {
			verificationUri: shownUrl,
			userCode: info.userCode,
			...(actionLabel ? { actionLabel } : {}),
		};
		this.tui.requestRender();
	}

	private setDeviceCodeStatus(hint: Container, message: string): void {
		if (this.tspDeviceCode) this.tspDeviceCode.status = message;
		if (this.signal.aborted || !this.focused || !this.contentContainer.children.includes(hint)) return;
		hint.children = [new TruncatedText(theme.fg("dim", message), 1, 0)];
		this.tui.requestRender();
	}

	private activateDeviceCode(info: OAuthDeviceCodeInfo, hint: Container): void {
		this.setDeviceCodeStatus(hint, info.copyCodeOnConfirm ? "Copying code..." : "Browser open requested");
		if (info.copyCodeOnConfirm) {
			// Do not delay polling or browser opening while clipboard tools are running.
			void copyToClipboard(info.userCode)
				.then(() => this.setDeviceCodeStatus(hint, "Code copied to clipboard"))
				.catch(() => this.setDeviceCodeStatus(hint, "Copy code manually"));
		}
		if (info.openBrowserOnConfirm) {
			try {
				const target = webUrl(info.verificationUri);
				if (target !== undefined) openBrowser(target);
			} catch {
				// Launcher failures must not interrupt login.
			}
		}
	}

	/**
	 * Show input for manual code/URL entry (for callback server providers)
	 */
	showManualInput(prompt: string): Promise<string> {
		this.clearDeviceCodeAction();
		this.tspPrompt = { message: prompt, manual: true };
		this.input.setValue("");
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(new Text(theme.fg("dim", prompt), 1, 0));
		this.contentContainer.addChild(this.input);
		this.contentContainer.addChild(new Text(`(${keyHint("tui.select.cancel", "to cancel")})`, 1, 0));
		this.tui.requestRender();

		return new Promise((resolve, reject) => {
			this.inputResolver = resolve;
			this.inputRejecter = reject;
		});
	}

	/**
	 * Called by onPrompt callback - show prompt and wait for input
	 * Note: Does NOT clear content, appends to existing (preserves URL from showAuth)
	 */
	showPrompt(message: string, placeholder?: string): Promise<string> {
		this.clearDeviceCodeAction();
		this.tspPrompt = { message, ...(placeholder ? { placeholder } : {}), manual: false };
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(new Text(theme.fg("text", message), 1, 0));
		if (placeholder) {
			this.contentContainer.addChild(new Text(theme.fg("dim", `e.g., ${placeholder}`), 1, 0));
		}
		this.contentContainer.addChild(this.input);
		this.contentContainer.addChild(
			new Text(
				`(${keyHint("tui.select.cancel", "to cancel,")} ${keyHint("tui.select.confirm", "to submit")})`,
				1,
				0,
			),
		);

		this.input.setValue("");
		this.tui.requestRender();

		return new Promise((resolve, reject) => {
			this.inputResolver = resolve;
			this.inputRejecter = reject;
		});
	}

	/** Show informational text before another login step. */
	showDetails(lines: string[]): void {
		this.authUrl = undefined;
		this.clearDeviceCodeAction();
		this.clearTspViewState();
		this.tspDetails = [...lines];
		this.contentContainer.clear();
		this.contentContainer.addChild(new Spacer(1));
		for (const line of lines) {
			this.contentContainer.addChild(new Text(line, 1, 0));
		}
		this.tui.requestRender();
	}

	/** Show provider-owned information and links without starting an auth callback flow. */
	showInfo(message: string, links: readonly AuthInfoLink[] = [], showCloseHint = false): void {
		this.tspInfos.push({ message, links: [...links] });
		if (showCloseHint) this.tspCloseOnly = true;
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(new Text(theme.fg("text", message), 1, 0));
		for (const link of links) {
			const url = displayUrl(link.url);
			const text = link.label ? `${link.label}: ${url}` : url;
			this.contentContainer.addChild(new Text(theme.fg("accent", webLink(text, url)), 1, 0));
		}
		if (showCloseHint) {
			this.contentContainer.addChild(new Spacer(1));
			this.contentContainer.addChild(new Text(`(${keyHint("tui.select.cancel", "to close")})`, 1, 0));
		}
		this.tui.requestRender();
	}

	/**
	 * Show waiting message (for polling flows like GitHub Copilot)
	 */
	showWaiting(message: string): void {
		this.tspWaiting = message;
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(new Text(theme.fg("dim", message), 1, 0));
		this.contentContainer.addChild(new Text(`(${keyHint("tui.select.cancel", "to cancel")})`, 1, 0));
		this.tui.requestRender();
	}

	/**
	 * Called by onProgress callback
	 */
	showProgress(message: string): void {
		this.tspProgress.push(message);
		this.contentContainer.addChild(new Text(theme.fg("dim", message), 1, 0));
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		const kb = getKeybindings();

		if (kb.matches(data, "tui.select.cancel")) {
			this.cancel();
			return;
		}
		if (this.authUrl && kb.matches(data, "app.message.copy")) {
			void this.authUrl.copy();
			return;
		}

		if (
			this.deviceCodeAction &&
			!this.inputResolver &&
			!this.signal.aborted &&
			this.focused &&
			kb.matches(data, "tui.select.confirm")
		) {
			const action = this.deviceCodeAction;
			// Consume once so a repeated Enter cannot launch multiple browsers or clipboard writes.
			this.deviceCodeAction = undefined;
			this.activateDeviceCode(action.info, action.hint);
			this.tui.requestRender();
			return;
		}

		// Pass to input
		this.input.handleInput(data);
	}

	/** Read-only snapshot for TSP native OAuth login dialog projection. */
	getTspSnapshot(): LoginDialogTspSnapshot {
		const inputSnap = this.input.getTspInputSnapshot();
		return {
			title: this.titleText,
			providerId: this.providerId,
			...(this.tspAuthUrl ? { authUrl: this.tspAuthUrl } : {}),
			...(this.tspInstructions ? { instructions: this.tspInstructions } : {}),
			...(this.tspDeviceCode
				? {
						deviceCode: {
							verificationUri: this.tspDeviceCode.verificationUri,
							userCode: this.tspDeviceCode.userCode,
							...(this.tspDeviceCode.status ? { status: this.tspDeviceCode.status } : {}),
							canActivate: Boolean(this.deviceCodeAction && !this.inputResolver && !this.signal.aborted),
							...(this.tspDeviceCode.actionLabel ? { actionLabel: this.tspDeviceCode.actionLabel } : {}),
						},
					}
				: {}),
			details: this.tspDetails,
			infos: this.tspInfos,
			...(this.tspWaiting ? { waiting: this.tspWaiting } : {}),
			progress: this.tspProgress,
			...(this.tspPrompt ? { prompt: this.tspPrompt } : {}),
			submittedValues: this.tspSubmittedValues,
			inputValue: inputSnap.value,
			inputCursor: inputSnap.cursor,
			awaitingInput: this.inputResolver !== undefined,
			closeOnly: this.tspCloseOnly,
		};
	}

	handleTspCopyAuthUrl(): void {
		if (this.authUrl) {
			void this.authUrl.copy();
		} else if (this.tspAuthUrl) {
			void copyToClipboard(this.tspAuthUrl).catch(() => {});
		}
	}

	handleTspActivateDeviceCode(): void {
		if (!this.deviceCodeAction || this.inputResolver || this.signal.aborted) return;
		const action = this.deviceCodeAction;
		this.deviceCodeAction = undefined;
		this.activateDeviceCode(action.info, action.hint);
		this.tui.requestRender();
	}

	handleTspCopyDeviceCode(): void {
		if (!this.tspDeviceCode) return;
		void copyToClipboard(this.tspDeviceCode.userCode)
			.then(() => {
				if (this.tspDeviceCode) this.tspDeviceCode.status = "Code copied to clipboard";
				this.tui.requestRender();
			})
			.catch(() => {
				if (this.tspDeviceCode) this.tspDeviceCode.status = "Copy code manually";
				this.tui.requestRender();
			});
	}

	handleTspEdit(from: number, to: number, text: string, cursor?: number, expectedLen?: number): void {
		this.input.applyTspRangeEdit(from, to, text, cursor, expectedLen);
	}

	handleTspUndo(): void {
		this.input.applyTspUndo();
	}

	handleTspSubmit(): void {
		if (this.inputResolver) {
			const value = this.input.getValue();
			this.replaceInputWithSubmittedText(value);
			this.inputResolver(value);
			this.inputResolver = undefined;
			this.inputRejecter = undefined;
			this.tui.requestRender();
		}
	}

	handleTspCancel(): void {
		this.cancel();
	}
}
