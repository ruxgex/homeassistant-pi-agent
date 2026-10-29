import { Agent, type AgentMessage, type AgentTool } from "@mariozechner/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@mariozechner/pi-ai";
import type { Config, ModelConfig } from "../config/schema.js";
import type { McpAgentTool, McpManager } from "../mcp/manager.js";
import { createLogger } from "../util/log.js";
import { modelLabel, resolveModel } from "./model.js";
import { buildSystemPrompt } from "./prompt.js";

const log = createLogger("agent");

export interface ConfirmRequest {
	toolName: string;
	label: string;
	server?: string;
	args: unknown;
}

/** Return true to let the tool run. */
export type ConfirmHandler = (req: ConfirmRequest) => Promise<boolean>;

export interface ToolEvent {
	phase: "start" | "end";
	toolName: string;
	label: string;
	args: unknown;
	isError?: boolean;
	result?: string;
}

export interface AskOptions {
	onTextDelta?: (delta: string) => void;
	onTool?: (event: ToolEvent) => void;
	signal?: AbortSignal;
}

export interface AskResult {
	text: string;
	model: string;
	toolCalls: { name: string; isError: boolean }[];
	error?: string;
}

export interface HomeAgentOptions {
	config: Config;
	mcp?: McpManager;
	mode: "voice" | "text";
	confirm?: ConfirmHandler;
	/** Extra local tools in addition to MCP tools. */
	tools?: AgentTool[];
}

/** Keep only the last `maxTurns` user turns (and everything after them) in the LLM context. */
export function trimToRecentTurns(messages: AgentMessage[], maxTurns: number): AgentMessage[] {
	let seen = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		if ((messages[i] as { role?: string }).role === "user" && ++seen === maxTurns) return messages.slice(i);
	}
	return messages;
}

export function assistantText(message: AgentMessage | undefined): string {
	if (!message || (message as { role?: string }).role !== "assistant") return "";
	return (message as AssistantMessage).content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("")
		.trim();
}

function textOfResult(result: unknown): string {
	const content = (result as { content?: { type: string; text?: string }[] })?.content;
	if (!Array.isArray(content)) return "";
	return content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
}

/**
 * The Home Assistant agent: a pi `Agent` wired to MCP tools, with conversation expiry,
 * tool policy enforcement, a per-request tool budget and model fallback.
 */
export class HomeAgent {
	readonly agent: Agent;
	private readonly config: Config;
	private readonly mcp?: McpManager;
	private readonly mode: "voice" | "text";
	private readonly extraTools: AgentTool[];
	private readonly apiKeys = new Map<string, string>();
	private primary: Model<Api>;
	private fallbacks: Model<Api>[];
	private lastActivity = 0;
	private toolCallsThisRun = 0;
	confirm?: ConfirmHandler;

	constructor(opts: HomeAgentOptions) {
		this.config = opts.config;
		this.mcp = opts.mcp;
		this.mode = opts.mode;
		this.confirm = opts.confirm;
		this.extraTools = opts.tools ?? [];

		const agentCfg = opts.config.agent;
		this.primary = this.registerModel(agentCfg.model);
		this.fallbacks = agentCfg.fallbackModels.map((m) => this.registerModel(m));

		this.agent = new Agent({
			initialState: {
				systemPrompt: "",
				model: this.primary,
				thinkingLevel: agentCfg.thinking ?? "off",
				tools: [],
			},
			getApiKey: (provider) => this.apiKeys.get(provider),
			transformContext: async (messages) => trimToRecentTurns(messages, agentCfg.maxHistoryTurns),
			beforeToolCall: async ({ toolCall, args }) => this.beforeToolCall(toolCall.name, args),
			// Home automation tools are cheap and mostly independent; sequential keeps device
			// commands in the order the model issued them.
			toolExecution: "sequential",
		});

		if (this.mcp) this.mcp.onToolsChanged = () => this.refreshTools();
		this.refreshTools();
	}

	private registerModel(cfg: ModelConfig): Model<Api> {
		const model = resolveModel(cfg);
		if (cfg.apiKey) this.apiKeys.set(model.provider, cfg.apiKey);
		return model;
	}

	get model(): Model<Api> {
		return this.primary;
	}

	/** Switch the primary model at runtime (e.g. `/model openai/gpt-5.4-mini` in chat). */
	setModel(cfg: ModelConfig): Model<Api> {
		this.primary = this.registerModel(cfg);
		this.agent.state.model = this.primary;
		return this.primary;
	}

	get tools(): AgentTool[] {
		return this.agent.state.tools;
	}

	refreshTools(): void {
		this.agent.state.tools = [...(this.mcp?.getTools() ?? []), ...this.extraTools];
	}

	reset(): void {
		this.agent.reset();
		this.refreshTools();
		this.agent.state.model = this.primary;
	}

