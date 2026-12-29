import { describe, expect, it, vi } from "vitest";
import { createHomeSelection } from "../../src/core/mixcode/home/home-state.ts";
import { type ForkCommandHost, ForkCommands } from "../../src/modes/interactive/mixcode/commands/fork-commands.ts";

/** Build the live composer, routing and action collaborators that fork commands dispatch into. */
function commandHost(manager?: ForkCommandHost["routing"]["manager"]) {
	let text = "draft [paste]";
	let mountedId: string | undefined = "A";
	let activeId: string | undefined = "A";
	// Draft parked on the tab Home's roster has selected while Home covers it.
	const parkedDraft = "parked draft";
	const homeSelection = createHomeSelection();
	const trace: string[] = [];
	const errors: string[] = [];
	const editor = {
		getText: () => text,
		getExpandedText: () => text.replace("[paste]", "expanded paste"),
		setText: (value: string) => {
			trace.push(`write:${value}`);
			text = value;
		},
	};
	const host: ForkCommandHost = {
		composer: {
			get editor() {
				return editor;
			},
			setText: (value) => editor.setText(value),
			submit: async (value) => {
				await commands.dispatch(value);
			},
		},
		routing: {
			manager,
			get activeId() {
				return activeId;
			},
			get mountedId() {
				return mountedId;
			},
			get homeSelection() {
				return homeSelection;
			},
			get session() {
				return { setSessionName: vi.fn(), sessionManager: { getSessionName: () => undefined } };
			},
			activateTab: async () => {},
			attachHomeSelection: async () => {
				// The product attaches the selected tab, which loads that tab's own parked draft into
				// the shared composer before the command takes the composer over.
				trace.push("attach-home");
				homeSelection.active = false;
				editor.setText(parkedDraft);
			},
			newTab: vi.fn(async (title, focus) => {
				trace.push(`new:${title}:${focus}`);
			}),
			closeSession: vi.fn(async () => {}),
			closeAllSessions: vi.fn(async () => {}),
			deleteSession: vi.fn(async () => {}),
			deleteAllSessions: vi.fn(async () => {}),
		},
		actions: {
			batch: vi.fn(async (args) => {
				trace.push(`batch:${args}`);
			}),
			followUp: vi.fn(async (args) => {
				trace.push(`follow:${args}`);
			}),
			scopedModels: vi.fn(),
			thinking: vi.fn(),
			contextLimit: vi.fn(),
			consoleHistory: vi.fn(async () => {}),
			palette: vi.fn(),
			jump: vi.fn(),
			externalEditor: vi.fn(async (draft) => {
				trace.push(`edit:${draft}`);
				editor.setText("");
				return true;
			}),
			clone: vi.fn(async () => {}),
			workdir: vi.fn(async () => {}),
			vim: vi.fn(),
			toggleZen: vi.fn(),
			toggleCompact: vi.fn(),
			toggleInlineWidgets: vi.fn(),
			widgets: vi.fn(),
			reset: vi.fn(async () => {}),
			resumeTrash: vi.fn(),
			loadExtension: vi.fn(async (args) => {
				trace.push(`load-ext:${args}`);
			}),
			saveTabs: vi.fn(async (args) => {
				trace.push(`save-tabs:${args}`);
			}),
			loadTabs: vi.fn(async (args) => {
				trace.push(`load-tabs:${args}`);
			}),
			error: (message) => errors.push(message),
			warning: vi.fn(),
			status: vi.fn(),
		},
	};
	const commands = new ForkCommands(host);
	return {
		host,
		commands,
		editor,
		trace,
		errors,
		focus: (id: string) => {
			mountedId = id;
			activeId = id;
		},
	};
}

describe("tab movement", () => {
	it("dispatches one signed offset per move", () => {
		const moveActiveTab = vi.fn(() => false);
		const manager = { list: () => [], moveActiveTab };
		const { commands } = commandHost(manager as unknown as ForkCommandHost["routing"]["manager"]);
		commands.dispatch("/move-tab-left 3");
		commands.dispatch("/move-tab-right 2");
		commands.dispatch("/move-tab-left");
		expect(moveActiveTab.mock.calls).toEqual([[-3], [2], [-1]]);
	});

	it.each(["left 0", "right -2", "left 1.5", "right 2 3", "left 2x", "head 2", "tail 3"])(
		"rejects /move-tab-%s without clearing the composer",
		(args) => {
			const { commands, editor, errors } = commandHost();
			const text = `/move-tab-${args}`;
			editor.setText(text);
			expect(commands.dispatch(text)).toBe(true);
			expect(errors).toHaveLength(1);
			expect(editor.getText()).toBe(text);
		},
	);
});

