import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AGUIEvent, contentToText, EventType, type RunAgentInput } from "@ag-ui/core";
import type { ToolEvent } from "../agent/home-agent.js";
import type { DashboardService } from "../dashboard/service.js";
import type { EntityState } from "../homeassistant/live.js";
import { applyPatch, type PatchOp, pointer } from "../util/json-patch.js";
import { createLogger } from "../util/log.js";
import { BusyError, type VoicePipeline } from "../voice/pipeline.js";

const log = createLogger("agui");

/** Server-Sent Events framing of one AG-UI event. */
export function sse(event: AGUIEvent | Record<string, unknown>): string {
	return `data: ${JSON.stringify(event)}\n\n`;
}

export function openSse(res: ServerResponse): void {
	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-store",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
}

/** Text of the last user message of an AG-UI run input (TanStack AI sends the whole thread). */
export function lastUserText(input: Partial<RunAgentInput>): string {
	const messages = Array.isArray(input.messages) ? input.messages : [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: string; content?: unknown };
		if (m?.role !== "user") continue;
		if (typeof m.content === "string") return m.content.trim();
		if (Array.isArray(m.content)) return (contentToText(m.content as never) ?? "").trim();
	}
	return "";
}

/**
 * One agent run over AG-UI: `RunAgentInput` in, an SSE stream of AG-UI events out. This is
 * what TanStack AI's `fetchServerSentEvents` connection talks to. The text goes through the
 * voice pipeline like any typed request, so the reply can also be spoken on the device.
 * A new `threadId` starts a new conversation; closing the stream cancels the run.
 */
export class AguiRunner {
	private threadId?: string;

	constructor(
		private readonly pipeline: VoicePipeline,
		private readonly resetConversation: () => void,
	) {}

	async run(input: Partial<RunAgentInput>, req: IncomingMessage, res: ServerResponse): Promise<void> {
		const threadId = typeof input.threadId === "string" && input.threadId ? input.threadId : randomUUID();
		const runId = typeof input.runId === "string" && input.runId ? input.runId : randomUUID();
		const props = (input.forwardedProps ?? {}) as { speak?: unknown };
		const text = lastUserText(input);

		openSse(res);
		let open = true;
		const send = (event: AGUIEvent) => {
			if (open) res.write(sse({ ...event, timestamp: Date.now() } as AGUIEvent));
		};
		send({ type: EventType.RUN_STARTED, threadId, runId } as AGUIEvent);
		if (!text) {
			send({ type: EventType.RUN_ERROR, message: "No user message to answer" } as AGUIEvent);
			res.end();
			return;
		}
		if (this.threadId && this.threadId !== threadId) this.resetConversation();
		this.threadId = threadId;

		const p = this.pipeline;
		let messageId: string | undefined;
		let streamed = "";
		const closeText = () => {
			if (!messageId) return;
			send({ type: EventType.TEXT_MESSAGE_END, messageId } as AGUIEvent);
			messageId = undefined;
		};
		const onDelta = (delta: string) => {
			if (!messageId) {
				messageId = randomUUID();
				send({ type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" } as AGUIEvent);
			}
			streamed += delta;
			send({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta } as AGUIEvent);
		};
		const toolIds = new Map<string, string>();
		const onTool = (e: ToolEvent) => {
			if (e.phase === "start") {
				closeText();
				const toolCallId = e.id ?? randomUUID();
				toolIds.set(e.id ?? e.toolName, toolCallId);
				send({ type: EventType.TOOL_CALL_START, toolCallId, toolCallName: e.toolName } as AGUIEvent);
				send({ type: EventType.TOOL_CALL_ARGS, toolCallId, delta: JSON.stringify(e.args ?? {}) } as AGUIEvent);
				send({ type: EventType.TOOL_CALL_END, toolCallId } as AGUIEvent);
			} else {
				const key = e.id ?? e.toolName;
				const toolCallId = toolIds.get(key) ?? randomUUID();
				toolIds.delete(key);
				const content = (e.isError ? `Error: ${e.result ?? ""}` : (e.result ?? "")).slice(0, 4000);
				send({ type: EventType.TOOL_CALL_RESULT, messageId: randomUUID(), toolCallId, content, role: "tool" } as AGUIEvent);
			}
		};
		let done = false;
		p.on("delta", onDelta);
		p.on("tool", onTool);
		res.on("close", () => {
			open = false;
			if (!res.writableFinished && !done) {
				log.debug("AG-UI client went away; cancelling the run");
				p.cancel();
			}
		});
		try {
			const result = await p.runText(text, { speak: props.speak === true });
			if (result.error) {
				closeText();
				send({ type: EventType.RUN_ERROR, message: result.error } as AGUIEvent);
			} else {
				// Replies that did not stream (Home Assistant's fast path) arrive whole.
				if (!streamed.trim() && result.text) onDelta(result.text);
				closeText();
				send({
					type: EventType.RUN_FINISHED,
					threadId,
					runId,
					result: { handledBy: result.handledBy, model: result.model, toolCalls: result.toolCalls.length },
				} as AGUIEvent);
			}
		} catch (err) {
			closeText();
			const message = err instanceof BusyError ? "Casa is busy with another request. Try again in a moment." : (err as Error).message;
			send({ type: EventType.RUN_ERROR, message, code: err instanceof BusyError ? "busy" : undefined } as AGUIEvent);
		} finally {
			done = true;
			p.off("delta", onDelta);
			p.off("tool", onTool);
			res.end();
		}
	}
}

/**
 * The weather outside, reduced to what the web app needs to set its atmosphere: the whole
 * screen (backdrop and every card) shows it, not just a weather widget.
 */
export interface Ambient {
	/** Home Assistant weather condition (sunny, rainy, …); absent when only the sun is known. */
	condition?: string;
	/** Whether the sun is up (sun.sun); absent when unknown, and the browser uses its clock. */
	day?: boolean;
	temperature?: number;
	temperatureUnit?: string;
	humidity?: number;
	windSpeed?: number;
	windSpeedUnit?: string;
	/** Degrees the wind blows from. */
	windBearing?: number;
	/** Cloud cover in percent, when the weather integration reports it. */
	cloudCoverage?: number;
	/**
	 * The home's location (Home Assistant's config) to 0.1°, about 10 km: enough for the sky to
	 * place the sun and moon and know the season, no more.
	 */
	latitude?: number;
	longitude?: number;
	/** The sun's position from sun.sun, sent only when the location is unknown. */
	sunElevation?: number;
	sunAzimuth?: number;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const tenth = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 10) / 10);

/** The state every screen shares, kept in sync with AG-UI `STATE_SNAPSHOT` / `STATE_DELTA`. */
export interface LiveSnapshot {
	dashboard: DashboardService["store"]["value"];
	entities: Record<string, EntityState>;
	ambient: Ambient | null;
	voice: { state: string; muted: boolean };
	confirmations: unknown[];
	ha: { configured: boolean; connected: boolean; error?: string };
}

/**
 * The shared-state stream (`GET /api/live`): a `STATE_SNAPSHOT` on connect, then `STATE_DELTA`
 * JSON patches as the dashboard, the shown entities, the voice state and pending confirmations
 * change, plus `CUSTOM` events for things that aren't state (microphone level, voice turns).
 * Voice requests update every screen too: "hey casa, show me the energy" works.
 */
export class LiveState {
	private snapshot: LiveSnapshot;
	private readonly clients = new Set<ServerResponse>();
	private readonly disposers: (() => void)[] = [];
	private levelAt = 0;

