import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpError, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig } from "../config/schema.js";
import { createLogger } from "../util/log.js";
import { claudeToolName, decideTool, type ToolDecision } from "./policy.js";

const log = createLogger("mcp");

const CLIENT_INFO = { name: "casa", version: "0.2.0" };

/** One MCP tool as Claude Code sees it, with the policy decision for it. */
export interface ToolInfo {
	/** Name Claude Code gives the tool: `mcp__<server>__<tool>`. */
	name: string;
	server: string;
	/** Tool name as the MCP server knows it. */
	remoteName: string;
	label: string;
	description: string;
	/** JSON Schema of the tool's arguments. */
	inputSchema: Record<string, unknown>;
	decision: ToolDecision;
}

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

/**
 * One connected MCP server, used to discover tools, server instructions and prompts. Claude Code
 * opens its own connection to make tool calls; the OpenAI-compatible backend calls through this one.
 */
export class McpConnection {
	private client?: Client;
	private connecting?: Promise<Client>;
	/** Transport that worked, so Claude Code can be told which one to use when the config says `auto`. */
	resolvedTransport?: "http" | "sse" | "stdio";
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
				this.resolvedTransport = attempt;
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

	/** Call a tool directly (Casa uses this to prefetch Home Assistant's live context). Returns its text output. */
	async callTool(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<{ text: string; isError: boolean }> {
		const run = async () => {
			const client = await this.connect();
			return client.callTool({ name, arguments: args }, undefined, { timeout: this.config.timeoutSec * 1000, signal });
		};
		let res: Awaited<ReturnType<typeof run>>;
		try {
			res = await run();
		} catch (err) {
			// JSON-RPC errors come from a live server: don't retry those. Anything else is a transport
			// failure, e.g. Home Assistant restarted: reconnect once.
			if (signal?.aborted || err instanceof McpError) throw err;
			await this.close();
			res = await run();
		}
		const content = Array.isArray(res.content) ? (res.content as McpContent[]) : [];
		const text = content.map((c) => (c.type === "text" ? (c.text ?? "") : c.type === "resource" ? (c.resource?.text ?? "") : "")).join("\n");
		return { text: text || (res.structuredContent ? JSON.stringify(res.structuredContent) : ""), isError: res.isError === true };
	}

	async close(): Promise<void> {
		const client = this.client;
		this.client = undefined;
		await client?.close().catch(() => {});
	}
}

/**
 * Connects to every configured MCP server to discover their tools and apply each
 * server's allow/deny/confirm policy.
 */
export class McpManager {
	readonly connections: McpConnection[];
	onToolsChanged?: () => void;

	constructor(servers: Record<string, McpServerConfig>) {
		const enabled = Object.entries(servers).filter(([, c]) => c.enabled);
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

	/** Every discovered tool, denied ones included, with its policy decision. */
	listTools(): ToolInfo[] {
		return this.connections.flatMap((conn) =>
			conn.tools.map((remote) => ({
				name: claudeToolName(conn.name, remote.name),
				server: conn.name,
				remoteName: remote.name,
				label: remote.annotations?.title ?? remote.title ?? remote.name,
				description: remote.description || remote.name,
				inputSchema: remote.inputSchema,
				decision: decideTool(remote.name, conn.config),
			})),
		);
	}

	/** Tools the agent may use (allowed or needing confirmation). */
	getTools(): ToolInfo[] {
		return this.listTools().filter((t) => t.decision !== "deny");
	}

	connection(server: string): McpConnection | undefined {
		return this.connections.find((c) => c.name === server);
	}

	/** Transport per server for Claude Code's MCP config, as discovered when connecting. */
	resolvedTransports(): Record<string, "http" | "sse" | "stdio"> {
		return Object.fromEntries(this.connections.filter((c) => c.resolvedTransport).map((c) => [c.name, c.resolvedTransport!]));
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
