import type { AgentConfig, Config } from "../config/schema.js";
import type { LocalMcpServer, LocalTool } from "../mcp/local-server.js";
import type { McpManager } from "../mcp/manager.js";
import { claudeToolName } from "../mcp/policy.js";
import type { ConfirmRequest } from "../protocol.js";
import { createLogger } from "../util/log.js";

/** Return true to let the tool run. */
export type ConfirmHandler = (req: ConfirmRequest) => Promise<boolean>;

export interface ToolEvent {
	phase: "start" | "end";
	/** The model's id for the call, shared by the start and end of one call. */
	id?: string;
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

export interface TurnOutcome {
	text: string;
	/** The model that actually answered. */
	model: string;
	toolCalls: { name: string; isError: boolean }[];
	error?: string;
}

export interface LocalServerEntry {
	server: LocalMcpServer;
	instructions?: string;
	label?: string;
}

/** One tool of a server Casa runs itself, under the name Claude Code gives it. */
export interface OwnTool {
	fullName: string;
	label: string;
	server: LocalMcpServer;
	def: LocalTool;
}

export function ownTools(entries: readonly LocalServerEntry[]): OwnTool[] {
	return entries.flatMap(({ server, label }) =>
		server.definitions.map((def) => ({
			fullName: claudeToolName(server.name, def.name),
			label: label ? `${label}: ${def.name.replace(/_/g, " ")}` : def.name,
			server,
			def,
		})),
	);
}

/** What a backend gets from `HomeAgent`: everything that doesn't depend on the model behind it. */
export interface BackendHost {
	readonly config: Config;
	readonly mcp?: McpManager;
	/** Tool servers Casa runs itself (e.g. the dashboard); their tools are always allowed. */
	readonly localServers: readonly LocalServerEntry[];
	systemPrompt(): string;
	/** Display names by full tool name. */
	toolLabels(): Map<string, string>;
	/**
	 * The tool policy for one call: undefined when it may run, else what to tell the model. Asks the
	 * user first about `confirm` tools. Never rejects.
	 */
	mayRun(toolName: string, args: unknown): Promise<string | undefined>;
}
/** The model side of the agent: one conversation, run one turn at a time. */
export interface AgentBackend {
	/** Shown in logs, e.g. "Claude Code". */
	readonly label: string;
	readonly model: string;
	/** Short model names the backend understands besides full ones, e.g. Claude Code's `haiku`. */
	readonly aliases: readonly string[];
	readonly busy: boolean;
	/** Switch the model at runtime. The conversation carries over. */
	setModel(model: string): void;
	toolsChanged?(): void;
	/** Get ready for the next request, and stay ready from then on. Never rejects. */
	warmUp?(): Promise<void>;
	/** Get ready for the request about to run, without staying ready afterwards. */
	prepare?(): Promise<void>;
	run(message: string, opts: AskOptions): Promise<TurnOutcome>;
	reset(): void;
	abort(): void;
	close(): Promise<void>;
}

const log = createLogger("agent");

export const maxTurnsError = (agent: AgentConfig) => `Stopped after ${agent.maxTurns} turns (agent.maxTurns)`;

/**
 * Calls `stop` when the turn outlives `agent.requestTimeoutSec` or the caller aborts it.
 * Returns the function that ends the watch.
 */
export function guardTurn(agent: AgentConfig, signal: AbortSignal | undefined, stop: (reason: string) => void): () => void {
	const onAbort = () => stop("aborted");
	signal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => {
		log.warn(`Request timed out after ${agent.requestTimeoutSec}s`);
		stop(`timed out after ${agent.requestTimeoutSec}s`);
	}, agent.requestTimeoutSec * 1000);
	return () => {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	};
}

/** The tool calls of one turn: logged, reported through `onTool`, and listed for the outcome. */
export class TurnTools {
	readonly calls: TurnOutcome["toolCalls"] = [];
	private readonly open = new Map<string, { name: string; args: unknown }>();

	constructor(
		private readonly opts: AskOptions,
		private readonly labels: Map<string, string>,
	) {}

	start(id: string, name: string, args: unknown): void {
		this.open.set(id, { name, args });
		log.debug(`→ ${name} ${JSON.stringify(args)}`);
		this.opts.onTool?.({ phase: "start", id, toolName: name, label: this.labels.get(name) ?? name, args });
	}

	/** Ignores calls that weren't started through `start` (e.g. Claude Code's permission prompts). */
	end(id: string, result: string, isError: boolean): void {
		const call = this.open.get(id);
		if (!call) return;
		this.open.delete(id);
		log.debug(`← ${call.name}${isError ? " (error)" : ""} ${result.slice(0, 300)}`);
		this.calls.push({ name: call.name, isError });
		this.opts.onTool?.({ phase: "end", id, toolName: call.name, label: this.labels.get(call.name) ?? call.name, args: call.args, isError, result });
	}
}
