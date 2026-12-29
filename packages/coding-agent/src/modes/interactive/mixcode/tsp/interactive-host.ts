/**
 * Host builder that connects an
 * {@link TspInteractiveBridge} to an `InteractiveMode` host context.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	type EditorComponent,
	isTspRenderer,
	type SettingItem,
	type TUI,
	type TuiAltScreen,
	type TuiMainScreen,
	type TuiTspRenderer,
} from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import type { ReadonlyFooterDataProvider } from "../../../../core/footer-data-provider.ts";
import type { HomeSelectionState } from "../../../../core/mixcode/home/home-state.ts";
import { isHomeLauncherActive } from "../../../../core/mixcode/home/home-state.ts";
import { activeToast, type ToastHost } from "../../../../core/mixcode/toast/toast.ts";
import type { VimTabState, VimTranscriptController } from "../../../../core/mixcode/vim/vim-mode.ts";
import type { BashExecutionComponent } from "../../components/bash-execution.ts";
import type { HomeLauncherModel } from "../../components/mixcode/home/home-launcher-view.ts";
import type { HomeAction, HomeViewModel } from "../../components/mixcode/home/home-view.ts";
import type { InlineWidgetTabState } from "../../components/mixcode/inline-widgets/inline-widgets.ts";
import type { TabBarModel } from "../../components/mixcode/multi-tab/tab-bar.ts";
import { SettingsPanel } from "../../components/mixcode/settings/settings-panel.ts";
import type { WidgetPanelTabState } from "../../components/mixcode/widget-panel/widget-panel.ts";
import { type TspBridgeHost, TspInteractiveBridge } from "./bridge.ts";
import type { ActiveToolSnapshot, NestedToolEditSnapshot } from "./chat-projector.ts";
import { keepTernPaneAwake } from "./keep-awake.ts";
import { createTspRendererFromAdapter, probeAndWrapTspTerminal } from "./setup.ts";

export interface InteractiveModeTspAccessors {
	readonly getRenderer: () => TuiMainScreen | TuiAltScreen | TuiTspRenderer;
	readonly setRenderer: (next: TuiMainScreen | TuiAltScreen | TuiTspRenderer) => void;
	readonly getUi: () => TUI;
	readonly getSession: () => AgentSession;
	readonly getFooterData: () => ReadonlyFooterDataProvider;
	readonly getActiveTabId: () => string;
	readonly getTabBarModel: () => TabBarModel | undefined;
	readonly getTabPreview?: TspBridgeHost["getTabPreview"];
	readonly getEditor: () => EditorComponent;
	readonly getEditorContainerChildren?: () => readonly Component[];
	readonly getChatContainerChildren?: () => readonly Component[];
	readonly getPendingBashComponents?: () => readonly BashExecutionComponent[];
	readonly getStreamingMessage: () => AssistantMessage | undefined;
	readonly getActiveTools?: () => ReadonlyMap<string, ActiveToolSnapshot> | undefined;
	readonly resolveFinishedTool?: (callId: string) => ActiveToolSnapshot | undefined;
	readonly resolveCustomToolComponent?: (callId: string) => Component | undefined;
	readonly resolveNestedToolEdits?: (callId: string) => readonly NestedToolEditSnapshot[] | undefined;
	readonly getToolOutputExpanded: () => boolean;
	readonly getHideThinkingBlock: () => boolean;
	readonly getWorkingMessage: () => string | undefined;
	readonly getWorkingStartedAtMs?: () => number | undefined;
	readonly getPendingMessages: TspBridgeHost["getPendingMessages"];
	readonly getExtensionWidgetsAbove: () => ReadonlyMap<string, Component>;
	readonly getExtensionWidgetsBelow: () => ReadonlyMap<string, Component>;
	readonly getWidgetPanelState: () => WidgetPanelTabState | undefined;
	readonly getInlineWidgetState?: () => InlineWidgetTabState | undefined;
	readonly onToggleInlineWidget?: (key: string, collapsed: boolean) => void;
	readonly getToastHost: () => ToastHost | undefined;
	readonly getHomeSelection: () => HomeSelectionState;
	readonly getHomeLauncherModel: () => HomeLauncherModel | undefined;
	readonly getVersion: () => string;
	readonly getWorkdir: () => string;
	readonly getHomeViewModel: () => HomeViewModel;
	readonly getShowHardwareCursor: () => boolean;
	readonly getLogDirectory: () => string;
	readonly getProvidedTerminal: () => unknown;
	readonly onSelectTab: (tabId: string) => void;
	readonly onSetTabKeepAlive?: TspBridgeHost["onSetTabKeepAlive"];
	readonly onOpenTabJump?: (options?: { focusHidden?: boolean }) => void;
	readonly onSendPrompt: (text: string) => void;
	readonly onOpenModelPicker?: () => void;
	readonly onOpenThinkingPicker?: () => void;
	readonly onOpenWorkdirPicker?: () => void;
	readonly onStopTurn?: () => void;
	readonly onEditQueue?: () => void;
	readonly onOpenExternalEditor?: () => void;
	readonly onToggleWidgetDrawer?: () => void;
	readonly onExitVimMode?: () => void;
	readonly onHomeSelectAgent: (index: number) => void;
	readonly onHomeAttachAgent: (index: number) => void;
	readonly onHomeMove?: (delta: number) => void;
	readonly onHomeJumpToEdge?: (edge: "start" | "end") => void;
	readonly onHomeToggleNonIdle?: () => void;
	readonly onHomeAction: (action: HomeAction) => void;
	readonly onHomeLauncherAction?: (action: "agents" | "resume" | "new-session") => void;
	readonly onHomePackageUpdates?: (packages: readonly string[]) => void;
	readonly onHomeCycleAgentColor?: (tabId: string) => void;
	readonly onCopyText?: (text: string, label: string) => void;
	readonly onDismissTopOverlay?: (target?: Component) => void;
	readonly onDismissActiveSelector?: () => void;
	readonly isShuttingDown?: () => boolean;
	readonly onAfterResume?: () => void;
	readonly onError?: (message: string) => void;
	readonly openSelectorComponent?: (
		create: (done: () => void) => { component: Component; focus: Component; dispose?: () => void },
	) => void;
}

export class InteractiveModeTspHost {
	readonly bridge: TspInteractiveBridge;
	private readonly access: InteractiveModeTspAccessors;

	constructor(access: InteractiveModeTspAccessors) {
		this.access = access;
		const bridgeHost: TspBridgeHost = {
			getUi: () => access.getUi(),
			onPasteError: access.onError,
			getSession: () => access.getSession(),
			getFooterData: () => access.getFooterData(),
			getActiveTabId: () => access.getActiveTabId(),
			getTabBarModel: () => access.getTabBarModel(),
			getTabPreview: access.getTabPreview,
			getEditor: () => access.getEditor(),
			getEditorContainerChildren: () => access.getEditorContainerChildren?.() ?? [],
			getChatContainerChildren: () => access.getChatContainerChildren?.() ?? [],
			getPendingBashComponents: () => access.getPendingBashComponents?.() ?? [],
			getStreamingMessage: () => access.getStreamingMessage(),
			getActiveTools: () => access.getActiveTools?.(),
			resolveFinishedTool: access.resolveFinishedTool,
			resolveCustomToolComponent: access.resolveCustomToolComponent,
			resolveNestedToolEdits: access.resolveNestedToolEdits,
			getToolOutputExpanded: () => access.getToolOutputExpanded(),
			getHideThinkingBlock: () => access.getHideThinkingBlock(),
			getWorkingMessage: () => access.getWorkingMessage(),
			getWorkingStartedAtMs: () => access.getWorkingStartedAtMs?.(),
			getPendingMessages: () => access.getPendingMessages(),
			getTabWidgets: () => {
				const out: Array<{ id: string; component: Component }> = [];
				for (const [id, component] of access.getExtensionWidgetsAbove()) out.push({ id: `above.${id}`, component });
				for (const [id, component] of access.getExtensionWidgetsBelow()) out.push({ id: `below.${id}`, component });
				return out;
			},
			isWidgetDrawerOpen: () => access.getWidgetPanelState()?.open === true,
			getWidgetDrawerWidth: () => access.getWidgetPanelState()?.width,
			onResizeWidgetDrawer: (widthCols) => {
				const st = access.getWidgetPanelState();
				if (st) st.width = widthCols;
			},
			closeWidgetDrawer: () => {
				const st = access.getWidgetPanelState();
				if (st) {
					st.open = false;
					st.scrollOffset = 0;
				}
			},
			onToggleWidgetDrawer: () => access.onToggleWidgetDrawer?.(),
			getInlineWidgetState: () => access.getInlineWidgetState?.(),
			onToggleInlineWidget: (key, collapsed) => access.onToggleInlineWidget?.(key, collapsed),
			getToast: () => {
				const host = access.getToastHost();
				if (!host) return undefined;
				const current = activeToast(host);
				return current ? { type: current.type, message: current.message } : undefined;
			},
			getHomeLauncherModel: access.getHomeLauncherModel,
			getHomeState: () => {
				const sel = access.getHomeSelection();
				return {
					active: sel.active,
					mode: isHomeLauncherActive(sel) ? "launcher" : "agents",
					version: access.getVersion(),
					workdir: access.getWorkdir(),
					viewModel: sel.active && !isHomeLauncherActive(sel) ? access.getHomeViewModel() : undefined,
				};
			},
			onSelectTab: (tabId) => access.onSelectTab(tabId),
			onSetTabKeepAlive: access.onSetTabKeepAlive,
			onOpenTabJump: (options) => access.onOpenTabJump?.(options),
			onSendPrompt: (text) => access.onSendPrompt(text),
			onOpenModelPicker: () => access.onOpenModelPicker?.(),
			onOpenThinkingPicker: access.onOpenThinkingPicker,
			onOpenWorkdirPicker: access.onOpenWorkdirPicker,
			onStopTurn: () => access.onStopTurn?.(),
			onEditQueue: () => access.onEditQueue?.(),
			onOpenExternalEditor: access.onOpenExternalEditor,
			onExitVimMode: () => access.onExitVimMode?.(),
			onHomeSelectAgent: (index) => access.onHomeSelectAgent(index),
			onHomeAttachAgent: (index) => access.onHomeAttachAgent(index),
			onHomeMove: (delta) => access.onHomeMove?.(delta),
			onHomeJumpToEdge: (edge) => access.onHomeJumpToEdge?.(edge),
			onHomeToggleNonIdle: () => access.onHomeToggleNonIdle?.(),
			onHomeAction: (action) => access.onHomeAction(action),
			onHomeLauncherAction: (action) => access.onHomeLauncherAction?.(action),
			onHomePackageUpdates: (packages) => access.onHomePackageUpdates?.(packages),
			onHomeCycleAgentColor: (tabId) => access.onHomeCycleAgentColor?.(tabId),
			onCopyText: (text, label) => access.onCopyText?.(text, label),
			onDismissTopOverlay: (target) => access.onDismissTopOverlay?.(target),
			onDismissActiveSelector: () => access.onDismissActiveSelector?.(),
		};
		this.bridge = new TspInteractiveBridge(bridgeHost);
	}

	/** Probe live stdio before `ui.start()`; upgrades `renderer` to `TuiTspRenderer` when Tern answers. */
	async maybeUpgradeRendererBeforeStart(): Promise<boolean> {
		const current = this.access.getRenderer();
		if (isTspRenderer(current)) {
			return this.bridge.attachIfActive();
		}
		if (this.access.getProvidedTerminal() !== undefined) {
			return false;
		}
		const adapter = await probeAndWrapTspTerminal(undefined, {
			app: "mpi",
			ver: this.access.getVersion(),
		});
		if (!adapter) return false;
		const tspRenderer = createTspRendererFromAdapter(
			adapter,
			this.access.getShowHardwareCursor(),
			this.access.getLogDirectory(),
		);
		tspRenderer.setClearOnShrink(current.getClearOnShrink());
		tspRenderer.onDebug = current.onDebug;
		this.access.setRenderer(tspRenderer);
		const attached = this.bridge.attachIfActive();
		if (attached && adapter.capabilities.term.toLowerCase() === "tern") keepTernPaneAwake();
		return attached;
	}

	createVimController(
		getVimState: () => VimTabState,
		showUserMessagePreview: (labels: readonly string[], selectedIndex: number) => void,
	): VimTranscriptController | undefined {
		return this.bridge.createVimController(getVimState, showUserMessagePreview);
	}

	/** Delegate `Ctrl+Z` suspend to TSP when active so suspend acks drain before `SIGTSTP`. */
	handleCtrlZ(): boolean {
		return this.bridge.handleCtrlZ({
			isShuttingDown: this.access.isShuttingDown,
			onAfterResume: this.access.onAfterResume,
			onError: this.access.onError,
		});
	}

	/**
	 * When TSP is active and `component` wraps a MixCode `SettingsPanel`, open it
	 * as a native TSP `prefs` overlay instead of a boxed rows overlay.
	 */
	tryOpenSettingsPrefsFromComponent(component: Component, onDone: () => void): boolean {
		if (!this.bridge.isActive) return false;
		const maybeGetList = (component as { getSettingsList?: () => unknown }).getSettingsList;
		const panel = typeof maybeGetList === "function" ? maybeGetList.call(component) : component;
		if (!(panel instanceof SettingsPanel)) return false;
		const snap = panel.getTspSettingsSnapshot();
		const openSubmenu = this.access.openSelectorComponent
			? (item: SettingItem, currentValue: string, onSubmenuDone: (selectedValue?: string) => void) => {
					if (!item.submenu) {
						onSubmenuDone(undefined);
						return;
					}
					let settled = false;
					this.access.openSelectorComponent!((doneSelector) => {
						const submenuComp = item.submenu!(currentValue, (selectedValue?: string) => {
							if (settled) return;
							settled = true;
							doneSelector();
							onSubmenuDone(selectedValue);
						});
						return {
							component: submenuComp,
							focus: submenuComp,
							dispose: () => {
								if (!settled) {
									settled = true;
									this.bridge.cancelPausedNativeOverlay();
								}
							},
						};
					});
				}
			: undefined;
		return this.bridge.openSettingsPrefs(
			snap.items,
			(id, val) => {
				snap.onChange(id, val);
				this.access.getUi().requestRender();
			},
			onDone,
			openSubmenu,
		);
	}
}
