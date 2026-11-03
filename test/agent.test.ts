import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HomeAgent } from "../src/agent/home-agent.js";
import { buildConfig } from "../src/config/load.js";
import type { Config } from "../src/config/schema.js";
import { HaFastPath } from "../src/homeassistant/fast-path.js";
import { McpManager } from "../src/mcp/manager.js";
import { setLogLevel } from "../src/util/log.js";
import { HA_TOKEN, startMockHomeAssistant } from "./helpers/mock-ha.js";

setLogLevel("silent");

const FAKE_CLAUDE = new URL("./helpers/fake-claude.mjs", import.meta.url).pathname;

let ha: Awaited<ReturnType<typeof startMockHomeAssistant>>;
let dir: string;
let logFile: string;
let planFile: string;

beforeAll(async () => {
	ha = await startMockHomeAssistant();
});
afterAll(async () => {
	await ha.close();
});
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "casa-agent-"));
	logFile = join(dir, "claude-calls.jsonl");
	planFile = join(dir, "plan.json");
	process.env.FAKE_CLAUDE_LOG = logFile;
	process.env.FAKE_CLAUDE_PLAN_FILE = planFile;
	ha.calls.length = 0;
	ha.conversations.length = 0;
	Object.assign(ha.devices, { "kitchen lights": "on", "living room lamp": "off", "front door": "off" });
});
afterEach(() => {
	delete process.env.FAKE_CLAUDE_PLAN_FILE;
	delete process.env.FAKE_CLAUDE_LOG;
	rmSync(dir, { recursive: true, force: true });
});

interface Plan {
	calls?: { tool: string; args?: Record<string, unknown> }[];
	reply?: string;
	error?: string;
	sleepMs?: number;
	resultDelayMs?: number;
}
const plan = (p: Plan) => writeFileSync(planFile, JSON.stringify(p));

