import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	GetPromptRequestSchema,
	ListPromptsRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export const HA_TOKEN = "test-token";

const targetSchema = {
	type: "object",
	properties: {
		name: { type: "string", description: "Device name" },
		area: { type: "string", description: "Area name" },
		domain: { type: "array", items: { type: "string" } },
	},
};

/**
 * A tiny stand-in for Home Assistant's MCP server (`/api/mcp`): Assist-style tools with plain
 * JSON Schema, an "Assist" prompt, and bearer-token auth.
 */
export async function startMockHomeAssistant() {
	const devices: Record<string, "on" | "off"> = { "kitchen lights": "on", "living room lamp": "off", "front door": "off" };
	const calls: { name: string; args: Record<string, unknown> }[] = [];

	const makeServer = () => {
		const server = new Server({ name: "home-assistant", version: "2026.10.0" }, { capabilities: { tools: {}, prompts: {} } });
		server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: [
				{ name: "HassTurnOn", description: "Turns on/opens a device or entity", inputSchema: targetSchema },
				{ name: "HassTurnOff", description: "Turns off/closes a device or entity", inputSchema: targetSchema },
				{ name: "GetLiveContext", description: "Provides real-time information about the CURRENT state of devices", inputSchema: { type: "object", properties: {} } },
				{ name: "HassBroadcast", description: "Broadcast a message through the home", inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] } },
			],
		}));
		server.setRequestHandler(CallToolRequestSchema, async (req) => {
			const args = (req.params.arguments ?? {}) as Record<string, unknown>;
			calls.push({ name: req.params.name, args });
			const name = String(args.name ?? "").toLowerCase();
			switch (req.params.name) {
				case "GetLiveContext":
					return { content: [{ type: "text", text: Object.entries(devices).map(([n, s]) => `- ${n}: ${s}`).join("\n") }] };
				case "HassTurnOn":
				case "HassTurnOff": {
					if (!(name in devices)) return { isError: true, content: [{ type: "text", text: `MatchFailedError: no device named ${name}` }] };
					devices[name] = req.params.name === "HassTurnOn" ? "on" : "off";
					return { content: [{ type: "text", text: JSON.stringify({ success: true, targets: [name] }) }] };
				}
				default:
					return { content: [{ type: "text", text: "ok" }] };
			}
		});
		server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [{ name: "Assist", description: "Default prompt" }] }));
		server.setRequestHandler(GetPromptRequestSchema, async () => ({
			messages: [{ role: "assistant", content: { type: "text", text: "You are a voice assistant for Home Assistant. Answer in plain text." } }],
		}));
		return server;
	};

	const http: HttpServer = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${HA_TOKEN}`) {
			res.writeHead(401).end("Unauthorized");
			return;
		}
		if (!req.url?.startsWith("/api/mcp")) {
			res.writeHead(404).end();
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		// Stateless mode, like HA: a fresh server + transport per request.
		const server = makeServer();
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.on("close", () => {
			void transport.close();
			void server.close();
		});
		await server.connect(transport);
		await transport.handleRequest(req, res, body);
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	const { port } = http.address() as AddressInfo;

	return {
		url: `http://127.0.0.1:${port}`,
		devices,
		calls,
		close: () => new Promise<void>((resolve) => http.close(() => resolve())),
	};
}
