// A minimal stdio MCP server used to test multi-server setups (e.g. a weather or calendar MCP next to HA).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "weather", version: "1.0.0" }, { capabilities: { tools: {} }, instructions: "Weather data for the home's location." });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: [
		{ name: "forecast", description: "Weather forecast", inputSchema: { type: "object", properties: { days: { type: "integer" } } } },
		{ name: "admin.reset", description: "Dangerous", inputSchema: { type: "object", properties: {} } },
	],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => ({
	content: [{ type: "text", text: `Sunny for ${(req.params.arguments as { days?: number })?.days ?? 1} day(s), env=${process.env.WEATHER_CITY}` }],
}));
await server.connect(new StdioServerTransport());
