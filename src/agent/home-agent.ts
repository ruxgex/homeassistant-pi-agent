import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Config } from "../config/schema.js";
import type { McpManager, ToolInfo } from "../mcp/manager.js";
import { createLogger } from "../util/log.js";
import { type ApprovalDecision, ApprovalServer } from "./approval-server.js";
import { APPROVAL_TOOL_NAME, buildClaudeArgs, buildMcpConfig, type ClaudeEvent, type ResultEvent, resultText } from "./claude-cli.js";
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
}

/** Check that the Claude Code CLI can be started; returns its version line. */
export function checkClaude(command: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(command[0], [...command.slice(1), "--version"], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.on("error", (err) =>
			reject(
				new Error(
					`Could not run "${command[0]}" (${err.message}). Install Claude Code (npm install -g @anthropic-ai/claude-code), ` +
						"log in once with `claude` (or set CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`), or set agent.command.",
				),
			),
		);
		child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`"${command.join(" ")} --version" exited with ${code}`))));
	});
}

/**
 * The Home Assistant agent: each request is one headless Claude Code run (`claude -p`) with
 * Casa's MCP servers, tool policy and system prompt. Follow-up requests resume the same Claude
 * session until the conversation goes idle.
 */
export class HomeAgent {
	private readonly config: Config;
	private readonly mcp?: McpManager;
	private readonly mode: "voice" | "text";
	private readonly approval: ApprovalServer;
	private modelOverride?: string;
	private sessionId?: string;
	private lastActivity = 0;
	private child?: ChildProcess;
	confirm?: ConfirmHandler;

	constructor(opts: HomeAgentOptions) {
		this.config = opts.config;
		this.mcp = opts.mcp;
		this.mode = opts.mode;
		this.confirm = opts.confirm;
		this.approval = new ApprovalServer((name, input) => this.approve(name, input));
	}

	/** The Claude Code model alias or name requests run on. */
	get model(): string {
		return this.modelOverride ?? this.config.agent.model;
	}

	/** Switch the model at runtime (e.g. `/model sonnet` in chat). */
	setModel(model: string): string {
		this.modelOverride = model;
		return model;
	}

	/** MCP tools the agent may use (allowed or needing confirmation). */
	get tools(): ToolInfo[] {
		return this.mcp?.getTools() ?? [];
	}

	get busy(): boolean {
		return this.child !== undefined;
	}

	/** Forget the conversation: the next request starts a new Claude session. */
	reset(): void {
		this.sessionId = undefined;
	}

	abort(): void {
		this.child?.kill("SIGTERM");
	}

