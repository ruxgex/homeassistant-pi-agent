#!/usr/bin/env node
// A stand-in for `claude -p --input-format stream-json --output-format stream-json` used by the
// agent tests. Each stdin line is one user turn. Instead of a model it follows the plan in the
// JSON file FAKE_CLAUDE_PLAN_FILE (re-read every turn), but it applies Claude Code's permission
// rules (--allowedTools / --disallowedTools / --permission-prompt-tool) and makes real MCP calls
// to the servers in --mcp-config, so Casa's wiring is tested end to end.
//
// Plan: { calls?: [{ tool, args }], reply?: string, error?: string, sleepMs?: number, resultDelayMs?: number }
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const argv = process.argv.slice(2);
const flag = (name) => {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
};
const list = (name) => (flag(name) ?? "").split(",").filter(Boolean);
const log = (entry) => process.env.FAKE_CLAUDE_LOG && appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);

log({ event: "spawn", argv, cwd: process.cwd() });

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const sessionId = flag("--resume") ?? randomUUID();
const mcpConfig = JSON.parse(readFileSync(flag("--mcp-config"), "utf8")).mcpServers;
const allowed = list("--allowedTools");
const disallowed = list("--disallowedTools");
const permissionTool = flag("--permission-prompt-tool");
const readPlan = () => {
	try {
		return JSON.parse(readFileSync(process.env.FAKE_CLAUDE_PLAN_FILE, "utf8"));
	} catch {
		return { reply: "ok" };
	}
};

async function callMcp(serverName, tool, args) {
	const server = mcpConfig[serverName];
	if (!server || server.type !== "http") throw new Error(`fake-claude: no http server ${serverName}`);
	const client = new Client({ name: "fake-claude", version: "0" });
	await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers ?? {} } }));
	try {
		const res = await client.callTool({ name: tool, arguments: args });
		return { text: res.content.map((c) => c.text ?? "").join("\n"), isError: res.isError === true };
	} finally {
		await client.close();
	}
}

const split = (name) => {
	const [, server, ...rest] = name.split("__");
	return { server, tool: rest.join("__") };
};

function assistantMessage(content, stopReason) {
	emit({ type: "stream_event", event: { type: "message_start" } });
	for (const block of content) {
		if (block.type === "text") {
			for (const word of block.text.split(/(?<= )/)) emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: word } } });
		}
		emit({ type: "assistant", session_id: sessionId, message: { content: [block] } });
	}
	emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: stopReason } } });
	emit({ type: "stream_event", event: { type: "message_stop" } });
}

let initialized = false;
let n = 0;

async function turn(prompt) {
	const plan = readPlan();
	log({ event: "turn", prompt });
	if (!initialized) {
		initialized = true;
		emit({ type: "system", subtype: "init", session_id: sessionId, model: flag("--model"), tools: [], mcp_servers: [] });
	}
	if (plan.sleepMs) await new Promise((r) => setTimeout(r, plan.sleepMs));
	let turns = 0;
	for (const call of plan.calls ?? []) {
		const id = `toolu_${++n}`;
		turns++;
		assistantMessage([{ type: "tool_use", id, name: call.tool, input: call.args ?? {} }], "tool_use");
		let out;
		if (disallowed.includes(call.tool)) {
			out = { text: `No such tool available: ${call.tool}`, isError: true };
		} else {
			let decision = allowed.includes(call.tool) ? { behavior: "allow" } : undefined;
			if (!decision && permissionTool) {
				const p = split(permissionTool);
				decision = JSON.parse((await callMcp(p.server, p.tool, { tool_name: call.tool, input: call.args ?? {}, tool_use_id: id })).text);
			}
			if (decision?.behavior === "allow") {
				const t = split(call.tool);
				out = await callMcp(t.server, t.tool, decision.updatedInput ?? call.args ?? {});
			} else {
				out = { text: decision?.message ?? `Claude requested permissions to use ${call.tool}, but you haven't granted it yet.`, isError: true };
			}
		}
		emit({ type: "user", session_id: sessionId, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: out.isError, content: out.text }] } });
	}
	if (plan.error) {
		emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [plan.error], session_id: sessionId });
		return;
	}
	const reply = plan.reply ?? "ok";
	assistantMessage([{ type: "text", text: reply }], "end_turn");
	// Claude Code can take a while between the end of the reply and `result`.
	if (plan.resultDelayMs) await new Promise((r) => setTimeout(r, plan.resultDelayMs));
	emit({ type: "result", subtype: "success", is_error: false, result: reply, session_id: sessionId, num_turns: turns + 1 });
}

// Turns run one after another, like Claude Code's input queue.
let queue = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	queue = queue.then(() => turn(msg.message.content));
});
