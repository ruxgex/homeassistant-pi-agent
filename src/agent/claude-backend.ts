import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { claudeToolName } from "../mcp/policy.js";
import { createLogger } from "../util/log.js";
import { type ApprovalDecision, ApprovalServer } from "./approval-server.js";
import type { AgentBackend, AskOptions, BackendHost, TurnOutcome } from "./backend.js";
import {
	APPROVAL_TOOL_NAME,
	buildClaudeArgs,
	buildMcpConfig,
	type ClaudeEvent,
	type ContentBlock,
	resultText,
	userMessageLine,
} from "./claude-cli.js";

const log = createLogger("agent");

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

/** One running `claude -p --input-format stream-json` process. */
class ClaudeProcess {
	readonly child: ChildProcess;
	readonly startedAt = Date.now();
	lastUsed = Date.now();
	sessionId?: string;
	model?: string;
	exited = false;
	exitCode: number | null = null;
	spawnError?: Error;
	killedFor?: string;
	stderr = "";
	/** Resolves when the current turn's `result` has arrived, i.e. the process is ready for the next message. */
	idle: Promise<void> = Promise.resolve();
	onEvent?: (event: ClaudeEvent) => void;
	onExit?: () => void;

	constructor(
		command: string[],
		args: string[],
		cwd: string,
		readonly signature: string,
	) {
		const [cmd, ...cmdArgs] = command;
		this.child = spawn(cmd, [...cmdArgs, ...args], { cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env });
		const lines = createInterface({ input: this.child.stdout! });
		lines.on("line", (line) => {
			if (!line.trim()) return;
			let event: ClaudeEvent;
			try {
				event = JSON.parse(line) as ClaudeEvent;
			} catch {
				log.debug(`claude: ${line}`);
				return;
			}
			this.onEvent?.(event);
		});
		this.child.stderr!.on("data", (d) => {
			this.stderr = (this.stderr + d).slice(-4000);
		});
		this.child.stdin!.on("error", () => {}); // the process may already be gone
		const done = () => {
			if (this.exited) return;
			this.exited = true;
			lines.close();
			// Let readline deliver the last lines before reporting the exit.
			setImmediate(() => this.onExit?.());
		};
		this.child.on("error", (err) => {
			this.spawnError = err;
			done();
		});
		this.child.on("close", (code) => {
			this.exitCode = code;
			done();
		});
	}

	send(text: string): void {
		this.lastUsed = Date.now();
		this.child.stdin!.write(userMessageLine(text));
	}

	kill(reason: string): void {
		this.killedFor ??= reason;
		if (this.exited) return;
		this.child.stdin!.end();
		this.child.kill("SIGTERM");
	}

	describeExit(): string {
		if (this.spawnError) return `Could not start ${this.child.spawnfile}: ${this.spawnError.message}`;
		if (this.killedFor) return this.killedFor;
		const tail = this.stderr.trim().split("\n").slice(-3).join(" ");
		return `claude exited with code ${this.exitCode}${tail ? `: ${tail}` : ""}`;
	}
}

interface Turn {
	opts: AskOptions;
	toolCalls: TurnOutcome["toolCalls"];
	argsById: Map<string, { name: string; input: unknown }>;
	labels: Map<string, string>;
	/** Text blocks of the assistant message being streamed. */
	messageText: string[];
	stopReason?: string | null;
	replied: boolean;
	reply: (r: { text: string; error?: string }) => void;
	finished: () => void;
}

/**
 * Claude Code as the agent. It keeps one headless `claude -p` process running
 * (`--input-format stream-json`), started before the user speaks, so a request only pays for the
 * model itself. A conversation is that process's session; `reset` replaces it with a fresh,
 * pre-started one.
 */
export class ClaudeBackend implements AgentBackend {
	readonly label = "Claude Code";
	private readonly approval: ApprovalServer;
	private modelOverride?: string;
	private proc?: ClaudeProcess;
	private spawning?: Promise<ClaudeProcess>;
	private turn?: Turn;
	private turnProc?: ClaudeProcess;
	/** Session of the current conversation; survives a process restart (e.g. a model switch) via --resume. */
	private sessionId?: string;
	private keepWarm = false;
	private closed = false;
	private recycleTimer?: NodeJS.Timeout;

