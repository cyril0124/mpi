/**
 * Bun native extension loader backed by `Bun.plugin` `build.module()`.
 *
 * On Bun (source, dist, and compiled binaries), pre-importing extensions
 * natively in parallel while pinning host singletons via `build.module()`
 * avoids loading `jiti/static` and running jiti's transform pipeline at
 * startup, while keeping `@earendil-works/*`, `@mariozechner/*`, and
 * `typebox` pinned to the running host's own module instances.
 *
 * Because Bun's module registry caches transitive imports by URL, each
 * canonical entry path uses native import at most once per process; later
 * uncached loads or `/reload` passes fall back to jiti (`moduleCache: false`)
 * so edits to transitive helper modules are re-evaluated from disk.
 */
import { pathToFileURL } from "node:url";
import { isBunRuntime } from "../../config.ts";
import { canonicalizePath, resolvePath } from "../../utils/paths.ts";
import type { ExtensionFactory } from "../extensions/types.ts";
import { time } from "../timings.ts";

interface BunVirtualModuleBuilder {
	module?: (specifier: string, callback: () => { exports: Record<string, unknown>; loader: "object" }) => void;
}

interface BunRuntimePluginHost {
	plugin?: (plugin: { name: string; setup: (build: BunVirtualModuleBuilder) => void }) => void;
}

/** Result of attempting a Bun-native extension module import. */
export type BunNativeLoadResult =
	| { readonly kind: "loaded"; readonly factory: ExtensionFactory }
	| { readonly kind: "fallback" };

const nativeImportedPaths = new Set<string>();
const warmedFactories = new Map<string, ExtensionFactory>();
let virtualModulesPluginPromise: Promise<boolean> | undefined;

function getBunPluginHost(): BunRuntimePluginHost | undefined {
	if (!isBunRuntime) return undefined;
	const host = (globalThis as { Bun?: unknown }).Bun;
	// Runtime feature detection at the Bun host boundary.
	if (typeof host !== "object" || host === null || !("plugin" in host)) {
		return undefined;
	}
	const pluginHost = host as BunRuntimePluginHost;
	return typeof pluginHost.plugin === "function" ? pluginHost : undefined;
}

/** True when running on Bun with runtime `Bun.plugin` support. */
export function isBunNativeExtensionLoaderAvailable(): boolean {
	return getBunPluginHost() !== undefined;
}

async function ensureBunVirtualModulesPlugin(
	getVirtualModules: () => Promise<Record<string, unknown>>,
): Promise<boolean> {
	const bunHost = getBunPluginHost();
	if (!bunHost?.plugin) return false;
	if (!virtualModulesPluginPromise) {
		const register = bunHost.plugin;
		virtualModulesPluginPromise = getVirtualModules()
			.then((virtualModules) => {
				let supported = false;
				register({
					name: "mixcode-pi-virtual-modules",
					setup(build) {
						if (typeof build.module !== "function") return;
						supported = true;
						for (const [specifier, exports] of Object.entries(virtualModules)) {
							build.module(specifier, () => ({
								exports: exports as Record<string, unknown>,
								loader: "object",
							}));
						}
					},
				});
				return supported;
			})
			.catch(() => {
				virtualModulesPluginPromise = undefined;
				return false;
			});
	}
	return virtualModulesPluginPromise;
}

async function importNativeFactory(canonicalPath: string): Promise<ExtensionFactory | undefined> {
	try {
		const imported: unknown = await import(pathToFileURL(canonicalPath).href);
		const candidate =
			typeof imported === "object" && imported !== null && "default" in imported
				? (imported as { default?: unknown }).default
				: imported;
		return typeof candidate === "function" ? (candidate as ExtensionFactory) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Pre-import first-load extension modules in parallel under Bun.
 * Each entry is consumed once by {@link loadBunNativeExtensionModule} so
 * factory registration runs sequentially in caller order.
 */
export async function warmBunNativeExtensionModules(
	paths: readonly string[],
	resolvedCwd: string,
	getVirtualModules: () => Promise<Record<string, unknown>>,
): Promise<void> {
	if (paths.length === 0 || !isBunNativeExtensionLoaderAvailable()) return;
	const freshPaths: string[] = [];
	const seen = new Set<string>();
	for (const extPath of paths) {
		const canonicalPath = canonicalizePath(resolvePath(extPath, resolvedCwd, { normalizeUnicodeSpaces: true }));
		if (seen.has(canonicalPath) || nativeImportedPaths.has(canonicalPath) || warmedFactories.has(canonicalPath)) {
			continue;
		}
		seen.add(canonicalPath);
		freshPaths.push(canonicalPath);
	}
	if (freshPaths.length === 0) return;
	if (!(await ensureBunVirtualModulesPlugin(getVirtualModules))) return;

	for (const canonicalPath of freshPaths) {
		nativeImportedPaths.add(canonicalPath);
	}
	await Promise.all(
		freshPaths.map(async (canonicalPath) => {
			const factory = await importNativeFactory(canonicalPath);
			if (factory) {
				warmedFactories.set(canonicalPath, factory);
			}
		}),
	);
	time(`${freshPaths.length} extension modules (parallel)`, "extensions");
}

/**
 * Attempt to consume a pre-warmed or direct Bun-native extension import.
 * Returns `{ kind: "fallback" }` when not on Bun, when the path was already
 * imported natively once (so `/reload` or uncached loads re-evaluate through
 * jiti), or when native import cannot produce a factory function.
 */
export async function loadBunNativeExtensionModule(
	canonicalPath: string,
	getVirtualModules: () => Promise<Record<string, unknown>>,
): Promise<BunNativeLoadResult> {
	const warmed = warmedFactories.get(canonicalPath);
	if (warmed) {
		warmedFactories.delete(canonicalPath);
		return { kind: "loaded", factory: warmed };
	}
	if (nativeImportedPaths.has(canonicalPath)) {
		return { kind: "fallback" };
	}
	if (!(await ensureBunVirtualModulesPlugin(getVirtualModules))) {
		return { kind: "fallback" };
	}
	nativeImportedPaths.add(canonicalPath);
	const factory = await importNativeFactory(canonicalPath);
	return factory ? { kind: "loaded", factory } : { kind: "fallback" };
}
