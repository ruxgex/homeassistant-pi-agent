import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AGUIEvent, contentToText, EventType, type RunAgentInput } from "@ag-ui/core";
import type { ToolEvent } from "../agent/backend.js";
import type { DashboardService } from "../dashboard/service.js";
import { emptyDashboard } from "../dashboard/types.js";
import { type EntityState, NO_VALUE_STATES } from "../homeassistant/types.js";
import { type Ambient, type CustomEvents, type LiveSnapshot, micLevel, TOOL_ERROR_PREFIX } from "../protocol.js";
import { applyPatch, type PatchOp, pointer } from "../util/json-patch.js";
import { createLogger } from "../util/log.js";
import { BusyError, type VoicePipeline } from "../voice/pipeline.js";

const log = createLogger("agui");

/** Server-Sent Events framing of one event. */
export function sse(event: AGUIEvent | Record<string, unknown>): string {
	return `data: ${JSON.stringify(event)}\n\n`;
}

/** Start an event stream on `res`, kept open with pings until the client goes. */
export function openSse(res: ServerResponse, onClose?: () => void): void {
	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-store",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	const ping = setInterval(() => res.write(": ping\n\n"), 20000);
	res.on("close", () => {
		clearInterval(ping);
		onClose?.();
	});
}

/** Tool output as far as the screens show it. */
export const clipToolResult = (text: string) => text.slice(0, 4000);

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

	/** The conversation was reset elsewhere: the next thread starts on it without resetting again. */
	forgetThread(): void {
		this.threadId = undefined;
	}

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
				const content = clipToolResult(e.isError ? `${TOOL_ERROR_PREFIX}${e.result ?? ""}` : (e.result ?? ""));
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

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const tenth = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 10) / 10);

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

	constructor(
		private readonly pipeline: VoicePipeline,
		private readonly dashboard?: DashboardService,
		/** `web.weather`: "auto", "off" or a weather entity id. */
		private readonly weather = "auto",
	) {
		this.snapshot = {
			dashboard: dashboard?.store.value ?? emptyDashboard(),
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

	private wire(): void {
		const p = this.pipeline;
		const on = <T extends Record<keyof T, any[]>, K extends keyof T & string>(target: EventEmitter<T>, event: K, fn: (...a: T[K]) => void) => {
			const emitter = target as unknown as NodeJS.EventEmitter;
			emitter.on(event, fn as (...a: unknown[]) => void);
			this.disposers.push(() => emitter.off(event, fn as (...a: unknown[]) => void));
		};
		on(p, "state", (state) => this.patch([{ op: "replace", path: "/voice/state", value: state }]));
		on(p, "muted", (muted) => this.patch([{ op: "replace", path: "/voice/muted", value: muted }]));
		on(p, "level", (level) => {
			if (this.clients.size) this.custom("casa.level", { level: micLevel(level) });
		});
		on(p, "request", (r) => this.custom("casa.request", r));
		on(p, "transcript", (text) => this.custom("casa.transcript", { text }));
		on(p, "reply", (text) => this.custom("casa.reply", { text }));
		const broker = p.confirmations;
		const syncConfirms = () => this.patch([{ op: "replace", path: "/confirmations", value: broker.pending }]);
		on(broker, "request", syncConfirms);
		on(broker, "resolved", syncConfirms);

		const d = this.dashboard;
		if (!d) return;
		on(d.store, "change", (dashboard) => {
			this.patch([{ op: "replace", path: "/dashboard", value: dashboard }, ...this.entityOps()]);
		});
		const live = d.live;
		if (!live) return;
		const shown = () => new Set(d.store.entityIds());
		on(live, "state", (id, state) => {
			if (!shown().has(id)) return;
			this.patch([state ? { op: "add", path: pointer("entities", id), value: state } : { op: "remove", path: pointer("entities", id) }]);
		});
		on(live, "change", (id) => {
			if (id === "sun.sun" || id === this.weatherId()) this.patch(this.ambientOps());
		});
		const syncHa = () => {
			this.patch([
				{ op: "replace", path: "/ha", value: { configured: true, connected: live.connected, ...(live.lastError ? { error: live.lastError } : {}) } },
				...this.entityOps(true),
				...this.ambientOps(),
			]);
		};
		on(live, "ready", syncHa);
		on(live, "disconnected", syncHa);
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
		const known = (s?: EntityState) => s && !NO_VALUE_STATES.has(s.state);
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

	private custom<K extends keyof CustomEvents>(name: K, value: CustomEvents[K]): void {
		this.broadcast({ type: EventType.CUSTOM, name, value } as AGUIEvent);
	}

	private broadcast(event: AGUIEvent): void {
		if (!this.clients.size) return;
		const frame = sse({ ...event, timestamp: Date.now() } as AGUIEvent);
		for (const res of this.clients) res.write(frame);
	}

	subscribe(res: ServerResponse): void {
		openSse(res, () => this.clients.delete(res));
		this.refreshEntities();
		this.snapshot = { ...this.snapshot, ambient: this.computeAmbient() };
		res.write(sse({ type: EventType.STATE_SNAPSHOT, snapshot: this.snapshot, timestamp: Date.now() } as AGUIEvent));
		this.clients.add(res);
	}

	close(): void {
		for (const d of this.disposers.splice(0)) d();
		for (const res of this.clients) res.end();
		this.clients.clear();
	}
}
