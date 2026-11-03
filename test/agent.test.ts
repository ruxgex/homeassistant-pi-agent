import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HomeAgent } from "../src/agent/home-agent.js";
import { buildConfig } from "../src/config/load.js";
import type { Config } from "../src/config/schema.js";
import { McpManager } from "../src/mcp/manager.js";
import { setLogLevel } from "../src/util/log.js";
import { HA_TOKEN, startMockHomeAssistant } from "./helpers/mock-ha.js";

setLogLevel("silent");

const FAKE_CLAUDE = new URL("./helpers/fake-claude.mjs", import.meta.url).pathname;

let ha: Awaited<ReturnType<typeof startMockHomeAssistant>>;
let dir: string;
let logFile: string;

beforeAll(async () => {
	ha = await startMockHomeAssistant();
});
afterAll(async () => {
	await ha.close();
});
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "casa-agent-"));
	logFile = join(dir, "claude-calls.jsonl");
	process.env.FAKE_CLAUDE_LOG = logFile;
	ha.calls.length = 0;
	ha.devices["kitchen lights"] = "on";
});
afterEach(() => {
	delete process.env.FAKE_CLAUDE_PLAN;
	delete process.env.FAKE_CLAUDE_LOG;
	rmSync(dir, { recursive: true, force: true });
});

interface Plan {
	calls?: { tool: string; args?: Record<string, unknown> }[];
	reply?: string;
	error?: string;
	sleepMs?: number;
}
const plan = (p: Plan) => {
	process.env.FAKE_CLAUDE_PLAN = JSON.stringify(p);
};

/** Every `claude` invocation so far: its arguments, stdin prompt and cwd. */
function invocations(): { argv: string[]; prompt: string; cwd: string }[] {
	try {
		return readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	} catch {
		return [];
	}
}
const flag = (argv: string[], name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);

function makeConfig(agent: Record<string, unknown> = {}, ha_: Record<string, unknown> = {}): Config {
	return buildConfig({
		homeassistant: { url: ha.url, token: HA_TOKEN, ...ha_ },
		agent: { command: [process.execPath, FAKE_CLAUDE], workDir: join(dir, "work"), ...agent },
	});
}

async function makeAgent(config: Config, confirm?: () => Promise<boolean>) {
	const mcp = new McpManager(config.mcpServers);
	const status = await mcp.connectAll();
	expect(status.every((s) => !s.error)).toBe(true);
	const agent = new HomeAgent({ config, mcp, mode: "voice", confirm });
	return {
		mcp,
		agent,
		close: async () => {
			await agent.close();
			await mcp.closeAll();
		},
	};
}

