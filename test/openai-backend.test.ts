import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ConfirmHandler, ToolEvent } from "../src/agent/backend.js";
import { HomeAgent } from "../src/agent/home-agent.js";
import { assignToolNames, thinkingFilter, trimHistory, wireSchema } from "../src/agent/openai-backend.js";
import { buildConfig, ConfigError } from "../src/config/load.js";
import { LocalMcpServer } from "../src/mcp/local-server.js";
import { McpManager } from "../src/mcp/manager.js";
import { openAiApiKey } from "../src/util/api-key.js";
import { setLogLevel } from "../src/util/log.js";
import { HA_TOKEN, startMockHomeAssistant } from "./helpers/mock-ha.js";

setLogLevel("silent");

const TURN_OFF = "mcp__homeassistant__HassTurnOff";
/** What the model sees and calls. */
const WIRE_TURN_OFF = "HassTurnOff";

interface Step {
	text?: string;
	calls?: { name: string; args: unknown }[];
	status?: number;
	message?: string;
	/** Never answer, until the client gives up. */
	hang?: boolean;
}

/** A scripted OpenAI-compatible `/chat/completions`, streaming like the real thing. */
class FakeModel {
	script: Step[] = [];
	requests: { auth?: string; body: any }[] = [];
	private server!: Server;
	url = "";

	async start() {
		this.server = createServer((req, res) => {
			let raw = "";
			req.on("data", (d) => (raw += d));
			req.on("end", () => {
				this.requests.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
				const step = this.script.shift() ?? { text: "ok" };
				if (step.hang) return;
				if (step.status) {
					res.writeHead(step.status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: step.message ?? `boom ${step.status}` } }));
					return;
				}
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				const send = (delta: unknown, finish: string | null = null) =>
					res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
				for (const word of step.text?.match(/\S+\s*/g) ?? []) send({ role: "assistant", content: word });
				(step.calls ?? []).forEach((c, i) => {
					// Split the arguments, as real servers do.
					const args = JSON.stringify(c.args);
					send({ tool_calls: [{ index: i, id: `call_${this.requests.length}_${i}`, type: "function", function: { name: c.name, arguments: args.slice(0, 3) } }] });
					send({ tool_calls: [{ index: i, function: { arguments: args.slice(3) } }] });
				});
				send({}, step.calls ? "tool_calls" : "stop");
				res.end("data: [DONE]\n\n");
			});
		});
		await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
	}

	async close() {
		this.server.closeAllConnections();
		await new Promise((r) => this.server.close(r));
	}
}

let ha: Awaited<ReturnType<typeof startMockHomeAssistant>>;
let model: FakeModel;
let dir: string;
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
	ha = await startMockHomeAssistant();
});
afterAll(async () => {
	await ha.close();
});
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "casa-openai-"));
	model = new FakeModel();
	await model.start();
	ha.calls.length = 0;
	Object.assign(ha.devices, { "kitchen lights": "on", "living room lamp": "off", "front door": "off" });
});
afterEach(async () => {
	for (const c of cleanups.splice(0)) await c();
	await model.close();
	rmSync(dir, { recursive: true, force: true });
});

async function makeAgent(agent: Record<string, unknown> = {}, haCfg: Record<string, unknown> = {}, confirm?: ConfirmHandler) {
	const config = buildConfig({
		homeassistant: { url: ha.url, token: HA_TOKEN, ...haCfg },
		agent: { provider: "openai", baseUrl: model.url, apiKey: "sk-test", model: "test-model", liveContext: false, claudeMd: false, workDir: join(dir, "work"), ...agent },
	});
	const mcp = new McpManager(config.mcpServers);
	await mcp.connectAll();
	const home = new HomeAgent({ config, mcp, mode: "voice", confirm });
	cleanups.push(async () => {
		await home.close();
		await mcp.closeAll();
	});
	return home;
}

const toolNames = (i = 0) => (model.requests[i].body.tools ?? []).map((t: any) => t.function.name) as string[];
const toolOf = (name: string, i = 0) => model.requests[i].body.tools.find((t: any) => t.function.name === name).function;

