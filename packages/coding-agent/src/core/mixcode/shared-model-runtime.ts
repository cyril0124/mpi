import { expandTildePath } from "../../config.ts";
import type {
	AgentSessionServices,
	CreateAgentSessionRuntimeFactory,
	CreateAgentSessionRuntimeResult,
} from "../agent-session-runtime.ts";
import { ModelRuntime } from "../model-runtime.ts";
import { configureProviderErrorDiagnostics } from "./provider-error-diagnostics.ts";

export type SharedModelRuntimeFactory = (
	options: Parameters<CreateAgentSessionRuntimeFactory>[0] & { modelRuntime: ModelRuntime },
) => Promise<CreateAgentSessionRuntimeResult>;

// Each tab and replacement gets fresh services, even when they share the same model runtime.
const releases = new WeakMap<AgentSessionServices, () => Promise<void>>();

async function createModelRuntime(agentDir: string): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: expandTildePath(`${agentDir}/auth.json`),
		modelsPath: expandTildePath(`${agentDir}/models.json`),
		signal: AbortSignal.timeout(15_000),
	});
	configureProviderErrorDiagnostics(runtime);
	return runtime;
}

/** Restored tabs in the same project share the cost of loading the catalog and credentials. */
export function withSharedModelRuntime(createRuntime: SharedModelRuntimeFactory): CreateAgentSessionRuntimeFactory {
	const cache = new Map<string, { runtime: Promise<ModelRuntime>; owners: number }>();
	return async (options) => {
		const key = `${options.cwd}\0${options.agentDir}`;
		let entry = cache.get(key);
		if (!entry) {
			const runtime = createModelRuntime(options.agentDir);
			runtime.catch(() => cache.delete(key));
			entry = { runtime, owners: 0 };
			cache.set(key, entry);
		}

		// Count pending tabs before yielding: another tab may fail or close during setup.
		entry.owners++;
		const modelRuntime = await entry.runtime;
		const release = () => {
			entry.owners--;
			if (entry.owners > 0) return modelRuntime.settleCredentialWrites();
			cache.delete(key);
			return modelRuntime.dispose();
		};
		try {
			const result = await createRuntime({ ...options, modelRuntime });
			releases.set(result.services, release);
			return result;
		} catch (error) {
			await release();
			throw error;
		}
	};
}

/** Returns pending writes for a shared runtime, or undefined for an ordinary SDK factory. */
export function releaseSharedModelRuntime(services: AgentSessionServices): Promise<void> | undefined {
	const release = releases.get(services);
	releases.delete(services);
	return release?.();
}