describe("/keep-alive", () => {
	function setup() {
		const active = { id: "A", title: "Editor", keepAlive: false };
		const tabs = [active, { id: "B", title: "Other" }, { id: "C", title: "Watcher", keepAlive: true }];
		const setKeepAlive = vi.fn((_id: string, enabled: boolean) => {
			active.keepAlive = enabled;
		});
		const manager = { list: () => tabs, getActive: () => active, setKeepAlive };
		return { ...commandHost(manager as unknown as ForkCommandHost["routing"]["manager"]), setKeepAlive, tabs };
	}

	it("toggles the mounted tab and treats on and off as explicit states", () => {
		const { commands, host, editor, setKeepAlive } = setup();
		expect(commands.dispatch("/keep-alive")).toBe(true);
		expect(editor.getText()).toBe("");
		expect(host.actions.status).toHaveBeenCalledWith(expect.stringMatching(/background.*startup/i));
		commands.dispatch("/keep-alive  ON ");
		commands.dispatch("/keep-alive");
		commands.dispatch("/keep-alive off");
		expect(setKeepAlive.mock.calls).toEqual([
			["A", true],
			["A", true],
			["A", false],
			["A", false],
		]);
		expect(host.actions.status).toHaveBeenLastCalledWith(expect.stringContaining("stays loaded"));
	});

	it("lists only flagged tabs with their original /tab indices, including unloaded tabs", () => {
		const { commands, host, setKeepAlive, tabs } = setup();
		expect(commands.dispatch("/keep-alive list")).toBe(true);
		expect(host.actions.status).toHaveBeenCalledWith("Keep alive (background loading at startup):\n3. Watcher");
		tabs.pop();
		commands.dispatch("/keep-alive list");
		expect(host.actions.status).toHaveBeenLastCalledWith("No tabs have Keep alive enabled.");
		expect(setKeepAlive).not.toHaveBeenCalled();
	});

	it("rejects invalid arguments, Home and a stale mounted tab without changing the active tab", () => {
		const { commands, host, errors, setKeepAlive, focus } = setup();
		expect(commands.dispatch("/keep-alive-other")).toBe(false);
		commands.dispatch("/keep-alive on extra");
		expect(errors).toEqual(["Usage: /keep-alive [on|off|list]"]);
		host.routing.homeSelection.active = true;
		commands.dispatch("/keep-alive");
		host.routing.homeSelection.active = false;
		focus("B");
		commands.dispatch("/keep-alive on");
		expect(host.actions.warning).toHaveBeenCalledTimes(2);
		expect(setKeepAlive).not.toHaveBeenCalled();
	});

	it("reports missing multi-tab support and manager errors instead of claiming success", () => {
		const unavailable = commandHost();
		expect(unavailable.commands.dispatch("/keep-alive")).toBe(true);
		expect(unavailable.host.actions.warning).toHaveBeenCalledWith("Multi-tab is unavailable in this session.");
		const { commands, host, errors, setKeepAlive } = setup();
		setKeepAlive.mockImplementation(() => {
			throw new Error("No persistent session");
		});
		commands.dispatch("/keep-alive on");
		expect(errors).toEqual(["No persistent session"]);
		expect(host.actions.status).not.toHaveBeenCalled();
	});
});