interface LogEntry {
	pid: number;
	event: "spawn" | "turn";
	argv?: string[];
	cwd?: string;
	prompt?: string;
}
function entries(): LogEntry[] {
	try {
		return readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	} catch {
		return [];
	}
}
const spawns = () => entries().filter((e) => e.event === "spawn");
const turns = () => entries().filter((e) => e.event === "turn");
const flag = (argv: string[], name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean) => {
	for (let i = 0; i < 300 && !cond(); i++) await sleep(10);
	expect(cond()).toBe(true);
};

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
	it("pre-starts one locked-down claude process with the CLAUDE.md handbook and Assist prompt", async () => {
		const { agent, close } = await makeAgent(makeConfig({ model: "sonnet", fallbackModels: ["haiku"], maxTurns: 5 }, { deny: ["HassBroadcast"] }));
		await agent.warmUp();
		await waitFor(() => spawns().length === 1);
		expect(turns()).toHaveLength(0);

		plan({ reply: "Hi!" });
		expect(await agent.ask("hello")).toEqual({ text: "Hi!", model: "sonnet", toolCalls: [], handledBy: "claude" });

		const [spawn] = spawns();
		expect(spawn.cwd).toBe(join(dir, "work"));
		const argv = spawn.argv!;
		expect(argv).toContain("-p");
		expect(flag(argv, "--input-format")).toBe("stream-json");
		expect(flag(argv, "--output-format")).toBe("stream-json");
		expect(argv).toContain("--include-partial-messages");
		expect(flag(argv, "--model")).toBe("sonnet");
		expect(flag(argv, "--fallback-model")).toBe("haiku");
		expect(flag(argv, "--effort")).toBe("low");
		expect(flag(argv, "--max-turns")).toBe("5");
		expect(flag(argv, "--tools")).toBe("");
		expect(flag(argv, "--setting-sources")).toBe("project");
		expect(argv).toContain("--strict-mcp-config");
		expect(flag(argv, "--allowedTools")?.split(",").sort()).toEqual([
			"mcp__homeassistant__GetLiveContext",
			"mcp__homeassistant__HassTurnOff",
			"mcp__homeassistant__HassTurnOn",
		]);
		expect(flag(argv, "--disallowedTools")).toBe("mcp__homeassistant__HassBroadcast");
		expect(flag(argv, "--permission-prompts")).toBe("none");
		expect(argv).not.toContain("--resume");

		const system = flag(argv, "--system-prompt")!;
		expect(system).toContain("You are a voice assistant for Home Assistant");
		expect(system).toContain("spoken aloud");
		expect(system).not.toContain("Current date and time");

		expect(readFileSync(join(dir, "work", "CLAUDE.md"), "utf8")).toContain("# House handbook");
		const mcpPath = flag(argv, "--mcp-config")!;
		expect(statSync(mcpPath).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(mcpPath, "utf8"))).toEqual({
			mcpServers: { homeassistant: { type: "http", url: `${ha.url}/api/mcp`, headers: { Authorization: `Bearer ${HA_TOKEN}` } } },
		});
		await close();
	});

	it("sends the time, live home state and request in one message", async () => {
		const { agent, close } = await makeAgent(makeConfig());
		plan({ reply: "The kitchen lights are on." });
		agent.prefetch();
		await agent.ask("what's on?");
		const [turn] = turns();
		expect(turn.prompt).toMatch(/^Current date and time: .+\./);
		expect(turn.prompt).toContain("<home_state>\n- kitchen lights: on\n- living room lamp: off");
		expect(turn.prompt).toMatch(/<request>\nwhat's on\?\n<\/request>$/);
		// The prefetch is reused, not repeated.
		expect(ha.calls.filter((c) => c.name === "GetLiveContext")).toHaveLength(1);
		await close();
	});

	it("leaves the home state out when GetLiveContext is denied or disabled", async () => {
		const { agent, close } = await makeAgent(makeConfig({}, { deny: ["GetLiveContext"] }));
		plan({ reply: "ok" });
		await agent.ask("hello");
		expect(turns()[0].prompt).not.toContain("<home_state>");
		expect(ha.calls).toHaveLength(0);
		await close();
	});

	it("turns off the lights through Home Assistant's MCP server and reports tool events", async () => {
		const { agent, close } = await makeAgent(makeConfig({ liveContext: false }));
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

	it("returns the reply as soon as it ends, without waiting for Claude Code's result", async () => {
		const { agent, close } = await makeAgent(makeConfig({ liveContext: false }));
		await agent.warmUp();
		plan({ reply: "Quick.", resultDelayMs: 1500 });
		const started = Date.now();
		expect((await agent.ask("hi")).text).toBe("Quick.");
		expect(Date.now() - started).toBeLessThan(1000);
		// The next request waits for the previous turn to finish, then works normally.
		plan({ reply: "Second." });
		expect((await agent.ask("again")).text).toBe("Second.");
		await close();
	});

	it("asks before confirm-tools: blocks them on no, runs them on yes", async () => {
		let answer = false;
		const asked: unknown[] = [];
		const { agent, close } = await makeAgent(makeConfig({ liveContext: false }, { confirm: ["HassTurnOn"] }), async (...req: unknown[]) => {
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

		const argv = spawns()[0].argv!;
		expect(flag(argv, "--permission-prompt-tool")).toBe("mcp__casa_approval__approve");
		expect(flag(argv, "--allowedTools")).not.toContain("HassTurnOn");
		await close();
	});

	it("never approves tools outside the policy through the permission prompt", async () => {
		const { agent, close } = await makeAgent(makeConfig({ liveContext: false }, { allow: ["GetLiveContext", "HassTurnOn"], confirm: ["HassTurnOn"] }), async () => true);
		plan({ calls: [{ tool: "mcp__homeassistant__HassTurnOff", args: { name: "kitchen lights" } }] });
		const res = await agent.ask("turn off the kitchen lights");
		expect(res.toolCalls).toEqual([{ name: "mcp__homeassistant__HassTurnOff", isError: true }]);
		expect(ha.calls).toHaveLength(0);
		await close();
	});

	it("keeps one process per conversation and has a fresh one ready after the timeout", async () => {
		const { agent, close } = await makeAgent(makeConfig({ conversationTimeoutSec: 0.4, liveContext: false }));
		await agent.warmUp();
		plan({ reply: "ok" });
		await agent.ask("one");
		await agent.ask("two");
		const [first, second] = turns();
		expect(second.pid).toBe(first.pid);
		expect(spawns()).toHaveLength(1);

		// After the timeout the old process is replaced by a fresh, pre-started one.
		await waitFor(() => spawns().length === 2);
		await agent.ask("three");
		const third = turns()[2];
		expect(third.pid).not.toBe(first.pid);
		expect(third.pid).toBe(spawns()[1].pid);
		expect(spawns()[1].argv).not.toContain("--resume");
		await close();
	});

	it("restarts with --resume when the model changes mid-conversation", async () => {
		const { agent, close } = await makeAgent(makeConfig({ liveContext: false }));
		plan({ reply: "ok" });
		await agent.ask("one");
		agent.setModel("opus");
		await agent.ask("two");
		const [a, b] = spawns();
		expect(flag(b.argv!, "--model")).toBe("opus");
		expect(flag(b.argv!, "--resume")).toMatch(/^[0-9a-f-]{36}$/);
		expect(turns()[1].pid).toBe(b.pid);
		expect(a.pid).not.toBe(b.pid);
		await close();
	});

	it("reports errors and starts a new session afterwards", async () => {
		const { agent, close } = await makeAgent(makeConfig({ liveContext: false }));
		plan({ reply: "fine" });
		await agent.ask("hello");
		plan({ error: "API Error: 529 overloaded" });
		expect((await agent.ask("again")).error).toBe("API Error: 529 overloaded");
		plan({ reply: "fine" });
		expect((await agent.ask("once more")).text).toBe("fine");
		const [first, second, third] = turns();
		expect(second.pid).toBe(first.pid);
		expect(third.pid).not.toBe(first.pid);
		await close();
	});

	it("kills claude when the request times out or is aborted, and recovers", async () => {
		const { agent, close } = await makeAgent(makeConfig({ requestTimeoutSec: 1, liveContext: false }));
		plan({ sleepMs: 5000, reply: "late" });
		const started = Date.now();
		expect((await agent.ask("slow")).error).toBe("timed out after 1s");
		expect(Date.now() - started).toBeLessThan(4000);

		const ac = new AbortController();
		const pending = agent.ask("slow", { signal: ac.signal });
		setTimeout(() => ac.abort(), 300);
		expect((await pending).error).toBe("aborted");

		plan({ reply: "back" });
		expect((await agent.ask("hello")).text).toBe("back");
		await close();
	});

	it("explains when the claude command cannot be started", async () => {
		const { agent, close } = await makeAgent(makeConfig({ command: [join(dir, "no-such-claude")], liveContext: false }));
		const res = await agent.ask("hello");
		expect(res.error).toMatch(/Could not start .*no-such-claude/);
		await close();
	});

	it("uses a custom CLAUDE.md, or none", async () => {
		const custom = join(dir, "my-handbook.md");
		writeFileSync(custom, "# Our house\nThe cat is called Miso.\n");
		let { agent, close } = await makeAgent(makeConfig({ claudeMd: custom, liveContext: false }));
		plan({ reply: "ok" });
		await agent.ask("hi");
		expect(readFileSync(join(dir, "work", "CLAUDE.md"), "utf8")).toContain("Miso");
		await close();

		({ agent, close } = await makeAgent(makeConfig({ claudeMd: false, liveContext: false })));
		await agent.ask("hi");
		expect(() => statSync(join(dir, "work", "CLAUDE.md"))).toThrow();
		expect(flag(spawns()[1].argv!, "--setting-sources")).toBe("");
		await close();
	});
});

describe("Home Assistant fast path", () => {
	it("lets Home Assistant handle what it understands and tells Claude about it later", async () => {
		const { agent, close } = await makeAgent(makeConfig({ liveContext: false }, { fastPath: true }));
		plan({ reply: "Sure." });

		const fast = await agent.ask("turn off the kitchen lights");
		expect(fast).toEqual({ text: "Turned off the kitchen lights", model: "homeassistant", toolCalls: [], handledBy: "homeassistant" });
		expect(ha.devices["kitchen lights"]).toBe("off");
		expect(turns()).toHaveLength(0);

		const slow = await agent.ask("make it cozy in here");
		expect(slow.handledBy).toBe("claude");
		expect(turns()[0].prompt).toContain(
			"<handled_by_home_assistant>\nUser: turn off the kitchen lights\nHome Assistant: Turned off the kitchen lights\n</handled_by_home_assistant>",
		);
		await close();
	});

	it("goes to Claude when it is waiting for an answer to its own question", async () => {
		const { agent, close } = await makeAgent(makeConfig({ liveContext: false }, { fastPath: true }));
		plan({ reply: "Which lamp, the living room lamp?" });
		await agent.ask("turn on a lamp");
		plan({ reply: "Done." });
		expect((await agent.ask("turn on the living room lamp")).handledBy).toBe("claude");
		expect(ha.conversations).toEqual(["turn on a lamp"]);
		await close();
	});

	it("only runs intents the policy allows outright, checking them first", async () => {
		const { agent, close } = await makeAgent(makeConfig({ liveContext: false }, { fastPath: true, confirm: ["HassTurnOff"] }), async () => false);
		plan({ calls: [{ tool: "mcp__homeassistant__HassTurnOff", args: { name: "kitchen lights" } }], reply: "I didn't do it." });

		// HassTurnOff needs confirmation, so it is recognized but not run by Home Assistant.
		expect((await agent.ask("turn off the kitchen lights")).handledBy).toBe("claude");
		expect(ha.devices["kitchen lights"]).toBe("on");
		expect(ha.conversations).toEqual([]);

		// HassTurnOn is allowed, so Home Assistant runs it.
		expect((await agent.ask("turn on the living room lamp")).handledBy).toBe("homeassistant");
		expect(ha.devices["living room lamp"]).toBe("on");
		await close();
	});

	it("falls back to Claude when Home Assistant can't be reached", async () => {
		const fp = new HaFastPath(makeConfig({}, { fastPath: true, url: "http://127.0.0.1:1", confirm: ["x"] }).homeassistant!, "en", 1000);
		expect(await fp.handle("turn off the kitchen lights")).toBeUndefined();
		fp.close();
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
		expect(await mcp.connection("weather")!.callTool("forecast", { days: 3 })).toEqual({ text: "Sunny for 3 day(s), env=Rome", isError: false });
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
