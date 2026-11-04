import type { HomeAssistantConfig } from "../config/schema.js";
import { decideTool, type ToolPolicy } from "../mcp/policy.js";
import { createLogger } from "../util/log.js";

const log = createLogger("fastpath");

export interface FastPathResult {
	speech: string;
	/** Intent Home Assistant matched, when known (e.g. HassTurnOff). */
	intent?: string;
}

/** True when the policy lets every Home Assistant intent run without asking, so no pre-check is needed. */
export function policyAllowsEverything(policy: ToolPolicy): boolean {
	return policy.allow.includes("*") && policy.deny.length === 0 && policy.confirm.length === 0;
}

/**
 * Minimal Home Assistant WebSocket API client: authenticates once, keeps the socket open,
 * reconnects lazily and matches replies to requests by id.
 */
export class HaWebSocket {
	private socket?: WebSocket;
	private ready?: Promise<WebSocket>;
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

	constructor(
		private readonly url: string,
		private readonly token: string,
		private readonly timeoutMs = 5000,
	) {}

	private connect(): Promise<WebSocket> {
		if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket);
		this.ready ??= new Promise<WebSocket>((resolve, reject) => {
			const ws = new WebSocket(`${this.url.replace(/^http/, "ws")}/api/websocket`);
			const fail = (err: Error) => {
				this.ready = undefined;
				this.socket = undefined;
				for (const p of this.pending.values()) p.reject(err);
				this.pending.clear();
				reject(err);
			};
			const timer = setTimeout(() => {
				fail(new Error("Home Assistant WebSocket connection timed out"));
				ws.close();
			}, this.timeoutMs);
			ws.onmessage = (ev) => {
				let msg: any;
				try {
					msg = JSON.parse(String(ev.data));
				} catch {
					return;
				}
				if (msg.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: this.token }));
				else if (msg.type === "auth_ok") {
					clearTimeout(timer);
					this.socket = ws;
					this.ready = undefined;
					resolve(ws);
				} else if (msg.type === "auth_invalid") {
					clearTimeout(timer);
					fail(new Error(`Home Assistant rejected the token: ${msg.message ?? "auth_invalid"}`));
					ws.close();
				} else if (msg.type === "result" && this.pending.has(msg.id)) {
					const p = this.pending.get(msg.id)!;
					this.pending.delete(msg.id);
					if (msg.success) p.resolve(msg.result);
					else p.reject(new Error(msg.error?.message ?? "Home Assistant command failed"));
				}
			};
			ws.onerror = () => {
				clearTimeout(timer);
				fail(new Error("Home Assistant WebSocket error"));
			};
			ws.onclose = () => {
				clearTimeout(timer);
				if (this.socket === ws || this.ready) fail(new Error("Home Assistant WebSocket closed"));
			};
		});
		return this.ready;
	}

	async command<T = unknown>(msg: Record<string, unknown>): Promise<T> {
		const ws = await this.connect();
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Home Assistant command ${String(msg.type)} timed out`));
			}, this.timeoutMs);
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve(v);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			ws.send(JSON.stringify({ ...msg, id }));
		});
	}

	close(): void {
		const ws = this.socket;
		this.socket = undefined;
		ws?.close();
	}
}

/**
 * Hands simple commands ("turn off the kitchen lights") to Home Assistant's built-in, local intent
 * matcher instead of the LLM. Anything it doesn't understand, or that the tool policy doesn't
 * allow outright, returns undefined and goes to Claude, which applies deny/confirm as usual.
 *
 * With a restrictive policy, the sentence is first recognized without running it
 * (`conversation/agent/homeassistant/debug`) so that only intents the policy allows run here.
 */
export class HaFastPath {
	private readonly ws: HaWebSocket;

	constructor(
		private readonly ha: HomeAssistantConfig,
		private readonly language: string,
		private readonly timeoutMs = 5000,
	) {
		this.ws = new HaWebSocket(ha.url, ha.token, timeoutMs);
	}

	/** Intent name HA's built-in agent would run for `text`, or undefined when nothing matches. */
	async recognize(text: string): Promise<string | undefined> {
		const res = await this.ws.command<{ results?: ({ intent?: { name?: string }; match?: boolean } | null)[] }>({
			type: "conversation/agent/homeassistant/debug",
			sentences: [text],
			language: this.language,
		});
		const hit = res?.results?.[0];
		if (!hit || hit.match === false) return undefined;
		return hit.intent?.name;
	}

	async handle(text: string): Promise<FastPathResult | undefined> {
		try {
			let intent: string | undefined;
			if (!policyAllowsEverything(this.ha)) {
				intent = await this.recognize(text);
				if (!intent) return undefined;
				const decision = decideTool(intent, this.ha);
				if (decision !== "allow") {
					log.debug(`"${text}" → ${intent} is "${decision}" by policy; leaving it to Claude`);
					return undefined;
				}
			}
			const res = await fetch(`${this.ha.url}/api/conversation/process`, {
				method: "POST",
				headers: { Authorization: `Bearer ${this.ha.token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ text, language: this.language, agent_id: this.ha.fastPathAgent }),
				signal: AbortSignal.timeout(this.timeoutMs),
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const body = (await res.json()) as { response?: { response_type?: string; speech?: { plain?: { speech?: string } } } };
			const type = body.response?.response_type;
			const speech = body.response?.speech?.plain?.speech?.trim();
			if ((type === "action_done" || type === "query_answer") && speech) return { speech, intent };
			log.debug(`Home Assistant did not handle "${text}" (${type ?? "no response"}); asking Claude`);
			return undefined;
		} catch (err) {
			log.debug(`Fast path failed (${(err as Error).message}); asking Claude`);
			return undefined;
		}
	}

	close(): void {
		this.ws.close();
	}
}
