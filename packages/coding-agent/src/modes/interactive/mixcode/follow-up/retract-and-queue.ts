import type { Container, EditorComponent } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import { retractableUserMessage } from "../../../../core/mixcode/escape-retract.ts";
import {
	type FollowUpHost,
	flushSteerQueue,
	popQueuedMessage,
	resumeFollowUps,
	submitFollowUps,
} from "../../../../core/mixcode/follow-up/runtime-follow-up.ts";
import {
	FOLLOW_UP_BATCH_FLAG,
	type FollowUpQueueState,
	parseFollowUpArgs,
	pauseFollowUps,
	type QueueKind,
} from "../../../../core/mixcode/follow-up/runtime-follow-up-queue.ts";
import type { AgentTab } from "../../../../core/mixcode/multi-tab/tab-manager.ts";
import { runInTabConsole } from "../interactive-helpers.ts";

export interface CompactionQueuedEntry {
	readonly text: string;
	readonly mode: "steer" | "followUp";
}

export interface QueueFollowUpHost {
	readonly editor: EditorComponent;
	readonly homeActive: boolean;
	readonly hasBlockedImages: (text: string) => boolean;
	readonly session: AgentSession;
	readonly activeTab: AgentTab | undefined;
	readonly followUpState: FollowUpQueueState;
	readonly followUpHost: FollowUpHost;
	readonly isExtensionCommand: (text: string) => boolean;
	readonly showWarning: (message: string) => void;
}

export interface RetractTurnHost {
	readonly getCurrentSession: () => AgentSession;
	readonly compactionClaimedFor: (session: AgentSession) => boolean;
	readonly hasQueuedMessages: () => boolean;
	readonly editor: EditorComponent;
	readonly runStartLeafId: string | null | undefined;
	readonly runVisibleOutput: boolean;
	readonly setEditorText: (text: string) => void;
	readonly chatContainer: Container;
	readonly renderInitialMessages: () => void;
	readonly updatePendingMessagesDisplay: () => void;
	readonly requestRender: () => void;
}

export async function runQueueFollowUpFromEditor(host: QueueFollowUpHost): Promise<void> {
	const text = (host.editor.getExpandedText?.() ?? host.editor.getText()).trim();
	if (!text) return;

	// A follow-up round belongs to the tab that queued it; Home's composer addresses the roster's
	// selection instead, so the round would be queued on the tab behind Home. Keep the text here.
	if (host.homeActive) return;

	if (
		host.hasBlockedImages(text) &&
		(host.session.isStreaming || host.session.isCompacting || host.followUpState.followUpsPaused)
	) {
		host.showWarning("Use Enter to send an image instead of queuing a text-only follow-up.");
		return;
	}

	// Queue input during compaction (extension commands execute immediately)
	if (host.session.isCompacting) {
		if (host.isExtensionCommand(text)) {
			host.editor.addToHistory?.(text);
			host.editor.setText("");
			await runInTabConsole(host.activeTab, () => host.session.prompt(text));
		} else {
			// Follow-up rounds wait out the compaction like any other run; the
			// drain dispatches them once compaction_end settles.
			host.editor.addToHistory?.(text);
			host.editor.setText("");
			await submitFollowUps(host.followUpState, host.followUpHost, [text], "batch");
		}
		return;
	}

	// Alt+Enter queues a follow-up round (waits until agent finishes).
	if (
		host.session.isStreaming ||
		(host.followUpState.followUpsPaused && host.followUpState.followUpQueue.length > 0)
	) {
		host.editor.addToHistory?.(text);
		host.editor.setText("");
		await submitFollowUps(host.followUpState, host.followUpHost, [text], "batch");
	} else if (host.editor.onSubmit) {
		host.editor.setText("");
		host.editor.onSubmit(text);
	}
}

export function runTryFlushSteerQueue(host: {
	readonly session: AgentSession;
	readonly compactionClaimed: boolean;
	readonly followUpState: FollowUpQueueState;
	readonly followUpHost: FollowUpHost;
	readonly requestRender: () => void;
	readonly showError: (message: string) => void;
}): boolean {
	// Compaction owns the queue until compaction_end; Esc falls through.
	if (host.session.isCompacting || host.compactionClaimed) return false;
	if (host.followUpState.pendingSteer.length === 0) return false;
	if (host.session.isStreaming) {
		pauseFollowUps(host.followUpState);
		void host.session.abort();
	}
	void flushSteerQueue(host.followUpState, host.followUpHost)
		.then(() => host.requestRender())
		.catch((error: unknown) => {
			host.showError(`Failed to send queued messages: ${error instanceof Error ? error.message : String(error)}`);
		});
	return true;
}

