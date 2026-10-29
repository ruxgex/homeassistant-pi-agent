import { describe, expect, it } from "vitest";
import { resolveModel, parseModelRef } from "../src/agent/model.js";
import { buildSystemPrompt } from "../src/agent/prompt.js";
import { buildConfig, ConfigError, interpolateEnv } from "../src/config/load.js";
import { convertCallResult } from "../src/mcp/manager.js";
import { decideTool, sanitizeToolName } from "../src/mcp/policy.js";

describe("config", () => {
	it("interpolates environment variables with fallbacks", () => {
		const env = { HA_TOKEN: "abc" };
		expect(interpolateEnv({ a: "Bearer ${HA_TOKEN}", b: ["${MISSING:-x}"] }, env)).toEqual({ a: "Bearer abc", b: ["x"] });
		expect(() => interpolateEnv("${MISSING}", env)).toThrow(ConfigError);
	});

	it("applies defaults and registers the Home Assistant MCP server", () => {
		const c = buildConfig({ homeassistant: { url: "http://ha.local:8123/", token: "t", confirm: ["HassTurnOff"] } }, "/srv/casa");
		expect(c.agent.model).toEqual({ provider: "anthropic", id: "claude-haiku-4-5" });
		expect(c.voice.wakeWord.modelDir).toBe("/srv/casa/models");
		expect(c.mcpServers.homeassistant).toMatchObject({
			url: "http://ha.local:8123/api/mcp",
			headers: { Authorization: "Bearer t" },
			includePrompts: true,
			confirm: ["HassTurnOff"],
		});
	});

	it("does not override a user-defined homeassistant MCP server", () => {
		const c = buildConfig({
			homeassistant: { url: "http://ha", token: "t" },
			mcpServers: { homeassistant: { command: "uvx", args: ["ha-mcp"] } },
		});
		expect(c.mcpServers.homeassistant.command).toBe("uvx");
	});

	it("resolves custom wake word paths relative to the config", () => {
		const c = buildConfig({ voice: { wakeWord: { models: ["hey_jarvis", "./models/hey_casa.onnx"] } } }, "/etc/casa");
		expect(c.voice.wakeWord.models).toEqual(["hey_jarvis", "/etc/casa/models/hey_casa.onnx"]);
	});

	it("reports readable validation errors", () => {
		expect(() => buildConfig({ agent: { modell: {} } })).toThrow(/additional properties \(modell\)/);
		expect(() => buildConfig({ voice: { tts: { provider: "pipr" } } })).toThrow(/voice\.tts\.provider must be one of/);
		expect(() => buildConfig({ mcpServers: { x: {} } })).toThrow(/url.*command/);
	});
});

describe("tool policy", () => {
	const policy = { allow: ["Hass*", "GetLiveContext"], deny: ["HassBroadcast"], confirm: ["*Lock*", "HassTurnOff"] };
	it("applies deny > allow > confirm", () => {
		expect(decideTool("HassTurnOn", policy)).toBe("allow");
		expect(decideTool("HassTurnOff", policy)).toBe("confirm");
		expect(decideTool("HassUnlock", policy)).toBe("confirm");
		expect(decideTool("HassBroadcast", policy)).toBe("deny");
		expect(decideTool("todo_add", policy)).toBe("deny");
	});
	it("sanitizes tool names for LLM providers", () => {
		expect(sanitizeToolName("fs.read file")).toBe("fs_read_file");
		expect(sanitizeToolName("x".repeat(80))).toHaveLength(64);
	});
});

describe("MCP result conversion", () => {
	it("maps text, images and resources", () => {
		const r = convertCallResult({
			content: [
				{ type: "text", text: "a" },
				{ type: "image", data: "AAA", mimeType: "image/png" },
				{ type: "resource", resource: { uri: "x://y", text: "body" } },
			],
		});
		expect(r.content).toEqual([
			{ type: "text", text: "a" },
			{ type: "image", data: "AAA", mimeType: "image/png" },
			{ type: "text", text: "body" },
		]);
		expect(convertCallResult({ content: [], structuredContent: { ok: 1 }, isError: true })).toEqual({
			content: [{ type: "text", text: '{"ok":1}' }],
			isError: true,
		});
	});
});

describe("models", () => {
	it("resolves catalogued, uncatalogued and local models", () => {
		expect(resolveModel({ provider: "anthropic", id: "claude-haiku-4-5" }).api).toBe("anthropic-messages");
		const future = resolveModel({ provider: "anthropic", id: "claude-haiku-9" });
		expect(future.id).toBe("claude-haiku-9");
		expect(future.api).toBe("anthropic-messages");
		const ollama = resolveModel({ provider: "ollama", id: "qwen3:8b" });
		expect(ollama).toMatchObject({ api: "openai-completions", baseUrl: "http://localhost:11434/v1", provider: "ollama" });
		const custom = resolveModel({ provider: "mybox", id: "m", api: "openai-completions", baseUrl: "http://gpu:8000/v1", contextWindow: 8192 });
		expect(custom.contextWindow).toBe(8192);
		expect(() => resolveModel({ provider: "nope", id: "x" })).toThrow(/Unknown model provider/);
	});
	it("parses provider/model references", () => {
		expect(parseModelRef("openrouter/anthropic/claude-sonnet-4.5")).toEqual({ provider: "openrouter", id: "anthropic/claude-sonnet-4.5" });
		expect(() => parseModelRef("gpt")).toThrow();
	});
});

describe("system prompt", () => {
	it("includes language, voice style and server context", () => {
		const p = buildSystemPrompt({
			name: "Casa",
			language: "it",
			mode: "voice",
			serverContext: [{ server: "homeassistant", text: "Assist prompt" }],
			instructions: "Call me Ruggero.",
		});
		expect(p).toContain("You are Casa");
		expect(p).toContain("Italian (it)");
		expect(p).toContain("spoken aloud");
		expect(p).toContain('<server name="homeassistant">\nAssist prompt\n</server>');
		expect(p).toContain("Call me Ruggero.");
	});
});

describe("config.example.yaml", () => {
	it("is a valid configuration", async () => {
		const { loadConfig } = await import("../src/config/load.js");
		process.env.HA_TOKEN ??= "test";
		const { config } = loadConfig(new URL("../config.example.yaml", import.meta.url).pathname);
		expect(config.mcpServers.homeassistant.url).toBe("http://homeassistant.local:8123/api/mcp");
		expect(config.voice.stt?.provider).toBe("wyoming");
	});
});
