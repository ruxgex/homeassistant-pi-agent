import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { HomeAgent } from "../agent/home-agent.js";
import type { Config } from "../config/schema.js";
import { CALENDAR_DAYS, WIDGET_SIZES, type WidgetSize } from "../dashboard/types.js";
import type { DashboardService } from "../dashboard/service.js";
import type { HaLive } from "../homeassistant/live.js";
import type { McpManager } from "../mcp/manager.js";
import { CSRF_HEADER, SAVE_NAME_MAX, type Status } from "../protocol.js";
import { VERSION } from "../util/version.js";
import { addLogSink, LOG_LEVELS, createLogger, getLogLevel, type LogLevel, setLogLevel } from "../util/log.js";
import { audioMimeType, decodeWav, encodeWav, SAMPLE_RATE, toMono16k } from "../voice/audio/wav.js";
import { BusyError, type VoiceEvents, type VoicePipeline } from "../voice/pipeline.js";
import { cleanForSpeech } from "../voice/tts.js";
import { AguiRunner, clipToolResult, LiveState, openSse, sse } from "./agui.js";
import { EventHub } from "./events.js";

const log = createLogger("web");

const COOKIE = "casa_session";
const MAX_JSON = 256 * 1024;
const MAX_AUDIO = 20 * 1024 * 1024;
const PANEL_HTML = fileURLToPath(new URL("./panel/index.html", import.meta.url));

export interface WebPanelOptions {
	config: Config;
	agent: HomeAgent;
	mcp: McpManager;
	pipeline: VoicePipeline;
	/** The generative dashboard (casa_ui tools, live Home Assistant state). */
	dashboard?: DashboardService;
}

const STATIC_TYPES: Record<string, string> = {
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".woff2": "font/woff2",
	".json": "application/json",
	".webmanifest": "application/manifest+json",
};

/** The built web app (Vite output): next to this module in dist/, or dist/web/app when running from src/. */
function findAppDir(): string | undefined {
	for (const rel of ["./app/", "../../dist/web/app/"]) {
		const dir = fileURLToPath(new URL(rel, import.meta.url));
		if (existsSync(`${dir}index.html`)) return dir;
	}
	return undefined;
}

function sameSecret(a: string | undefined, b: string): boolean {
	if (!a) return false;
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const SECRET_KEY = /token|apikey|api_key|password|secret|authorization/i;

/** Copy of the config with tokens, API keys, headers and environment values hidden. */
export function redactConfig(value: unknown, key = ""): unknown {
	if (typeof value === "string") return SECRET_KEY.test(key) ? "••••••" : value;
	if (Array.isArray(value)) return value.map((v) => redactConfig(v));
	if (value && typeof value === "object") {
		// Header and environment values often carry credentials under arbitrary names: hide them all, keep the keys.
		const hideAll = key === "headers" || key === "env";
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideAll ? "••••••" : redactConfig(v, k)]));
	}
	return value;
}

/** URLs the panel is reachable at, for the startup log line. */
export function panelUrls(host: string, port: number): string[] {
	if (host !== "0.0.0.0" && host !== "::") return [`http://${host.includes(":") ? `[${host}]` : host}:${port}`];
	const urls = [`http://localhost:${port}`];
	for (const addrs of Object.values(networkInterfaces())) {
		for (const a of addrs ?? []) if (a.family === "IPv4" && !a.internal) urls.push(`http://${a.address}:${port}`);
	}
	return urls;
}

/**
 * Casa's HTTP server: the web app, the classic diagnostics panel, a JSON API, the AG-UI streams
 * the web app runs on, and a Server-Sent Events stream of everything the assistant does (state,
 * transcripts, tool calls, logs) for the panel.
 */
export class WebPanel {
	readonly hub = new EventHub();
	/** AG-UI shared state stream for the web app. */
	readonly live: LiveState;
	private readonly agui: AguiRunner;
	private readonly dashboard?: DashboardService;
	private readonly appDir = findAppDir();
	private server?: Server;
	private readonly config: Config;
	private readonly agent: HomeAgent;
	private readonly mcp: McpManager;
	private readonly pipeline: VoicePipeline;
	private readonly disposers: (() => void)[] = [];
	private readonly sessionValue?: string;
	private readonly startedAt = Date.now();
	private scorePeaks: Record<string, number> = {};
	private scoresAt = 0;

