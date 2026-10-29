import { type FauxProviderRegistration, fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "@mariozechner/pi-ai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HomeAgent, trimToRecentTurns } from "../src/agent/home-agent.js";
import { buildConfig } from "../src/config/load.js";
import type { Config } from "../src/config/schema.js";
import { McpManager } from "../src/mcp/manager.js";
import { setLogLevel } from "../src/util/log.js";
import { HA_TOKEN, startMockHomeAssistant } from "./helpers/mock-ha.js";

setLogLevel("silent");

let ha: Awaited<ReturnType<typeof startMockHomeAssistant>>;
let faux: FauxProviderRegistration;

beforeAll(async () => {
	ha = await startMockHomeAssistant();
});
afterAll(async () => {
	await ha.close();
});
beforeEach(() => {
	faux = registerFauxProvider({ models: [{ id: "primary" }, { id: "backup" }] });
	ha.calls.length = 0;
	ha.devices["kitchen lights"] = "on";
});
afterEach(() => faux.unregister());

function makeConfig(extra: Record<string, unknown> = {}, ha_: Record<string, unknown> = {}): Config {
	const model = (id: string) => ({ provider: "faux", id, api: faux.api, baseUrl: "http://faux.invalid" });
	return buildConfig({
		homeassistant: { url: ha.url, token: HA_TOKEN, ...ha_ },
		agent: { model: model("primary"), ...extra },
	});
}

async function makeAgent(config: Config, confirm?: () => Promise<boolean>) {
	const mcp = new McpManager(config.mcpServers);
	const status = await mcp.connectAll();
	expect(status.every((s) => !s.error)).toBe(true);
	return { mcp, agent: new HomeAgent({ config, mcp, mode: "voice", confirm }) };
}

describe("HomeAgent with Home Assistant MCP", () => {
	it("discovers HA tools and folds the Assist prompt into the system prompt", async () => {
		const { mcp, agent } = await makeAgent(makeConfig());
		expect(agent.tools.map((t) => t.name).sort()).toEqual(["GetLiveContext", "HassBroadcast", "HassTurnOff", "HassTurnOn"]);
		faux.setResponses([fauxAssistantMessage("Hi!")]);
		await agent.ask("hello");
		expect(agent.agent.state.systemPrompt).toContain("You are a voice assistant for Home Assistant");
		expect(agent.agent.state.systemPrompt).toContain("spoken aloud");
		await mcp.closeAll();
	});

	it("turns off the lights through an MCP tool call", async () => {
		const { mcp, agent } = await makeAgent(makeConfig());
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("HassTurnOff", { name: "kitchen lights" })], { stopReason: "toolUse" }),
			(ctx) => {
				const result = ctx.messages.at(-1) as any;
				expect(result.role).toBe("toolResult");
				expect(result.content[0].text).toContain("success");
				return fauxAssistantMessage("Done, the kitchen lights are off.");
			},
		]);
		const res = await agent.ask("hey casa turn off the kitchen lights");
		expect(res.error).toBeUndefined();
		expect(res.text).toBe("Done, the kitchen lights are off.");
		expect(res.toolCalls).toEqual([{ name: "HassTurnOff", isError: false }]);
		expect(ha.calls).toEqual([{ name: "HassTurnOff", args: { name: "kitchen lights" } }]);
		expect(ha.devices["kitchen lights"]).toBe("off");
		await mcp.closeAll();
	});

	it("reports MCP tool errors to the model as tool errors", async () => {
		const { mcp, agent } = await makeAgent(makeConfig());
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("HassTurnOn", { name: "garage" })], { stopReason: "toolUse" }),
			(ctx) => {
				const result = ctx.messages.at(-1) as any;
				expect(result.isError).toBe(true);
				expect(result.content[0].text).toContain("MatchFailedError");
				return fauxAssistantMessage("I couldn't find a device called garage.");
			},
		]);
		const res = await agent.ask("turn on the garage");
		expect(res.toolCalls).toEqual([{ name: "HassTurnOn", isError: true }]);
		await mcp.closeAll();
	});

	it("hides denied tools from the model", async () => {
		const { mcp, agent } = await makeAgent(makeConfig({}, { deny: ["HassBroadcast"], allow: ["Hass*", "GetLiveContext"] }));
		expect(agent.tools.map((t) => t.name)).not.toContain("HassBroadcast");
		expect(agent.tools).toHaveLength(3);
		await mcp.closeAll();
	});

	it("blocks confirm-tools when the user says no, and runs them when the user says yes", async () => {
		const config = makeConfig({}, { confirm: ["HassTurnOn"] });
		let answer = false;
		const asked: string[] = [];
		const { mcp, agent } = await makeAgent(config, async () => {
			asked.push("asked");
			return answer;
		});
		const script = () => [
			fauxAssistantMessage([fauxToolCall("HassTurnOn", { name: "front door" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		];

		faux.setResponses(script());
		await agent.ask("unlock the front door");
		expect(asked).toHaveLength(1);
		expect(ha.calls).toHaveLength(0);
		const blocked = agent.agent.state.messages.find((m: any) => m.role === "toolResult") as any;
		expect(blocked.isError).toBe(true);
		expect(blocked.content[0].text).toContain("did not confirm");

		answer = true;
		faux.setResponses(script());
		await agent.ask("unlock the front door");
		expect(ha.calls.map((c) => c.name)).toEqual(["HassTurnOn"]);
		await mcp.closeAll();
	});

	it("enforces the per-request tool call budget", async () => {
		const { mcp, agent } = await makeAgent(makeConfig({ maxToolCalls: 2 }));
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("GetLiveContext", {}), fauxToolCall("GetLiveContext", {}), fauxToolCall("GetLiveContext", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Here is the state."),
		]);
		const res = await agent.ask("what's on?");
		expect(ha.calls).toHaveLength(2);
		expect(res.toolCalls.filter((c) => c.isError)).toHaveLength(1);
		await mcp.closeAll();
	});

	it("falls back to the next model when the primary fails", async () => {
		const config = makeConfig({ fallbackModels: [{ provider: "faux", id: "backup", api: faux.api, baseUrl: "http://faux.invalid" }] });
		const { mcp, agent } = await makeAgent(config);
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }),
			(_ctx, _opts, _state, model) => fauxAssistantMessage(`answered by ${model.id}`),
		]);
		const res = await agent.ask("hello");
		expect(res.error).toBeUndefined();
		expect(res.text).toBe("answered by backup");
		expect(res.model).toBe("faux/backup");
		// The next request goes to the primary again.
		faux.setResponses([(_c, _o, _s, model) => fauxAssistantMessage(model.id)]);
		expect((await agent.ask("again")).text).toBe("primary");
		await mcp.closeAll();
	});

	it("rolls back failed exchanges and reports the error", async () => {
		const { mcp, agent } = await makeAgent(makeConfig());
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" })]);
		const res = await agent.ask("hello");
		expect(res.error).toBe("boom");
		expect(agent.agent.state.messages).toHaveLength(0);
		await mcp.closeAll();
	});

	it("keeps context between turns and forgets it after the conversation timeout", async () => {
		const { mcp, agent } = await makeAgent(makeConfig({ conversationTimeoutSec: 0.05 }));
		faux.setResponses([fauxAssistantMessage([fauxText("first")]), (ctx) => fauxAssistantMessage(`saw ${ctx.messages.length} messages`)]);
		await agent.ask("one");
		expect((await agent.ask("two")).text).toBe("saw 3 messages");
		await new Promise((r) => setTimeout(r, 80));
		faux.setResponses([(ctx) => fauxAssistantMessage(`saw ${ctx.messages.length} messages`)]);
		expect((await agent.ask("three")).text).toBe("saw 1 messages");
		await mcp.closeAll();
	});
});