	constructor(
		private readonly pipeline: VoicePipeline,
		private readonly dashboard?: DashboardService,
		/** `web.weather`: "auto", "off" or a weather entity id. */
		private readonly weather = "auto",
	) {
		this.snapshot = {
			dashboard: dashboard?.store.value ?? { title: "", widgets: [], updatedAt: 0 },
			entities: {},
			ambient: null,
			voice: { state: pipeline.currentState, muted: pipeline.isMuted },
			confirmations: pipeline.confirmations.pending,
			ha: { configured: !!dashboard?.live, connected: !!dashboard?.live?.connected },
		};
		this.wire();
		this.refreshEntities();
		this.snapshot = { ...this.snapshot, ambient: this.computeAmbient() };
	}

	get value(): LiveSnapshot {
		return this.snapshot;
	}

	get clientCount(): number {
		return this.clients.size;
	}

	private wire(): void {
		const p = this.pipeline;
		const on = <A extends unknown[]>(target: { on(e: string, f: (...a: A) => void): unknown; off(e: string, f: (...a: A) => void): unknown }, event: string, fn: (...a: A) => void) => {
			target.on(event, fn);
			this.disposers.push(() => target.off(event, fn));
		};
		on(p as never, "state", (state: string) => this.patch([{ op: "replace", path: "/voice/state", value: state }]));
		on(p as never, "muted", (muted: boolean) => this.patch([{ op: "replace", path: "/voice/muted", value: muted }]));
		on(p as never, "level", (level: number) => {
			const now = Date.now();
			if (!this.clients.size || now - this.levelAt < 90) return;
			this.levelAt = now;
			this.custom("casa.level", { level });
		});
		on(p as never, "request", (r: { text: string; source: string }) => this.custom("casa.request", r));
		on(p as never, "transcript", (text: string) => this.custom("casa.transcript", { text }));
		on(p as never, "reply", (text: string) => this.custom("casa.reply", { text }));
		const broker = p.confirmations;
		const syncConfirms = () => this.patch([{ op: "replace", path: "/confirmations", value: broker.pending }]);
		on(broker as never, "request", syncConfirms);
		on(broker as never, "resolved", syncConfirms);

		const d = this.dashboard;
		if (!d) return;
		on(d.store as never, "change", (dashboard: LiveSnapshot["dashboard"]) => {
			this.patch([{ op: "replace", path: "/dashboard", value: dashboard }, ...this.entityOps()]);
		});
		const live = d.live;
		if (!live) return;
		const shown = () => new Set(d.store.entityIds());
		on(live as never, "state", (id: string, state: EntityState | undefined) => {
			if (!shown().has(id)) return;
			this.patch([state ? { op: "add", path: pointer("entities", id), value: state } : { op: "remove", path: pointer("entities", id) }]);
		});
		on(live as never, "change", (id: string) => {
			if (id === "sun.sun" || id === this.weatherId()) this.patch(this.ambientOps());
		});
		const syncHa = () => {
			this.patch([
				{ op: "replace", path: "/ha", value: { configured: true, connected: live.connected, ...(live.lastError ? { error: live.lastError } : {}) } },
				...this.entityOps(true),
				...this.ambientOps(),
			]);
		};
		on(live as never, "ready", syncHa);
		on(live as never, "disconnected", syncHa);
	}