	constructor(opts: WebPanelOptions) {
		this.config = opts.config;
		this.agent = opts.agent;
		this.mcp = opts.mcp;
		this.pipeline = opts.pipeline;
		this.dashboard = opts.dashboard;
		this.live = new LiveState(opts.pipeline, opts.dashboard, this.config.web.weather);
		this.agui = new AguiRunner(opts.pipeline, () => this.resetConversation());
		const token = this.config.web.token;
		if (token) this.sessionValue = createHmac("sha256", token).update("casa-panel-session").digest("hex");
		this.wire();
	}

	private wire(): void {
		const p = this.pipeline;
		const hub = this.hub;
		const on = (event: keyof VoiceEvents, fn: (...args: any[]) => void) => {
			p.on(event, fn as never);
			this.disposers.push(() => p.off(event, fn as never));
		};
		on("state", (state) => hub.publish("state", { state }));
		on("wake", (name) => hub.publish("wake", { name }));
		on("request", (req) => hub.publish("request", req));
		on("transcript", (text) => hub.publish("transcript", { text }));
		on("utterance", (u) => hub.publish("utterance", u));
		on("delta", (text) => hub.publish("delta", { text }));
		on("tool", (e) => hub.publish("tool", { ...e, result: typeof e.result === "string" ? clipToolResult(e.result) : e.result }));
		on("reply", (text, result) =>
			hub.publish("reply", {
				text,
				model: result?.model,
				error: result?.error,
				handledBy: result?.handledBy,
				toolCalls: result?.toolCalls?.length ?? 0,
			}),
		);
		on("muted", (muted) => hub.publish("muted", { muted }));
		on("error", (err: Error) => hub.publish("error", { message: err.message }));
		on("level", (level) => hub.clientCount && hub.publish("level", { level }));
		on("scores", (scores: Record<string, number>) => {
			if (!hub.clientCount) return;
			for (const [k, v] of Object.entries(scores)) this.scorePeaks[k] = Math.max(this.scorePeaks[k] ?? 0, v);
			const now = Date.now();
			if (now - this.scoresAt >= 200) {
				hub.publish("scores", { scores: this.scorePeaks });
				this.scorePeaks = {};
				this.scoresAt = now;
			}
		});
		const broker = p.confirmations;
		const onRequest = (c: unknown) => hub.publish("confirm", { confirmation: c });
		// `id` is the event's own sequence number, so the confirmation id travels as `confirmId`.
		const onResolved = (r: { id: string; approved: boolean; by: string }) => hub.publish("confirm-resolved", { confirmId: r.id, approved: r.approved, by: r.by });
		broker.on("request", onRequest);
		broker.on("resolved", onResolved);
		this.disposers.push(() => broker.off("request", onRequest), () => broker.off("resolved", onResolved));
		this.disposers.push(addLogSink((e) => hub.publish("log", { level: e.level, scope: e.scope, message: e.message })));
	}