describe("trimToRecentTurns", () => {
	it("keeps the last N user turns with their tool traffic", () => {
		const msgs = [
			{ role: "user", content: "a" },
			{ role: "assistant", content: [] },
			{ role: "user", content: "b" },
			{ role: "assistant", content: [] },
			{ role: "toolResult", content: [] },
			{ role: "assistant", content: [] },
			{ role: "user", content: "c" },
		] as any[];
		expect(trimToRecentTurns(msgs, 2).map((m) => m.content)).toEqual(["b", [], [], [], "c"]);
		expect(trimToRecentTurns(msgs, 10)).toHaveLength(7);
	});
});

describe("multiple MCP servers", () => {
	it("prefixes tool names per server, applies per-server policy and talks stdio", async () => {
		const config = buildConfig({
			homeassistant: { url: ha.url, token: HA_TOKEN },
			mcpServers: {
				weather: {
					command: process.execPath,
					args: ["--import", "tsx", new URL("./helpers/stdio-server.ts", import.meta.url).pathname],
					env: { WEATHER_CITY: "Rome" },
					deny: ["admin*"],
				},
			},
		});
		const mcp = new McpManager(config.mcpServers);
		const status = await mcp.connectAll();
		expect(status).toEqual([
			{ name: "homeassistant", tools: 4 },
			{ name: "weather", tools: 2 },
		]);
		const names = mcp.getTools().map((t) => t.name);
		expect(names).toContain("homeassistant_HassTurnOn");
		expect(names).toContain("weather_forecast");
		expect(names).not.toContain("weather_admin_reset");
		expect(mcp.getContext()).toContainEqual({ server: "weather", text: "Weather data for the home's location." });
		const forecast = mcp.getTools().find((t) => t.name === "weather_forecast")!;
		const out = await forecast.execute("1", { days: 3 });
		expect(out.content[0]).toEqual({ type: "text", text: "Sunny for 3 day(s), env=Rome" });
		await mcp.closeAll();
	}, 20000);

	it("reports servers that fail to connect without breaking the others", async () => {
		const config = buildConfig({
			homeassistant: { url: ha.url, token: "wrong" },
			mcpServers: { broken: { url: "http://127.0.0.1:1/mcp", timeoutSec: 2 } },
		});
		const mcp = new McpManager(config.mcpServers);
		const status = await mcp.connectAll();
		expect(status.every((s) => s.error)).toBe(true);
		expect(mcp.getTools()).toEqual([]);
		await mcp.closeAll();
	}, 20000);
});
