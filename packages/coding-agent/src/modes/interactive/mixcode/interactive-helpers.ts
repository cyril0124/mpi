import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Component } from "@earendil-works/pi-tui";
import type { CreateAgentSessionRuntimeFactory } from "../../../core/agent-session-runtime.ts";
import { runWithConsoleTab } from "../../../core/mixcode/console-scope.ts";
import type { StartupRestoreContext } from "../../../core/mixcode/multi-tab/startup-restore-plan.ts";
import type { AgentTab } from "../../../core/mixcode/multi-tab/tab-manager.ts";
import { keyDisplayText, keyText } from "../components/keybinding-hints.ts";
import { primaryKeyGlyphText } from "../components/mixcode/key-hints.ts";
import { UserMessageComponent } from "../components/user-message.ts";

/** MixCode-specific startup options merged into `InteractiveModeOptions`. */
export interface MixcodeInteractiveModeOptions {
	/** Batch script to execute after the TUI is initialized. */
	initialBatch?: { script: string; args: string[] };
	/**
	 * Factory used to create additional agent runtimes for multi-tab sessions.
	 * When omitted the instance stays single-session (one tab, no tab bar).
	 */
	createRuntime?: CreateAgentSessionRuntimeFactory;
	/** Persisted tab context pre-loaded directly at CLI startup to skip building a throwaway tab #0. */
	startupRestore?: StartupRestoreContext;
}

/** Fixed width of the quit dialog: one sentence and two buttons. */
export const QUIT_CONFIRM_WIDTH = 72;

/**
 * Share of the terminal rows the tab bar may take before its chips collapse into
 * the overflow counts; the bar must not push the transcript off the screen.
 */
export const TAB_BAR_MAX_ROWS_SHARE = 0.1;

/** Tab id the inline widget state uses when the session runs without a tab manager. */
export const SINGLE_SESSION_TAB_ID = "session";

/** How long the s/f queue-edit choice stays armed after the dequeue key. */
export const QUEUE_EDIT_ARM_WINDOW_MS = 1000;

/** Flattened blocks for the windowed transcript, with the child lists they were built from. */
export interface TranscriptBlocksCache {
	documentChildren: readonly Component[];
	chatChildren: readonly Component[];
	documentLength: number;
	chatLength: number;
	blocks: Component[];
}

export function isConversationMessage(message: AgentMessage): boolean {
	return message.role === "user" || message.role === "assistant" || message.role === "toolResult";
}

/**
 * Run agent work inside the console scope of the tab that owns it, so the lines the
 * work emits carry that tab's title in `/console-history`. A single-session instance
 * without a tab manager, and a harness driving one method on a hand-built `this`,
 * pass no tab and the work runs unwrapped.
 */
export function runInTabConsole<T>(tab: AgentTab | undefined, fn: () => Promise<T>): Promise<T> {
	return tab ? runWithConsoleTab(tab.title, fn) : fn();
}

export function bashAlreadyRunningWarning(): string {
	return `A bash command is already running. Press ${keyText("app.interrupt")} to cancel it first.`;
}

/** Prompt for the armed interrupt confirm, naming the key the binding currently carries. */
export function interruptArmMessage(): string {
	return `${keyDisplayText("app.interrupt")} again: stop`;
}

/** Prompt for the armed queue-edit choice, naming the keys the bindings currently carry. */
export function queueEditArmMessage(): string {
	const steer = primaryKeyGlyphText("app.queueEdit.steer");
	const followUp = primaryKeyGlyphText("app.queueEdit.followUp");
	const cancel = primaryKeyGlyphText("app.queueEdit.cancel");
	return `${steer}: Steer · ${followUp}: Follow-up · ${cancel}: cancel`;
}

/**
 * True for the transcript blocks that render a user message. The alternate
 * screen's own prompt jump matches OSC 133 markers, which assistant replies
 * carry too; the block's type is the only place that tells a user message apart.
 */
export function isUserMessageBlock(block: Component): block is UserMessageComponent {
	return block instanceof UserMessageComponent;
}
