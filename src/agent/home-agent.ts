import type { Config } from "../config/schema.js";
import { HaFastPath } from "../homeassistant/fast-path.js";
import type { LocalMcpServer } from "../mcp/local-server.js";
import type { McpManager, ToolInfo } from "../mcp/manager.js";
import { bareToolName, claudeToolName } from "../mcp/policy.js";
import { createLogger } from "../util/log.js";
import type { AgentBackend, AskOptions, BackendHost, ConfirmHandler, ConfirmRequest, LocalServerEntry, TurnOutcome } from "./backend.js";
import { ClaudeBackend } from "./claude-backend.js";
import { OpenAiBackend } from "./openai-backend.js";
import { buildSystemPrompt, buildUserMessage } from "./prompt.js";

export type { AskOptions, ConfirmHandler, ConfirmRequest, ToolEvent } from "./backend.js";

const log = createLogger("agent");

/** A prefetched live context is used if the request follows within this time. */
const PREFETCH_MAX_AGE_MS = 20_000;
const LIVE_CONTEXT_TIMEOUT_MS = 4000;
const MAX_HANDLED_NOTES = 6;

export interface AskResult extends TurnOutcome {
	/** Who answered: the model, or Home Assistant's built-in intent matcher (fast path). */
	handledBy?: "agent" | "homeassistant";
}

export interface HomeAgentOptions {
	config: Config;
	mcp?: McpManager;
	mode: "voice" | "text";
	confirm?: ConfirmHandler;
}

/**
 * The Home Assistant agent. The model behind it is an `AgentBackend` (Claude Code or an
 * OpenAI-compatible endpoint); this class owns what doesn't depend on it: conversation lifetime,
 * tool confirmation, and prefetching Home Assistant's live context (so the model can act in one
 * step). If enabled, it also lets Home Assistant's own intent matcher handle simple commands first.
 */
export class HomeAgent {
	private readonly config: Config;
	private readonly mcp?: McpManager;
	private readonly mode: "voice" | "text";
	private readonly fastPath?: HaFastPath;
	private readonly backend: AgentBackend;
	private lastActivity = 0;
	private awaitingAnswer = false;
	private handled: { request: string; reply: string }[] = [];
	private prefetched?: { at: number; promise: Promise<string | undefined> };
	private idleTimer?: NodeJS.Timeout;
	confirm?: ConfirmHandler;
	private readonly localServers: LocalServerEntry[] = [];

	constructor(opts: HomeAgentOptions) {
		this.config = opts.config;
		this.mcp = opts.mcp;
		this.mode = opts.mode;
		this.confirm = opts.confirm;
		const ha = opts.config.homeassistant;
		if (ha?.fastPath) this.fastPath = new HaFastPath(ha, opts.config.language);
		const host: BackendHost = {
			config: this.config,
			mcp: this.mcp,
			localServers: this.localServers,
			systemPrompt: () => this.systemPrompt(),
			toolLabels: () => this.toolLabels(),
			confirm: (req) => this.askConfirmation(req),
		};
		this.backend = this.config.agent.provider === "openai" ? new OpenAiBackend(host) : new ClaudeBackend(host);
	}

	/** The model requests run on. */
	get model(): string {
		return this.backend.model;
	}

	/** Which kind of backend answers, for logs. */
	get backendLabel(): string {
		return this.backend.label;
	}

	/** Switch the model at runtime (e.g. `/model sonnet` in chat). The conversation carries over. */
	setModel(model: string): string {
		this.backend.setModel(model);
		return model;
	}

	/**
	 * Give the agent the tools of a server Casa runs itself, e.g. the dashboard. Its tools are
	 * pre-approved and `instructions` join the system prompt. Register before `warmUp`, or the
	 * pre-started process is replaced on the next request.
	 */
	addLocalServer(server: LocalMcpServer, opts: { instructions?: string; label?: string } = {}): void {
		this.localServers.push({ server, ...opts });
		this.backend.toolsChanged();
	}

	/** MCP tools the agent may use (allowed or needing confirmation). */
	get tools(): ToolInfo[] {
		return this.mcp?.getTools() ?? [];
	}

	get busy(): boolean {
		return this.backend.busy;
	}

	/** Get the backend ready now, so the first request doesn't wait for it. */
	warmUp(): Promise<void> {
		return this.backend.warmUp();
	}

	/** Forget the conversation: the next request starts a new one. */
	reset(): void {
		this.endConversation();
	}

	abort(): void {
		this.backend.abort();
	}

	async close(): Promise<void> {
		clearTimeout(this.idleTimer);
		this.fastPath?.close();
		await this.backend.close();
	}

	/**
	 * Start fetching Home Assistant's live context now (e.g. on the wake word, while the user is
	 * still speaking). The next request within a few seconds uses it instead of fetching.
	 */
	prefetch(): void {
		if (!this.liveContextTool()) return;
		this.prefetched = { at: Date.now(), promise: this.fetchLiveContext() };
	}

	// ── conversation lifecycle ─────────────────────────────────────────────

