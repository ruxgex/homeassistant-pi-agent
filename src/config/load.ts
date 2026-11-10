import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import { parse as parseYaml } from "yaml";
import { HA_MCP_SERVER } from "../homeassistant/types.js";
import { configuredTransport } from "../mcp/policy.js";
import type { TSchema } from "typebox";
import { type Config, ConfigSchema, type McpServerConfig, McpServerSchema, SttSchema, TtsSchema } from "./schema.js";

export const DEFAULT_CONFIG_PATHS = ["./config.yaml", "./config.yml", "./casa.yaml", "~/.config/casa/config.yaml"];

/** The CLAUDE.md handbook shipped with Casa (same path from src/ and dist/). */
export const BUNDLED_CLAUDE_MD = fileURLToPath(new URL("../../claude-workspace/CLAUDE.md", import.meta.url));

export class ConfigError extends Error {}

export interface LoadedConfig {
	config: Config;
	/** Absolute path of the loaded file, or undefined when built purely from defaults. */
	path?: string;
	/** Directory relative paths in the config are resolved against. */
	baseDir: string;
}

function expandHome(p: string): string {
	return p.startsWith("~/") ? resolve(process.env.HOME ?? "", p.slice(2)) : p;
}

/** Replace `${VAR}` and `${VAR:-fallback}` in every string of a parsed YAML document. */
export function interpolateEnv<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
	if (typeof value === "string") {
		return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, fallback?: string) => {
			const v = env[name];
			if (v !== undefined && v !== "") return v;
			if (fallback !== undefined) return fallback;
			throw new ConfigError(`Environment variable ${name} is referenced in the config but not set`);
		}) as T;
	}
	if (Array.isArray(value)) return value.map((v) => interpolateEnv(v, env)) as T;
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolateEnv(v, env)])) as T;
	}
	return value;
}

/** Apply defaults of the union branch whose `provider` literal matches the value. */
function defaultUnionVariant(label: string, union: TSchema & { anyOf?: TSchema[] }, value: any): unknown {
	const providers = (union.anyOf ?? []).map((b: any) => b.properties?.provider?.const as string);
	const branch = union.anyOf?.find((b: any) => b.properties?.provider?.const === value?.provider);
	if (!branch) throw new ConfigError(`${label}.provider must be one of: ${providers.join(", ")} (got ${JSON.stringify(value?.provider)})`);
	return Value.Default(branch, value);
}

function formatErrors(raw: unknown): string {
	const errors = [...Value.Errors(ConfigSchema, raw)];
	// Union branches produce one error per alternative; the deepest paths are the useful ones.
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const e of errors) {
		if (e.keyword === "boolean" || e.keyword === "anyOf") continue;
		const extra = e.keyword === "additionalProperties" ? ` (${(e.params as { additionalProperties?: string[] }).additionalProperties?.join(", ")})` : "";
		const line = `  ${e.instancePath || "/"}: ${e.message}${extra}`;
		if (!seen.has(line)) {
			seen.add(line);
			lines.push(line);
		}
	}
	return lines.slice(0, 15).join("\n");
}

/** Drop `null` values: a YAML key whose entries are all commented out parses as null, meaning "unset". */
function stripNulls(value: unknown): unknown {
	if (Array.isArray(value)) return value.filter((v) => v !== null).map(stripNulls);
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null).map(([k, v]) => [k, stripNulls(v)]));
	}
	return value;
}

