/**
 * Resolve Tern `provider:<id>` brand logos and picker marks for model providers
 * and individual models (including custom proxy/bridge providers whose brand can
 * be inferred from the provider id, model id, or display name).
 */

export interface TspProviderMark {
	readonly text: string;
	readonly seed: string;
	readonly icon?: string;
}

/**
 * Exact `provider-<id>` brand logos built into Tern.
 * Verified against Tern's embedded provider SVG catalog so we only emit
 * `provider:<id>` when Tern actually ships that logo (or alias).
 */
const TERN_PROVIDER_LOGOS: ReadonlySet<string> = new Set([
	"abliteration",
	"aiand",
	"aimlapi",
	"alibaba-coding-plan",
	"amazon-bedrock",
	"anthropic",
	"apple",
	"apple-intelligence",
	"arkanecloud",
	"azure",
	"baseten",
	"bedrock-mantle",
	"bifrost",
	"cerebras",
	"charm-hyper",
	"chutes",
	"cline-pass",
	"cloudflare-ai-gateway",
	"cloudflare-workers-ai",
	"cohere",
	"commandcode",
	"coralbricks",
	"coreweave",
	"cursor",
	"deepinfra",
	"deepseek",
	"devin",
	"exa",
	"factory-droid",
	"fireworks",
	"friendli",
	"gemini",
	"gigachat",
	"github-copilot",
	"gitlab-duo",
	"gmi-cloud",
	"google",
	"google-ai-ultra",
	"google-antigravity",
	"google-vertex",
	"groq",
	"helmcode",
	"huggingface",
	"inception",
	"kagi",
	"kilo",
	"kimi-code",
	"kiro",
	"liquid",
	"litellm",
	"llama-cpp",
	"lm-studio",
	"meta",
	"minimax",
	"minimax-code",
	"mistral",
	"modal",
	"modular",
	"moonshot",
	"nace",
	"nanogpt",
	"neuralwatt",
	"novita",
	"nvidia",
	"ollama",
	"openai",
	"openai-codex",
	"opencode",
	"opencode-go",
	"opencode-zen",
	"openrouter",
	"otari",
	"ovhai",
	"parallel",
	"perplexity",
	"poolside",
	"qianfan",
	"qwen-portal",
	"refuseless",
	"sakana",
	"sambanova",
	"sarvam",
	"scaleway",
	"siliconflow",
	"singularityapi-dev",
	"snowflake",
	"stencil",
	"stepfun",
	"synthetic",
	"tavily",
	"together",
	"typesafe",
	"umans",
	"venice",
	"vercel-ai-gateway",
	"verda",
	"vllm",
	"wafer-serverless",
	"xai",
	"xai-oauth",
	"xiaomi",
	"yandex",
	"yolo-auto",
	"zai",
	"zenmux",
	"zhipu-coding-plan",
]);

/** Direct aliases for built-in and well-known provider ids whose slug differs from Tern's logo id. */
const PROVIDER_LOGO_ALIASES: Readonly<Record<string, string>> = {
	antigravity: "google-antigravity",
	agy: "google-antigravity",
	"google-gemini-cli": "gemini",
	"gemini-cli": "gemini",
	"google-genai": "google",
	"google-ai": "google",
	vertex: "google-vertex",
	bedrock: "amazon-bedrock",
	"aws-bedrock": "amazon-bedrock",
	"azure-openai": "azure",
	"azure-openai-responses": "azure",
	copilot: "github-copilot",
	codex: "openai-codex",
	chatgpt: "openai",
	claude: "anthropic",
	"claude-code": "anthropic",
	grok: "xai",
	moonshotai: "moonshot",
	"moonshotai-cn": "moonshot",
	kimi: "kimi-code",
	"kimi-coding": "kimi-code",
	"kimi-for-coding": "kimi-code",
	"minimax-cn": "minimax",
	"minimax-coding": "minimax-code",
	zhipu: "zhipu-coding-plan",
	zhipuai: "zhipu-coding-plan",
	bigmodel: "zhipu-coding-plan",
	glm: "zai",
	"zai-coding-cn": "zai",
	"zai-coding": "zai",
	"z-ai": "zai",
	qwen: "qwen-portal",
	"qwen-token-plan": "qwen-portal",
	"qwen-token-plan-cn": "qwen-portal",
	"qwen-token-plan-individual": "qwen-portal",
	"qwen-token-plan-individual-cn": "qwen-portal",
	dashscope: "alibaba-coding-plan",
	alibaba: "alibaba-coding-plan",
	aliyun: "alibaba-coding-plan",
	bailian: "alibaba-coding-plan",
	"xiaomi-token-plan-ams": "xiaomi",
	"xiaomi-token-plan-cn": "xiaomi",
	"xiaomi-token-plan-sgp": "xiaomi",
	mimo: "xiaomi",
	baidu: "qianfan",
	ernie: "qianfan",
	hf: "huggingface",
	togetherai: "together",
	"together-ai": "together",
	"fireworks-ai": "fireworks",
	vercel: "vercel-ai-gateway",
	cloudflare: "cloudflare-ai-gateway",
	llamacpp: "llama-cpp",
	lmstudio: "lm-studio",
	mistralai: "mistral",
	"meta-llama": "meta",
	step: "stepfun",
};