	/** Patches that bring `entities` in line with the widgets on the dashboard. */
	private entityOps(all = false): PatchOp[] {
		const live = this.dashboard?.live;
		const want = new Set(this.dashboard?.store.entityIds() ?? []);
		const ops: PatchOp[] = [];
		for (const id of Object.keys(this.snapshot.entities)) if (!want.has(id)) ops.push({ op: "remove", path: pointer("entities", id) });
		for (const id of want) {
			const s = live?.get(id);
			if (s && (all || !(id in this.snapshot.entities))) ops.push({ op: "add", path: pointer("entities", id), value: s });
		}
		return ops;
	}

	private weatherId(): string | undefined {
		if (this.weather === "off") return undefined;
		return this.weather === "auto" ? this.dashboard?.live?.firstOf("weather") : this.weather;
	}

	/** The weather and the sun, outside the dashboard's entity scope (see `HaLive.peek`). */
	private computeAmbient(): Ambient | null {
		const live = this.dashboard?.live;
		if (!live || this.weather === "off") return null;
		const id = this.weatherId();
		const w = id ? live.peek(id) : undefined;
		const sun = live.peek("sun.sun");
		const known = (s?: EntityState) => s && !["unavailable", "unknown"].includes(s.state);
		const loc = live.location;
		if (!known(w) && !known(sun) && !loc) return null;
		const a = known(w) ? w!.attributes : {};
		const sa = !loc && known(sun) ? sun!.attributes : {};
		const out: Ambient = {
			condition: known(w) ? w!.state : undefined,
			day: known(sun) ? sun!.state === "above_horizon" : undefined,
			temperature: num(a.temperature),
			temperatureUnit: str(a.temperature_unit),
			humidity: num(a.humidity),
			windSpeed: num(a.wind_speed),
			windSpeedUnit: str(a.wind_speed_unit),
			windBearing: num(a.wind_bearing),
			cloudCoverage: num(a.cloud_coverage),
			latitude: tenth(loc?.latitude),
			longitude: tenth(loc?.longitude),
			// With the location the browser works the sun out itself, so its every move needn't be sent.
			sunElevation: tenth(num(sa.elevation)),
			sunAzimuth: tenth(num(sa.azimuth)),
		};
		// JSON drops undefined anyway; dropping it here keeps the change check exact.
		return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as Ambient;
	}

	private ambientOps(): PatchOp[] {
		const next = this.computeAmbient();
		return JSON.stringify(next) === JSON.stringify(this.snapshot.ambient) ? [] : [{ op: "replace", path: "/ambient", value: next }];
	}

	private refreshEntities(): void {
		const ops = this.entityOps(true);
		if (ops.length) this.snapshot = applyPatch(this.snapshot, ops);
	}

	private patch(ops: PatchOp[]): void {
		if (!ops.length) return;
		this.snapshot = applyPatch(this.snapshot, ops);
		this.broadcast({ type: EventType.STATE_DELTA, delta: ops } as AGUIEvent);
	}

	custom(name: string, value: unknown): void {
		this.broadcast({ type: EventType.CUSTOM, name, value } as AGUIEvent);
	}

	private broadcast(event: AGUIEvent): void {
		if (!this.clients.size) return;
		const frame = sse({ ...event, timestamp: Date.now() } as AGUIEvent);
		for (const res of this.clients) res.write(frame);
	}

	/** Serve one `GET /api/live` subscriber. */
	subscribe(req: IncomingMessage, res: ServerResponse): void {
		openSse(res);
		this.refreshEntities();
		this.snapshot = { ...this.snapshot, ambient: this.computeAmbient() };
		res.write(sse({ type: EventType.STATE_SNAPSHOT, snapshot: this.snapshot, timestamp: Date.now() } as AGUIEvent));
		this.clients.add(res);
		const ping = setInterval(() => res.write(": ping\n\n"), 20000);
		res.on("close", () => {
			clearInterval(ping);
			this.clients.delete(res);
		});
	}

	close(): void {
		for (const d of this.disposers.splice(0)) d();
		for (const res of this.clients) res.end();
		this.clients.clear();
	}
}
