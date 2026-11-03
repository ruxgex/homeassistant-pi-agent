import type { AgentConfig, McpServerConfig } from "../config/schema.js";
import { claudeToolName, sanitizeName } from "../mcp/policy.js";

/** Name of the local MCP server Casa runs to answer Claude Code's permission prompts. */
export const APPROVAL_SERVER = "casa_approval";
export const APPROVAL_TOOL = "approve";
export const APPROVAL_TOOL_NAME = claudeToolName(APPROVAL_SERVER, APPROVAL_TOOL);

type ClaudeMcpServer =
	| { type: "stdio"; command: string; args: string[]; env?: Record<string, string> }
	| { type: "http" | "sse"; url: string; headers?: Record<string, string> };

/**
 * Translate Casa's `mcpServers` into a Claude Code `--mcp-config` document.
 * `transports` holds the transport Casa found working for servers configured as `auto`.
 */
export function buildMcpConfig(
	servers: Record<string, McpServerConfig>,
	transports: Record<string, "http" | "sse" | "stdio"> = {},
	approval?: { url: string; token: string },
): { mcpServers: Record<string, ClaudeMcpServer> } {
	const out: Record<string, ClaudeMcpServer> = {};
	for (const [name, cfg] of Object.entries(servers)) {
		if (!cfg.enabled) continue;
		let kind = cfg.transport && cfg.transport !== "auto" ? cfg.transport : cfg.command ? "stdio" : (transports[name] ?? "http");
		if (kind === "stdio" && !cfg.command) kind = "http";
		out[sanitizeName(name)] =
			kind === "stdio"
				? { type: "stdio", command: cfg.command!, args: cfg.args ?? [], ...(cfg.env ? { env: cfg.env } : {}) }
				: { type: kind, url: cfg.url!, ...(cfg.headers ? { headers: cfg.headers } : {}) };
	}
	if (approval) {
		out[APPROVAL_SERVER] = { type: "http", url: approval.url, headers: { Authorization: `Bearer ${approval.token}` } };
	}
	return { mcpServers: out };
}

export interface ClaudeArgsOptions {
	agent: AgentConfig;
	/** Overrides `agent.model` (e.g. `/model sonnet` in chat). */
	model?: string;
	systemPrompt: string;
	mcpConfigPath: string;
	allowedTools: string[];
	disallowedTools: string[];
	/** Route permission prompts (confirm tools) to Casa's approval server instead of denying them. */
	usePermissionTool: boolean;
	resume?: string;
	streamText?: boolean;
}

/** Command-line arguments for one headless `claude -p` run. The prompt itself goes to stdin. */
export function buildClaudeArgs(o: ClaudeArgsOptions): string[] {
	const args = [
		"-p",
		"--output-format",
		"stream-json",
		"--verbose",
		"--model",
		o.model ?? o.agent.model,
		"--max-turns",
		String(o.agent.maxTurns),
		"--system-prompt",
		o.systemPrompt,
		"--mcp-config",
		o.mcpConfigPath,
		// Only Casa's MCP servers, no built-in tools (no shell or file access), and no user or
		// project settings that could grant extra permissions.
		"--strict-mcp-config",
		"--tools",
		"",
		"--setting-sources",
		"",
	];
	if (o.streamText) args.push("--include-partial-messages");
	if (o.agent.fallbackModels.length) args.push("--fallback-model", o.agent.fallbackModels.join(","));
	if (o.agent.effort) args.push("--effort", o.agent.effort);
	if (o.allowedTools.length) args.push("--allowedTools", o.allowedTools.join(","));
	if (o.disallowedTools.length) args.push("--disallowedTools", o.disallowedTools.join(","));
	if (o.usePermissionTool) args.push("--permission-prompt-tool", APPROVAL_TOOL_NAME);
	else args.push("--permission-prompts", "none");
	if (o.resume) args.push("--resume", o.resume);
	args.push(...o.agent.extraArgs);
	return args;
}

// ── stream-json events (the subset Casa uses) ──────────────────────────────

export interface ContentBlock {
	type: string;
	text?: string;
	id?: string;
	name?: string;
	input?: unknown;
	tool_use_id?: string;
	is_error?: boolean;
	content?: string | { type: string; text?: string }[];
}

export interface SystemEvent {
	type: "system";
	subtype: string;
	session_id?: string;
	model?: string;
	tools?: string[];
	mcp_servers?: { name: string; status: string }[];
}

export interface MessageEvent {
	type: "assistant" | "user";
	message: { content: ContentBlock[] | string };
	session_id?: string;
}

export interface StreamEvent {
	type: "stream_event";
	event: { type: string; delta?: { type: string; text?: string } };
}

export interface ResultEvent {
	type: "result";
	subtype: string;
	is_error?: boolean;
	result?: string;
	session_id?: string;
	num_turns?: number;
	errors?: string[];
	permission_denials?: { tool_name: string; tool_input: unknown }[];
}

export type ClaudeEvent = SystemEvent | MessageEvent | StreamEvent | ResultEvent;

export function resultText(block: ContentBlock): string {
	if (typeof block.content === "string") return block.content;
	if (Array.isArray(block.content)) return block.content.map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`)).join("\n");
	return "";
}