	private async beforeToolCall(name: string, args: unknown) {
		this.toolCallsThisRun++;
		const limit = this.config.agent.maxToolCalls;
		if (this.toolCallsThisRun > limit) {
			if (this.toolCallsThisRun > limit + 2) this.agent.abort();
			return { block: true, reason: `Tool call limit (${limit}) reached for this request. Stop calling tools and answer the user.` };
		}
		const tool = this.agent.state.tools.find((t) => t.name === name) as McpAgentTool | undefined;
		if (tool?.mcp?.decision === "confirm") {
			const approved = this.confirm
				? await this.confirm({ toolName: name, label: tool.label, server: tool.mcp.server, args }).catch((err) => {
						log.warn("Confirmation failed", err);
						return false;
					})
				: false;
			if (!approved) {
				log.info(`User declined ${name}`);
				return { block: true, reason: "The user did not confirm this action, so it was not performed. Do not retry it." };
			}
		}
		return undefined;
	}

	private systemPrompt(): string {
		return buildSystemPrompt({
			name: this.config.agent.name,
			language: this.config.language,
			mode: this.mode,
			serverContext: this.mcp?.getContext(),
			instructions: this.config.agent.instructions,
			override: this.config.agent.systemPrompt,
		});
	}

	/** Send one user request through the agent loop and return the final reply. */
	async ask(text: string, opts: AskOptions = {}): Promise<AskResult> {
		const agentCfg = this.config.agent;
		const now = Date.now();
		if (this.lastActivity && agentCfg.conversationTimeoutSec > 0 && now - this.lastActivity > agentCfg.conversationTimeoutSec * 1000) {
			log.debug("Conversation expired, starting fresh");
			this.reset();
		}
		this.lastActivity = now;
		this.toolCallsThisRun = 0;
		this.agent.state.systemPrompt = this.systemPrompt();
		this.agent.state.model = this.primary;

		const toolCalls: AskResult["toolCalls"] = [];
		const labels = new Map(this.agent.state.tools.map((t) => [t.name, t.label]));
		const argsById = new Map<string, unknown>();
		const unsubscribe = this.agent.subscribe((event) => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				opts.onTextDelta?.(event.assistantMessageEvent.delta);
			} else if (event.type === "tool_execution_start") {
				argsById.set(event.toolCallId, event.args);
				log.debug(`→ ${event.toolName} ${JSON.stringify(event.args)}`);
				opts.onTool?.({ phase: "start", toolName: event.toolName, label: labels.get(event.toolName) ?? event.toolName, args: event.args });
			} else if (event.type === "tool_execution_end") {
				const result = textOfResult(event.result);
				log.debug(`← ${event.toolName}${event.isError ? " (error)" : ""} ${result.slice(0, 300)}`);
				toolCalls.push({ name: event.toolName, isError: event.isError });
				opts.onTool?.({
					phase: "end",
					toolName: event.toolName,
					label: labels.get(event.toolName) ?? event.toolName,
					args: argsById.get(event.toolCallId),
					isError: event.isError,
					result,
				});
			}
		});

		const onAbort = () => this.agent.abort();
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => {
			log.warn(`Request timed out after ${agentCfg.requestTimeoutSec}s`);
			this.agent.abort();
		}, agentCfg.requestTimeoutSec * 1000);

		const historyLength = this.agent.state.messages.length;
		try {
			await this.agent.prompt(text);
			// On provider errors, drop the failed reply and retry the same context on each fallback model.
			for (const fallback of this.fallbacks) {
				const last = this.lastAssistant();
				if (last?.stopReason !== "error") break;
				log.warn(`${modelLabel(this.agent.state.model)} failed (${last.errorMessage}); falling back to ${modelLabel(fallback)}`);
				this.agent.state.messages = this.agent.state.messages.slice(0, -1);
				this.agent.state.model = fallback;
				await this.agent.continue();
			}
		} finally {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			unsubscribe();
			this.lastActivity = Date.now();
		}

		const last = this.lastAssistant();
		const result: AskResult = {
			text: assistantText(last),
			model: modelLabel(this.agent.state.model),
			toolCalls,
		};
		if (last?.stopReason === "error" || last?.stopReason === "aborted") {
			result.error = last.errorMessage ?? last.stopReason;
			// Roll back the failed exchange so the next request doesn't start from a broken transcript.
			this.agent.state.messages = this.agent.state.messages.slice(0, historyLength);
		}
		this.agent.state.model = this.primary;
		return result;
	}

	private lastAssistant(): AssistantMessage | undefined {
		const msgs = this.agent.state.messages;
		for (let i = msgs.length - 1; i >= 0; i--) {
			if ((msgs[i] as { role?: string }).role === "assistant") return msgs[i] as AssistantMessage;
		}
		return undefined;
	}

	abort(): void {
		this.agent.abort();
	}
}
