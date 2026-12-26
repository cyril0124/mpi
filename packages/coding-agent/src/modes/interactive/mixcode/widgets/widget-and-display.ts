import { type Component, countGraphemes } from "@earendil-works/pi-tui";
import {
	type IconMode,
	type MixCodeSettings,
	mixcodeSettingsFilePath,
	writeBoxedHiddenThinkingSetting,
	writeHomeAnimationSetting,
	writeIconModeSetting,
	writeInlineWidgetsSetting,
	writeShowResponseModelNoticesSetting,
} from "../../../../core/mixcode/mixcode-settings.ts";
import { copyConfirmation, copyFailure, type ToastType } from "../../../../core/mixcode/toast/toast.ts";
import { copyToClipboard } from "../../../../utils/clipboard.ts";
import { AssistantMessageComponent } from "../../components/assistant-message.ts";
import type { InlineWidgetTabState } from "../../components/mixcode/inline-widgets/inline-widgets.ts";
import {
	WIDGET_PANEL_MIN_TERMINAL_WIDTH,
	type WidgetPanelTabState,
} from "../../components/mixcode/widget-panel/widget-panel.ts";

export interface WidgetPanelActionHost {
	readonly widgetPanelState: () => WidgetPanelTabState | undefined;
	readonly hasWidgets: () => boolean;
	readonly terminalColumns: () => number;
	readonly isTspActive: () => boolean;
	readonly notifyToast: (type: ToastType, message: string) => void;
	readonly requestRender: () => void;
}

export interface WidgetPanelKeyHost {
	readonly homeActive: boolean;
	readonly uiMode: string;
	readonly isTspActive: boolean;
	readonly hasCapturingOverlay: boolean;
	readonly isShowingAutocomplete: boolean;
	readonly editorTextLength: number;
	readonly toggleWidgetPanel: () => void;
}

export interface WidgetsCommandHost {
	readonly inlineWidgetState: () => InlineWidgetTabState | undefined;
	readonly getWidgetKeys: () => string[];
	readonly showError: (message: string) => void;
	readonly refreshInlineWidgets: () => void;
}

export interface MixcodeGlobalSettingsHost {
	getSettings(): MixCodeSettings;
	setSettings(next: MixCodeSettings): void;
	showWarning(message: string): void;
}

/** Copy a finished side-panel selection and report it like any other copy. */
export function copyWidgetPanelSelection(text: string, notifyToast: (type: ToastType, message: string) => void): void {
	void (async () => {
		try {
			await copyToClipboard(text);
			notifyToast("success", copyConfirmation(countGraphemes(text)));
		} catch (error) {
			notifyToast("error", copyFailure(error instanceof Error ? error.message : String(error)));
		}
	})();
}

/**
 * `app.widgets.panel` on an empty composer. Returns false to decline so the
 * key keeps flowing (editor caret move, extension shortcuts, Home arrows).
 */
export function handleWidgetPanelKey(host: WidgetPanelKeyHost): boolean {
	if (host.homeActive) return false;
	if (host.uiMode !== "fullscreen" && !host.isTspActive) return false;
	if (host.hasCapturingOverlay) return false;
	if (host.isShowingAutocomplete) return false;
	if (host.editorTextLength > 0) return false;
	host.toggleWidgetPanel();
	return true;
}

/**
 * Toggle the side panel for the active tab. Opening needs at least one
 * above/below-editor widget and a wide-enough terminal; a refused open says
 * why with a toast. Closing always succeeds and resets the scroll.
 */
export function toggleWidgetPanel(host: WidgetPanelActionHost): void {
	const state = host.widgetPanelState();
	if (!state) return;
	if (state.open) {
		state.open = false;
		state.scrollOffset = 0;
		host.requestRender();
		return;
	}
	if (!host.hasWidgets()) {
		host.notifyToast("info", "No extension widgets to show.");
		host.requestRender();
		return;
	}
	const columns = host.terminalColumns();
	if (!host.isTspActive() && columns > 0 && columns < WIDGET_PANEL_MIN_TERMINAL_WIDTH) {
		host.notifyToast(
			"warning",
			`Terminal too narrow for the widget panel (need ${WIDGET_PANEL_MIN_TERMINAL_WIDTH} cols).`,
		);
		host.requestRender();
		return;
	}
	state.open = true;
	state.scrollOffset = 0;
	host.requestRender();
}

/**
 * `/widgets [expand|collapse|toggle] [key]`: set manual collapse state.
 */