describe("fork command workflows", () => {
	it("splits arguments at the first space and reports usage errors", async () => {
		const { commands, host, editor, trace, errors } = commandHost();
		for (const input of [
			"/settings",
			"/model x",
			"/fork",
			"/resume",
			"/batch\tfile",
			"/thinking\thigh",
			"/scoped-models extra",
			"/clone extra",
		]) {
			expect(await commands.dispatch(input)).toBe(false);
		}
		expect(trace).toEqual([]);
		await commands.dispatch("/follow-up   --batch message");
		await commands.dispatch("/batch   script -- args");
		expect(trace).toEqual(["write:", "follow:   --batch message", "write:", "batch:script -- args"]);
		editor.setText("retain invalid command");
		await commands.dispatch("/editor extra");
		expect(editor.getText()).toBe("retain invalid command");
		await commands.dispatch("/new-session --wrong title");
		expect(editor.getText()).toBe("");
		expect(host.routing.newTab).not.toHaveBeenCalled();
		await commands.dispatch("/new-session --no-focus title with spaces");
		expect(host.routing.newTab).toHaveBeenCalledWith("title with spaces", false);
		expect(errors).toEqual(["Usage: /editor", "Usage: /new-session [--focus|--no-focus] [title]"]);
	});

	it("hands expanded palette draft to /editor and keeps a successful empty write", async () => {
		const { commands, editor, trace } = commandHost();
		await commands.runPalette("editor");
		expect(trace).toEqual(["write:/editor", "edit:draft expanded paste", "write:"]);
		expect(editor.getText()).toBe("");
		editor.setText("second draft");
		await commands.runPalette("thinking");
		expect(editor.getText()).toBe("second draft");
	});

	it("restores palette drafts on failure but keeps text produced by the command", async () => {
		const { commands, host, editor, errors } = commandHost();
		host.actions.batch = async () => {
			throw new Error("batch failed");
		};
		await commands.runPalette("batch");
		expect(errors).toEqual(["batch failed"]);
		expect(editor.getText()).toBe("draft [paste]");
		host.actions.batch = async () => {
			editor.setText("new draft from command");
		};
		await commands.runPalette("batch");
		expect(editor.getText()).toBe("new draft from command");
	});

	it("hands Home's palette command the draft of the tab it attaches", async () => {
		const { commands, host, editor, trace } = commandHost();
		host.routing.homeSelection.active = true;
		host.actions.batch = async () => {
			editor.setText("");
		};
		await commands.runPalette("batch");
		expect(trace[0]).toBe("attach-home");
		expect(editor.getText()).toBe("parked draft");
	});

	it("suspends Home draft handover until completion, including rejection and focus change", async () => {
		const { commands, host, editor, focus } = commandHost();
		let finish: () => void = () => {};
		host.actions.batch = async () => {
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
		};
		const run = commands.runHome("/batch script");
		expect(commands.homeCommandDepth).toBe(1);
		finish();
		await run;
		expect(commands.homeCommandDepth).toBe(0);
		expect(editor.getText()).toBe("draft [paste]");
		host.actions.batch = async () => {
			focus("B");
		};
		await commands.runHome("/batch script");
		expect(editor.getText()).toBe("");
		host.actions.batch = async () => {
			throw new Error("failed");
		};
		await expect(commands.runHome("/batch script")).rejects.toThrow("failed");
		expect(commands.homeCommandDepth).toBe(0);
	});

	it("restores queued draft after clearing commands and passes the live draft to queued /editor", async () => {
		const { commands, editor, trace } = commandHost();
		await commands.runQueued("/thinking high");
		expect(editor.getText()).toBe("draft [paste]");
		await commands.runQueued("/editor");
		expect(trace).toContain("edit:draft expanded paste");
		// A queued /editor that empties the draft still restores it.
		expect(editor.getText()).toBe("draft [paste]");
	});

	it("restores draft in runQueued when a command throws after clearing the composer", async () => {
		const { commands, editor, host } = commandHost();
		host.actions.batch = async () => {
			throw new Error("boom");
		};
		await expect(commands.runQueued("/batch fail")).rejects.toThrow("boom");
		expect(editor.getText()).toBe("draft [paste]");
	});

	it("dispatches /load-extension and preserves draft when invoked via runQueued", async () => {
		const { commands, editor, trace } = commandHost();
		await commands.runQueued('/load-extension "./my ext.ts" ./other.ts');
		expect(trace).toContain('load-ext:"./my ext.ts" ./other.ts');
		expect(editor.getText()).toBe("draft [paste]");
	});

	it("dispatches /save-tabs and /load-tabs with optional path arguments", async () => {
		const { commands, trace } = commandHost();
		await commands.dispatch("/save-tabs");
		await commands.dispatch("/save-tabs ./custom/layout.tabs.json");
		await commands.dispatch("/load-tabs");
		await commands.dispatch("/load-tabs dev.tabs.json");
		expect(trace).toContain("save-tabs:");
		expect(trace).toContain("save-tabs:./custom/layout.tabs.json");
		expect(trace).toContain("load-tabs:");
		expect(trace).toContain("load-tabs:dev.tabs.json");
	});

	it("dispatches /toggle-compact-mode and clears the command text", async () => {
		const { commands, host, editor } = commandHost();
		expect(await commands.dispatch("/toggle-compact-mode")).toBe(true);
		expect(host.actions.toggleCompact).toHaveBeenCalledTimes(1);
		expect(host.actions.toggleZen).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("");
	});
});
