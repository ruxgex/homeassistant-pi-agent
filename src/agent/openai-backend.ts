import { readFileSync } from "node:fs";
import { type AnyTextAdapter, chat, maxIterations, type ModelMessage } from "@tanstack/ai";
import { openaiCompatible } from "@tanstack/ai-openai/compatible";
import { claudeToolName, sanitizeName } from "../mcp/policy.js";
import { openAiApiKey } from "../util/api-key.js";
import { createLogger } from "../util/log.js";
import type { AgentBackend, AskOptions, BackendHost, TurnOutcome } from "./backend.js";

const log = createLogger("agent");

/** Longest function name OpenAI-style APIs accept. */
const MAX_TOOL_NAME = 64;
/** A voice conversation is short; this only bounds a very long one. */
const MAX_HISTORY_MESSAGES = 60;
const HOME_STATE = /<home_state>[\s\S]*?<\/home_state>\s*/g;
/** Thinking inside the text, up to the last closing tag: models sometimes leave out the opening one. */
const THINKING = /^[\s\S]*<\/think>\s*/;
/** Thinking that never ended, e.g. the model ran out of tokens: there is no reply in it. */
const UNFINISHED_THINKING = /^\s*<think>[\s\S]*$/;
const OPEN_THINK = "<think>";
const CLOSE_THINK = "</think>";
const TOOL_CALL_REJECTED = /tool call validation failed|tool_use_failed|failed to call a function/i;

interface BackendTool {
	/** The name the model sees; see `assignToolNames`. */
	name: string;
	/** The name Casa shows and logs, the same one the Claude backend uses. */
	fullName: string;
	description: string;
	inputSchema: Record<string, unknown>;
	execute: (args: Record<string, unknown>, ctx?: { toolCallId?: string }) => Promise<string>;
}

/**
 * The schema to send for a tool, as its server declared it. TanStack rewrites schemas for OpenAI's
 * strict mode: every optional argument becomes required and nullable, which local models and
 * servers handle badly, and Groq rejects the `required: []` it adds to a tool without arguments.
 */
export function wireSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
	const { required, ...rest } = schema ?? {};
	const properties = (rest.properties ?? {}) as Record<string, unknown>;
	const hasArguments = Object.keys(properties).length > 0;
	return {
		...rest,
		type: "object",
		properties,
		...(hasArguments && Array.isArray(required) && required.length ? { required } : {}),
	};
}

/**
 * Give each tool the shortest name that is unique: its own (`HassTurnOff`), or `server__tool` when
 * two servers share it. Models tend to call what the prompt and handbook mention, so with a
 * `mcp__server__` prefix they call `HassTurnOff`, and endpoints such as Groq reject the whole reply.
 */
export function assignToolNames(tools: readonly { server: string; tool: string }[]): string[] {
	const counts = new Map<string, number>();
	for (const t of tools) counts.set(sanitizeName(t.tool), (counts.get(sanitizeName(t.tool)) ?? 0) + 1);
	return tools.map((t) => {
		const own = sanitizeName(t.tool);
		return counts.get(own) === 1 ? own : `${sanitizeName(t.server)}__${own}`;
	});
}

/** Old `<home_state>` snapshots only cost tokens: keep the one in the newest message. */
export function trimHistory(history: readonly ModelMessage[]): ModelMessage[] {
	let start = Math.max(0, history.length - MAX_HISTORY_MESSAGES);
	// Never start on a tool result, whose call would be missing.
	while (start > 0 && history[start].role !== "user") start--;
	const kept = history.slice(start);
	const newestUser = kept.findLastIndex((m) => m.role === "user");
	return kept.map((m, i) => (i < newestUser && m.role === "user" && typeof m.content === "string" ? { ...m, content: m.content.replace(HOME_STATE, "") } : m));
}

/**
 * Holds back a reply's leading `<think>` block while it streams, so nobody sees or hears it. A
 * reply that leaves out the opening tag can't be told apart until it ends; `THINKING` catches it then.
 */