/**
 * Ordered token/prefix matchers used to infer a brand logo from custom provider
 * names (e.g. `claude-bridge`, `codex-relay`, `custom-proxy-gpt`) or model ids/names
 * (e.g. `MiniMax-M3.1-Flash-Preview`, `mimo-v2.6-pro`, `k3.1-pro` / `Kimi K3.1 Pro`).
 *
 * All regexes use word/separator boundaries (never bare substring matches that
 * could misfire on unrelated identifiers).
 */
const BRAND_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	// Specific Google/OpenAI variants before their broader parent brands.
	[/(?:^|[^a-z0-9])(antigravity|agy)(?:$|[^a-z0-9])/i, "google-antigravity"],
	[/(?:^|[^a-z0-9])vertex(?:$|[^a-z0-9])/i, "google-vertex"],
	[/(?:^|[^a-z0-9])(gemini|gemma|veo|imagen)(?:$|[^a-z]|[0-9])/i, "gemini"],
	[/(?:^|[^a-z0-9])google(?:$|[^a-z0-9])/i, "google"],
	[/(?:^|[^a-z0-9])codex(?:$|[^a-z0-9])/i, "openai-codex"],
	[/(?:^|[^a-z0-9])(openai|chatgpt)(?:$|[^a-z0-9])/i, "openai"],
	[/(?:^|[^a-z0-9])gpt(?:$|[^a-z]|[0-9])/i, "openai"],
	[/(?:^|[^a-z0-9])o[134](?:$|[-._\s])/i, "openai"],
	// Anthropic / Claude
	[/(?:^|[^a-z0-9])(anthropic|claude)(?:$|[^a-z]|[0-9])/i, "anthropic"],
	// xAI / Grok
	[/(?:^|[^a-z0-9])(xai|x\.ai|grok)(?:$|[^a-z]|[0-9])/i, "xai"],
	// DeepSeek
	[/(?:^|[^a-z0-9])deepseek(?:$|[^a-z]|[0-9])/i, "deepseek"],
	// MiniMax
	[/(?:^|[^a-z0-9])minimax(?:$|[^a-z]|[0-9])/i, "minimax"],
	// Xiaomi / MiMo
	[/(?:^|[^a-z0-9])(xiaomi|mimo)(?:$|[^a-z]|[0-9])/i, "xiaomi"],
	// Moonshot / Kimi
	[/(?:^|[^a-z0-9])kimi(?:$|[^a-z]|[0-9])/i, "kimi-code"],
	[/(?:^|[^a-z0-9])moonshot(?:ai)?(?:$|[^a-z0-9])/i, "moonshot"],
	// Z.ai / Zhipu / GLM
	[/(?:^|[^a-z0-9])(zhipu|zhipuai|bigmodel)(?:$|[^a-z0-9])/i, "zhipu-coding-plan"],
	[/(?:^|[^a-z0-9])(zai|z\.ai|glm|chatglm)(?:$|[^a-z]|[0-9])/i, "zai"],
	// Qwen / Alibaba
	[/(?:^|[^a-z0-9])(qwen|qwq|qvq)(?:$|[^a-z]|[0-9])/i, "qwen-portal"],
	[/(?:^|[^a-z0-9])(alibaba|aliyun|dashscope|bailian)(?:$|[^a-z0-9])/i, "alibaba-coding-plan"],
	// Mistral
	[/(?:^|[^a-z0-9])(mistral|mixtral|codestral|devstral|pixtral|ministral|magistral)(?:$|[^a-z0-9])/i, "mistral"],
	// Meta / Llama (keep `llama-cpp` / `ollama` matched before generic `llama`)
	[/(?:^|[^a-z0-9])ollama(?:$|[^a-z0-9])/i, "ollama"],
	[/(?:^|[^a-z0-9])llama[-._]?cpp(?:$|[^a-z0-9])/i, "llama-cpp"],
	[/(?:^|[^a-z0-9])(meta|llama)(?:$|[^a-z]|[0-9])/i, "meta"],
	// Cohere / Perplexity / NVIDIA / StepFun / Baidu / Yandex / Apple / Sarvam / Liquid / Inception / Sakana
	[/(?:^|[^a-z0-9])(cohere|command-?[ar]|aya)(?:$|[^a-z0-9])/i, "cohere"],
	[/(?:^|[^a-z0-9])(perplexity|sonar)(?:$|[^a-z0-9])/i, "perplexity"],
	[/(?:^|[^a-z0-9])(nvidia|nemotron)(?:$|[^a-z0-9])/i, "nvidia"],
	[/(?:^|[^a-z0-9])(stepfun|step-?[0-9])(?:$|[^a-z0-9])/i, "stepfun"],
	[/(?:^|[^a-z0-9])(qianfan|ernie|baidu)(?:$|[^a-z0-9])/i, "qianfan"],
	[/(?:^|[^a-z0-9])yandex(?:$|[^a-z0-9])/i, "yandex"],
	[/(?:^|[^a-z0-9])gigachat(?:$|[^a-z0-9])/i, "gigachat"],
	[/(?:^|[^a-z0-9])apple(?:$|[^a-z0-9])/i, "apple-intelligence"],
	[/(?:^|[^a-z0-9])sarvam(?:$|[^a-z0-9])/i, "sarvam"],
	[/(?:^|[^a-z0-9])(liquid|lfm)(?:$|[^a-z0-9])/i, "liquid"],
	[/(?:^|[^a-z0-9])(inception|mercury)(?:$|[^a-z0-9])/i, "inception"],
	[/(?:^|[^a-z0-9])sakana(?:$|[^a-z0-9])/i, "sakana"],
	// Cloud, routing, and runtime hosts
	[/(?:^|[^a-z0-9])(amazon|bedrock)(?:$|[^a-z0-9])/i, "amazon-bedrock"],
	[/(?:^|[^a-z0-9])(azure|mai-?code)(?:$|[^a-z0-9])/i, "azure"],
	[/(?:^|[^a-z0-9])copilot(?:$|[^a-z0-9])/i, "github-copilot"],
	[/(?:^|[^a-z0-9])gitlab(?:$|[^a-z0-9])/i, "gitlab-duo"],
	[/(?:^|[^a-z0-9])openrouter(?:$|[^a-z0-9])/i, "openrouter"],
	[/(?:^|[^a-z0-9])cloudflare(?:$|[^a-z0-9])/i, "cloudflare-ai-gateway"],
	[/(?:^|[^a-z0-9])vercel(?:$|[^a-z0-9])/i, "vercel-ai-gateway"],
	[/(?:^|[^a-z0-9])(huggingface|hf)(?:$|[^a-z0-9])/i, "huggingface"],
	[/(?:^|[^a-z0-9])groq(?:$|[^a-z0-9])/i, "groq"],
	[/(?:^|[^a-z0-9])cerebras(?:$|[^a-z0-9])/i, "cerebras"],
	[/(?:^|[^a-z0-9])sambanova(?:$|[^a-z0-9])/i, "sambanova"],
	[/(?:^|[^a-z0-9])fireworks(?:$|[^a-z0-9])/i, "fireworks"],
	[/(?:^|[^a-z0-9])together(?:ai)?(?:$|[^a-z0-9])/i, "together"],
	[/(?:^|[^a-z0-9])deepinfra(?:$|[^a-z0-9])/i, "deepinfra"],
	[/(?:^|[^a-z0-9])baseten(?:$|[^a-z0-9])/i, "baseten"],
	[/(?:^|[^a-z0-9])siliconflow(?:$|[^a-z0-9])/i, "siliconflow"],
	[/(?:^|[^a-z0-9])novita(?:$|[^a-z0-9])/i, "novita"],
	[/(?:^|[^a-z0-9])friendli(?:$|[^a-z0-9])/i, "friendli"],
	[/(?:^|[^a-z0-9])venice(?:$|[^a-z0-9])/i, "venice"],
	[/(?:^|[^a-z0-9])opencode(?:$|[^a-z0-9])/i, "opencode"],
	[/(?:^|[^a-z0-9])litellm(?:$|[^a-z0-9])/i, "litellm"],
	[/(?:^|[^a-z0-9])lm[-._]?studio(?:$|[^a-z0-9])/i, "lm-studio"],
	[/(?:^|[^a-z0-9])vllm(?:$|[^a-z0-9])/i, "vllm"],
	[/(?:^|[^a-z0-9])cursor(?:$|[^a-z0-9])/i, "cursor"],
	[/(?:^|[^a-z0-9])kiro(?:$|[^a-z0-9])/i, "kiro"],
	[/(?:^|[^a-z0-9])devin(?:$|[^a-z0-9])/i, "devin"],
	[/(?:^|[^a-z0-9])snowflake(?:$|[^a-z0-9])/i, "snowflake"],
	[/(?:^|[^a-z0-9])modal(?:$|[^a-z0-9])/i, "modal"],
	[/(?:^|[^a-z0-9])coreweave(?:$|[^a-z0-9])/i, "coreweave"],
	[/(?:^|[^a-z0-9])scaleway(?:$|[^a-z0-9])/i, "scaleway"],
];

