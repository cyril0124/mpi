import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	type AgentSessionRuntime,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../src/core/agent-session-runtime.ts";
import { withSharedModelRuntime } from "../../src/core/mixcode/shared-model-runtime.ts";
import type { ModelRuntime } from "../../src/core/model-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";

it("keeps sibling tabs usable across workdir switches and retires the last owner's model runtime", async () => {
	const root = mkdtempSync(join(tmpdir(), "mpi-shared-model-runtime-"));
	const agentDir = join(root, "agent");
	const sessionDir = join(root, "sessions");
	const a = join(root, "project-a");
	const b = join(root, "project-b");
	const tabs = new Set<AgentSessionRuntime>();
	onTestFinished(async () => {
		for (const tab of tabs) await tab.dispose();
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});
	vi.stubEnv("PI_OFFLINE", "1");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	for (const dir of [agentDir, a, b]) mkdirSync(dir);

	const faux = fauxProvider();
	const failedTab = SessionManager.inMemory(a);
	let failedRuntime: ModelRuntime | undefined;
	const createRuntime = withSharedModelRuntime(async ({ cwd, modelRuntime, sessionManager, sessionStartEvent }) => {
		if (sessionManager === failedTab) {
			failedRuntime = modelRuntime;
			throw new Error("Tab setup failed");
		}
		if (!modelRuntime.getProvider(faux.provider.id)) modelRuntime.registerNativeProvider(faux.provider);
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			modelRuntime,
			skipModelRuntimeRefresh: true,
			resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true },
		});
		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			sessionStartEvent,
			model: faux.getModel(),
			noTools: "all",
		});
		return { ...created, services, diagnostics: services.diagnostics };
	});
	const open = async (sessionManager = SessionManager.create(a, sessionDir)) => {
		const tab = await createAgentSessionRuntime(createRuntime, { cwd: a, agentDir, sessionManager });
		tabs.add(tab);
		return tab;
	};

	// The first waiter fails before the other tabs finish initializing on the same catalog.
	const [, moving, sibling] = await Promise.all([
		expect(open(failedTab)).rejects.toThrow("Tab setup failed"),
		open(),
		open(),
	]);
	const runtimeA = sibling.session.modelRuntime;
	expect(failedRuntime).toBe(runtimeA);
	expect(moving.session.modelRuntime).toBe(runtimeA);
	await moving.newSession();
	expect(moving.session.modelRuntime).toBe(runtimeA);

	faux.setResponses([fauxAssistantMessage("saved in A"), fauxAssistantMessage("still in A")]);
	await moving.session.prompt("save this session");
	const sessionFile = moving.session.sessionFile!;
	await moving.switchSession(sessionFile, { cwdOverride: b });
	const runtimeB = moving.session.modelRuntime;
	expect(runtimeB).not.toBe(runtimeA);
	await sibling.session.prompt("which project?");
	expect(sibling.session.messages.at(-1)).toMatchObject({ role: "assistant", content: [{ text: "still in A" }] });

	await moving.switchSession(sessionFile, { cwdOverride: a });
	expect(moving.session.modelRuntime).toBe(runtimeA);
	expect((await runtimeB.refresh({ allowNetwork: false })).aborted).toBe(true);
	await moving.dispose();
	tabs.delete(moving);
	expect((await runtimeA.refresh({ allowNetwork: false })).aborted).toBe(false);
	await sibling.dispose();
	tabs.delete(sibling);
	expect((await runtimeA.refresh({ allowNetwork: false })).aborted).toBe(true);

	const fresh = await open();
	expect(fresh.session.modelRuntime).not.toBe(runtimeA);
	expect((await fresh.session.modelRuntime.refresh({ allowNetwork: false })).aborted).toBe(false);
});
