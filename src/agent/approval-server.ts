import { randomBytes } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createLogger } from "../util/log.js";
import { APPROVAL_TOOL } from "./claude-cli.js";

const log = createLogger("approval");

export type ApprovalDecision = { behavior: "allow"; updatedInput: unknown } | { behavior: "deny"; message: string };

/** Decides whether Claude Code may run `toolName` with `input`. */
export type ApprovalHandler = (toolName: string, input: unknown) => Promise<ApprovalDecision>;

/**
 * A loopback-only MCP server with one tool that Claude Code calls through `--permission-prompt-tool`
 * whenever a tool is neither allowed nor denied up front. That is how "confirm" tools get a spoken
 * yes/no in the middle of a `claude -p` run. Requests need a random per-process bearer token.
 */
export class ApprovalServer {
	readonly token = randomBytes(24).toString("hex");
	private http?: HttpServer;
	url?: string;

	constructor(private readonly handler: ApprovalHandler) {}

	private makeServer(): Server {
		const server = new Server({ name: "casa-approval", version: "0.2.0" }, { capabilities: { tools: {} } });
		server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: [
				{
					name: APPROVAL_TOOL,
					description: "Asks the user whether a tool call may run.",
					inputSchema: {
						type: "object",
						properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } },
						required: ["tool_name", "input"],
					},
				},
			],
		}));
		server.setRequestHandler(CallToolRequestSchema, async (req) => {
			const args = (req.params.arguments ?? {}) as { tool_name?: string; input?: unknown };
			let decision: ApprovalDecision;
			try {
				decision = await this.handler(String(args.tool_name ?? ""), args.input ?? {});
			} catch (err) {
				log.warn("Approval failed", err);
				decision = { behavior: "deny", message: "The approval check failed, so the action was not performed." };
			}
			return { content: [{ type: "text", text: JSON.stringify(decision) }] };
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
		if (http) await new Promise<void>((resolve) => http.close(() => resolve()));
	}
}
