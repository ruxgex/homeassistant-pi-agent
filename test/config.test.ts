import { describe, expect, it } from "vitest";
import { buildClaudeArgs, buildMcpConfig } from "../src/agent/claude-cli.js";
import { buildSystemPrompt } from "../src/agent/prompt.js";
import { buildConfig, ConfigError, interpolateEnv } from "../src/config/load.js";
import { claudeToolName, decideTool } from "../src/mcp/policy.js";

describe("config", () => {
	it("interpolates environment variables with fallbacks", () => {
		const env = { HA_TOKEN: "abc" };
		expect(interpolateEnv({ a: "Bearer ${HA_TOKEN}", b: ["${MISSING:-x}"] }, env)).toEqual({ a: "Bearer abc", b: ["x"] });
		expect(() => interpolateEnv("${MISSING}", env)).toThrow(ConfigError);
	});

	it("applies defaults and registers the Home Assistant MCP server", () => {
		const c = buildConfig({ homeassistant: { url: "http://ha.local:8123/", token: "t", confirm: ["HassTurnOff"] } }, "/srv/casa");
		expect(c.agent).toMatchObject({ command: ["claude"], model: "haiku", maxTurns: 12 });
		expect(c.agent.workDir).toBe(`${process.env.HOME}/.cache/casa/claude`);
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
		expect(() => buildConfig({ agent: { modell: "haiku" } })).toThrow(/additional properties \(modell\)/);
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
	it("names tools the way Claude Code does", () => {
		expect(claudeToolName("homeassistant", "HassTurnOn")).toBe("mcp__homeassistant__HassTurnOn");
		expect(claudeToolName("my server", "fs.read file")).toBe("mcp__my_server__fs_read_file");
	});
});

describe("Claude Code invocation", () => {
	const config = buildConfig({
		homeassistant: { url: "http://ha:8123", token: "t" },
		mcpServers: {
			weather: { command: "uvx", args: ["weather-mcp"], env: { CITY: "Rome" } },
			music: { url: "http://music/mcp", transport: "auto", headers: { "X-Key": "k" } },
			"old sse": { url: "http://legacy/sse", transport: "sse" },
			off: { url: "http://off/mcp", enabled: false },
		},
	});

	it("translates mcpServers into an --mcp-config document", () => {
		expect(buildMcpConfig(config.mcpServers, { music: "sse" }, { url: "http://127.0.0.1:9/mcp", token: "secret" })).toEqual({
			mcpServers: {
				homeassistant: { type: "http", url: "http://ha:8123/api/mcp", headers: { Authorization: "Bearer t" } },
				weather: { type: "stdio", command: "uvx", args: ["weather-mcp"], env: { CITY: "Rome" } },
				music: { type: "sse", url: "http://music/mcp", headers: { "X-Key": "k" } },
				old_sse: { type: "sse", url: "http://legacy/sse" },
				casa_approval: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer secret" } },
			},
		});
		// `auto` servers that Casa could not probe default to Streamable HTTP.
		expect(buildMcpConfig(config.mcpServers).mcpServers.music).toMatchObject({ type: "http" });
	});

	it("builds headless arguments", () => {
		const args = buildClaudeArgs({
			agent: { ...config.agent, effort: "low", extraArgs: ["--debug"] },
			systemPrompt: "be brief",
			mcpConfigPath: "/tmp/mcp.json",
			allowedTools: ["mcp__a__x", "mcp__a__y"],
			disallowedTools: [],
			usePermissionTool: true,
			resume: "abc",
		});
		expect(args.slice(0, 4)).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
		const at = (f: string) => args[args.indexOf(f) + 1];
		expect(at("--model")).toBe("haiku");
		expect(at("--effort")).toBe("low");
		expect(at("--allowedTools")).toBe("mcp__a__x,mcp__a__y");
		expect(at("--permission-prompt-tool")).toBe("mcp__casa_approval__approve");
		expect(at("--resume")).toBe("abc");
		expect(args).not.toContain("--disallowedTools");
		expect(args).not.toContain("--include-partial-messages");
		expect(args.at(-1)).toBe("--debug");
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