export function thinkingFilter(): (delta: string) => string {
	let held = "";
	let open = false;
	return (delta) => {
		if (open) return delta;
		held += delta;
		const start = held.trimStart();
		if (OPEN_THINK.startsWith(start)) return "";
		if (!start.startsWith(OPEN_THINK)) {
			open = true;
			const text = held;
			held = "";
			return text;
		}
		const end = held.lastIndexOf(CLOSE_THINK);
		if (end < 0) return "";
		open = true;
		const text = held.slice(end + CLOSE_THINK.length).trimStart();
		held = "";
		return text;
	};
}

/**
 * Any OpenAI-compatible `/chat/completions` endpoint as the agent: Groq, OpenAI, Ollama, LM Studio,
 * ... TanStack AI runs the model/tool loop; Casa keeps the conversation and calls the tools, so the
 * tool policy is enforced here on every call.
 */
export class OpenAiBackend implements AgentBackend {
	readonly label: string;
	private modelOverride?: string;
	private history: ModelMessage[] = [];
	private current?: AbortController;
	private abortReason?: string;
	/** Turns run one at a time. */
	private queue: Promise<unknown> = Promise.resolve();
	/** Tool schemas of the running request, by name; see `wireSchema`. */
	private schemas = new Map<string, Record<string, unknown>>();
	private conversation = 0;

	constructor(private readonly host: BackendHost) {
		this.label = host.config.agent.baseUrl;
	}

	get model(): string {
		return this.modelOverride ?? this.host.config.agent.model;
	}

	get busy(): boolean {
		return this.current !== undefined;
	}

	setModel(model: string): void {
		this.modelOverride = model;
	}

	toolsChanged(): void {}

	async warmUp(): Promise<void> {}

	async prepare(): Promise<void> {}

	reset(): void {
		this.history = [];
		this.conversation++;
	}

	abort(): void {
		this.stop("aborted");
	}

	async close(): Promise<void> {
		this.stop("closed");
	}

	private stop(reason: string): void {
		if (!this.current) return;
		this.abortReason ??= reason;
		this.current.abort();
	}

	run(message: string, opts: AskOptions): Promise<TurnOutcome> {
		const turn = this.queue.then(() => this.runTurn(message, opts));
		this.queue = turn.catch(() => {});
		return turn;
	}

