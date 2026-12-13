/**
 * Process-local cache and `ResourceLoader` wrapper for read-only resource
 * discovery across tabs that share a working directory and trust state.
 *
 * Kept entirely under `core/mixcode/` so upstream `DefaultResourceLoader` needs
 * zero edits. On cache miss (and on every `/reload`), all discovery delegates to
 * `DefaultResourceLoader.reload()`; on cache hit, read-only resources (skills,
 * prompt templates, themes, `AGENTS.md`, system prompt) are reused while
 * extensions are freshly instantiated per tab with that tab's `EventBus` and
 * `ExtensionRuntime`.
 */
import { existsSync } from "node:fs";
import { detectCapabilities, getTerminalColorMode, type TerminalCapabilities } from "@earendil-works/pi-tui";
import { loadThemeFromPath, type Theme } from "../../modes/interactive/theme/theme.ts";
import { resolvePath } from "../../utils/paths.ts";
import type { ResourceDiagnostic } from "../diagnostics.ts";
import { createEventBus, type EventBus } from "../event-bus.ts";
import {
	clearExtensionCache,
	createExtensionRuntime,
	loadExtensionFromFactory,
	loadExtensionsCached,
} from "../extensions/loader.ts";
import type { Extension, ExtensionFactory, InlineExtension, LoadExtensionsResult } from "../extensions/types.ts";
import type { PathMetadata } from "../package-manager.ts";
import { loadPromptTemplates, type PromptTemplate } from "../prompt-templates.ts";
import {
	DefaultResourceLoader,
	type DefaultResourceLoaderOptions,
	isBuiltinExtension,
	type ResourceExtensionPaths,
	type ResourceLoader,
	type ResourceLoaderReloadOptions,
} from "../resource-loader.ts";
import { type PackageSource, type Settings, SettingsManager } from "../settings-manager.ts";
import { loadSkills, type Skill } from "../skills.ts";
import { BUILTIN_PATH_PREFIX, createSourceInfo, getResourcePathKey, type SourceInfo } from "../source-info.ts";
import { isProjectSkillsOnlyEnabled } from "./project-skills-only.ts";

type BuiltinExtension = Exclude<InlineExtension, ExtensionFactory>;

interface ResourceScopeSettingsFingerprint {
	readonly packages: readonly PackageSource[];
	readonly extensions: readonly string[];
	readonly skills: readonly string[];
	readonly prompts: readonly string[];
	readonly themes: readonly string[];
}

export interface ResourceDiscoverySettingsFingerprint {
	readonly global: ResourceScopeSettingsFingerprint;
	readonly project: ResourceScopeSettingsFingerprint;
	readonly terminalCapabilityOverrides: Partial<TerminalCapabilities>;
}

export interface ResourceDiscoveryKey {
	readonly cwd: string;
	readonly agentDir: string;
	readonly projectTrusted: boolean;
	readonly projectSkillsOnly: boolean;
	readonly noExtensions: boolean;
	readonly noSkills: boolean;
	readonly noPromptTemplates: boolean;
	readonly noThemes: boolean;
	readonly noContextFiles: boolean;
	readonly disabledBuiltinExtensions: readonly string[];
	readonly additionalExtensionPaths: readonly string[];
	readonly additionalSkillPaths: readonly string[];
	readonly additionalPromptTemplatePaths: readonly string[];
	readonly additionalThemePaths: readonly string[];
	readonly systemPromptSource: string | undefined;
	readonly appendSystemPromptSource: readonly string[] | undefined;
	readonly settings: ResourceDiscoverySettingsFingerprint;
}

interface CachedExtensionSpec {
	readonly kind: "file" | "builtin" | "inline";
	readonly path: string;
	readonly sourceInfo?: SourceInfo;
}

export interface ResourceDiscoverySnapshot {
	readonly extensionSpecs: readonly CachedExtensionSpec[];
	readonly staticExtensionErrors: ReadonlyArray<{ path: string; error: string }>;
	readonly extensionWarnings: ReadonlyArray<{ path: string; warning: string }>;
	readonly skills: readonly Skill[];
	readonly skillDiagnostics: readonly ResourceDiagnostic[];
	readonly prompts: readonly PromptTemplate[];
	readonly promptDiagnostics: readonly ResourceDiagnostic[];
	readonly themes: readonly Theme[];
	readonly themeDiagnostics: readonly ResourceDiagnostic[];
	readonly agentsFiles: ReadonlyArray<{ path: string; content: string }>;
	readonly systemPrompt: string | undefined;
	readonly systemPromptSourcePath: string | undefined;
	readonly appendSystemPrompt: readonly string[];
	readonly appendSystemPromptSourcePaths: readonly string[];
}