	async close(): Promise<void> {
		this.abort();
		await this.approval.close();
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

	/** Called (through the approval server) when Claude wants a tool that is not pre-approved. */
	private async approve(toolName: string, input: unknown): Promise<ApprovalDecision> {
		const tool = this.mcp?.listTools().find((t) => t.name === toolName);
		if (tool?.decision !== "confirm") {
			log.info(`Denied ${toolName}: not allowed by the tool policy`);
			return { behavior: "deny", message: "This tool is not allowed." };
		}
		const approved = this.confirm
			? await this.confirm({ toolName, label: tool.label, server: tool.server, args: input }).catch((err) => {
					log.warn("Confirmation failed", err);
					return false;
				})
			: false;
		if (!approved) {
			log.info(`User declined ${toolName}`);
			return { behavior: "deny", message: "The user did not confirm this action, so it was not performed. Do not retry it." };
		}
		return { behavior: "allow", updatedInput: input };
	}

	/** Write the MCP config (it contains tokens, so owner-only) and return its path. */
	private async prepare(needsApproval: boolean): Promise<string> {
		const dir = this.config.agent.workDir;
		mkdirSync(dir, { recursive: true });
		const approval = needsApproval ? { url: await this.approval.start(), token: this.approval.token } : undefined;
		const doc = buildMcpConfig(this.config.mcpServers, this.mcp?.resolvedTransports(), approval);
		const path = join(dir, ".casa-mcp.json");
		writeFileSync(path, JSON.stringify(doc, null, 2), { mode: 0o600 });
		chmodSync(path, 0o600);
		return path;
	}

	/** Send one user request to Claude Code and return the final reply. */
	async ask(text: string, opts: AskOptions = {}): Promise<AskResult> {
		const agentCfg = this.config.agent;
		const now = Date.now();
		if (this.lastActivity && agentCfg.conversationTimeoutSec > 0 && now - this.lastActivity > agentCfg.conversationTimeoutSec * 1000) {
			log.debug("Conversation expired, starting a new session");
			this.reset();
		}
		this.lastActivity = now;

		const all = this.mcp?.listTools() ?? [];
		const allowed = all.filter((t) => t.decision === "allow").map((t) => t.name);
		const denied = all.filter((t) => t.decision === "deny").map((t) => t.name);
		const needsApproval = all.some((t) => t.decision === "confirm");
		const labels = new Map(all.map((t) => [t.name, t.label]));
		const label = (name: string) => labels.get(name) ?? name;

		const args = buildClaudeArgs({
			agent: agentCfg,
			model: this.modelOverride,
			systemPrompt: this.systemPrompt(),
			mcpConfigPath: await this.prepare(needsApproval),
			allowedTools: allowed,
			disallowedTools: denied,
			usePermissionTool: needsApproval,
			resume: this.sessionId,
			streamText: !!opts.onTextDelta,
		});

		const [cmd, ...cmdArgs] = agentCfg.command;
		log.debug(`claude ${this.sessionId ? `(resume ${this.sessionId}) ` : ""}← ${text}`);
		const child = spawn(cmd, [...cmdArgs, ...args], { cwd: agentCfg.workDir, stdio: ["pipe", "pipe", "pipe"], env: process.env });
		this.child = child;

		const toolCalls: AskResult["toolCalls"] = [];
		const argsById = new Map<string, { name: string; input: unknown }>();
		let model = this.model;
		let sessionId: string | undefined;
		let result: ResultEvent | undefined;
		let stderr = "";
		let killedFor: string | undefined;

		const onEvent = (event: ClaudeEvent) => {
			switch (event.type) {
				case "system": {
					if (event.subtype !== "init") break;
					sessionId = event.session_id;
					if (event.model) model = event.model;
					log.debug(`init tools: ${(event.tools ?? []).join(", ")}`);
					for (const s of event.mcp_servers ?? []) {
						if (s.status !== "connected") log.warn(`Claude Code could not connect to MCP server ${s.name} (${s.status})`);
					}
					break;
				}
				case "stream_event": {
					const e = event.event;
					if (e.type === "content_block_delta" && e.delta?.type === "text_delta" && e.delta.text) opts.onTextDelta?.(e.delta.text);
					break;
				}
				case "assistant":
				case "user": {
					const content = event.message?.content;
					if (!Array.isArray(content)) break;
					for (const block of content) {
						if (block.type === "tool_use" && block.id && block.name && block.name !== APPROVAL_TOOL_NAME) {
							argsById.set(block.id, { name: block.name, input: block.input });
							log.debug(`→ ${block.name} ${JSON.stringify(block.input)}`);
							opts.onTool?.({ phase: "start", toolName: block.name, label: label(block.name), args: block.input });
						} else if (block.type === "tool_result" && block.tool_use_id && argsById.has(block.tool_use_id)) {
							const call = argsById.get(block.tool_use_id)!;
							const out = resultText(block);
							const isError = block.is_error === true;
							log.debug(`← ${call.name}${isError ? " (error)" : ""} ${out.slice(0, 300)}`);
							toolCalls.push({ name: call.name, isError });
							opts.onTool?.({ phase: "end", toolName: call.name, label: label(call.name), args: call.input, isError, result: out });
						}
					}
					break;
				}
				case "result":
					result = event;
					break;
			}
		};

		const lines = createInterface({ input: child.stdout! });
		lines.on("line", (line) => {
			if (!line.trim()) return;
			try {
				onEvent(JSON.parse(line) as ClaudeEvent);
			} catch {
				log.debug(`claude: ${line}`);
			}
		});
		child.stderr!.on("data", (d) => {
			stderr = (stderr + d).slice(-4000);
		});

		const kill = (reason: string) => {
			killedFor ??= reason;
			child.kill("SIGTERM");
		};
		const onAbort = () => kill("aborted");
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => {
			log.warn(`Request timed out after ${agentCfg.requestTimeoutSec}s`);
			kill(`timed out after ${agentCfg.requestTimeoutSec}s`);
		}, agentCfg.requestTimeoutSec * 1000);

		const exit = new Promise<{ code: number | null; spawnError?: Error }>((resolve) => {
			child.on("error", (err) => resolve({ code: null, spawnError: err }));
			child.on("close", (code) => resolve({ code }));
		});
		child.stdin!.on("error", () => {}); // the process may exit before reading stdin
		child.stdin!.end(text);

		let exitInfo: { code: number | null; spawnError?: Error };
		try {
			exitInfo = await exit;
			await new Promise((r) => setImmediate(r)); // let readline flush the last lines
		} finally {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			lines.close();
			this.child = undefined;
			this.lastActivity = Date.now();
		}

		// `result` is assigned in a callback, which TypeScript's narrowing can't see.
		const r = result as ResultEvent | undefined;
		const out: AskResult = { text: r?.result?.trim() ?? "", model, toolCalls };
		if (exitInfo.spawnError) {
			out.error = `Could not start ${cmd}: ${exitInfo.spawnError.message}`;
		} else if (killedFor) {
			out.error = killedFor;
		} else if (!r) {
			out.error = `claude exited with code ${exitInfo.code}${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" ")}` : ""}`;
		} else if (r.is_error || r.subtype !== "success") {
			out.error =
				r.subtype === "error_max_turns"
					? `Stopped after ${agentCfg.maxTurns} turns (agent.maxTurns)`
					: (r.errors?.join("; ") || r.result || r.subtype || "claude reported an error");
		}

		if (out.error) {
			// Don't build on a broken transcript: the next request starts a new session.
			this.reset();
		} else {
			this.sessionId = r?.session_id ?? sessionId;
		}
		return out;
	}
}