	/** Start listening. Resolves with the bound port (useful with port 0). */
	async listen(port = this.config.web.port, host = this.config.web.host): Promise<number> {
		const server = createServer((req, res) => void this.handle(req, res));
		this.server = server;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, host, () => {
				server.off("error", reject);
				resolve();
			});
		});
		const bound = (server.address() as AddressInfo).port;
		log.info(`Web panel: ${panelUrls(host, bound).join("  ")}`);
		if (!this.config.web.token && host !== "127.0.0.1" && host !== "localhost") {
			log.warn("The web panel has no password: anyone on your network can control the assistant. Set web.token in the config.");
		}
		return bound;
	}

	async close(): Promise<void> {
		for (const d of this.disposers.splice(0)) d();
		this.live.close();
		const server = this.server;
		this.server = undefined;
		if (!server) return;
		server.closeAllConnections?.();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	// ── HTTP plumbing ────────────────────────────────────────────────────────

	private authorized(req: IncomingMessage, url: URL): boolean {
		const token = this.config.web.token;
		if (!token || !this.sessionValue) return true;
		const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, "");
		const cookie = (req.headers.cookie ?? "")
			.split(";")
			.map((c) => c.trim().split("="))
			.find(([k]) => k === COOKIE)?.[1];
		return sameSecret(bearer, token) || sameSecret(url.searchParams.get("token") ?? undefined, token) || sameSecret(cookie, this.sessionValue);
	}

	private async readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req) {
			size += (chunk as Buffer).length;
			if (size > limit) throw new HttpError(413, `Request body too large (max ${Math.round(limit / 1024)} KB)`);
			chunks.push(chunk as Buffer);
		}
		return Buffer.concat(chunks);
	}

	private savesOrThrow() {
		const saves = this.dashboard?.saves;
		if (!saves) throw new HttpError(404, "Saving is off (the dashboard is off or has no file)");
		return { saves, store: this.dashboard.store };
	}

	private dashboardOrThrow(): DashboardService {
		if (!this.dashboard) throw new HttpError(404, "The dashboard is off (web.dashboard)");
		return this.dashboard;
	}

	/** Forget the conversation: the agent's and the transcripts the screens show. */
	private resetConversation(): void {
		this.agent.reset();
		this.agui.forgetThread();
		this.hub.publish("reset", {});
	}

	private async readJson(req: IncomingMessage): Promise<Record<string, any>> {
		const body = await this.readBody(req, MAX_JSON);
		if (!body.length) return {};
		try {
			const value = JSON.parse(body.toString("utf8"));
			return value && typeof value === "object" ? value : {};
		} catch {
			throw new HttpError(400, "Invalid JSON body");
		}
	}

	private async readAudio(req: IncomingMessage): Promise<Int16Array> {
		const body = await this.readBody(req, MAX_AUDIO);
		if (!body.length) throw new HttpError(400, "Empty audio");
		try {
			return toMono16k(decodeWav(body));
		} catch (err) {
			throw new HttpError(400, `Expected a 16-bit PCM WAV file: ${(err as Error).message}`);
		}
	}

	private json(res: ServerResponse, status: number, value: unknown): void {
		const body = JSON.stringify(value);
		res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
		res.end(body);
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://panel");
		const method = req.method ?? "GET";
		try {
			if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) return this.serveHtml(res, this.appDir ? `${this.appDir}index.html` : PANEL_HTML);
			if (method === "GET" && (url.pathname === "/panel" || url.pathname === "/panel/")) return this.serveHtml(res, PANEL_HTML);
			if (method === "GET" && url.pathname.startsWith("/assets/")) return this.serveAsset(url.pathname, res);
			if (method === "GET" && url.pathname === "/favicon.ico") {
				res.writeHead(204).end();
				return;
			}
			if (!url.pathname.startsWith("/api/")) throw new HttpError(404, "Not found");
			if (method === "POST") {
				// Blocks cross-site form posts: browsers can't add custom headers cross-origin without a CORS preflight.
				if (req.headers[CSRF_HEADER.name.toLowerCase()] !== CSRF_HEADER.value) throw new HttpError(403, `Missing ${CSRF_HEADER.name} header`);
			}
			if (method === "POST" && url.pathname === "/api/login") return await this.login(req, res);
			if (!this.authorized(req, url)) throw new HttpError(401, "Password required");
			await this.route(method, url, req, res);
		} catch (err) {
			const status = err instanceof HttpError ? err.status : err instanceof BusyError ? 409 : 500;
			if (status === 500) log.error(`${method} ${url.pathname} failed`, err);
			if (!res.headersSent) this.json(res, status, { error: (err as Error).message });
			else res.end();
		}
	}

	/** An HTML page, with headers that keep it fresh and out of frames. */
	private serveHtml(res: ServerResponse, file: string): void {
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-cache",
			"X-Frame-Options": "DENY",
			"Referrer-Policy": "no-referrer",
		});
		res.end(readFileSync(file));
	}

	private serveAsset(pathname: string, res: ServerResponse): void {
		const dir = this.appDir;
		if (!dir) throw new HttpError(404, "Not found");
		const file = resolve(dir, `.${decodeURIComponent(pathname)}`);
		if (!file.startsWith(resolve(dir) + sep) || !existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, "Not found");
		// Vite puts a content hash in every asset name, so they can be cached for good.
		res.writeHead(200, { "Content-Type": STATIC_TYPES[extname(file)] ?? "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable" });
		res.end(readFileSync(file));
	}

	private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const { token } = await this.readJson(req);
		if (!this.config.web.token) return this.json(res, 200, { ok: true });
		if (typeof token !== "string" || !sameSecret(token, this.config.web.token)) {
			await new Promise((r) => setTimeout(r, 600)); // slow down guessing
			throw new HttpError(401, "Wrong password");
		}
		res.setHeader("Set-Cookie", `${COOKIE}=${this.sessionValue}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
		this.json(res, 200, { ok: true });
	}

	private async route(method: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
		const p = this.pipeline;
		const key = `${method} ${url.pathname}`;
		switch (key) {
			case "GET /api/status":
				return this.json(res, 200, this.status());
			case "GET /api/events":
				return this.events(res);
			case "GET /api/live":
				return this.live.subscribe(res);
			case "POST /api/agui":
				return this.agui.run(await this.readJson(req), req, res);
			case "GET /api/ha/history":
				return this.json(res, 200, await this.history(url));
			case "GET /api/ha/calendar":
				return this.json(res, 200, await this.calendar(url));
			case "GET /api/ha/todo":
				return this.json(res, 200, await this.todo(url));
			case "POST /api/ha/service":
				return this.callService(req, res);
			case "POST /api/dashboard/remove": {
				const { id } = await this.readJson(req);
				const { store } = this.dashboardOrThrow();
				if (typeof id === "string") store.remove([id]);
				else store.clear();
				return this.json(res, 200, { ok: true });
			}
			case "POST /api/dashboard/layout": {
				// Moving or resizing a widget by hand on the screen.
				const { id, index, size } = await this.readJson(req);
				const { store } = this.dashboardOrThrow();
				if (typeof id !== "string" || !store.value.widgets.some((w) => w.id === id)) throw new HttpError(404, "No such widget");
				if (index !== undefined && !Number.isInteger(index)) throw new HttpError(400, "index must be an integer");
				if (size !== undefined && !WIDGET_SIZES.includes(size)) throw new HttpError(400, `size must be one of ${WIDGET_SIZES.join(", ")}`);
				if (size !== undefined) store.resize(id, size as WidgetSize);
				if (index !== undefined) store.move(id, index);
				return this.json(res, 200, { ok: true });
			}
			case "GET /api/saves":
				return this.json(res, 200, { saves: this.savesOrThrow().saves.list() });
			case "POST /api/saves": {
				const { name, messages } = await this.readJson(req);
				if (typeof name !== "string" || !name.trim() || name.length > SAVE_NAME_MAX) throw new HttpError(400, `name is required (max ${SAVE_NAME_MAX} characters)`);
				const { saves, store } = this.savesOrThrow();
				const saved = saves.save(name.trim(), store.value, Array.isArray(messages) ? messages : []);
				return this.json(res, 200, { id: saved.id });
			}
			case "POST /api/saves/load": {
				const { id } = await this.readJson(req);
				const { saves, store } = this.savesOrThrow();
				const saved = typeof id === "string" ? saves.get(id) : undefined;
				if (!saved) throw new HttpError(404, "No such saved session");
				store.replace(saved.dashboard.title, saved.dashboard.widgets, saved.dashboard.subtitle);
				// Claude can't resume a chat Casa didn't run, so it starts fresh; the transcript is shown for reference.
				this.resetConversation();
				return this.json(res, 200, { name: saved.name, messages: saved.messages });
			}
			case "POST /api/saves/delete": {
				const { id } = await this.readJson(req);
				if (typeof id !== "string") throw new HttpError(400, "id is required");
				this.savesOrThrow().saves.remove(id);
				return this.json(res, 200, { ok: true });
			}
			case "GET /api/tools":
				return this.json(res, 200, this.toolsInfo());
			case "GET /api/config":
				return this.json(res, 200, redactConfig(this.config));
			case "POST /api/chat": {
				const { text, speak } = await this.readJson(req);
				if (typeof text !== "string" || !text.trim()) throw new HttpError(400, "text is required");
				const result = await p.runText(text.trim(), { speak: speak !== false });
				return this.json(res, 200, result);
			}
			case "POST /api/voice/utterance": {
				const audio = await this.readAudio(req);
				const out = await p.runAudio(audio, { speak: url.searchParams.get("speak") !== "0" });
				return this.json(res, 200, out);
			}
			case "POST /api/voice/trigger":
				p.trigger();
				return this.json(res, 200, { ok: true });
			case "POST /api/voice/cancel":
				p.cancel();
				return this.json(res, 200, { ok: true });
			case "POST /api/voice/mute": {
				const { muted } = await this.readJson(req);
				p.setMuted(muted === true);
				return this.json(res, 200, { muted: p.isMuted });
			}
			case "GET /api/voice/last-utterance.wav": {
				if (!p.lastUtterance) throw new HttpError(404, "Nothing recorded yet");
				res.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "no-store" });
				res.end(encodeWav(p.lastUtterance));
				return;
			}
			case "POST /api/stt": {
				const audio = await this.readAudio(req);
				const started = Date.now();
				const text = await p.transcribe(audio);
				log.info(`STT test: "${text}" (${Date.now() - started} ms)`);
				return this.json(res, 200, { text, durationSec: audio.length / SAMPLE_RATE, ms: Date.now() - started });
			}
			case "POST /api/tts":
				return this.tts(req, res);
			case "POST /api/chime": {
				const { kind } = await this.readJson(req);
				await p.playChime(kind === "error" || kind === "done" ? kind : "wake");
				return this.json(res, 200, { ok: true });
			}
			case "POST /api/agent/reset":
				this.resetConversation();
				log.info("Conversation reset from the panel");
				return this.json(res, 200, { ok: true });
			case "POST /api/conversation/new":
				// Stop the running turn first, or it would rebuild the screen about to be wiped.
				p.cancel();
				this.resetConversation();
				this.dashboard?.store.clear();
				return this.json(res, 200, { ok: true });
			case "POST /api/agent/model": {
				const { model } = await this.readJson(req);
				if (typeof model !== "string" || !/^[\w.:\/\[\]-]+$/.test(model.trim())) {
					throw new HttpError(400, "model is required: a model name or, on Claude Code, an alias (haiku, sonnet, opus)");
				}
				this.agent.setModel(model.trim());
				log.info(`Model switched to ${this.agent.model}`);
				return this.json(res, 200, { model: this.agent.model });
			}
			case "POST /api/mcp/reconnect": {
				// Refreshes Casa's view of the servers (tool list, policy). Claude Code keeps its own connections
				// and picks up changes when its next process starts, so start a new conversation.
				await this.mcp.closeAll();
				const status = await this.mcp.connectAll();
				this.resetConversation();
				log.info(`MCP reconnected: ${status.map((s) => `${s.name} ${s.error ? "✗" : `${s.tools} tools`}`).join(", ")}`);
				return this.json(res, 200, this.toolsInfo());
			}
			case "POST /api/tools/call":
				return this.callTool(req, res);
			case "POST /api/log-level": {
				const { level } = await this.readJson(req);
				if (!LOG_LEVELS.includes(level as never)) throw new HttpError(400, `level must be one of ${LOG_LEVELS.join(", ")}`);
				setLogLevel(level);
				return this.json(res, 200, { level });
			}
			default: {
				const confirm = /^\/api\/confirm\/([\w-]+)$/.exec(url.pathname);
				if (method === "POST" && confirm) {
					const { approve } = await this.readJson(req);
					if (!p.confirmations.answer(confirm[1], approve === true)) throw new HttpError(404, "This confirmation is no longer pending");
					return this.json(res, 200, { ok: true });
				}
				throw new HttpError(404, "Not found");
			}
		}
	}

	// ── Endpoints ────────────────────────────────────────────────────────────

	status(): Status {
		const voice = this.config.voice;
		return {
			name: this.config.agent.name,
			version: VERSION,
			language: this.config.language,
			startedAt: this.startedAt,
			state: this.pipeline.currentState,
			muted: this.pipeline.isMuted,
			micActive: this.pipeline.micActive,
			micError: this.pipeline.micError,
			wakeWords: this.pipeline.wakeWords,
			wakeWord: { engine: voice.wakeWord.engine, threshold: voice.wakeWord.threshold, models: voice.wakeWord.models },
			stt: this.pipeline.stt ? (voice.stt?.provider ?? "custom") : null,
			tts: voice.tts?.provider ?? "none",
			model: this.agent.model,
			busy: this.agent.busy,
			models: this.agent.models,
			tools: this.agent.tools.length,
			mcp: this.mcp.connections.map((c) => ({ name: c.name, connected: c.connected, tools: c.tools.length, error: c.lastError })),
			confirmations: this.pipeline.confirmations.pending,
			logLevel: getLogLevel(),
			auth: !!this.config.web.token,
		};
	}

	private toolsInfo() {
		const tools = this.mcp.listTools();
		return this.mcp.connections.map((conn) => ({
			name: conn.name,
			connected: conn.connected,
			error: conn.lastError,
			prompts: conn.prompts.length,
			tools: conn.tools.map((remote) => {
				const info = tools.find((t) => t.server === conn.name && t.remoteName === remote.name);
				return {
					name: remote.name,
					/** Name Claude Code uses: mcp__<server>__<tool>. */
					exposedName: info?.name,
					decision: info?.decision ?? "deny",
					description: (remote.description ?? "").split("\n")[0].slice(0, 300),
					inputSchema: remote.inputSchema,
				};
			}),
		}));
	}

	/** Run a tool directly over Casa's own MCP connection (not through Claude), to test a server. */
	private async callTool(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const { name, args } = await this.readJson(req);
		const tool = this.agent.tools.find((t) => t.name === name);
		if (!tool) throw new HttpError(404, `Tool ${name} is not available to the agent (denied or unknown)`);
		const conn = this.mcp.connection(tool.server);
		if (!conn) throw new HttpError(404, `MCP server ${tool.server} is not configured`);
		const params = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
		const started = Date.now();
		const event = { toolName: tool.name, label: tool.label, args: params, source: "panel" };
		this.hub.publish("tool", { ...event, phase: "start" });
		try {
			const { text, isError } = await conn.callTool(tool.remoteName, params);
			this.hub.publish("tool", { ...event, phase: "end", isError, result: clipToolResult(text) });
			return this.json(res, 200, { ok: !isError, result: text || "(no output)", ms: Date.now() - started });
		} catch (err) {
			const message = (err as Error).message;
			this.hub.publish("tool", { ...event, phase: "end", isError: true, result: clipToolResult(message) });
			return this.json(res, 200, { ok: false, result: message, ms: Date.now() - started });
		}
	}

	/**
	 * Home Assistant for entities the dashboard shows, which are the only ones the browser may read
	 * history of or control.
	 */
	private shown(ids: unknown[]): { live: HaLive; ids: string[] } {
		const live = this.dashboard?.live;
		if (!live) throw new HttpError(404, "Home Assistant is not configured");
		const onScreen = new Set(this.dashboard?.store.entityIds());
		for (const id of ids) if (typeof id !== "string" || !onScreen.has(id)) throw new HttpError(403, "That entity is not on the dashboard");
		return { live, ids: ids as string[] };
	}

	private async history(url: URL) {
		const { live, ids } = this.shown((url.searchParams.get("entities") ?? "").split(",").filter(Boolean));
		const hours = Math.min(Math.max(Number(url.searchParams.get("hours")) || 24, 1), 24 * 7);
		return { hours, series: await live.history(ids, hours) };
	}

	private async calendar(url: URL) {
		const { live, ids } = this.shown((url.searchParams.get("entities") ?? "").split(",").filter(Boolean));
		const days = Math.min(Math.max(Number(url.searchParams.get("days")) || CALENDAR_DAYS.default, 1), CALENDAR_DAYS.max);
		return { days, ...(await live.calendarEvents(ids, days)) };
	}

	private async todo(url: URL) {
		const { live, ids } = this.shown([url.searchParams.get("entity")]);
		return { items: await live.todoItems(ids[0]) };
	}

	/** A tap on a dashboard control: one service call on one shown entity, from a fixed allow-list. */
	private async callService(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const { entity_id, service, data } = await this.readJson(req);
		const { live, ids } = this.shown([entity_id]);
		const id = ids[0];
		if (typeof service !== "string") throw new HttpError(400, "service is required");
		try {
			await live.callService(id, service, data && typeof data === "object" ? data : {});
		} catch (err) {
			throw new HttpError(400, (err as Error).message);
		}
		log.info(`Dashboard: ${service} on ${id}`);
		return this.json(res, 200, { ok: true });
	}

	private async tts(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const { text, target } = await this.readJson(req);
		if (typeof text !== "string" || !cleanForSpeech(text)) throw new HttpError(400, "text is required");
		const started = Date.now();
		if (target !== "browser") {
			await this.pipeline.speak(text);
			return this.json(res, 200, { played: "device", ms: Date.now() - started });
		}
		const audio = await this.pipeline.synthesize(text);
		const ms = Date.now() - started;
		if (!audio) return this.json(res, 200, { played: this.pipeline.tts.playsItself ? "device" : "none", ms });
		log.info(`TTS test: ${audio.length} bytes in ${ms} ms`);
		res.writeHead(200, { "Content-Type": audioMimeType(audio), "Cache-Control": "no-store", "X-Casa-Ms": String(ms) });
		res.end(audio);
	}

	private events(res: ServerResponse): void {
		openSse(res);
		res.write(sse({ type: "hello", id: 0, time: Date.now(), status: this.status(), history: this.hub.recent() }));
		const unsubscribe = this.hub.subscribe((event) => res.write(sse(event)));
		res.on("close", unsubscribe);
	}
}
