import type { Config } from "../config/schema.js";
import type { LocalMcpServer } from "../mcp/local-server.js";
import type { McpManager } from "../mcp/manager.js";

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

/** What a backend gets from `HomeAgent`: everything that doesn't depend on the model behind it. */
export interface BackendHost {
	readonly config: Config;
	readonly mcp?: McpManager;
	/** Tool servers Casa runs itself (e.g. the dashboard); their tools are always allowed. */
	readonly localServers: readonly LocalServerEntry[];
	systemPrompt(): string;
	/** Display names by full tool name. */
	toolLabels(): Map<string, string>;
	/** Ask the user whether a `confirm` tool may run. Never rejects; false on any failure. */
	confirm(req: ConfirmRequest): Promise<boolean>;
}

/** The model side of the agent: one conversation, run one turn at a time. */
export interface AgentBackend {
	/** Shown in logs, e.g. "Claude Code". */
	readonly label: string;
	readonly model: string;
	readonly busy: boolean;
	/** Switch the model at runtime. The conversation carries over. */
	setModel(model: string): void;
	/** The set of local servers changed. */
	toolsChanged(): void;
	/** Get ready before the first request, and stay ready from then on. */
	warmUp(): Promise<void>;
	/** Called while the live context is fetched, to do the rest of the waiting in parallel. */
	prepare(): Promise<void>;
	run(message: string, opts: AskOptions): Promise<TurnOutcome>;
	/** Forget the conversation. */
	reset(): void;
	/** Stop the running turn. */
	abort(): void;
	close(): Promise<void>;
}
