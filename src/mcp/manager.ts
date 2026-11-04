import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ImageContent, TextContent } from "@mariozechner/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpError, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig } from "../config/schema.js";
import { createLogger } from "../util/log.js";
import { decideTool, sanitizeToolName, type ToolDecision } from "./policy.js";

const log = createLogger("mcp");

const CLIENT_INFO = { name: "homeassistant-pi-agent", version: "0.1.0" };

/** Metadata attached to every MCP-backed tool so the agent can apply policy and show friendly labels. */
export interface McpToolMeta {
	server: string;
	/** Tool name as the MCP server knows it. */
	remoteName: string;
	decision: ToolDecision;
}

export type McpAgentTool = AgentTool & { mcp: McpToolMeta };

interface RemoteTool {
	name: string;
	title?: string;
	description?: string;
	inputSchema: Record<string, unknown>;
	annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean };
}

interface McpContent {
	type: string;
	text?: string;
	data?: string;
	mimeType?: string;
	resource?: { uri?: string; text?: string; mimeType?: string };
	uri?: string;
	name?: string;
}

/** Convert an MCP `tools/call` result into pi tool result content. */
export function convertCallResult(result: { content?: unknown; structuredContent?: unknown; isError?: boolean; toolResult?: unknown }): {
	content: (TextContent | ImageContent)[];
	isError: boolean;
} {
	const out: (TextContent | ImageContent)[] = [];
	const items = Array.isArray(result.content) ? (result.content as McpContent[]) : [];
	for (const item of items) {
		if (item.type === "text" && typeof item.text === "string") {
			out.push({ type: "text", text: item.text });
		} else if (item.type === "image" && item.data && item.mimeType) {
			out.push({ type: "image", data: item.data, mimeType: item.mimeType });
		} else if (item.type === "resource" && item.resource) {
			out.push({ type: "text", text: item.resource.text ?? `[resource ${item.resource.uri ?? ""}]` });
		} else if (item.type === "resource_link") {
			out.push({ type: "text", text: `[resource ${item.name ?? ""} ${item.uri ?? ""}]` });
		} else if (item.type === "audio") {
			out.push({ type: "text", text: "[audio content omitted]" });
		}
	}
	if (out.length === 0 && result.structuredContent !== undefined) {
		out.push({ type: "text", text: JSON.stringify(result.structuredContent) });
	}
	if (out.length === 0 && result.toolResult !== undefined) {
		out.push({ type: "text", text: JSON.stringify(result.toolResult) });
	}
	if (out.length === 0) out.push({ type: "text", text: "(no output)" });
	return { content: out, isError: result.isError === true };
}

/** One connected MCP server. Reconnects lazily if the connection drops (e.g. Home Assistant restarts). */
export class McpConnection {
	private client?: Client;
	private connecting?: Promise<Client>;
	tools: RemoteTool[] = [];
	prompts: string[] = [];
	instructions?: string;
	/** Message of the last failed connection attempt, cleared on success. */
	lastError?: string;
	onToolsChanged?: () => void;

	constructor(
		readonly name: string,
		readonly config: McpServerConfig,
	) {}

	get connected(): boolean {
		return this.client !== undefined;
	}

	private transportKind(): "http" | "sse" | "stdio" | "auto" {
		if (this.config.transport) return this.config.transport;
		if (this.config.command) return "stdio";
		return "auto";
	}

	private makeTransport(kind: "http" | "sse" | "stdio"): Transport {
		if (kind === "stdio") {
			if (!this.config.command) throw new Error(`MCP server ${this.name}: stdio transport needs "command"`);
			const env = { ...(process.env as Record<string, string>), ...this.config.env };
			const transport = new StdioClientTransport({
				command: this.config.command,
				args: this.config.args ?? [],
				env,
				cwd: this.config.cwd,
				stderr: "pipe",
			});
			transport.stderr?.on("data", (chunk: Buffer) => log.debug(`${this.name} stderr: ${chunk.toString().trimEnd()}`));
			return transport;
		}
		if (!this.config.url) throw new Error(`MCP server ${this.name}: ${kind} transport needs "url"`);
		const url = new URL(this.config.url);
		const requestInit: RequestInit = { headers: this.config.headers ?? {} };
		return kind === "http" ? new StreamableHTTPClientTransport(url, { requestInit }) : new SSEClientTransport(url, { requestInit });
	}