	constructor(private readonly host: BackendHost) {
		this.approval = new ApprovalServer((name, input) => this.approve(name, input));
	}

	get model(): string {
		return this.modelOverride ?? this.host.config.agent.model;
	}

	get busy(): boolean {
		return this.turn !== undefined;
	}

	setModel(model: string): void {
		this.modelOverride = model;
		if (this.keepWarm && !this.turn) void this.warmUp();
	}

	/** Replaces the pre-started process, or does so on the next request. */
	toolsChanged(): void {
		if (this.keepWarm && !this.turn) void this.warmUp();
	}

	/**
	 * Start the Claude process now, so the first request doesn't wait for it, and keep one
	 * ready from then on (after each conversation, and when the idle one is recycled).
	 */
	async warmUp(): Promise<void> {
		if (this.closed) return;
		this.keepWarm = true;
		this.startRecycleTimer();
		try {
			await this.ensureProcess();
		} catch (err) {
			log.warn(`Could not pre-start Claude Code: ${(err as Error).message}`);
		}
	}

	async prepare(): Promise<void> {
		await this.ensureProcess();
	}

	/** Forget the conversation: the next request starts a new Claude session. */
	reset(): void {
		this.sessionId = undefined;
		const proc = this.proc;
		this.proc = undefined;
		// A process that has never been used is still a fresh session: keep it.
		if (proc && !proc.sessionId && !proc.exited && !this.turn) {
			this.proc = proc;
			return;
		}
		proc?.kill("conversation ended");
		if (this.keepWarm && !this.closed) void this.warmUp();
	}

	abort(): void {
		if (this.turn) this.proc?.kill("aborted");
	}

	async close(): Promise<void> {
		this.closed = true;
		this.keepWarm = false;
		clearInterval(this.recycleTimer);
		this.proc?.kill("closed");
		this.proc = undefined;
		await this.approval.close();
	}

	async run(message: string, opts: AskOptions): Promise<TurnOutcome> {
		const proc = await this.ensureProcess();
		await proc.idle;
		log.debug(`claude (pid ${proc.child.pid}) ← ${message.slice(-200)}`);
		const outcome = await this.runTurn(proc, message, opts);
		if (!outcome.error) this.sessionId = proc.sessionId ?? this.sessionId;
		return { ...outcome, model: proc.model ?? this.model };
	}

	/** Replace an idle, unused pre-started process now and then, so it never goes stale. */
	private startRecycleTimer(): void {
		const sec = this.host.config.agent.recycleIdleSec;
		if (this.recycleTimer || sec <= 0) return;
		this.recycleTimer = setInterval(() => {
			const p = this.proc;
			if (!p || this.turn || this.sessionId || Date.now() - p.lastUsed < sec * 1000) return;
			log.debug("Recycling the idle Claude process");
			this.proc = undefined;
			p.kill("recycled");
			void this.warmUp();
		}, Math.min(sec * 1000, 60_000));
		this.recycleTimer.unref();
	}

	// ── process management ─────────────────────────────────────────────────

	/** Install (or remove) the CLAUDE.md handbook in the work directory. */
	private installClaudeMd(dir: string): void {
		const target = join(dir, "CLAUDE.md");
		const source = this.host.config.agent.claudeMd;
		if (source === false) {
			rmSync(target, { force: true });
			return;
		}
		try {
			const content = readFileSync(source, "utf8");
			if (!existsSync(target) || readFileSync(target, "utf8") !== content) writeFileSync(target, content);
		} catch (err) {
			log.warn(`Could not install CLAUDE.md from ${source}: ${(err as Error).message}`);
		}
	}

