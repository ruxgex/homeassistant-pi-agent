import { type Static, Type } from "typebox";

const StringMap = Type.Record(Type.String(), Type.String());

export const EffortSchema = Type.Union([
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
]);

/**
 * The agent runs either on the Claude Code CLI in headless mode (`claude -p`, your Claude plan's
 * login) or on any OpenAI-compatible `/chat/completions` endpoint (Groq, OpenAI, Ollama, ...).
 */
export const AgentSchema = Type.Object(
	{
		name: Type.String({ default: "Casa" }),
		provider: Type.Union([Type.Literal("claude"), Type.Literal("openai")], {
			default: "claude",
			description: "claude: Claude Code (claude -p). openai: any OpenAI-compatible endpoint at baseUrl",
		}),
		baseUrl: Type.String({ default: "https://api.openai.com/v1", description: "provider openai: e.g. https://api.groq.com/openai/v1, http://localhost:11434/v1" }),
		apiKey: Type.Optional(Type.String({ description: "provider openai: API key; local servers usually need none" })),
		command: Type.Array(Type.String(), {
			minItems: 1,
			default: ["claude"],
			description: "How to launch Claude Code, e.g. [claude] or [/usr/local/bin/claude]",
		}),
		model: Type.String({ default: "haiku", description: "provider claude: alias (haiku, sonnet, opus) or full name. provider openai: the endpoint's model id (required)" }),
		fallbackModels: Type.Array(Type.String(), { default: [], description: "Tried in order when the model is overloaded (--fallback-model)" }),
		effort: Type.Optional(Type.Union([EffortSchema, Type.Literal("default")], { default: "low", description: "Thinking effort (--effort); 'default' leaves it to Claude Code" })),
		claudeMd: Type.Union([Type.String(), Type.Literal(false)], {
			default: "",
			description: "CLAUDE.md handbook copied into workDir. Empty: the bundled claude-workspace/CLAUDE.md; false: none",
		}),
		liveContext: Type.Boolean({ default: true, description: "Prefetch Home Assistant's GetLiveContext and send it with each request" }),
		liveContextMaxChars: Type.Integer({ minimum: 0, default: 20000 }),
		recycleIdleSec: Type.Number({ minimum: 0, default: 3600, description: "Restart the idle, pre-started Claude process this often (0: never)" }),
		instructions: Type.Optional(Type.String({ description: "Extra instructions appended to the system prompt" })),
		systemPrompt: Type.Optional(Type.String({ description: "Replace the built-in system prompt entirely" })),
		maxTurns: Type.Integer({ minimum: 1, default: 12, description: "Cap on model turns (tool round trips) per request (--max-turns)" }),
		conversationTimeoutSec: Type.Number({ minimum: 0, default: 300, description: "Start a new Claude session after this much idle time" }),
		requestTimeoutSec: Type.Number({ minimum: 1, default: 90 }),
		workDir: Type.String({
			default: "~/.cache/casa/claude",
			description: "Empty working directory for Claude Code, so it does not pick up a project's CLAUDE.md or settings",
		}),
		extraArgs: Type.Array(Type.String(), { default: [], description: "Extra command-line arguments passed to claude" }),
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
		fastPath: Type.Boolean({
			default: false,
			description: "Try Home Assistant's built-in intent matcher first and only fall back to Claude when it doesn't understand",
		}),
		fastPathAgent: Type.String({ default: "conversation.home_assistant", description: "Conversation agent used for the fast path" }),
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
		dashboard: Type.Boolean({ default: true, description: "Let the agent build live dashboards in the web app (adds the casa_ui tools)" }),
		entities: Type.Union([Type.Literal("exposed"), Type.Literal("all")], {
			default: "exposed",
			description: "Entities the dashboard may show: the ones exposed to Assist, or all of them",
		}),
		weather: Type.String({
			default: "auto",
			description:
				'Weather entity whose conditions set the whole web app\'s atmosphere (the live sky backdrop\'s clouds, rain, snow, fog and lightning, and the weather on every card): "auto" picks the first weather entity, "off" turns it off. Only the condition, temperature, humidity, wind, cloud cover, whether the sun is up and the home\'s location to 0.1° reach the browser.',
		}),
		dashboardFile: Type.Optional(Type.String({ description: "Where the dashboard is saved (default $XDG_STATE_HOME/casa/dashboard.json)" })),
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