function slugifyProvider(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function matchBrandInText(text: string): string | undefined {
	if (!text) return undefined;
	for (const [pattern, logoId] of BRAND_PATTERNS) {
		if (pattern.test(text)) return logoId;
	}
	return undefined;
}

/**
 * Resolve a Tern `provider-<id>` logo slug from a provider id alone (exact match,
 * known alias, or brand token inside a custom provider name such as `claude-bridge`
 * or `custom-proxy-gpt`). Returns `undefined` when the provider name is generic (e.g.
 * `multi-proxy` or another unbranded custom gateway).
 */
export function inferProviderLogoId(provider: string): string | undefined {
	const slug = slugifyProvider(provider);
	if (!slug) return undefined;
	if (TERN_PROVIDER_LOGOS.has(slug)) return slug;
	const aliased = PROVIDER_LOGO_ALIASES[slug];
	if (aliased && TERN_PROVIDER_LOGOS.has(aliased)) return aliased;
	return matchBrandInText(provider);
}

/**
 * Resolve a Tern `provider-<id>` logo slug for a single model row.
 *
 * Keeps a recognized provider's own logo when the model belongs to the same vendor family
 * (e.g. `openai-codex` + `gpt-*`), and falls back to the inferred model vendor logo when a
 * multi-vendor host or generic proxy serves another vendor's model.
 */
export function inferModelLogoId(model: {
	readonly provider: string;
	readonly id: string;
	readonly name?: string;
}): string | undefined {
	const providerLogo = inferProviderLogoId(model.provider);
	const modelLogo = matchBrandInText(model.id) ?? (model.name ? matchBrandInText(model.name) : undefined);

	if (providerLogo) {
		// Preserve more-specific host brand when the model belongs to the same family
		// (e.g. `google-antigravity` + `gemini-*` keeps `google-antigravity`;
		// `openai-codex` + `gpt-*` keeps `openai-codex`; `google-vertex` + `gemini-*` keeps `google-vertex`).
		if (!modelLogo) return providerLogo;
		if (sameVendorFamily(providerLogo, modelLogo)) return providerLogo;
		// Cross-vendor model served through a multi-model provider/proxy (e.g. `claude-*`
		// on `antigravity`, `amazon-bedrock`, `google-vertex`, `openrouter`, or `github-copilot`).
		return modelLogo;
	}

	return modelLogo;
}

const VENDOR_FAMILY: Readonly<Record<string, string>> = {
	google: "google",
	gemini: "google",
	"google-vertex": "google",
	"google-antigravity": "google",
	"google-ai-ultra": "google",
	openai: "openai",
	"openai-codex": "openai",
	xai: "xai",
	"xai-oauth": "xai",
	minimax: "minimax",
	"minimax-code": "minimax",
	moonshot: "moonshot",
	"kimi-code": "moonshot",
	zai: "zhipu",
	"zhipu-coding-plan": "zhipu",
	"qwen-portal": "alibaba",
	"alibaba-coding-plan": "alibaba",
};

function sameVendorFamily(a: string, b: string): boolean {
	if (a === b) return true;
	const fa = VENDOR_FAMILY[a];
	return fa !== undefined && fa === VENDOR_FAMILY[b];
}

/**
 * Resolve a Tern `provider-<id>` logo slug for a provider scope entry in the sidebar.
 * Uses the provider id first, and when the provider id is generic (e.g. a custom proxy),
 * falls back to the common vendor logo if every model under that provider resolves to
 * the same vendor.
 */
function inferScopeLogoId(
	provider: string,
	models: readonly { readonly provider: string; readonly id: string; readonly name?: string }[],
): string | undefined {
	const direct = inferProviderLogoId(provider);
	if (direct) return direct;

	let shared: string | undefined;
	for (const model of models) {
		const logo = inferModelLogoId(model);
		if (!logo) return undefined;
		if (shared === undefined) {
			shared = logo;
		} else if (!sameVendorFamily(shared, logo)) {
			return undefined;
		}
	}
	return shared;
}

/** Build the two-character initials fallback used by Tern picker marks when no brand logo applies. */
function providerInitials(label: string): string {
	const words = label.split(/[-_\s./]+/).filter((word) => word.length > 0);
	if (words.length >= 2) {
		return `${words[0]!.charAt(0)}${words[1]!.charAt(0)}`.toUpperCase();
	}
	const word = words[0] ?? label;
	if (word.length === 0) return "?";
	return `${word.charAt(0).toUpperCase()}${word.charAt(1)}`;
}

/** Convert a resolved Tern logo slug into a `provider:<id>` icon string. */
export function toTernProviderIcon(logoId: string | undefined): string | undefined {
	return logoId ? `provider:${logoId}` : undefined;
}

/** Build a Tern picker `mark` object for a provider scope (logo when known, initials fallback otherwise). */
export function buildProviderScopeMark(
	provider: string,
	models: readonly { readonly provider: string; readonly id: string; readonly name?: string }[],
): TspProviderMark {
	const logoId = inferScopeLogoId(provider, models);
	const icon = toTernProviderIcon(logoId);
	return {
		text: providerInitials(provider),
		seed: provider,
		...(icon ? { icon } : {}),
	};
}

/** Build a Tern picker `mark` object for a model row (logo when inferred, initials fallback otherwise). */
export function buildModelRowMark(model: {
	readonly provider: string;
	readonly id: string;
	readonly name?: string;
}): TspProviderMark {
	const logoId = inferModelLogoId(model);
	const icon = toTernProviderIcon(logoId);
	return {
		text: providerInitials(model.provider || model.id),
		seed: logoId ?? model.provider,
		...(icon ? { icon } : {}),
	};
}

/** Resolve the composer chip icon for the currently active model (Tern brand logo or `"sparkles"` fallback). */
export function resolveComposerModelIcon(
	model: { readonly provider: string; readonly id: string; readonly name?: string } | undefined,
): string {
	if (!model) return "sparkles";
	const logoId = inferModelLogoId(model);
	return logoId ? `provider:${logoId}` : "sparkles";
}
