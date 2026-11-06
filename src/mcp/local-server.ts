import { randomBytes } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createLogger } from "../util/log.js";

const log = createLogger("mcp-local");

export interface LocalToolResult {
	text: string;
	isError?: boolean;
}

export interface LocalTool {
	name: string;
	description: string;
	inputSchema: object;
	run: (args: Record<string, unknown>) => Promise<LocalToolResult> | LocalToolResult;
}

/**
 * A loopback-only, stateless MCP server (Streamable HTTP) for tools Casa itself provides to
 * Claude Code, such as permission prompts and the dashboard. Requests need a random bearer token.
 */
export class LocalMcpServer {
	readonly token = randomBytes(24).toString("hex");
	private http?: HttpServer;
	url?: string;

	constructor(
		readonly name: string,
		private readonly tools: LocalTool[],
		private readonly version = "1.0.0",
	) {}

	get toolNames(): string[] {
		return this.tools.map((t) => t.name);
	}

	/** The tools themselves, for a backend that calls them in-process instead of over MCP. */
	get definitions(): readonly LocalTool[] {
		return this.tools;
	}

	private makeServer(): Server {
		const server = new Server({ name: this.name, version: this.version }, { capabilities: { tools: {} } });
		server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: this.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as { type: "object" } })),
		}));
		server.setRequestHandler(CallToolRequestSchema, async (req) => {
			const tool = this.tools.find((t) => t.name === req.params.name);
			if (!tool) return { isError: true, content: [{ type: "text", text: `Unknown tool ${req.params.name}` }] };
			try {
				const res = await tool.run((req.params.arguments ?? {}) as Record<string, unknown>);
				return { ...(res.isError ? { isError: true } : {}), content: [{ type: "text", text: res.text }] };
			} catch (err) {
				log.warn(`${this.name}.${tool.name} failed`, err);
				return { isError: true, content: [{ type: "text", text: (err as Error).message }] };
			}
		});
		return server;
	}

	async start(): Promise<string> {
		if (this.url) return this.url;
		this.http = createServer(async (req, res) => {
			if (req.headers.authorization !== `Bearer ${this.token}`) {
				res.writeHead(401).end();
				return;
			}
			if (req.method !== "POST") {
				res.writeHead(405).end();
				return;
			}
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			let body: unknown;
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch {
				res.writeHead(400).end();
				return;
			}
			// Stateless: a fresh server and transport per request.
			const server = this.makeServer();
			const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
			res.on("close", () => {
				void transport.close();
				void server.close();
			});
			await server.connect(transport);
			await transport.handleRequest(req, res, body);
		});
		await new Promise<void>((resolve) => this.http!.listen(0, "127.0.0.1", resolve));
		const { port } = this.http.address() as AddressInfo;
		this.url = `http://127.0.0.1:${port}/mcp`;
		return this.url;
	}

	async close(): Promise<void> {
		const http = this.http;
		this.http = undefined;
		this.url = undefined;
		if (!http) return;
		http.closeAllConnections?.();
		await new Promise<void>((resolve) => http.close(() => resolve()));
	}
}
