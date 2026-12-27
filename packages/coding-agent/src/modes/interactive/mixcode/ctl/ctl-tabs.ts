/**
 * Multi-tab lifecycle helpers for `mpi ctl` (`create-tab`, `close-tab`, `clone-tab`).
 * Isolated under `mixcode/ctl/` so `interactive-mode.ts` only forwards a minimal host object.
 */

import { statSync } from "node:fs";
import type { CtlTabMutationResult } from "../../../../cli/mixcode/ctl.ts";
import type { AgentTab, TabManager } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { tabSessionId, tabWorkdir } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import type { TabController } from "../multi-tab/tab-controller.ts";
import type { TabLifecycleHost } from "../multi-tab/tab-lifecycle.ts";

function assertExistingWorkdir(workdir: string | undefined): void {
	if (!workdir) return;
	let isDir = false;
	try {
		isDir = statSync(workdir).isDirectory();
	} catch {
		isDir = false;
	}
	if (!isDir) {
		throw new Error(`workdir not found or not a directory: ${workdir}`);
	}
}

export interface CtlTabActionsHost {
	readonly tabManager: TabManager | undefined;
	readonly tabs: TabController;
	tabLifecycleHost(): TabLifecycleHost;
	findTabBySessionId(sessionId: string): AgentTab | undefined;
	ensureSessionBound(tab: AgentTab): Promise<void>;
	queueTabBind(tab: AgentTab): void;
	requestRender(): void;
}

export async function createCtlTab(
	host: CtlTabActionsHost,
	options: {
		title?: string;
		workdir?: string;
		focus?: boolean;
		afterSessionId?: string;
	},
): Promise<CtlTabMutationResult> {
	const manager = host.tabManager;
	if (!manager) throw new Error("Multi-tab is unavailable in this session.");
	assertExistingWorkdir(options.workdir);
	const afterTab = options.afterSessionId ? host.findTabBySessionId(options.afterSessionId) : undefined;
	if (options.afterSessionId && !afterTab) {
		throw new Error(`Unknown after-session: ${options.afterSessionId}`);
	}
	const focus = Boolean(options.focus);
	const lifecycle = host.tabLifecycleHost();
	if (focus) lifecycle.saveComposerDraft();
	let createdTab: AgentTab | undefined;
	const runCreate = async () => {
		const tab = await manager.createTab({
			title: options.title,
			workdir: options.workdir,
			focus,
			afterTabId: afterTab?.id,
		});
		if (options.title && tab.runtime && tab.runtime.session.sessionManager.getSessionName() !== tab.title) {
			tab.runtime.session.setSessionName(tab.title);
		}
		createdTab = tab;
	};
	await (host.tabs.sharedLayout?.transaction(runCreate) ?? runCreate());
	if (!createdTab) throw new Error("Failed to create tab");
	host.queueTabBind(createdTab);
	await host.ensureSessionBound(createdTab);
	if (focus) {
		await lifecycle.enqueueTabSwitch(() => lifecycle.switchActiveTab(createdTab!));
	}
	host.requestRender();
	return {
		tab: createdTab.title,
		session: tabSessionId(createdTab),
		workdir: tabWorkdir(createdTab),
	};
}

export async function closeCtlTab(host: CtlTabActionsHost, targetTab: AgentTab): Promise<CtlTabMutationResult> {
	const manager = host.tabManager;
	if (!manager) throw new Error("Multi-tab is unavailable in this session.");
	if (manager.size <= 1) throw new Error("Cannot close the last tab.");
	const lifecycle = host.tabLifecycleHost();
	const closedMeta = {
		tab: targetTab.title,
		session: tabSessionId(targetTab),
		workdir: tabWorkdir(targetTab),
	};
	const isActive = manager.getActive().id === targetTab.id;
	if (isActive) {
		lifecycle.unsubscribeFromAgent();
	}
	try {
		await (host.tabs.sharedLayout?.transaction(async () => {
			await manager.closeTab(targetTab.id);
		}) ?? manager.closeTab(targetTab.id));
	} catch (error) {
		if (isActive) lifecycle.subscribeToAgent();
		throw error;
	}
	if (isActive) {
		await lifecycle.enqueueTabSwitch(() => lifecycle.switchActiveTab(manager.getActive()));
	}
	lifecycle.disposeTabUi(targetTab.id);
	host.requestRender();
	return { ...closedMeta, closed: true };
}

export async function cloneCtlTab(
	host: CtlTabActionsHost,
	sourceTab: AgentTab,
	options: {
		title?: string;
		workdir?: string;
		focus?: boolean;
		afterSessionId?: string;
	},
): Promise<CtlTabMutationResult> {
	const manager = host.tabManager;
	if (!manager) throw new Error("Multi-tab is unavailable in this session.");
	assertExistingWorkdir(options.workdir);
	await host.ensureSessionBound(sourceTab);
	const afterTab = options.afterSessionId ? host.findTabBySessionId(options.afterSessionId) : undefined;
	if (options.afterSessionId && !afterTab) {
		throw new Error(`Unknown after-session: ${options.afterSessionId}`);
	}
	const focus = Boolean(options.focus);
	if (focus) host.tabLifecycleHost().saveComposerDraft();
	let clonedTab: AgentTab | undefined;
	const runClone = async () => {
		const result = await manager.cloneTab(sourceTab.id, {
			title: options.title,
			workdir: options.workdir,
			focus,
			afterTabId: afterTab?.id ?? sourceTab.id,
		});
		if (result.cancelled || !result.tab) {
			throw new Error("Tab clone was cancelled");
		}
		clonedTab = result.tab;
	};
	await (host.tabs.sharedLayout?.transaction(runClone) ?? runClone());
	if (!clonedTab) throw new Error("Failed to clone tab");
	host.queueTabBind(clonedTab);
	await host.ensureSessionBound(clonedTab);
	if (focus) {
		const lifecycle = host.tabLifecycleHost();
		await lifecycle.enqueueTabSwitch(() => lifecycle.switchActiveTab(clonedTab!));
	}
	host.requestRender();
	return {
		tab: clonedTab.title,
		session: tabSessionId(clonedTab),
		workdir: tabWorkdir(clonedTab),
	};
}