	/** Everything that determines how the process is started; a change means a restart. */
	private async spec(): Promise<{ args: (resume?: string) => string[]; signature: string }> {
		const agentCfg = this.host.config.agent;
		const dir = agentCfg.workDir;
		mkdirSync(dir, { recursive: true });
		this.installClaudeMd(dir);

		const all = this.host.mcp?.listTools() ?? [];
		const needsApproval = all.some((t) => t.decision === "confirm");
		const approval = needsApproval ? { url: await this.approval.start(), token: this.approval.token } : undefined;
		const local = await Promise.all(
			this.host.localServers.map(async ({ server }) => ({ name: server.name, url: await server.start(), token: server.token, tools: server.toolNames })),
		);
		const doc = buildMcpConfig(this.host.config.mcpServers, this.host.mcp?.resolvedTransports(), approval, local);
		const json = JSON.stringify(doc, null, 2);
		const mcpConfigPath = join(dir, ".casa-mcp.json");
		// It holds tokens, so owner-only.
		if (!existsSync(mcpConfigPath) || readFileSync(mcpConfigPath, "utf8") !== json) writeFileSync(mcpConfigPath, json, { mode: 0o600 });
		chmodSync(mcpConfigPath, 0o600);

		const args = (resume?: string) =>
			buildClaudeArgs({
				agent: agentCfg,
				model: this.modelOverride,
				systemPrompt: this.host.systemPrompt(),
				mcpConfigPath,
				allowedTools: [
					...all.filter((t) => t.decision === "allow").map((t) => t.name),
					...local.flatMap((l) => l.tools.map((t) => claudeToolName(l.name, t))),
				],
				disallowedTools: all.filter((t) => t.decision === "deny").map((t) => t.name),
				usePermissionTool: needsApproval,
				resume,
			});
		return { args, signature: JSON.stringify([args(), json]) };
	}

	/** The running process if it matches the current configuration, otherwise a new one. */
	private async ensureProcess(): Promise<ClaudeProcess> {
		this.spawning ??= (async () => {
			try {
				const { args, signature } = await this.spec();
				const current = this.proc;
				if (current && !current.exited && current.signature === signature) return current;
				if (current) {
					// Tools, model or prompt changed: restart, keeping the conversation if there is one.
					log.debug("Configuration changed, restarting Claude Code");
					await current.idle;
					current.kill("restarted");
				}
				const resume = current?.sessionId ?? this.sessionId;
				const proc = new ClaudeProcess(this.host.config.agent.command, args(resume), this.host.config.agent.workDir, signature);
				log.debug(`Started Claude Code (pid ${proc.child.pid}${resume ? `, resuming ${resume}` : ""})`);
				proc.onEvent = (e) => this.onEvent(proc, e);
				proc.onExit = () => this.onExit(proc);
				this.proc = proc;
				return proc;
			} finally {
				this.spawning = undefined;
			}
		})();
		return this.spawning;
	}

	private onExit(proc: ClaudeProcess): void {
		if (this.proc === proc) this.proc = undefined;
		if (!proc.killedFor) log.warn(proc.describeExit());
		const turn = this.turn;
		if (turn && proc === this.turnProc) {
			turn.reply({ text: "", error: proc.describeExit() });
			turn.finished();
		}
	}

	// ── tool approval ──────────────────────────────────────────────────────

	/** Called (through the approval server) when Claude wants a tool that is not pre-approved. */
	private async approve(toolName: string, input: unknown): Promise<ApprovalDecision> {
		const tool = this.host.mcp?.listTools().find((t) => t.name === toolName);
		if (tool?.decision !== "confirm") {
			log.info(`Denied ${toolName}: not allowed by the tool policy`);
			return { behavior: "deny", message: "This tool is not allowed." };
		}
		if (!(await this.host.confirm({ toolName, label: tool.label, server: tool.server, args: input }))) {
			log.info(`User declined ${toolName}`);
			return { behavior: "deny", message: "The user did not confirm this action, so it was not performed. Do not retry it." };
		}
		return { behavior: "allow", updatedInput: input };
	}

	// ── requests ───────────────────────────────────────────────────────────