	private endConversation(): void {
		clearTimeout(this.idleTimer);
		this.awaitingAnswer = false;
		this.handled = [];
		this.lastActivity = 0;
		this.backend.reset();
	}

	private scheduleIdle(): void {
		clearTimeout(this.idleTimer);
		const sec = this.config.agent.conversationTimeoutSec;
		if (sec <= 0) return;
		this.idleTimer = setTimeout(() => {
			if (this.backend.busy) return;
			log.debug("Conversation expired, starting a new one");
			this.endConversation();
		}, sec * 1000);
		this.idleTimer.unref();
	}

	// ── what every backend needs ───────────────────────────────────────────

	private systemPrompt(): string {
		return buildSystemPrompt({
			name: this.config.agent.name,
			language: this.config.language,
			mode: this.mode,
			serverContext: [
				...(this.mcp?.getContext() ?? []),
				...this.localServers.filter((l) => l.instructions).map((l) => ({ server: l.server.name, text: l.instructions! })),
			],
			instructions: this.config.agent.instructions,
			override: this.config.agent.systemPrompt,
		});
	}

	private toolLabels(): Map<string, string> {
		const labels = new Map((this.mcp?.listTools() ?? []).map((t) => [t.name, t.label]));
		for (const l of this.localServers) {
			for (const t of l.server.toolNames) labels.set(claudeToolName(l.server.name, t), l.label ? `${l.label}: ${t.replace(/_/g, " ")}` : t);
		}
		return labels;
	}

	private async askConfirmation(req: ConfirmRequest): Promise<boolean> {
		if (!this.confirm) return false;
		return this.confirm(req).catch((err) => {
			log.warn("Confirmation failed", err);
			return false;
		});
	}

	// ── live context ───────────────────────────────────────────────────────

	private liveContextTool(): ToolInfo | undefined {
		if (!this.config.agent.liveContext || !this.mcp) return undefined;
		const tools = this.mcp.listTools().filter((t) => bareToolName(t.remoteName) === "GetLiveContext" && t.decision !== "deny");
		return tools.find((t) => t.server === "homeassistant") ?? tools[0];
	}

	private async fetchLiveContext(): Promise<string | undefined> {
		const tool = this.liveContextTool();
		const conn = tool && this.mcp?.connection(tool.server);
		if (!tool || !conn) return undefined;
		try {
			const res = await conn.callTool(tool.remoteName, {}, AbortSignal.timeout(LIVE_CONTEXT_TIMEOUT_MS));
			if (res.isError) return undefined;
			let text = res.text;
			try {
				// Home Assistant wraps it as {"success": true, "result": "Live Context: ..."}.
				const parsed = JSON.parse(text);
				if (typeof parsed?.result === "string") text = parsed.result;
			} catch {}
			const max = this.config.agent.liveContextMaxChars;
			return text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text;
		} catch (err) {
			log.debug(`Could not prefetch live context: ${(err as Error).message}`);
			return undefined;
		}
	}

	private takeLiveContext(): Promise<string | undefined> {
		const p = this.prefetched;
		this.prefetched = undefined;
		if (p && Date.now() - p.at < PREFETCH_MAX_AGE_MS) return p.promise;
		return this.liveContextTool() ? this.fetchLiveContext() : Promise.resolve(undefined);
	}

	// ── requests ───────────────────────────────────────────────────────────

	/** Handle one user request and return the reply. */
	async ask(text: string, opts: AskOptions = {}): Promise<AskResult> {
		const agentCfg = this.config.agent;
		const timeoutMs = agentCfg.conversationTimeoutSec * 1000;
		if (this.lastActivity && timeoutMs > 0 && Date.now() - this.lastActivity > timeoutMs) this.endConversation();
		clearTimeout(this.idleTimer);
		this.lastActivity = Date.now();

		// Home Assistant's own intent matcher, unless the agent is waiting for an answer to its question.
		if (this.fastPath && !this.awaitingAnswer) {
			const live = this.prefetched;
			const fast = await this.fastPath.handle(text);
			if (fast) {
				log.info(`Handled by Home Assistant${fast.intent ? ` (${fast.intent})` : ""}`);
				this.handled = [...this.handled, { request: text, reply: fast.speech }].slice(-MAX_HANDLED_NOTES);
				if (live === this.prefetched) this.prefetched = undefined;
				this.lastActivity = Date.now();
				this.scheduleIdle();
				return { text: fast.speech, model: "homeassistant", toolCalls: [], handledBy: "homeassistant" };
			}
		}

		const [liveContext] = await Promise.all([this.takeLiveContext(), this.backend.prepare()]);
		const message = buildUserMessage({ text, liveContext, handled: this.handled });
		const outcome = await this.backend.run(message, opts);

		this.lastActivity = Date.now();
		if (outcome.error) {
			// Don't build on a broken transcript: the next request starts a new conversation.
			this.endConversation();
		} else {
			this.handled = [];
			this.awaitingAnswer = /[?？]\s*$/.test(outcome.text);
			this.scheduleIdle();
		}
		return { ...outcome, handledBy: "agent" };
	}
}
