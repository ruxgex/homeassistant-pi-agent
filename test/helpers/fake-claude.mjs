#!/usr/bin/env node
// A stand-in for `claude -p --output-format stream-json` used by the agent tests.
// It follows a scripted plan (FAKE_CLAUDE_PLAN) instead of a model, but applies Claude Code's
// permission rules (--allowedTools / --disallowedTools / --permission-prompt-tool) and makes
// real MCP calls to the servers in --mcp-config, so Casa's wiring is tested end to end.
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const argv = process.argv.slice(2);
const flag = (name) => {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : undefined;
};
const list = (name) => (flag(name) ?? "").split(",").filter(Boolean);

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;

if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ argv, prompt, cwd: process.cwd() })}\n`);

const plan = JSON.parse(process.env.FAKE_CLAUDE_PLAN ?? '{"reply":"ok"}');
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const sessionId = flag("--resume") ?? randomUUID();
const mcpConfig = JSON.parse(readFileSync(flag("--mcp-config"), "utf8")).mcpServers;
const allowed = list("--allowedTools");
const disallowed = list("--disallowedTools");
const permissionTool = flag("--permission-prompt-tool");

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

emit({ type: "system", subtype: "init", session_id: sessionId, model: flag("--model"), tools: [], mcp_servers: [] });
if (plan.sleepMs) await new Promise((r) => setTimeout(r, plan.sleepMs));

let n = 0;
for (const call of plan.calls ?? []) {
	const id = `toolu_${++n}`;
	emit({ type: "assistant", session_id: sessionId, message: { content: [{ type: "tool_use", id, name: call.tool, input: call.args ?? {} }] } });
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
	process.exit(1);
}
const reply = plan.reply ?? "ok";
if (argv.includes("--include-partial-messages")) {
	for (const word of reply.split(/(?<= )/)) emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: word } } });
}
emit({ type: "assistant", session_id: sessionId, message: { content: [{ type: "text", text: reply }] } });
emit({ type: "result", subtype: "success", is_error: false, result: reply, session_id: sessionId, num_turns: n + 1 });