describe("HomeAgent on an OpenAI-compatible endpoint", () => {
	it("streams a reply and sends the key, prompt, handbook and model", async () => {
		const handbook = join(dir, "handbook.md");
		writeFileSync(handbook, "HOUSE RULES");
		const home = await makeAgent({ claudeMd: handbook });
		model.script = [{ text: "Ciao a tutti" }];
		const deltas: string[] = [];
		const result = await home.ask("ciao", { onTextDelta: (d) => deltas.push(d) });
		expect(result).toEqual({ text: "Ciao a tutti", model: "test-model", toolCalls: [], handledBy: "agent" });
		expect(deltas.join("")).toBe("Ciao a tutti");
		const { auth, body } = model.requests[0];
		expect(auth).toBe("Bearer sk-test");
		expect(body.model).toBe("test-model");
		const system = body.messages.find((m: any) => m.role === "system").content;
		expect(system).toContain("HOUSE RULES");
		expect(body.messages.at(-1).content).toContain("<request>\nciao\n</request>");
		expect(home.backendLabel).toBe(model.url);
	});

	it("runs a tool through MCP, returns its result to the model and reports the events", async () => {
		const home = await makeAgent();
		model.script = [{ calls: [{ name: WIRE_TURN_OFF, args: { name: "kitchen lights" } }] }, { text: "Fatto." }];
		const events: ToolEvent[] = [];
		const result = await home.ask("spegni la cucina", { onTool: (e) => events.push(e) });

		expect(result.text).toBe("Fatto.");
		expect(result.toolCalls).toEqual([{ name: TURN_OFF, isError: false }]);
		expect(ha.calls).toEqual([{ name: "HassTurnOff", args: { name: "kitchen lights" } }]);
		expect(ha.devices["kitchen lights"]).toBe("off");
		expect(events.map((e) => [e.phase, e.toolName, e.isError])).toEqual([
			["start", TURN_OFF, undefined],
			["end", TURN_OFF, false],
		]);
		expect(events[0].id).toBe(events[1].id);
		expect(events[0].args).toEqual({ name: "kitchen lights" });
		const toolMessage = model.requests[1].body.messages.find((m: any) => m.role === "tool");
		expect(toolMessage.content).toBe(events[1].result);
		expect(toolMessage.content).not.toMatch(/^"/);
	});

	it("sends tool schemas as the server declared them, without strict mode", async () => {
		const home = await makeAgent();
		await home.ask("ciao");
		const turnOff = toolOf(WIRE_TURN_OFF);
		expect(turnOff.strict).toBeUndefined();
		expect(turnOff.parameters.required ?? []).toEqual([]);
		expect(turnOff.parameters.properties.name).toEqual({ type: "string", description: "Device name" });
		expect(toolOf("GetLiveContext").parameters).toEqual({ type: "object", properties: {} });
	});

	it("only offers tools the policy allows", async () => {
		const home = await makeAgent({}, { deny: ["HassTurnOff"] });
		await home.ask("ciao");
		expect(toolNames()).not.toContain(WIRE_TURN_OFF);
		expect(toolNames()).toContain("HassTurnOn");
	});

	it("does not run a tool the model invents, even a denied one", async () => {
		const home = await makeAgent({}, { deny: ["HassTurnOff"] });
		model.script = [{ calls: [{ name: WIRE_TURN_OFF, args: { name: "kitchen lights" } }] }, { text: "Non posso." }];
		await home.ask("spegni la cucina");
		expect(ha.calls).toEqual([]);
		expect(ha.devices["kitchen lights"]).toBe("on");
	});

	it("asks before a confirm tool, and tells the model when the user declines", async () => {
		const asked: string[] = [];
		const home = await makeAgent({}, { confirm: ["HassTurnOff"] }, async (req) => {
			asked.push(req.toolName);
			return false;
		});
		model.script = [{ calls: [{ name: WIRE_TURN_OFF, args: { name: "kitchen lights" } }] }, { text: "Va bene, non lo faccio." }];
		const result = await home.ask("spegni la cucina");
		expect(asked).toEqual([TURN_OFF]);
		expect(ha.calls).toEqual([]);
		expect(result.toolCalls).toEqual([{ name: TURN_OFF, isError: true }]);
		expect(model.requests[1].body.messages.find((m: any) => m.role === "tool").content).toMatch(/did not confirm/);
	});

	it("does not run a confirm tool when asking the user fails", async () => {
		const failures: ConfirmHandler[] = [
			async () => {
				throw new Error("panel gone");
			},
			() => {
				throw new Error("no speaker");
			},
		];
		for (const confirm of failures) {
			const home = await makeAgent({}, { confirm: ["HassTurnOff"] }, confirm);
			model.requests = [];
			model.script = [{ calls: [{ name: WIRE_TURN_OFF, args: { name: "kitchen lights" } }] }, { text: "Non ci riesco." }];
			const result = await home.ask("spegni la cucina");
			expect(ha.calls).toEqual([]);
			expect(result.toolCalls).toEqual([{ name: TURN_OFF, isError: true }]);
			expect(model.requests[1].body.messages.find((m: any) => m.role === "tool").content).toMatch(/confirmation failed/);
		}
	});

	it("runs a confirm tool once the user agrees", async () => {
		const home = await makeAgent({}, { confirm: ["HassTurnOff"] }, async () => true);
		model.script = [{ calls: [{ name: WIRE_TURN_OFF, args: { name: "kitchen lights" } }] }, { text: "Fatto." }];
		await home.ask("spegni la cucina");
		expect(ha.calls).toHaveLength(1);
	});

	it("keeps the conversation, including tool calls, until it is reset", async () => {
		const home = await makeAgent();
		model.script = [{ calls: [{ name: WIRE_TURN_OFF, args: { name: "kitchen lights" } }] }, { text: "Fatto." }, { text: "Sì." }, { text: "Nuovo." }];
		await home.ask("spegni la cucina");
		await home.ask("sicuro?");
		const roles = model.requests[2].body.messages.filter((m: any) => m.role !== "system").map((m: any) => m.role);
		expect(roles).toEqual(["user", "assistant", "tool", "assistant", "user"]);
		const call = model.requests[2].body.messages.find((m: any) => m.tool_calls).tool_calls[0];
		expect(call.function.name).toBe(WIRE_TURN_OFF);
		expect(JSON.parse(call.function.arguments)).toEqual({ name: "kitchen lights" });

		home.reset();
		await home.ask("ciao");
		expect(model.requests[3].body.messages.filter((m: any) => m.role !== "system")).toHaveLength(1);
	});

	it("drops older home state from the history", async () => {
		const home = await makeAgent({ liveContext: true });
		model.script = [{ text: "Uno." }, { text: "Due." }];
		await home.ask("primo");
		await home.ask("secondo");
		const users = model.requests[1].body.messages.filter((m: any) => m.role === "user");
		expect(users[0].content).toContain("primo");
		expect(users[0].content).not.toContain("<home_state>");
		expect(users[1].content).toContain("<home_state>");
	});

	it("gives the model the dashboard's local tools", async () => {
		const home = await makeAgent();
		const ran: unknown[] = [];
		const server = new LocalMcpServer("casa_ui", [
			{ name: "show_dashboard", description: "Show it", inputSchema: { type: "object", properties: { title: { type: "string" } } }, run: (args) => (ran.push(args), { text: "shown" }) },
		]);
		home.addLocalServer(server, { label: "Dashboard", instructions: "DASHBOARD RULES" });
		const name = "show_dashboard";
		model.script = [{ calls: [{ name, args: { title: "Casa" } }] }, { text: "Ecco." }];
		const events: ToolEvent[] = [];
		await home.ask("mostrami", { onTool: (e) => events.push(e) });
		expect(ran).toEqual([{ title: "Casa" }]);
		expect(events[0].label).toBe("Dashboard: show dashboard");
		expect(model.requests[0].body.messages[0].content).toContain("DASHBOARD RULES");
	});

	it("stops at maxTurns and starts over after an error", async () => {
		const home = await makeAgent({ maxTurns: 2 });
		const loop = { calls: [{ name: WIRE_TURN_OFF, args: { name: "kitchen lights" } }] };
		model.script = [loop, loop, loop, { text: "Di nuovo." }];
		const result = await home.ask("spegni");
		expect(result.error).toMatch(/Stopped after 2 turns/);
		expect(model.requests).toHaveLength(2);
		model.requests.length = 0;
		model.script = [{ text: "Di nuovo." }];
		await home.ask("ciao");
		expect(model.requests[0].body.messages.filter((m: any) => m.role !== "system")).toHaveLength(1);
	});

	it("falls back to the next model, but never after a tool ran", async () => {
		const home = await makeAgent({ fallbackModels: ["backup"] });
		model.script = [{ status: 400 }, { text: "Dal backup." }];
		const result = await home.ask("ciao");
		expect(result).toMatchObject({ text: "Dal backup.", model: "backup" });
		expect(model.requests.map((r) => r.body.model)).toEqual(["test-model", "backup"]);

		model.requests.length = 0;
		model.script = [{ calls: [{ name: WIRE_TURN_OFF, args: { name: "kitchen lights" } }] }, { status: 400 }];
		const failed = await home.ask("spegni");
		expect(failed.error).toMatch(/boom 400/);
		expect(model.requests).toHaveLength(2);
		expect(ha.calls).toHaveLength(1);
	});

	it("retries once when the endpoint rejects a malformed tool call", async () => {
		const home = await makeAgent();
		model.script = [{ status: 400, message: "Tool call validation failed: attempted to call tool 'x'" }, { text: "Riprovato." }];
		expect((await home.ask("ciao")).text).toBe("Riprovato.");
		expect(model.requests).toHaveLength(2);

		model.requests.length = 0;
		model.script = [
			{ status: 400, message: "Tool call validation failed" },
			{ status: 400, message: "Tool call validation failed" },
		];
		expect((await home.ask("ciao")).error).toMatch(/validation failed/);
		expect(model.requests).toHaveLength(2);
	});

	it("reports an endpoint error, a timeout and an abort, and recovers", async () => {
		const home = await makeAgent({ requestTimeoutSec: 1 });
		model.script = [{ status: 400 }];
		expect((await home.ask("a")).error).toMatch(/boom 400/);

		model.script = [{ hang: true }];
		expect((await home.ask("b")).error).toMatch(/timed out after 1s/);

		model.script = [{ hang: true }];
		const pending = home.ask("c");
		await new Promise((r) => setTimeout(r, 50));
		expect(home.busy).toBe(true);
		home.abort();
		expect((await pending).error).toBe("aborted");
		expect(home.busy).toBe(false);

		model.script = [{ text: "Eccomi." }];
		expect((await home.ask("d")).text).toBe("Eccomi.");
	});

	it("runs overlapping requests one at a time", async () => {
		const home = await makeAgent();
		model.script = [{ text: "Uno." }, { text: "Due." }];
		const [a, b] = await Promise.all([home.ask("uno"), home.ask("due")]);
		expect([a.text, b.text]).toEqual(["Uno.", "Due."]);
		expect(model.requests[1].body.messages.filter((m: any) => m.role === "user")).toHaveLength(2);
	});

	it("leaves thinking out of the reply", async () => {
		const home = await makeAgent();
		model.script = [{ text: "<think>hmm </think> Fatto." }];
		expect((await home.ask("ciao")).text).toBe("Fatto.");
		model.script = [{ text: "Bozza.\n</think>\n\nDefinitivo." }];
		expect((await home.ask("ciao")).text).toBe("Definitivo.");
		model.script = [{ text: "<think>non finisce mai" }];
		expect(await home.ask("ciao")).toMatchObject({ text: "", error: "The model returned an empty reply" });
	});

	it("does not stream thinking, or keep it in the conversation", async () => {
		const home = await makeAgent();
		model.script = [{ text: "<think>hmm </think> Fatto." }, { text: "Ok." }];
		const deltas: string[] = [];
		await home.ask("ciao", { onTextDelta: (d) => deltas.push(d) });
		expect(deltas.join("")).toBe("Fatto.");
		await home.ask("ancora");
		const assistant = model.requests[1].body.messages.find((m: any) => m.role === "assistant");
		expect(assistant.content).toBe("Fatto.");
	});

	it("filters thinking whatever way the stream splits it", () => {
		const run = (...parts: string[]) => {
			const filter = thinkingFilter();
			return parts.map(filter).join("");
		};
		expect(run("<th", "ink>a</th", "ink> b", "c")).toBe("bc");
		expect(run("  <think>a</think>b")).toBe("b");
		expect(run("<", "b>ciao")).toBe("<b>ciao");
		expect(run("ciao ", "mondo")).toBe("ciao mondo");
		expect(run("<think>mai chiuso")).toBe("");
	});

	it("does not send a key to a local server", async () => {
		const before = process.env.OPENAI_API_KEY;
		process.env.OPENAI_API_KEY = "sk-real-openai";
		try {
			const home = await makeAgent({ apiKey: undefined });
			await home.ask("ciao");
			expect(model.requests[0].auth).toBe("Bearer none");
		} finally {
			if (before === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = before;
		}
	});
});

describe("helpers", () => {
	it("only uses OPENAI_API_KEY for OpenAI itself", () => {
		const env = { OPENAI_API_KEY: "sk-real" };
		expect(openAiApiKey("https://api.openai.com/v1", undefined, env)).toBe("sk-real");
		expect(openAiApiKey("https://api.groq.com/openai/v1", undefined, env)).toBeUndefined();
		expect(openAiApiKey("https://api.openai.com.evil.example/v1", undefined, env)).toBeUndefined();
		expect(openAiApiKey("http://localhost:8000/v1", undefined, env)).toBeUndefined();
		expect(openAiApiKey("https://api.groq.com/openai/v1", "gsk", env)).toBe("gsk");
		expect(openAiApiKey("not a url", undefined, env)).toBeUndefined();
	});

	it("names tools by their own name unless two servers share it", () => {
		expect(
			assignToolNames([
				{ server: "homeassistant", tool: "HassTurnOff" },
				{ server: "a", tool: "search" },
				{ server: "b.c", tool: "search" },
			]),
		).toEqual(["HassTurnOff", "a__search", "b_c__search"]);
	});

	it("keeps real required arguments and drops empty ones", () => {
		expect(wireSchema(undefined)).toEqual({ type: "object", properties: {} });
		expect(wireSchema({ type: "object", required: [] })).toEqual({ type: "object", properties: {} });
		expect(wireSchema({ type: "object", properties: { a: { type: "string" } }, required: ["a"] })).toEqual({ type: "object", properties: { a: { type: "string" } }, required: ["a"] });
	});

	it("never starts the trimmed history on a tool result", () => {
		const history = Array.from({ length: 200 }, (_, i) =>
			i % 2 === 0 ? { role: "user" as const, content: `<home_state>x</home_state> ${i}` } : { role: "tool" as const, toolCallId: "t", content: "r" },
		);
		const trimmed = trimHistory(history);
		expect(trimmed[0].role).toBe("user");
		expect(trimmed.length).toBeLessThanOrEqual(61);
		expect(trimmed.at(-2)!.content).toContain("<home_state>");
		expect(trimmed[0].content).not.toContain("<home_state>");
	});

	it("requires a model for the openai provider", () => {
		expect(() => buildConfig({ agent: { provider: "openai" } })).toThrow(ConfigError);
		expect(buildConfig({}).agent.provider).toBe("claude");
	});
});
