import * as fs from "node:fs";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../../../core/agent-session-runtime.ts";
import type { ProjectTrustContext } from "../../../../core/extensions/index.ts";
import { persistSessionCwd, writeSessionFile } from "../../../../core/mixcode/session-workdir.ts";
import type { ToastType } from "../../../../core/mixcode/toast/toast.ts";
import type { SessionManager } from "../../../../core/session-manager.ts";
import { resolvePath } from "../../../../utils/paths.ts";
import { formatCwdForFooter } from "../../components/footer.ts";
import { homeDir } from "../../components/mixcode/home-dir.ts";
import {
	WORKDIR_PICKER_HEIGHT_PERCENT,
	WORKDIR_PICKER_WIDTH_PERCENT,
	WorkdirPickerComponent,
} from "../../components/mixcode/workdir-picker/workdir-picker.ts";

export interface WorkdirControllerHost {
	readonly ui: TUI;
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly runtimeHost: AgentSessionRuntime;
	readonly programResume: { report(): void } | undefined;
	readonly pendingResumeWorkdirs: WeakMap<AgentSessionRuntime, { file: string; cwd: string }>;
	createProjectTrustContext(cwd: string): ProjectTrustContext;
	notifyToast(type: ToastType, message: string): void;
	showError(message: string): void;
	showStatus(message: string): void;
	openTspWorkdirPicker?(startDir: string, onChoose: (dir: string) => void): boolean;
}

/** Owns `/workdir` command dispatch, the workdir picker overlay, and session reopen on directory changes. */
export class WorkdirController {
	private readonly host: WorkdirControllerHost;
	/** Target directory while a tab's runtime is being reopened, so the dock updates immediately. */
	private readonly switchingWorkdirs = new WeakMap<AgentSessionRuntime, string>();

	constructor(host: WorkdirControllerHost) {
		this.host = host;
	}

	/** Target workdir currently being applied to `runtime`, or undefined when idle. */
	switchingWorkdir(runtime: AgentSessionRuntime): string | undefined {
		return this.switchingWorkdirs.get(runtime);
	}

	/**
	 * `/workdir [path]`: with a path, move the active tab there; without one, open the
	 * picker and let it choose. The picker opens on the tab's current workdir.
	 */
	async handleCommand(target: string): Promise<void> {
		if (!target) {
			this.openPicker();
			return;
		}
		await this.applyWorkdir(target);
	}

	/**
	 * Open the workdir picker over the dock. The workdir badge in the meta row
	 * (and Home's pre-launch workdir pill) open this same overlay.
	 */
	openPicker(options?: { startDir?: string; onChoose?: (dir: string) => void }): void {
		// A capturing overlay owns the screen, so a click must not stack a second picker under it.
		if (this.host.ui.hasCapturingOverlay()) return;
		// Refuse before browsing when targeting the active tab while it cannot switch.
		const targetsActiveTab = options?.onChoose === undefined;
		if (targetsActiveTab && !this.canSwitchActiveTab()) return;
		const startDir = options?.startDir ?? this.host.sessionManager.getCwd();
		const handleChoose = (dir: string) => {
			if (options?.onChoose) {
				options.onChoose(dir);
				return;
			}
			void this.applyWorkdir(dir);
		};
		if (this.host.openTspWorkdirPicker?.(startDir, handleChoose)) return;
		let handle: OverlayHandle | undefined;
		const picker = new WorkdirPickerComponent({
			startDir,
			terminalRows: () => this.host.ui.terminal.rows,
			onChoose: (dir) => {
				handle?.hide();
				handleChoose(dir);
			},
			onCancel: () => handle?.hide(),
		});
		handle = this.host.ui.showOverlay(picker, {
			anchor: "center",
			width: `${WORKDIR_PICKER_WIDTH_PERCENT}%`,
			maxHeight: `${WORKDIR_PICKER_HEIGHT_PERCENT}%`,
			margin: 1,
		});
	}

	private canSwitchActiveTab(): boolean {
		// A move tears the session down and rebuilds it, so the same two preconditions
		// `/reload` refuses on apply here: nothing may be mid-turn.
		if (this.host.session.isStreaming) {
			this.host.showError("Cannot change workdir while the agent is streaming");
			return false;
		}
		if (this.host.session.isCompacting) {
			this.host.showError("Cannot change workdir while compaction is running");
			return false;
		}
		return true;
	}