	private async runTurn(message: string, opts: AskOptions): Promise<TurnOutcome> {
		const agentCfg = this.host.config.agent;
		const ctrl = new AbortController();
		this.current = ctrl;
		this.abortReason = undefined;
		const onAbort = () => this.stop("aborted");
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => {
			log.warn(`Request timed out after ${agentCfg.requestTimeoutSec}s`);
			this.stop(`timed out after ${agentCfg.requestTimeoutSec}s`);
		}, agentCfg.requestTimeoutSec * 1000);
		const conversation = this.conversation;
		try {
			const models = [this.model, ...agentCfg.fallbackModels.filter((m) => m !== this.model)];
			let outcome: (TurnOutcome & { added: ModelMessage[]; output: boolean }) | undefined;
			for (const model of models) {
				outcome = await this.attempt(model, message, opts, ctrl);
				// The endpoint refused a malformed tool call before anything ran: models usually get it right the next time.
				if (outcome.error && !outcome.output && !ctrl.signal.aborted && TOOL_CALL_REJECTED.test(outcome.error)) {
					log.debug(`Retrying after a rejected tool call: ${outcome.error}`);
					outcome = await this.attempt(model, message, opts, ctrl);
				}
				// Fall back only if nothing happened yet: a tool may have changed the home otherwise.
				if (!outcome.error || outcome.output || ctrl.signal.aborted) break;
				if (model !== models.at(-1)) log.warn(`${model} failed (${outcome.error}), trying the next model`);
			}
			const { added, output: _output, ...result } = outcome!;
			if (!result.error && conversation === this.conversation) this.history = trimHistory([...this.history, { role: "user", content: message }, ...added]);
			return result;
		} finally {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			this.current = undefined;
		}
	}

	/** One try on one model. Everything it adds to the conversation comes back in `added`. */
	private async attempt(
		model: string,
		message: string,
		opts: AskOptions,
		ctrl: AbortController,
	): Promise<TurnOutcome & { added: ModelMessage[]; output: boolean }> {
		const agentCfg = this.host.config.agent;
		const labels = this.host.toolLabels();
		const tools = this.tools(ctrl.signal);
		const fullNames = new Map(tools.map((t) => [t.name, t.fullName]));
		this.schemas = new Map(tools.map((t) => [t.name, wireSchema(t.inputSchema)]));

		const added: ModelMessage[] = [];
		const toolCalls: TurnOutcome["toolCalls"] = [];
		const names = new Map<string, string>();
		const calls = new Map<string, { name: string; input: unknown }>();
		let assistant: { text: string; calls: NonNullable<ModelMessage["toolCalls"]> } = { text: "", calls: [] };
		let reply = "";
		let visible = thinkingFilter();
		let output = false;
		let error: string | undefined;
		const flush = () => {
			if (!assistant.text && !assistant.calls.length) return;
			added.push({ role: "assistant", content: assistant.text.replace(THINKING, "") || null, ...(assistant.calls.length ? { toolCalls: assistant.calls } : {}) });
			assistant = { text: "", calls: [] };
		};

		try {
			const stream = chat({
				threadId: `casa-${this.conversation}`,
				adapter: this.adapter(model),
				systemPrompts: [this.systemPrompt()],
				messages: trimHistory([...this.history, { role: "user", content: message }]),
				tools: tools as never,
				// The next tool often depends on the last result, and two spoken confirmations can't overlap.
				toolExecution: "sequential",
				agentLoopStrategy: maxIterations(agentCfg.maxTurns),
				abortController: ctrl,
			}) as AsyncIterable<{ type: string; [key: string]: any }>;

			for await (const e of stream) {
				switch (e.type) {
					case "TEXT_MESSAGE_START":
						reply = "";
						visible = thinkingFilter();
						break;
					case "TEXT_MESSAGE_CONTENT": {
						output = true;
						reply += e.delta;
						const text = visible(e.delta);
						assistant.text += text;
						if (text) opts.onTextDelta?.(text);
						break;
					}
					case "TOOL_CALL_START":
						names.set(e.toolCallId, e.toolCallName);
						break;
					case "TOOL_CALL_END": {
						output = true;
						reply = "";
						const wireName = names.get(e.toolCallId) ?? String(e.toolCallName);
						const name = fullNames.get(wireName) ?? wireName;
						calls.set(e.toolCallId, { name, input: e.input });
						assistant.calls.push({ id: e.toolCallId, type: "function", function: { name: wireName, arguments: JSON.stringify(e.input ?? {}) } });
						log.debug(`→ ${name} ${JSON.stringify(e.input)}`);
						opts.onTool?.({ phase: "start", id: e.toolCallId, toolName: name, label: labels.get(name) ?? name, args: e.input });
						break;
					}
					case "TOOL_CALL_RESULT": {
						flush();
						const call = calls.get(e.toolCallId);
						const content = String(e.content ?? "");
						added.push({ role: "tool", toolCallId: e.toolCallId, content });
						if (!call) break;
						const isError = this.failed.delete(e.toolCallId);
						log.debug(`← ${call.name}${isError ? " (error)" : ""} ${content.slice(0, 300)}`);
						toolCalls.push({ name: call.name, isError });
						opts.onTool?.({ phase: "end", id: e.toolCallId, toolName: call.name, label: labels.get(call.name) ?? call.name, args: call.input, isError, result: content });
						break;
					}
					case "RUN_ERROR":
						error = String(e.message ?? e.error?.message ?? "The model reported an error");
						break;
				}
			}
		} catch (err) {
			error = (err as Error).message;
		}
		flush();
		if (ctrl.signal.aborted) error = this.abortReason ?? "aborted";

		const text = reply.replace(THINKING, "").replace(UNFINISHED_THINKING, "").trim();
		if (!error && !text) error = toolCalls.length ? `Stopped after ${agentCfg.maxTurns} turns (agent.maxTurns)` : "The model returned an empty reply";
		return { text: error ? "" : text, model, toolCalls, error, added, output };
	}

	/** Calls whose result is an error. The stream only carries the text, which the model gets either way. */
	private readonly failed = new Set<string>();

	private fail(ctx: { toolCallId?: string } | undefined, text: string): string {
		if (ctx?.toolCallId) this.failed.add(ctx.toolCallId);
		return text;
	}

	private systemPrompt(): string {
		const prompt = this.host.systemPrompt();
		const handbook = this.host.config.agent.claudeMd;
		if (handbook === false) return prompt;
		try {
			return `${prompt}\n\n${readFileSync(handbook, "utf8")}`;
		} catch (err) {
			log.warn(`Could not read the handbook ${handbook}: ${(err as Error).message}`);
			return prompt;
		}
	}

	private adapter(model: string): AnyTextAdapter {
		const { baseUrl, apiKey } = this.host.config.agent;
		const provider = openaiCompatible({
			name: "casa",
			baseURL: baseUrl,
			apiKey: openAiApiKey(baseUrl, apiKey) ?? "none",
			models: [model],
			api: "chat-completions",
			maxRetries: 1,
			fetch: (url, init) => fetch(url, this.withWireSchemas(init)),
		}) as (model: string) => AnyTextAdapter;
		return provider(model);
	}

	private withWireSchemas(init: RequestInit | undefined): RequestInit | undefined {
		if (typeof init?.body !== "string") return init;
		const body = JSON.parse(init.body) as { tools?: { function: { name: string; parameters?: unknown; strict?: boolean } }[] };
		for (const tool of body.tools ?? []) {
			delete tool.function.strict;
			tool.function.parameters = this.schemas.get(tool.function.name) ?? tool.function.parameters;
		}
		return { ...init, body: JSON.stringify(body) };
	}

	/** Allowed and `confirm` tools only, so denied ones don't exist as far as the model can tell. */
	private tools(signal: AbortSignal): BackendTool[] {
		const out: (Omit<BackendTool, "name"> & { server: string; tool: string })[] = [];
		for (const tool of this.host.mcp?.getTools() ?? []) {
			out.push({
				server: tool.server,
				tool: tool.remoteName,
				fullName: tool.name,
				description: tool.description,
				inputSchema: tool.inputSchema,
				execute: async (args, ctx) => {
					if (tool.decision === "confirm" && !(await this.host.confirm({ toolName: tool.name, label: tool.label, server: tool.server, args }))) {
						log.info(`User declined ${tool.name}`);
						return this.fail(ctx, "The user did not confirm this action, so it was not performed. Do not retry it.");
					}
					const conn = this.host.mcp?.connection(tool.server);
					if (!conn) return this.fail(ctx, `Server ${tool.server} is not connected`);
					try {
						const res = await conn.callTool(tool.remoteName, args, signal);
						return res.isError ? this.fail(ctx, res.text || "The tool failed") : res.text;
					} catch (err) {
						return this.fail(ctx, (err as Error).message);
					}
				},
			});
		}
		for (const { server } of this.host.localServers) {
			for (const def of server.definitions) {
				out.push({
					server: server.name,
					tool: def.name,
					fullName: claudeToolName(server.name, def.name),
					description: def.description,
					inputSchema: def.inputSchema as Record<string, unknown>,
					execute: async (args, ctx) => {
						try {
							const res = await def.run(args);
							return res.isError ? this.fail(ctx, res.text) : res.text;
						} catch (err) {
							return this.fail(ctx, (err as Error).message);
						}
					},
				});
			}
		}
		const names = assignToolNames(out);
		return out
			.map(({ server: _server, tool: _tool, ...t }, i) => ({ ...t, name: names[i] }))
			.filter((t) => {
				if (t.name.length <= MAX_TOOL_NAME) return true;
				log.warn(`Skipping tool ${t.fullName}: the name is longer than ${MAX_TOOL_NAME} characters`);
				return false;
			});
	}
}