interface CacheEntry {
	readonly key: ResourceDiscoveryKey;
	readonly snapshot: ResourceDiscoverySnapshot;
}

interface HydratedResourceState {
	extensionsResult: LoadExtensionsResult;
	skills: Skill[];
	skillDiagnostics: ResourceDiagnostic[];
	prompts: PromptTemplate[];
	promptDiagnostics: ResourceDiagnostic[];
	themes: Theme[];
	themeDiagnostics: ResourceDiagnostic[];
	agentsFiles: Array<{ path: string; content: string }>;
	systemPrompt: string | undefined;
	systemPromptSourcePath: string | undefined;
	appendSystemPrompt: string[];
	appendSystemPromptSourcePaths: string[];
}

function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function packageSourcesEqual(a: readonly PackageSource[], b: readonly PackageSource[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i];
		const right = b[i];
		if (left === right) continue;
		if (typeof left === "string" || typeof right === "string") return false;
		if (left.source !== right.source) return false;
		if (!stringArraysEqual(left.extensions, right.extensions)) return false;
		if (!stringArraysEqual(left.skills, right.skills)) return false;
		if (!stringArraysEqual(left.prompts, right.prompts)) return false;
		if (!stringArraysEqual(left.themes, right.themes)) return false;
	}
	return true;
}

function scopeSettingsEqual(a: ResourceScopeSettingsFingerprint, b: ResourceScopeSettingsFingerprint): boolean {
	return (
		packageSourcesEqual(a.packages, b.packages) &&
		stringArraysEqual(a.extensions, b.extensions) &&
		stringArraysEqual(a.skills, b.skills) &&
		stringArraysEqual(a.prompts, b.prompts) &&
		stringArraysEqual(a.themes, b.themes)
	);
}

function capabilityOverridesEqual(a: Partial<TerminalCapabilities>, b: Partial<TerminalCapabilities>): boolean {
	const aKeys = Object.keys(a) as Array<keyof TerminalCapabilities>;
	const bKeys = Object.keys(b) as Array<keyof TerminalCapabilities>;
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) {
		if (a[key] !== b[key]) return false;
	}
	return true;
}

function keysEqual(a: ResourceDiscoveryKey, b: ResourceDiscoveryKey): boolean {
	return (
		a.cwd === b.cwd &&
		a.agentDir === b.agentDir &&
		a.projectTrusted === b.projectTrusted &&
		a.projectSkillsOnly === b.projectSkillsOnly &&
		a.noExtensions === b.noExtensions &&
		a.noSkills === b.noSkills &&
		a.noPromptTemplates === b.noPromptTemplates &&
		a.noThemes === b.noThemes &&
		a.noContextFiles === b.noContextFiles &&
		a.systemPromptSource === b.systemPromptSource &&
		stringArraysEqual(a.appendSystemPromptSource, b.appendSystemPromptSource) &&
		stringArraysEqual(a.disabledBuiltinExtensions, b.disabledBuiltinExtensions) &&
		stringArraysEqual(a.additionalExtensionPaths, b.additionalExtensionPaths) &&
		stringArraysEqual(a.additionalSkillPaths, b.additionalSkillPaths) &&
		stringArraysEqual(a.additionalPromptTemplatePaths, b.additionalPromptTemplatePaths) &&
		stringArraysEqual(a.additionalThemePaths, b.additionalThemePaths) &&
		scopeSettingsEqual(a.settings.global, b.settings.global) &&
		scopeSettingsEqual(a.settings.project, b.settings.project) &&
		capabilityOverridesEqual(a.settings.terminalCapabilityOverrides, b.settings.terminalCapabilityOverrides)
	);
}

function snapshotScopeSettings(settings: Settings): ResourceScopeSettingsFingerprint {
	return {
		packages: [...(settings.packages ?? [])],
		extensions: [...(settings.extensions ?? [])],
		skills: [...(settings.skills ?? [])],
		prompts: [...(settings.prompts ?? [])],
		themes: [...(settings.themes ?? [])],
	};
}