	/**
	 * Move the active tab onto `target`. The picker resolves its own paths, so `target` is a path
	 * as typed: relative to the tab's workdir, or absolute.
	 */
	private async applyWorkdir(target: string): Promise<void> {
		if (!this.canSwitchActiveTab()) return;

		const current = this.host.sessionManager.getCwd();
		const resolved = resolvePath(target, current);
		if (resolved === resolvePath(current)) {
			this.host.notifyToast("info", "workdir unchanged");
			return;
		}
		let isDir = false;
		try {
			isDir = fs.statSync(resolved).isDirectory();
		} catch {
			isDir = false;
		}
		if (!isDir) {
			this.host.showError(`workdir not found or not a directory: ${resolved}`);
			return;
		}

		await this.reopenActiveSession(resolved);
	}

	/**
	 * Reopen the active tab's session at `resolved`: its cwd-bound services are rebuilt there and
	 * the session header records the new directory, so a later resume starts in the same place. The
	 * transcript is kept. A failure or a refused switch is reported and leaves the tab where it was.
	 */
	private async reopenActiveSession(resolved: string): Promise<void> {
		const runtime = this.host.runtimeHost;
		const sessionFile = this.host.sessionManager.getSessionFile();
		// Show the target workdir in the dock immediately while extension teardown and runtime rebuild run.
		this.switchingWorkdirs.set(runtime, resolved);
		this.host.ui.requestRender();
		try {
			// The new directory may hold its own project resources, so it gets the same trust
			// decision a resume into another cwd does.
			const trustContext = {
				projectTrustContextFactory: (cwd: string) => this.host.createProjectTrustContext(cwd),
			};
			if (sessionFile) {
				const move = { file: sessionFile, cwd: resolved };
				if (this.host.programResume) this.host.pendingResumeWorkdirs.set(runtime, move);
				const result = await runtime.switchSession(sessionFile, {
					cwdOverride: resolved,
					...trustContext,
				});
				// An extension can refuse the switch through `session_before_switch`. The tab then keeps its
				// session in the old directory, so the header has to keep that directory too.
				if (result.cancelled) {
					this.host.showStatus("Workdir change cancelled");
				} else {
					await persistSessionCwd(sessionFile, resolved);
					this.host.notifyToast("info", `Workdir: ${formatCwdForFooter(resolved, homeDir())}`);
				}
				// A failed header rewrite keeps this destination unavailable. Another tab's committed
				// command still wins if focus moved while the write or an extension was running.
				if (this.host.programResume && this.host.pendingResumeWorkdirs.get(runtime) === move) {
					this.host.pendingResumeWorkdirs.delete(runtime);
					this.host.programResume.report();
				}
				return;
			}
			// A session started without a file (`--no-session`) has nothing to reopen: write what
			// it holds into the new directory and continue there. The file exists only so the
			// switch can open it, so a refused switch has to remove it again: the tab keeps
			// running without a file, and an ephemeral conversation must not reach the disk.
			const movedFile = await writeSessionFile({
				cwd: resolved,
				agentDir: runtime.services.agentDir,
				header: this.host.sessionManager.getHeader(),
				entries: this.host.sessionManager.getBranch(),
			});
			const result = await runtime.switchSession(movedFile, { cwdOverride: resolved, ...trustContext });
			// `switchSession` returns before adopting the file when it cancels, so this call is the only
			// writer of that path and the copy can go: the tab stays ephemeral, and the refusal reports
			// the same notice the persisted branch reports.
			if (result.cancelled) {
				fs.rmSync(movedFile, { force: true });
				this.host.showStatus("Workdir change cancelled");
			} else {
				this.host.notifyToast("info", `Workdir: ${formatCwdForFooter(resolved, homeDir())}`);
			}
		} catch (error) {
			this.host.showError(`Failed to change workdir: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			if (this.switchingWorkdirs.get(runtime) === resolved) {
				this.switchingWorkdirs.delete(runtime);
				this.host.ui.requestRender();
			}
		}
	}
}