describe("HomeAgent on Claude Code", () => {
	it("runs claude -p locked down to Casa's MCP servers, with the Assist prompt in the system prompt", async () => {
		const { agent, close } = await makeAgent(makeConfig({ model: "sonnet", fallbackModels: ["haiku"], maxTurns: 5 }, { deny: ["HassBroadcast"] }));
		plan({ reply: "Hi!" });
		const res = await agent.ask("hello");
		expect(res).toEqual({ text: "Hi!", model: "sonnet", toolCalls: [] });

		const [call] = invocations();
		expect(call.prompt).toBe("hello");
		expect(call.cwd).toBe(join(dir, "work"));
		const { argv } = call;
		expect(argv).toContain("-p");
		expect(flag(argv, "--output-format")).toBe("stream-json");
		expect(flag(argv, "--model")).toBe("sonnet");
		expect(flag(argv, "--fallback-model")).toBe("haiku");
		expect(flag(argv, "--max-turns")).toBe("5");
		expect(flag(argv, "--tools")).toBe("");
		expect(flag(argv, "--setting-sources")).toBe("");
		expect(argv).toContain("--strict-mcp-config");
		expect(flag(argv, "--allowedTools")?.split(",").sort()).toEqual([
			"mcp__homeassistant__GetLiveContext",
			"mcp__homeassistant__HassTurnOff",
			"mcp__homeassistant__HassTurnOn",
		]);
		expect(flag(argv, "--disallowedTools")).toBe("mcp__homeassistant__HassBroadcast");
		// No confirm tools: nothing would ever need a prompt, so prompts are denied outright.
		expect(flag(argv, "--permission-prompts")).toBe("none");
		expect(argv).not.toContain("--permission-prompt-tool");
		expect(argv).not.toContain("--resume");

		const system = flag(argv, "--system-prompt")!;
		expect(system).toContain("You are a voice assistant for Home Assistant");
		expect(system).toContain("spoken aloud");

		const mcpPath = flag(argv, "--mcp-config")!;
		expect(statSync(mcpPath).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(mcpPath, "utf8"))).toEqual({
			mcpServers: { homeassistant: { type: "http", url: `${ha.url}/api/mcp`, headers: { Authorization: `Bearer ${HA_TOKEN}` } } },
		});
		await close();
	});

	it("turns off the lights through Home Assistant's MCP server and reports tool events", async () => {
		const { agent, close } = await makeAgent(makeConfig());
		plan({ calls: [{ tool: "mcp__homeassistant__HassTurnOff", args: { name: "kitchen lights" } }], reply: "Done, the kitchen lights are off." });
		const events: string[] = [];
		const deltas: string[] = [];
		const res = await agent.ask("turn off the kitchen lights", {
			onTool: (e) => events.push(`${e.phase}:${e.label}${e.isError ? ":error" : ""}`),
			onTextDelta: (d) => deltas.push(d),
		});
		expect(res.error).toBeUndefined();
		expect(res.text).toBe("Done, the kitchen lights are off.");
		expect(res.toolCalls).toEqual([{ name: "mcp__homeassistant__HassTurnOff", isError: false }]);
		expect(events).toEqual(["start:HassTurnOff", "end:HassTurnOff"]);
		expect(deltas.join("")).toBe("Done, the kitchen lights are off.");
		expect(ha.calls).toEqual([{ name: "HassTurnOff", args: { name: "kitchen lights" } }]);
		expect(ha.devices["kitchen lights"]).toBe("off");
		await close();
	});

	it("asks before confirm-tools: blocks them on no, runs them on yes", async () => {
		let answer = false;
		const asked: unknown[] = [];
		const { agent, close } = await makeAgent(makeConfig({}, { confirm: ["HassTurnOn"] }), async (...req: unknown[]) => {
			asked.push(req[0]);
			return answer;
		});
		plan({ calls: [{ tool: "mcp__homeassistant__HassTurnOn", args: { name: "front door" } }], reply: "ok" });

		const declined = await agent.ask("open the front door");
		expect(declined.toolCalls).toEqual([{ name: "mcp__homeassistant__HassTurnOn", isError: true }]);
		expect(ha.calls).toHaveLength(0);
		expect(asked).toEqual([
			{ toolName: "mcp__homeassistant__HassTurnOn", label: "HassTurnOn", server: "homeassistant", args: { name: "front door" } },
		]);

		answer = true;
		const approved = await agent.ask("open the front door");
		expect(approved.toolCalls).toEqual([{ name: "mcp__homeassistant__HassTurnOn", isError: false }]);
		expect(ha.calls.map((c) => c.name)).toEqual(["HassTurnOn"]);

		const { argv } = invocations()[0];
		expect(flag(argv, "--permission-prompt-tool")).toBe("mcp__casa_approval__approve");
		expect(flag(argv, "--allowedTools")).not.toContain("HassTurnOn");
		await close();
	});

	it("never approves tools outside the policy through the permission prompt", async () => {
		const { agent, close } = await makeAgent(makeConfig({}, { allow: ["GetLiveContext", "HassTurnOn"], confirm: ["HassTurnOn"] }), async () => true);
		plan({ calls: [{ tool: "mcp__homeassistant__HassTurnOff", args: { name: "kitchen lights" } }] });
		const res = await agent.ask("turn off the kitchen lights");
		expect(res.toolCalls).toEqual([{ name: "mcp__homeassistant__HassTurnOff", isError: true }]);
		expect(ha.calls).toHaveLength(0);
		await close();
	});

	it("resumes the Claude session for follow-ups and starts fresh after the conversation timeout", async () => {
		const { agent, close } = await makeAgent(makeConfig({ conversationTimeoutSec: 0.3 }));
		plan({ reply: "one" });
		await agent.ask("one");
		await agent.ask("two");
		await new Promise((r) => setTimeout(r, 400));
		await agent.ask("three");
		const [first, second, third] = invocations().map((c) => flag(c.argv, "--resume"));
		expect(first).toBeUndefined();
		expect(second).toMatch(/^[0-9a-f-]{36}$/);
		expect(third).toBeUndefined();
		await close();
	});

	it("reports errors and does not resume a failed session", async () => {
		const { agent, close } = await makeAgent(makeConfig());
		plan({ reply: "fine" });
		await agent.ask("hello");
		plan({ error: "API Error: 529 overloaded" });
		const res = await agent.ask("again");
		expect(res.error).toBe("API Error: 529 overloaded");
		plan({ reply: "fine" });
		await agent.ask("once more");
		const resumes = invocations().map((c) => flag(c.argv, "--resume"));
		expect(resumes[1]).toBeDefined();
		expect(resumes[2]).toBeUndefined();
		await close();
	});

	it("kills claude when the request times out or is aborted", async () => {
		const { agent, close } = await makeAgent(makeConfig({ requestTimeoutSec: 1 }));
		plan({ sleepMs: 5000, reply: "late" });
		const started = Date.now();
		expect((await agent.ask("slow")).error).toBe("timed out after 1s");
		expect(Date.now() - started).toBeLessThan(4000);

		const ac = new AbortController();
		const pending = agent.ask("slow", { signal: ac.signal });
		setTimeout(() => ac.abort(), 200);
		expect((await pending).error).toBe("aborted");
		await close();
	});

	it("explains when the claude command cannot be started", async () => {
		const { agent, close } = await makeAgent(makeConfig({ command: [join(dir, "no-such-claude")] }));
		const res = await agent.ask("hello");
		expect(res.error).toMatch(/Could not start .*no-such-claude/);
		await close();
	});
});

describe("multiple MCP servers", () => {
	it("names tools like Claude Code, applies per-server policy and talks stdio", async () => {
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
		expect(names).toContain("mcp__homeassistant__HassTurnOn");
		expect(names).toContain("mcp__weather__forecast");
		expect(mcp.listTools().find((t) => t.remoteName === "admin.reset")).toMatchObject({ name: "mcp__weather__admin_reset", decision: "deny" });
		expect(mcp.getContext()).toContainEqual({ server: "weather", text: "Weather data for the home's location." });
		expect(mcp.resolvedTransports()).toEqual({ homeassistant: "http", weather: "stdio" });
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