	private runTurn(proc: ClaudeProcess, message: string, opts: AskOptions): Promise<{ text: string; toolCalls: TurnOutcome["toolCalls"]; error?: string }> {
		const agentCfg = this.host.config.agent;
		return new Promise((resolve) => {
			const labels = this.host.toolLabels();
			let finishIdle!: () => void;
			proc.idle = new Promise((r) => (finishIdle = r));

			const cleanup = () => {
				clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
			};
			const turn: Turn = {
				opts,
				labels,
				toolCalls: [],
				argsById: new Map(),
				messageText: [],
				replied: false,
				reply: (r) => {
					if (turn.replied) return;
					turn.replied = true;
					cleanup();
					resolve({ ...r, text: r.text.trim(), toolCalls: turn.toolCalls });
				},
				finished: () => {
					if (this.turn === turn) {
						this.turn = undefined;
						this.turnProc = undefined;
					}
					finishIdle();
				},
			};
			const onAbort = () => proc.kill("aborted");
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(() => {
				log.warn(`Request timed out after ${agentCfg.requestTimeoutSec}s`);
				proc.kill(`timed out after ${agentCfg.requestTimeoutSec}s`);
			}, agentCfg.requestTimeoutSec * 1000);

			this.turn = turn;
			this.turnProc = proc;
			if (proc.exited) {
				turn.reply({ text: "", error: proc.describeExit() });
				turn.finished();
				return;
			}
			proc.send(message);
		});
	}

	private onEvent(proc: ClaudeProcess, event: ClaudeEvent): void {
		if (event.type === "system" && event.subtype === "init") {
			proc.sessionId = event.session_id;
			if (event.model) proc.model = event.model;
			log.debug(`Claude session ${event.session_id} (${event.model}); tools: ${(event.tools ?? []).join(", ")}`);
			for (const s of event.mcp_servers ?? []) {
				if (s.status !== "connected") log.warn(`Claude Code could not connect to MCP server ${s.name} (${s.status})`);
			}
			return;
		}
		const turn = this.turnProc === proc ? this.turn : undefined;
		if (!turn) return;
		const label = (name: string) => turn.labels.get(name) ?? name;

		switch (event.type) {
			case "stream_event": {
				const e = event.event;
				if (e.type === "message_start") {
					turn.messageText = [];
					turn.stopReason = undefined;
				} else if (e.type === "content_block_delta" && e.delta?.type === "text_delta" && e.delta.text) {
					turn.opts.onTextDelta?.(e.delta.text);
				} else if (e.type === "message_delta") {
					turn.stopReason = e.delta?.stop_reason;
				} else if (e.type === "message_stop" && turn.stopReason === "end_turn" && turn.messageText.length) {
					// The reply is complete. Don't wait for `result`: Claude Code may still do
					// bookkeeping before it reports the turn as finished.
					turn.reply({ text: turn.messageText.join("") });
				}
				break;
			}
			case "assistant":
			case "user": {
				const content = event.message?.content;
				if (!Array.isArray(content)) break;
				for (const block of content as ContentBlock[]) {
					if (block.type === "text" && event.type === "assistant" && block.text) {
						turn.messageText.push(block.text);
					} else if (block.type === "tool_use" && block.id && block.name && block.name !== APPROVAL_TOOL_NAME) {
						turn.argsById.set(block.id, { name: block.name, input: block.input });
						log.debug(`→ ${block.name} ${JSON.stringify(block.input)}`);
						turn.opts.onTool?.({ phase: "start", id: block.id, toolName: block.name, label: label(block.name), args: block.input });
					} else if (block.type === "tool_result" && block.tool_use_id && turn.argsById.has(block.tool_use_id)) {
						const call = turn.argsById.get(block.tool_use_id)!;
						const out = resultText(block);
						const isError = block.is_error === true;
						log.debug(`← ${call.name}${isError ? " (error)" : ""} ${out.slice(0, 300)}`);
						turn.toolCalls.push({ name: call.name, isError });
						turn.opts.onTool?.({ phase: "end", id: block.tool_use_id, toolName: call.name, label: label(call.name), args: call.input, isError, result: out });
					}
				}
				break;
			}
			case "result": {
				if (event.session_id) proc.sessionId = event.session_id;
				if (event.is_error || event.subtype !== "success") {
					const error =
						event.subtype === "error_max_turns"
							? `Stopped after ${this.host.config.agent.maxTurns} turns (agent.maxTurns)`
							: event.errors?.join("; ") || event.result || event.subtype || "claude reported an error";
					turn.reply({ text: "", error });
				} else {
					turn.reply({ text: event.result ?? turn.messageText.join("") });
				}
				turn.finished();
				break;
			}
		}
	}
}
