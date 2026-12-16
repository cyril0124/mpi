/**
 * Per-session lifecycle hook for `!` / `!!` shell commands, so multi-tab state
 * tracks running bash commands without changing the public `AgentSessionEvent`
 * wire protocol.
 */

export interface SessionBashActivityListener {
	onStart(): void;
	onEnd(): void;
}

const listeners = new WeakMap<object, SessionBashActivityListener>();

/** Register a tab's bash-activity listener for `session`. Returns a disposer. */
export function registerSessionBashActivityListener(
	session: object,
	listener: SessionBashActivityListener,
): () => void {
	listeners.set(session, listener);
	return () => {
		if (listeners.get(session) === listener) listeners.delete(session);
	};
}

/** Notify the owning tab (if any) that a `!` / `!!` command started on `session`. */
export function notifySessionBashStart(session: object): void {
	listeners.get(session)?.onStart();
}

/** Notify the owning tab (if any) that a `!` / `!!` command ended on `session`. */
export function notifySessionBashEnd(session: object): void {
	listeners.get(session)?.onEnd();
}