/** Validate an already-parsed config object, applying defaults. */
export function buildConfig(raw: unknown, baseDir = process.cwd()): Config {
	const input = (raw && typeof raw === "object" ? stripNulls(raw) : {}) as Record<string, any>;
	input.agent ??= {};
	input.voice ??= {};
	if (input.agent.provider === "openai" && !input.agent.model) {
		throw new ConfigError('agent.provider "openai" needs agent.model: the endpoint\'s model id, e.g. qwen/qwen3.8-27b');
	}

	// Value.Default does not descend into records or unions, so fill those explicitly.
	if (input.mcpServers && typeof input.mcpServers === "object") {
		for (const [k, v] of Object.entries(input.mcpServers)) input.mcpServers[k] = Value.Default(McpServerSchema, v ?? {});
	}
	if (input.voice?.stt) input.voice.stt = defaultUnionVariant("voice.stt", SttSchema, input.voice.stt);
	if (input.voice?.tts) input.voice.tts = defaultUnionVariant("voice.tts", TtsSchema, input.voice.tts);

	const withDefaults = Value.Default(ConfigSchema, input) as Config;
	if (!Value.Check(ConfigSchema, withDefaults)) {
		throw new ConfigError(`Invalid configuration:\n${formatErrors(withDefaults)}`);
	}
	const config = withDefaults;

	const rel = (p: string) => {
		const expanded = expandHome(p);
		return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
	};
	config.agent.workDir = rel(config.agent.workDir);
	config.agent.baseUrl = config.agent.baseUrl.replace(/\/+$/, "");
	for (const engine of [config.voice.stt, config.voice.tts]) if (engine && "baseUrl" in engine) engine.baseUrl = engine.baseUrl.replace(/\/+$/, "");
	if (config.agent.claudeMd !== false) config.agent.claudeMd = config.agent.claudeMd ? rel(config.agent.claudeMd) : BUNDLED_CLAUDE_MD;
	config.voice.wakeWord.modelDir = rel(config.voice.wakeWord.modelDir);
	config.voice.wakeWord.models = config.voice.wakeWord.models.map((m) => (/[/\\]|\.(onnx|tflite)$/.test(m) ? rel(m) : m));

	const ha = config.homeassistant;
	if (ha) {
		ha.url = ha.url.replace(/\/+$/, "");
		if (ha.mcp && !config.mcpServers[HA_MCP_SERVER]) {
			const server = Value.Default(McpServerSchema, {
				transport: "auto",
				url: `${ha.url}${ha.mcpPath}`,
				headers: { Authorization: `Bearer ${ha.token}` },
				includePrompts: true,
				allow: ha.allow,
				deny: ha.deny,
				confirm: ha.confirm,
			}) as McpServerConfig;
			config.mcpServers = { [HA_MCP_SERVER]: server, ...config.mcpServers };
		}
	}

	for (const [name, server] of Object.entries(config.mcpServers)) {
		const transport = configuredTransport(server);
		if (transport === "stdio" ? !server.command : !server.url) {
			const needs = transport === "stdio" ? '"command"' : transport === "auto" ? 'either "url" (http/sse) or "command" (stdio)' : '"url"';
			throw new ConfigError(`mcpServers.${name}: transport "${transport}" needs ${needs}`);
		}
	}
	return config;
}

function loadDotEnv(dir: string): void {
	const file = resolve(dir, ".env");
	if (existsSync(file)) {
		// Existing environment variables win over the file.
		const before = { ...process.env };
		process.loadEnvFile(file);
		Object.assign(process.env, before);
	}
}

export function findConfigPath(explicit?: string): string | undefined {
	if (explicit) {
		const p = resolve(expandHome(explicit));
		if (!existsSync(p)) throw new ConfigError(`Config file not found: ${p}`);
		return p;
	}
	if (process.env.CASA_CONFIG) return findConfigPath(process.env.CASA_CONFIG);
	return DEFAULT_CONFIG_PATHS.map((p) => resolve(expandHome(p))).find((p) => existsSync(p));
}

export function loadConfig(explicitPath?: string): LoadedConfig {
	const path = findConfigPath(explicitPath);
	const baseDir = path ? dirname(path) : process.cwd();
	loadDotEnv(process.cwd());
	if (baseDir !== process.cwd()) loadDotEnv(baseDir);

	let raw: unknown = {};
	if (path) {
		try {
			raw = parseYaml(readFileSync(path, "utf8")) ?? {};
		} catch (err) {
			throw new ConfigError(`Failed to parse ${path}: ${(err as Error).message}`);
		}
	}
	return { config: buildConfig(interpolateEnv(raw), baseDir), path, baseDir };
}
