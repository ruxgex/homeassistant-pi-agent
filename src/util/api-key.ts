/**
 * The API key for an OpenAI-compatible endpoint. `OPENAI_API_KEY` is only a fallback for OpenAI
 * itself: with another `baseUrl` (Groq, a local server, ...) it must never leave the machine.
 */
export function openAiApiKey(baseUrl: string, apiKey: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (apiKey) return apiKey;
	try {
		return new URL(baseUrl).hostname === "api.openai.com" ? env.OPENAI_API_KEY : undefined;
	} catch {
		return undefined;
	}
}
