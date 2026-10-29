import { type Api, getModel, getModels, getProviders, type KnownProvider, type Model } from "@mariozechner/pi-ai";
import type { ModelConfig } from "../config/schema.js";

/** Default wire APIs for popular self-hosted servers, so `provider: ollama` just works. */
const LOCAL_PROVIDERS: Record<string, { api: Api; baseUrl: string }> = {
	ollama: { api: "openai-completions", baseUrl: "http://localhost:11434/v1" },
	lmstudio: { api: "openai-completions", baseUrl: "http://localhost:1234/v1" },
	vllm: { api: "openai-completions", baseUrl: "http://localhost:8000/v1" },
	llamacpp: { api: "openai-completions", baseUrl: "http://localhost:8080/v1" },
	litellm: { api: "openai-completions", baseUrl: "http://localhost:4000/v1" },
};

export function isKnownProvider(provider: string): provider is KnownProvider {
	return (getProviders() as string[]).includes(provider);
}

/**
 * Turn a config model reference into a pi-ai `Model`.
 *
 * - Known provider + catalogued id: the catalog entry (with optional overrides).
 * - Known provider + new id: the provider's first model as a template, so freshly released
 *   models work before pi-ai's catalog is updated.
 * - Anything else: a custom model (requires `api` + `baseUrl`, or a known local provider name).
 */
export function resolveModel(cfg: ModelConfig): Model<Api> {
	let base: Model<Api> | undefined;
	if (isKnownProvider(cfg.provider)) {
		base = getModel(cfg.provider, cfg.id as never) as Model<Api> | undefined;
		if (!base) {
			const template = getModels(cfg.provider)[0] as Model<Api> | undefined;
			if (template) base = { ...template, id: cfg.id, name: cfg.name ?? cfg.id };
		}
	}

	if (!base) {
		const local = LOCAL_PROVIDERS[cfg.provider];
		const api = (cfg.api ?? local?.api) as Api | undefined;
		const baseUrl = cfg.baseUrl ?? local?.baseUrl;
		if (!api || !baseUrl) {
			throw new Error(
				`Unknown model provider "${cfg.provider}". Use one of [${getProviders().join(", ")}], ` +
					`a local provider (${Object.keys(LOCAL_PROVIDERS).join(", ")}), or set "api" and "baseUrl" for a custom endpoint.`,
			);
		}
		base = {
			id: cfg.id,
			name: cfg.name ?? `${cfg.id} (${cfg.provider})`,
			api,
			provider: cfg.provider,
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 4096,
			// Most self-hosted OpenAI-compatible servers reject the `developer` role and `store`.
			...(api === "openai-completions" ? { compat: { supportsDeveloperRole: false, supportsStore: false } } : {}),
		} as Model<Api>;
	}

	const model: Model<Api> = { ...base };
	if (cfg.baseUrl) model.baseUrl = cfg.baseUrl;
	if (cfg.name) model.name = cfg.name;
	if (cfg.reasoning !== undefined) model.reasoning = cfg.reasoning;
	if (cfg.vision !== undefined) model.input = cfg.vision ? ["text", "image"] : ["text"];
	if (cfg.contextWindow) model.contextWindow = cfg.contextWindow;
	if (cfg.maxTokens) model.maxTokens = cfg.maxTokens;
	if (cfg.headers) model.headers = { ...model.headers, ...cfg.headers };
	if (cfg.compat) (model as any).compat = { ...(model as any).compat, ...cfg.compat };
	return model;
}

export function modelLabel(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

/** Parse `provider/model-id` (model ids may themselves contain slashes, e.g. openrouter). */
export function parseModelRef(ref: string): ModelConfig {
	const idx = ref.indexOf("/");
	if (idx <= 0) throw new Error(`Expected provider/model, got "${ref}"`);
	return { provider: ref.slice(0, idx), id: ref.slice(idx + 1) };
}
