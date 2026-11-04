import { type Static, Type } from "typebox";

const StringMap = Type.Record(Type.String(), Type.String());

/**
 * A model reference. Known pi-ai providers (anthropic, openai, google, groq, openrouter, ...)
 * only need `provider` + `id`. Anything else (Ollama, LM Studio, vLLM, LiteLLM, ...) is described
 * by `api` + `baseUrl` and treated as a custom model.
 */
export const ModelSchema = Type.Object(
	{
		provider: Type.String({ description: "pi-ai provider name, e.g. anthropic, openai, google, ollama" }),
		id: Type.String({ description: "Model id, e.g. claude-haiku-4-5, gpt-5.4-mini, qwen3:8b" }),
		apiKey: Type.Optional(Type.String()),
		api: Type.Optional(Type.String({ description: "Wire API for custom models, e.g. openai-completions, anthropic-messages" })),
		baseUrl: Type.Optional(Type.String()),
		name: Type.Optional(Type.String()),
		reasoning: Type.Optional(Type.Boolean()),
		vision: Type.Optional(Type.Boolean()),
		contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
		maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
		headers: Type.Optional(StringMap),
		compat: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	},
	{ additionalProperties: false },
);

export const ThinkingSchema = Type.Union([
	Type.Literal("off"),
	Type.Literal("minimal"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
]);

export const AgentSchema = Type.Object(
	{
		name: Type.String({ default: "Casa" }),
		model: ModelSchema,
		fallbackModels: Type.Array(ModelSchema, { default: [] }),
		thinking: Type.Optional(ThinkingSchema),
		instructions: Type.Optional(Type.String({ description: "Extra instructions appended to the system prompt" })),
		systemPrompt: Type.Optional(Type.String({ description: "Replace the built-in system prompt entirely" })),
		maxToolCalls: Type.Integer({ minimum: 1, default: 16, description: "Hard cap on tool calls per request" }),
		maxHistoryTurns: Type.Integer({ minimum: 1, default: 10, description: "User turns kept in context" }),
		conversationTimeoutSec: Type.Number({ minimum: 0, default: 300, description: "Forget the conversation after this much idle time" }),
		requestTimeoutSec: Type.Number({ minimum: 1, default: 90 }),
	},
	{ additionalProperties: false, default: {} },
);

/**
 * Tool policy for one MCP server. Patterns are globs (`*`, `?`) over the server's own tool names.
 * `deny` beats `allow`; `confirm` tools require an explicit yes from the user before running.
 */
const ToolPolicyFields = {
	allow: Type.Array(Type.String(), { default: ["*"] }),
	deny: Type.Array(Type.String(), { default: [] }),
	confirm: Type.Array(Type.String(), { default: [] }),
};

export const McpServerSchema = Type.Object(
	{
		enabled: Type.Boolean({ default: true }),
		transport: Type.Optional(
			Type.Union([Type.Literal("auto"), Type.Literal("http"), Type.Literal("sse"), Type.Literal("stdio")]),
		),
		url: Type.Optional(Type.String()),
		headers: Type.Optional(StringMap),
		command: Type.Optional(Type.String()),
		args: Type.Optional(Type.Array(Type.String())),
		env: Type.Optional(StringMap),
		cwd: Type.Optional(Type.String()),
		prefix: Type.Optional(Type.String({ description: "Prefix for exposed tool names. Defaults to '<server>_' when several servers are configured" })),
		includePrompts: Type.Boolean({ default: false, description: "Append the server's MCP prompts (e.g. Home Assistant's Assist prompt) to the system prompt" }),
		timeoutSec: Type.Number({ minimum: 1, default: 30 }),
		...ToolPolicyFields,
	},
	{ additionalProperties: false },
);

export const HomeAssistantSchema = Type.Object(
	{
		url: Type.String({ description: "Base URL, e.g. http://homeassistant.local:8123" }),
		token: Type.String({ description: "Long-lived access token" }),
		mcp: Type.Boolean({ default: true, description: "Auto-register the Home Assistant MCP server" }),
		mcpPath: Type.String({ default: "/api/mcp" }),
		...ToolPolicyFields,
	},
	{ additionalProperties: false },
);

const CommandSchema = Type.Array(Type.String(), { minItems: 1 });

const WyomingEndpoint = {
	host: Type.String({ default: "127.0.0.1" }),
	port: Type.Integer({ minimum: 1, maximum: 65535 }),
};

export const WakeWordSchema = Type.Object(
	{
		engine: Type.Union([Type.Literal("openwakeword"), Type.Literal("wyoming")], { default: "openwakeword" }),
		models: Type.Array(Type.String(), {
			default: ["hey_jarvis"],
			description: "openWakeWord model names (looked up in modelDir) or paths to .onnx files, e.g. ./models/hey_casa.onnx",
		}),
		modelDir: Type.String({ default: "./models" }),
		threshold: Type.Number({ minimum: 0, maximum: 1, default: 0.5 }),
		patience: Type.Integer({ minimum: 1, default: 1, description: "Consecutive 80ms frames above threshold required" }),
		cooldownSec: Type.Number({ minimum: 0, default: 2 }),
		wyoming: Type.Optional(
			Type.Object(
				{ ...WyomingEndpoint, port: Type.Integer({ minimum: 1, maximum: 65535, default: 10400 }), names: Type.Optional(Type.Array(Type.String())) },
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false, default: {} },
);

export const AudioSchema = Type.Object(
	{
		inputCommand: Type.Optional(CommandSchema),
		outputCommand: Type.Optional(CommandSchema),
		device: Type.Optional(Type.String({ description: "Input device passed to the default recorder (arecord -D / sox -d)" })),
		chime: Type.Boolean({ default: true }),
	},
	{ additionalProperties: false, default: {} },
);

export const ListenSchema = Type.Object(
	{
		maxSeconds: Type.Number({ minimum: 1, default: 12 }),
		startTimeoutSec: Type.Number({ minimum: 0.5, default: 5, description: "Give up if no speech starts within this time" }),
		silenceSec: Type.Number({ minimum: 0.2, default: 0.9, description: "Trailing silence that ends an utterance" }),
		energyRatio: Type.Number({ minimum: 1, default: 3, description: "Speech threshold relative to the noise floor" }),
		minEnergy: Type.Number({ minimum: 0, default: 300, description: "Absolute RMS floor for speech detection" }),
	},
	{ additionalProperties: false, default: {} },
);

export const SttSchema = Type.Union([
	Type.Object(
		{
			provider: Type.Literal("openai"),
			baseUrl: Type.String({ default: "https://api.openai.com/v1" }),
			apiKey: Type.Optional(Type.String()),
			model: Type.String({ default: "whisper-1" }),
			prompt: Type.Optional(Type.String()),
		},
		{ additionalProperties: false },
	),
	Type.Object({ provider: Type.Literal("wyoming"), ...WyomingEndpoint, port: Type.Integer({ default: 10300 }) }, { additionalProperties: false }),
	Type.Object(
		{
			provider: Type.Literal("homeassistant"),
			entity: Type.String({ default: "stt.home_assistant_cloud", description: "STT entity or provider, e.g. stt.faster_whisper" }),
		},
		{ additionalProperties: false },
	),
]);

export const TtsSchema = Type.Union([
	Type.Object(
		{
			provider: Type.Literal("openai"),
			baseUrl: Type.String({ default: "https://api.openai.com/v1" }),
			apiKey: Type.Optional(Type.String()),
			model: Type.String({ default: "gpt-4o-mini-tts" }),
			voice: Type.String({ default: "alloy" }),
			instructions: Type.Optional(Type.String()),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{ provider: Type.Literal("wyoming"), ...WyomingEndpoint, port: Type.Integer({ default: 10200 }), voice: Type.Optional(Type.String()) },
		{ additionalProperties: false },
	),
	Type.Object(
		{
			provider: Type.Literal("homeassistant"),
			entity: Type.String({ default: "tts.home_assistant_cloud", description: "TTS entity, e.g. tts.piper" }),
			voice: Type.Optional(Type.String()),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			provider: Type.Literal("command"),
			command: Type.Array(Type.String(), { minItems: 1, description: "Command that speaks {text} (or reads text from stdin), e.g. ['espeak-ng', '{text}']" }),
		},
		{ additionalProperties: false },
	),
	Type.Object({ provider: Type.Literal("none") }, { additionalProperties: false }),
]);

export const VoiceSchema = Type.Object(
	{
		wakeWord: WakeWordSchema,
		audio: AudioSchema,
		listen: ListenSchema,
		stt: Type.Optional(SttSchema),
		tts: Type.Optional(TtsSchema),
		followUp: Type.Boolean({ default: true, description: "Keep listening without the wake word when the agent asks a question" }),
		bargeIn: Type.Boolean({ default: true, description: "Saying the wake word while the agent speaks interrupts it" }),
	},
	{ additionalProperties: false, default: {} },
);

export const WebSchema = Type.Object(
	{
		enabled: Type.Boolean({ default: false, description: "Start the web control panel together with `casa voice`" }),
		host: Type.String({ default: "0.0.0.0", description: "Address to listen on; 0.0.0.0 makes the panel reachable from the network" }),
		port: Type.Integer({ minimum: 0, maximum: 65535, default: 8765 }),
		token: Type.Optional(Type.String({ description: "Password required to open the panel (strongly recommended on shared networks)" })),
	},
	{ additionalProperties: false, default: {} },
);

export const ConfigSchema = Type.Object(
	{
		language: Type.String({ default: "en", description: "BCP-47 language code used for replies, STT and TTS" }),
		logLevel: Type.Optional(Type.Union([Type.Literal("debug"), Type.Literal("info"), Type.Literal("warn"), Type.Literal("error")])),
		homeassistant: Type.Optional(HomeAssistantSchema),
		agent: AgentSchema,
		mcpServers: Type.Record(Type.String(), McpServerSchema, { default: {} }),
		voice: VoiceSchema,
		web: WebSchema,
	},
	{ additionalProperties: false },
);

export type ModelConfig = Static<typeof ModelSchema>;
export type AgentConfig = Static<typeof AgentSchema>;
export type McpServerConfig = Static<typeof McpServerSchema>;
export type HomeAssistantConfig = Static<typeof HomeAssistantSchema>;
export type WakeWordConfig = Static<typeof WakeWordSchema>;
export type AudioConfig = Static<typeof AudioSchema>;
export type ListenConfig = Static<typeof ListenSchema>;
export type SttConfig = Static<typeof SttSchema>;
export type TtsConfig = Static<typeof TtsSchema>;
export type VoiceConfig = Static<typeof VoiceSchema>;
export type WebConfig = Static<typeof WebSchema>;
export type Config = Static<typeof ConfigSchema>;