/** Snapshot the resource-affecting settings fields already loaded by `settingsManager`. */
export function buildSettingsDiscoveryFingerprint(
	settingsManager: SettingsManager,
): ResourceDiscoverySettingsFingerprint {
	return {
		global: snapshotScopeSettings(settingsManager.getGlobalSettings()),
		project: snapshotScopeSettings(settingsManager.getProjectSettings()),
		terminalCapabilityOverrides: { ...settingsManager.getTerminalCapabilityOverrides() },
	};
}

/**
 * In-memory cache of read-only resource discovery snapshots, keyed by resolved
 * `(cwd, agentDir, projectTrusted)` and matched field-by-field against CLI flags
 * and resource settings.
 */
export class ResourceDiscoveryCache {
	private readonly entriesByBucket = new Map<string, CacheEntry[]>();

	private bucketKey(key: ResourceDiscoveryKey): string {
		return `${key.cwd}\0${key.agentDir}\0${key.projectTrusted ? "1" : "0"}`;
	}

	get(key: ResourceDiscoveryKey): ResourceDiscoverySnapshot | undefined {
		const bucket = this.entriesByBucket.get(this.bucketKey(key));
		if (!bucket) return undefined;
		for (const entry of bucket) {
			if (keysEqual(entry.key, key)) return entry.snapshot;
		}
		return undefined;
	}

	set(key: ResourceDiscoveryKey, snapshot: ResourceDiscoverySnapshot): void {
		const bucketId = this.bucketKey(key);
		const bucket = this.entriesByBucket.get(bucketId) ?? [];
		const index = bucket.findIndex((entry) => keysEqual(entry.key, key));
		const next: CacheEntry = { key, snapshot };
		if (index >= 0) bucket[index] = next;
		else bucket.push(next);
		this.entriesByBucket.set(bucketId, bucket);
	}

	invalidate(): void {
		this.entriesByBucket.clear();
	}
}

export interface CachedResourceLoaderOptions extends DefaultResourceLoaderOptions {
	readonly discoveryCache: ResourceDiscoveryCache;
}

/**
 * `ResourceLoader` decorator that wraps `DefaultResourceLoader` with a shared
 * `ResourceDiscoveryCache`, keeping all caching logic outside upstream files.
 */
export class CachedResourceLoader implements ResourceLoader {
	private readonly cwd: string;
	private readonly agentDir: string;
	private readonly settingsManager: SettingsManager;
	private readonly eventBus: EventBus;
	private readonly options: DefaultResourceLoaderOptions;
	private readonly cache: ResourceDiscoveryCache;
	private readonly inner: DefaultResourceLoader;
	private readonly inlineFactories: InlineExtension[];
	private readonly builtinExtensions: Map<string, BuiltinExtension>;
	private loaded = false;
	private readonly dynamicExtensionPaths = new Set<string>();
	private hydrated: HydratedResourceState | undefined;

	constructor(options: CachedResourceLoaderOptions) {
		const { discoveryCache, ...loaderOptions } = options;
		this.cwd = resolvePath(loaderOptions.cwd);
		this.agentDir = resolvePath(loaderOptions.agentDir);
		this.settingsManager = loaderOptions.settingsManager ?? SettingsManager.create(this.cwd, this.agentDir);
		this.eventBus = loaderOptions.eventBus ?? createEventBus();
		this.options = {
			...loaderOptions,
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager: this.settingsManager,
			eventBus: this.eventBus,
		};
		this.cache = discoveryCache;
		this.inner = new DefaultResourceLoader(this.options);
		const factories = loaderOptions.extensionFactories ?? [];
		this.inlineFactories = factories.filter((input) => !isBuiltinExtension(input));
		this.builtinExtensions = new Map(factories.filter(isBuiltinExtension).map((input) => [input.name, input]));
	}