export async function runFollowUpCommand(
	host: {
		readonly followUpState: FollowUpQueueState;
		readonly followUpHost: FollowUpHost;
		readonly showError: (message: string) => void;
	},
	rawArgs: string,
): Promise<void> {
	const { batch, message } = parseFollowUpArgs(rawArgs);
	if (batch && !message) {
		host.showError(`Usage: /follow-up [${FOLLOW_UP_BATCH_FLAG}] <message>`);
		return;
	}
	if (!message) {
		try {
			await resumeFollowUps(host.followUpState, host.followUpHost);
		} catch (error) {
			host.showError(error instanceof Error ? error.message : String(error));
		}
		return;
	}
	// Command texts queue as host rounds (executed on arrival, no model turn).
	try {
		await submitFollowUps(host.followUpState, host.followUpHost, [message], batch ? "batch" : "next");
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}

export async function runRetractCurrentTurn(host: RetractTurnHost, owningSession: AgentSession): Promise<boolean> {
	const sessionManager = owningSession.sessionManager;
	// Compaction owns the run until it ends, and navigateTree refuses to run under it.
	if (owningSession.isCompacting || host.compactionClaimedFor(owningSession)) return false;
	// A queued follow-up round is recovered by the abort path instead: retracting
	// under it would leave that queue to fire into the retracted conversation.
	if (host.hasQueuedMessages()) return false;
	// A composer the user is writing in is left alone: the confirmed Esc aborts
	// instead of rewinding a turn out from under the draft.
	if (host.editor.getText().trim()) return false;
	const target = retractableUserMessage(sessionManager.getBranch(), host.runStartLeafId, host.runVisibleOutput);
	if (!target) return false;
	// Optimistic prefill: abort() waits for stream idle, which can lag behind the
	// provider teardown, so the composer takes its text before that wait.
	host.setEditorText(target.text);
	host.requestRender();
	const leafBeforeRewind = sessionManager.getLeafId();
	let cancelled = false;
	let rewindText: string | undefined;
	try {
		if (owningSession.isStreaming) await owningSession.abort();
		// The tab that armed the interrupt can leave the screen while the abort settles.
		if (host.getCurrentSession() !== owningSession) return true;
		if (
			host.hasQueuedMessages() ||
			owningSession.isStreaming ||
			owningSession.isCompacting ||
			host.compactionClaimedFor(owningSession)
		) {
			host.setEditorText("");
			return false;
		}
		const result = await owningSession.navigateTree(target.id);
		cancelled = result.cancelled;
		rewindText = result.editorText;
	} catch (error) {
		if (sessionManager.getLeafId() === leafBeforeRewind) host.setEditorText("");
		throw error;
	}
	if (host.getCurrentSession() !== owningSession) return true;
	if (cancelled) {
		host.setEditorText("");
		host.requestRender();
		return true;
	}

	host.chatContainer.clear();
	host.renderInitialMessages();
	if (rewindText && !host.editor.getText().trim()) host.setEditorText(rewindText);
	host.updatePendingMessagesDisplay();
	host.requestRender();
	return true;
}

export function runPopQueuedIntoEditor(
	host: {
		readonly followUpState: FollowUpQueueState;
		readonly followUpHost: FollowUpHost;
		readonly showWarning: (message: string) => void;
		readonly discardCompactionQueuedMessage: (kind: QueueKind, text: string) => void;
		readonly editorText: () => string;
		readonly stashEditorInput: () => void;
		readonly setEditorTextRaw: (text: string) => void;
		readonly updatePendingMessagesDisplay: () => void;
		readonly requestRender: () => void;
	},
	kind: QueueKind,
): void {
	const text = popQueuedMessage(host.followUpState, host.followUpHost, kind);
	if (text === undefined) {
		host.showWarning(`${kind === "steering" ? "Steer" : "Follow-up"} queue is empty`);
		return;
	}
	host.discardCompactionQueuedMessage(kind, text);
	const draft = host.editorText();
	if (draft.trim()) host.stashEditorInput();
	host.setEditorTextRaw(text);
	host.updatePendingMessagesDisplay();
	host.requestRender();
}

export function removeCompactionQueuedMessage(queue: CompactionQueuedEntry[], kind: QueueKind, text: string): void {
	const mode = kind === "steering" ? "steer" : "followUp";
	for (let index = queue.length - 1; index >= 0; index -= 1) {
		const entry = queue[index];
		if (entry && entry.mode === mode && entry.text === text) {
			queue.splice(index, 1);
			return;
		}
	}
}