	private async openClient(): Promise<Client> {
		const kind = this.transportKind();
		const attempts: ("http" | "sse" | "stdio")[] = kind === "auto" ? ["http", "sse"] : [kind];
		let lastError: unknown;
		for (const attempt of attempts) {
			const client = new Client(CLIENT_INFO, { capabilities: {} });
			try {
				await client.connect(this.makeTransport(attempt), { timeout: this.config.timeoutSec * 1000 });
				log.debug(`${this.name}: connected via ${attempt}`);
				client.onclose = () => {
					if (this.client === client) {
						log.warn(`${this.name}: connection closed, will reconnect on next use`);
						this.client = undefined;
					}
				};
				client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
					await this.refreshTools(client).catch((err) => log.warn(`${this.name}: failed to refresh tools`, err));
					this.onToolsChanged?.();
				});
				return client;
			} catch (err) {
				lastError = err;
				await client.close().catch(() => {});
				if (attempts.length > 1) log.debug(`${this.name}: ${attempt} transport failed (${(err as Error).message})`);
			}
		}
		throw new Error(`MCP server ${this.name}: could not connect: ${(lastError as Error)?.message ?? lastError}`);
	}

	async connect(): Promise<Client> {
		if (this.client) return this.client;
		this.connecting ??= (async () => {
			try {
				const client = await this.openClient();
				this.instructions = client.getInstructions();
				await this.refreshTools(client);
				if (this.config.includePrompts) await this.loadPrompts(client);
				this.client = client;
				return client;
			} finally {
				this.connecting = undefined;
			}
		})();
		return this.connecting;
	}

	private async refreshTools(client: Client): Promise<void> {
		const tools: RemoteTool[] = [];
		let cursor: string | undefined;
		do {
			const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: this.config.timeoutSec * 1000 });
			tools.push(...(page.tools as RemoteTool[]));
			cursor = page.nextCursor;
		} while (cursor);
		this.tools = tools;
	}

	private async loadPrompts(client: Client): Promise<void> {
		if (!client.getServerCapabilities()?.prompts) return;
		const prompts: string[] = [];
		try {
			const { prompts: list } = await client.listPrompts();
			for (const p of list) {
				// Only argument-free prompts can be embedded statically.
				if (p.arguments?.some((a) => a.required)) continue;
				const res = await client.getPrompt({ name: p.name });
				for (const m of res.messages) {
					const c = m.content as McpContent;
					if (c.type === "text" && c.text) prompts.push(c.text);
				}
			}
		} catch (err) {
			log.warn(`${this.name}: failed to load prompts`, (err as Error).message);
		}
		this.prompts = prompts;
	}

	async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
		const run = async () => {
			const client = await this.connect();
			return client.callTool({ name, arguments: args }, undefined, { timeout: this.config.timeoutSec * 1000, signal });
		};
		try {
			return await run();
		} catch (err) {
			// JSON-RPC errors (bad arguments, timeouts) come from a live server: don't retry those.
			// Anything else is a transport failure, e.g. Home Assistant restarted: reconnect once.
			if (signal?.aborted || err instanceof McpError) throw err;
			log.info(`${this.name}: ${(err as Error).message}; reconnecting and retrying ${name}`);
			await this.close();
			return run();
		}
	}

	async close(): Promise<void> {
		const client = this.client;
		this.client = undefined;
		await client?.close().catch(() => {});
	}
}

/**
 * Connects to every configured MCP server and exposes their tools to the agent,
 * filtered by each server's allow/deny/confirm policy.
 */
export class McpManager {
	readonly connections: McpConnection[];
	private readonly usePrefix: boolean;
	onToolsChanged?: () => void;

	constructor(servers: Record<string, McpServerConfig>) {
		const enabled = Object.entries(servers).filter(([, c]) => c.enabled);
		this.usePrefix = enabled.length > 1;
		this.connections = enabled.map(([name, cfg]) => {
			const conn = new McpConnection(name, cfg);
			conn.onToolsChanged = () => this.onToolsChanged?.();
			return conn;
		});
	}

	/** Connect to all servers in parallel. Servers that fail are reported but don't stop the others. */
	async connectAll(): Promise<{ name: string; error?: string; tools: number }[]> {
		return Promise.all(
			this.connections.map(async (c) => {
				try {
					await c.connect();
					c.lastError = undefined;
					return { name: c.name, tools: c.tools.length };
				} catch (err) {
					c.lastError = (err as Error).message;
					log.error((err as Error).message);
					return { name: c.name, tools: 0, error: (err as Error).message };
				}
			}),
		);
	}

	private prefixFor(conn: McpConnection): string {
		if (conn.config.prefix !== undefined) return conn.config.prefix;
		return this.usePrefix ? `${conn.name}_` : "";
	}

	/** Build pi agent tools for every allowed MCP tool. */
	getTools(): McpAgentTool[] {
		const tools: McpAgentTool[] = [];
		const seen = new Set<string>();
		for (const conn of this.connections) {
			for (const remote of conn.tools) {
				const decision = decideTool(remote.name, conn.config);
				if (decision === "deny") continue;
				let name = sanitizeToolName(`${this.prefixFor(conn)}${remote.name}`);
				if (seen.has(name)) name = sanitizeToolName(`${conn.name}_${remote.name}`);
				if (seen.has(name)) {
					log.warn(`Skipping duplicate tool name ${name} from ${conn.name}`);
					continue;
				}
				seen.add(name);
				tools.push(this.toAgentTool(conn, remote, name, decision));
			}
		}
		return tools;
	}

	private toAgentTool(conn: McpConnection, remote: RemoteTool, name: string, decision: ToolDecision): McpAgentTool {
		const schema = remote.inputSchema && typeof remote.inputSchema === "object" ? remote.inputSchema : { type: "object", properties: {} };
		return {
			name,
			label: remote.annotations?.title ?? remote.title ?? remote.name,
			description: remote.description || remote.name,
			// MCP tools publish plain JSON Schema; pi-ai validates JSON Schema as well as TypeBox schemas.
			parameters: { type: "object", properties: {}, ...schema } as any,
			mcp: { server: conn.name, remoteName: remote.name, decision },
			execute: async (_id, params, signal): Promise<AgentToolResult<McpToolMeta>> => {
				const result = await conn.callTool(remote.name, (params ?? {}) as Record<string, unknown>, signal);
				const { content, isError } = convertCallResult(result as any);
				if (isError) {
					throw new Error(content.map((c) => (c.type === "text" ? c.text : "")).join("\n") || "Tool failed");
				}
				return { content, details: { server: conn.name, remoteName: remote.name, decision } };
			},
		};
	}

	/** Server instructions and prompts to fold into the system prompt. */
	getContext(): { server: string; text: string }[] {
		const out: { server: string; text: string }[] = [];
		for (const conn of this.connections) {
			if (conn.instructions) out.push({ server: conn.name, text: conn.instructions });
			for (const p of conn.prompts) out.push({ server: conn.name, text: p });
		}
		return out;
	}

	async closeAll(): Promise<void> {
		await Promise.all(this.connections.map((c) => c.close()));
	}
}