	getExtensions(): LoadExtensionsResult {
		return this.hydrated ? this.hydrated.extensionsResult : this.inner.getExtensions();
	}

	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
		if (!this.hydrated) return this.inner.getSkills();
		return { skills: this.hydrated.skills, diagnostics: this.hydrated.skillDiagnostics };
	}

	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
		if (!this.hydrated) return this.inner.getPrompts();
		return { prompts: this.hydrated.prompts, diagnostics: this.hydrated.promptDiagnostics };
	}

	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
		if (!this.hydrated) return this.inner.getThemes();
		return { themes: this.hydrated.themes, diagnostics: this.hydrated.themeDiagnostics };
	}

	getAgentsFiles(): { agentsFiles: Array<{ path: string; content: string }> } {
		if (!this.hydrated) return this.inner.getAgentsFiles();
		return { agentsFiles: this.hydrated.agentsFiles };
	}

	getSystemPrompt(): string | undefined {
		return this.hydrated ? this.hydrated.systemPrompt : this.inner.getSystemPrompt();
	}

	getSystemPromptSource(): { path: string } | undefined {
		if (!this.hydrated) return this.inner.getSystemPromptSource();
		return this.hydrated.systemPromptSourcePath ? { path: this.hydrated.systemPromptSourcePath } : undefined;
	}

	getAppendSystemPrompt(): string[] {
		return this.hydrated ? this.hydrated.appendSystemPrompt : this.inner.getAppendSystemPrompt();
	}

	getAppendSystemPromptSources(): Array<{ path: string }> {
		if (!this.hydrated) return this.inner.getAppendSystemPromptSources();
		return this.hydrated.appendSystemPromptSourcePaths.map((path) => ({ path }));
	}

	addExtensionPaths(paths: readonly string[]): string[] {
		const added = this.inner.addExtensionPaths(paths);
		for (const entry of added) this.dynamicExtensionPaths.add(getResourcePathKey(entry));
		return added;
	}

	removeExtensionPaths(paths: readonly string[]): void {
		this.inner.removeExtensionPaths(paths);
		for (const entry of paths) {
			this.dynamicExtensionPaths.delete(getResourcePathKey(resolvePath(entry, this.cwd)));
		}
	}

	extendResources(paths: ResourceExtensionPaths): void {
		if (!this.hydrated) {
			this.inner.extendResources(paths);
			return;
		}
		const normalize = (entries: Array<{ path: string; metadata: PathMetadata }> | undefined) =>
			(entries ?? []).map((entry) => ({
				path: resolvePath(entry.path, this.cwd),
				metadata: entry.metadata.baseDir
					? { ...entry.metadata, baseDir: resolvePath(entry.metadata.baseDir, this.cwd) }
					: entry.metadata,
			}));

		const skillEntries = normalize(paths.skillPaths);
		if (skillEntries.length > 0) {
			const loaded = loadSkills({
				cwd: this.cwd,
				agentDir: this.agentDir,
				skillPaths: skillEntries.map((entry) => entry.path),
				includeDefaults: false,
			});
			const sourceByPath = new Map(
				skillEntries.map((entry) => [entry.path, createSourceInfo(entry.path, entry.metadata)]),
			);
			const existing = new Set(this.hydrated.skills.map((skill) => skill.filePath));
			for (const skill of loaded.skills) {
				if (existing.has(skill.filePath)) continue;
				existing.add(skill.filePath);
				this.hydrated.skills.push({
					...skill,
					sourceInfo: sourceByPath.get(skill.filePath) ?? skill.sourceInfo,
				});
			}
			this.hydrated.skillDiagnostics.push(...loaded.diagnostics);
		}

		const promptEntries = normalize(paths.promptPaths);
		if (promptEntries.length > 0) {
			const loaded = loadPromptTemplates({
				cwd: this.cwd,
				agentDir: this.agentDir,
				promptPaths: promptEntries.map((entry) => entry.path),
				includeDefaults: false,
			});
			const sourceByPath = new Map(
				promptEntries.map((entry) => [entry.path, createSourceInfo(entry.path, entry.metadata)]),
			);
			const existing = new Set(this.hydrated.prompts.map((prompt) => prompt.name));
			for (const prompt of loaded.templates) {
				if (existing.has(prompt.name)) continue;
				existing.add(prompt.name);
				this.hydrated.prompts.push({
					...prompt,
					sourceInfo: sourceByPath.get(prompt.filePath) ?? prompt.sourceInfo,
				});
			}
			this.hydrated.promptDiagnostics.push(...loaded.diagnostics);
		}

		const themeEntries = normalize(paths.themePaths);
		if (themeEntries.length > 0) {
			const colorMode = getTerminalColorMode({
				...detectCapabilities(() => false),
				...this.settingsManager.getTerminalCapabilityOverrides(),
			});
			const existing = new Set(this.hydrated.themes.map((theme) => theme.name));
			for (const entry of themeEntries) {
				if (!existsSync(entry.path)) continue;
				try {
					const theme = loadThemeFromPath(entry.path, colorMode);
					if (existing.has(theme.name)) continue;
					existing.add(theme.name);
					theme.sourceInfo = createSourceInfo(entry.path, entry.metadata);
					this.hydrated.themes.push(theme);
				} catch (error) {
					this.hydrated.themeDiagnostics.push({
						type: "warning",
						message: error instanceof Error ? error.message : String(error),
						path: entry.path,
					});
				}
			}
		}
	}

	async reload(options?: ResourceLoaderReloadOptions): Promise<void> {
		if (this.loaded) {
			clearExtensionCache();
			this.cache.invalidate();
			this.hydrated = undefined;
			await this.inner.reload(options);
			this.storeSnapshotFromInner();
			return;
		}

		if (options?.resolveProjectTrust) {
			this.hydrated = undefined;
			await this.inner.reload(options);
			this.loaded = true;
			this.storeSnapshotFromInner();
			return;
		}

		await this.settingsManager.reload();
		const key = this.buildKey();
		const cached = this.cache.get(key);
		if (cached) {
			const extensionsResult = await this.instantiateCachedExtensions(cached);
			this.hydrated = {
				extensionsResult,
				skills: [...cached.skills],
				skillDiagnostics: [...cached.skillDiagnostics],
				prompts: [...cached.prompts],
				promptDiagnostics: [...cached.promptDiagnostics],
				themes: [...cached.themes],
				themeDiagnostics: [...cached.themeDiagnostics],
				agentsFiles: cached.agentsFiles.map((file) => ({ ...file })),
				systemPrompt: cached.systemPrompt,
				systemPromptSourcePath: cached.systemPromptSourcePath,
				appendSystemPrompt: [...cached.appendSystemPrompt],
				appendSystemPromptSourcePaths: [...cached.appendSystemPromptSourcePaths],
			};
			this.loaded = true;
			return;
		}

		this.hydrated = undefined;
		await this.inner.reload(options);
		this.loaded = true;
		this.storeSnapshotFromInner();
	}

	private buildKey(): ResourceDiscoveryKey {
		return {
			cwd: this.cwd,
			agentDir: this.agentDir,
			projectTrusted: this.settingsManager.isProjectTrusted(),
			projectSkillsOnly: isProjectSkillsOnlyEnabled(),
			noExtensions: this.options.noExtensions ?? false,
			noSkills: this.options.noSkills ?? false,
			noPromptTemplates: this.options.noPromptTemplates ?? false,
			noThemes: this.options.noThemes ?? false,
			noContextFiles: this.options.noContextFiles ?? false,
			disabledBuiltinExtensions: [...(this.options.disabledBuiltinExtensions ?? [])].sort(),
			additionalExtensionPaths: [...(this.options.additionalExtensionPaths ?? [])],
			additionalSkillPaths: [...(this.options.additionalSkillPaths ?? [])],
			additionalPromptTemplatePaths: [...(this.options.additionalPromptTemplatePaths ?? [])],
			additionalThemePaths: [...(this.options.additionalThemePaths ?? [])],
			systemPromptSource: this.options.systemPrompt,
			appendSystemPromptSource: this.options.appendSystemPrompt ? [...this.options.appendSystemPrompt] : undefined,
			settings: buildSettingsDiscoveryFingerprint(this.settingsManager),
		};
	}

	private storeSnapshotFromInner(): void {
		// Per-tab `/load-extension` paths belong only to this loader and must not leak into the shared cache.
		if (this.dynamicExtensionPaths.size > 0) {
			return;
		}
		const ext = this.inner.getExtensions();
		// Never cache a discovery pass that hit package installation failures so retries can still install.
		if (ext.warnings?.some((warning) => warning.warning.includes("failed to install ("))) {
			return;
		}
		const extensionSpecs: CachedExtensionSpec[] = ext.extensions.map((extension) => ({
			kind: extension.path.startsWith(BUILTIN_PATH_PREFIX)
				? "builtin"
				: extension.path.startsWith("<inline:")
					? "inline"
					: "file",
			path: extension.path,
			sourceInfo: extension.sourceInfo,
		}));
		const skills = this.inner.getSkills();
		const prompts = this.inner.getPrompts();
		const themes = this.inner.getThemes();
		const agentsFiles = this.inner.getAgentsFiles();
		this.cache.set(this.buildKey(), {
			extensionSpecs,
			staticExtensionErrors: ext.errors.map((error) => ({ ...error })),
			extensionWarnings: (ext.warnings ?? []).map((warning) => ({ ...warning })),
			skills: [...skills.skills],
			skillDiagnostics: [...skills.diagnostics],
			prompts: [...prompts.prompts],
			promptDiagnostics: [...prompts.diagnostics],
			themes: [...themes.themes],
			themeDiagnostics: [...themes.diagnostics],
			agentsFiles: agentsFiles.agentsFiles.map((file) => ({ ...file })),
			systemPrompt: this.inner.getSystemPrompt(),
			systemPromptSourcePath: this.inner.getSystemPromptSource()?.path,
			appendSystemPrompt: [...this.inner.getAppendSystemPrompt()],
			appendSystemPromptSourcePaths: this.inner.getAppendSystemPromptSources().map((source) => source.path),
		});
	}

	private async instantiateCachedExtensions(snapshot: ResourceDiscoverySnapshot): Promise<LoadExtensionsResult> {
		const runtime = createExtensionRuntime();
		const filePaths = snapshot.extensionSpecs.filter((spec) => spec.kind === "file").map((spec) => spec.path);
		const fileResult =
			filePaths.length > 0
				? await loadExtensionsCached(filePaths, this.cwd, this.eventBus, runtime)
				: { extensions: [], errors: [], warnings: [], runtime };

		const loadedFileByPath = new Map(fileResult.extensions.map((extension) => [extension.path, extension]));
		const inlineByPath = new Map<string, InlineExtension>();
		for (let i = 0; i < this.inlineFactories.length; i++) {
			inlineByPath.set(`<inline:${i + 1}>`, this.inlineFactories[i]!);
		}

		const extensions: Extension[] = [];
		const errors: Array<{ path: string; error: string }> = [
			...snapshot.staticExtensionErrors.map((err) => ({ ...err })),
			...fileResult.errors,
		];

		for (const spec of snapshot.extensionSpecs) {
			let extension: Extension | undefined;
			if (spec.kind === "file") {
				extension = loadedFileByPath.get(spec.path);
			} else if (spec.kind === "builtin") {
				const builtin = this.builtinExtensions.get(spec.path.slice(BUILTIN_PATH_PREFIX.length));
				if (builtin) {
					try {
						extension = await loadExtensionFromFactory(
							builtin.factory,
							this.cwd,
							this.eventBus,
							runtime,
							spec.path,
						);
						extension.hidden = true;
						extension.replaceable = builtin.replaceable === true;
					} catch (error) {
						errors.push({
							path: spec.path,
							error: error instanceof Error ? error.message : "failed to load extension",
						});
					}
				}
			} else {
				const inline = inlineByPath.get(spec.path);
				if (inline) {
					const factory = typeof inline === "function" ? inline : inline.factory;
					try {
						extension = await loadExtensionFromFactory(factory, this.cwd, this.eventBus, runtime, spec.path);
						if (typeof inline !== "function" && inline.replaceable) extension.replaceable = true;
					} catch (error) {
						errors.push({
							path: spec.path,
							error: error instanceof Error ? error.message : "failed to load extension",
						});
					}
				}
			}
			if (!extension) continue;
			if (spec.sourceInfo) {
				extension.sourceInfo = spec.sourceInfo;
				for (const command of extension.commands.values()) command.sourceInfo = spec.sourceInfo;
				for (const tool of extension.tools.values()) tool.sourceInfo = spec.sourceInfo;
			}
			extensions.push(extension);
		}

		const result: LoadExtensionsResult = {
			extensions,
			errors,
			warnings: snapshot.extensionWarnings.map((warning) => ({ ...warning })),
			runtime,
		};
		return this.options.extensionsOverride ? this.options.extensionsOverride(result) : result;
	}
}