export function handleWidgetsCommand(host: WidgetsCommandHost, args: string): void {
	const state = host.inlineWidgetState();
	if (!state) return;
	const input = args.trim();
	const match = /^(expand|collapse|toggle)(?:\s+(.*))?$/.exec(input);
	const action = match?.[1] ?? "toggle";
	// The remainder is an exact widget key, including spaces.
	const key = match ? match[2]?.trim() : input;
	const allKeys = host.getWidgetKeys();
	const widgets = key ? allKeys.filter((widgetKey) => widgetKey === key) : allKeys;
	if (widgets.length === 0) {
		host.showError(key ? `Unknown widget: ${key}` : "No widgets in this tab");
		return;
	}
	const autoActive = state.enabled;
	const isCollapsed = (widgetKey: string): boolean =>
		state.collapsed.get(widgetKey) === true || (autoActive && state.autoCollapsed.has(widgetKey));
	const allExpanded = widgets.every((widgetKey) => !isCollapsed(widgetKey));
	const collapse = action === "collapse" || (action === "toggle" && allExpanded);
	const handBack = collapse && !key && autoActive;
	for (const widgetKey of widgets) {
		if (handBack && state.collapsed.has(widgetKey)) state.collapsed.delete(widgetKey);
		else state.collapsed.set(widgetKey, collapse);
		// Manual intent outranks the row budget: drop the key from the automatic
		// set so the next frame honours the explicit choice.
		state.autoCollapsed.delete(widgetKey);
	}
	host.refreshInlineWidgets();
}

function saveMixcodeSetting(write: (filePath: string) => void, showWarning: (message: string) => void): void {
	try {
		write(mixcodeSettingsFilePath());
	} catch (error) {
		showWarning(`Failed to save mixcode_settings.json: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export function applyInlineWidgetsGlobal(
	host: MixcodeGlobalSettingsHost & {
		readonly inlineWidgetTabStates: Map<string, InlineWidgetTabState>;
		readonly refreshInlineWidgets: () => void;
	},
	enabled: boolean,
): void {
	const current = host.getSettings();
	host.setSettings({ ...current, ui: { ...current.ui, inlineWidgets: enabled } });
	saveMixcodeSetting((filePath) => writeInlineWidgetsSetting(filePath, enabled), host.showWarning);
	for (const state of host.inlineWidgetTabStates.values()) state.enabled = enabled;
	host.refreshInlineWidgets();
}

export function applyBoxedHiddenThinkingGlobal(
	host: MixcodeGlobalSettingsHost & {
		readonly chatChildren: readonly Component[];
		readonly resetMeasurements: () => void;
		readonly requestRender: () => void;
	},
	enabled: boolean,
): void {
	const current = host.getSettings();
	host.setSettings({ ...current, ui: { ...current.ui, boxedHiddenThinking: enabled } });
	saveMixcodeSetting((filePath) => writeBoxedHiddenThinkingSetting(filePath, enabled), host.showWarning);
	for (const child of host.chatChildren) {
		if (child instanceof AssistantMessageComponent) child.setBoxedHiddenThinking(enabled);
	}
	host.resetMeasurements();
	host.requestRender();
}

export function applyIconModeGlobal(
	host: MixcodeGlobalSettingsHost & {
		readonly invalidateFooter: () => void;
		readonly requestRender: () => void;
	},
	mode: IconMode,
): void {
	const current = host.getSettings();
	host.setSettings({ ...current, ui: { ...current.ui, icons: { mode } } });
	saveMixcodeSetting((filePath) => writeIconModeSetting(filePath, mode), host.showWarning);
	host.invalidateFooter();
	host.requestRender();
}

export function applyShowResponseModelNoticesGlobal(
	host: MixcodeGlobalSettingsHost & { readonly rebuildChatFromMessages: () => void },
	enabled: boolean,
): void {
	const current = host.getSettings();
	host.setSettings({ ...current, ui: { ...current.ui, showResponseModelNotices: enabled } });
	saveMixcodeSetting((filePath) => writeShowResponseModelNoticesSetting(filePath, enabled), host.showWarning);
	host.rebuildChatFromMessages();
}

export function applyHomeAnimationGlobal(
	host: MixcodeGlobalSettingsHost & { readonly requestRender: () => void },
	enabled: boolean,
): void {
	const current = host.getSettings();
	host.setSettings({ ...current, ui: { ...current.ui, homeAnimation: enabled } });
	saveMixcodeSetting((filePath) => writeHomeAnimationSetting(filePath, enabled), host.showWarning);
	host.requestRender();
}
