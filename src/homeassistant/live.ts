import { EventEmitter } from "node:events";
import { createLogger } from "../util/log.js";
import { HaWebSocket } from "./websocket.js";

const log = createLogger("ha-live");

/** The part of a Home Assistant state object the web app needs. */
export interface EntityState {
	entity_id: string;
	state: string;
	name: string;
	area?: string;
	unit?: string;
	device_class?: string;
	attributes: Record<string, unknown>;
	last_changed: string;
}

/** Attributes worth sending to the browser; the rest (often large lists) stays on the server. */
const KEEP_ATTRIBUTES = new Set([
	"friendly_name",
	"unit_of_measurement",
	"device_class",
	"state_class",
	"icon",
	"brightness",
	"color_mode",
	"rgb_color",
	"hs_color",
	"color_temp_kelvin",
	"min_color_temp_kelvin",
	"max_color_temp_kelvin",
	"supported_color_modes",
	"current_temperature",
	"temperature",
	"target_temp_low",
	"target_temp_high",
	"min_temp",
	"max_temp",
	"target_temp_step",
	"hvac_action",
	"hvac_modes",
	"humidity",
	"current_humidity",
	"pressure",
	"wind_speed",
	"wind_bearing",
	"visibility",
	"cloud_coverage",
	"uv_index",
	"temperature_unit",
	"wind_speed_unit",
	"precipitation_unit",
	"current_position",
	"percentage",
	"preset_mode",
	"media_title",
	"media_artist",
	"media_album_name",
	"media_duration",
	"media_position",
	"volume_level",
	"is_volume_muted",
	"source",
	"app_name",
	"battery_level",
	// sun.sun: where the sun is, for the web app's sky when the home's location is unknown.
	"elevation",
	"azimuth",
	// timer: the widget counts down from these by itself.
	"duration",
	"remaining",
	"finishes_at",
]);

export type EntityScope = "exposed" | "all";

/**
 * Domains and services the dashboard may call when someone taps a control, with the service
 * data each accepts. Locks, alarms, scripts and anything else are display-only: changing those
 * goes through the agent and its confirm policy.
 */
export const DASHBOARD_SERVICES: Record<string, Record<string, string[]>> = {
	light: { turn_on: ["brightness_pct", "rgb_color", "color_temp_kelvin"], turn_off: [], toggle: [] },
	switch: { turn_on: [], turn_off: [], toggle: [] },
	input_boolean: { turn_on: [], turn_off: [], toggle: [] },
	fan: { turn_on: ["percentage"], turn_off: [], toggle: [], set_percentage: ["percentage"] },
	cover: { open_cover: [], close_cover: [], stop_cover: [], set_cover_position: ["position"] },
	climate: { set_temperature: ["temperature"], set_hvac_mode: ["hvac_mode"], turn_on: [], turn_off: [] },
	media_player: {
		media_play_pause: [],
		media_next_track: [],
		media_previous_track: [],
		volume_set: ["volume_level"],
		volume_mute: ["is_volume_muted"],
	},
	scene: { turn_on: [] },
	vacuum: { start: [], pause: [], return_to_base: [] },
	timer: { start: [], pause: [], cancel: [] },
	todo: { add_item: ["item"], update_item: ["item", "status"] },
};

/** Device classes of covers that open the home to the outside: never operated from a dashboard tap. */
const PROTECTED_COVERS = new Set(["garage", "gate", "door"]);

export interface HistoryPoint {
	t: number;
	v: number;
}

/** A calendar event for the web app. `start` and `end` are Home Assistant's: a date for an all-day event, else a date-time. */
export interface CalendarEvent {
	calendar: string;
	summary: string;
	start: string;
	end: string;
	location?: string;
}

export interface TodoItem {
	uid?: string;
	summary: string;
	status: string;
	due?: string;
}

const MAX_CALENDAR_EVENTS = 60;

/** Home Assistant gives an all-day event a bare date, which means midnight here, not in UTC as `Date.parse` reads it. */
function eventTime(start: string): number {
	const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(start);
	return day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime() : Date.parse(start);
}

/** Soonest first, up to the limit; `truncated` says that later events were left out. */
export function soonestEvents<E extends { start: string }>(events: readonly E[], max = MAX_CALENDAR_EVENTS): { events: E[]; truncated: boolean } {
	const sorted = [...events].sort((a, b) => eventTime(a.start) - eventTime(b.start));
	return { events: sorted.slice(0, max), truncated: sorted.length > max };
}

interface RegistryEntity {
	entity_id: string;
	area_id?: string | null;
	device_id?: string | null;
	name?: string | null;
	original_name?: string | null;
}

/**
 * Live view of Home Assistant over its WebSocket API: every entity's state (kept current through
 * `state_changed` events), area names and which entities are exposed to Assist. With scope
 * `exposed` (the default), the dashboard only sees what the voice agent may see.
 */
export class HaLive extends EventEmitter<{ state: [string, EntityState | undefined]; change: [string]; ready: []; disconnected: [] }> {
	private readonly ws: HaWebSocket;
	private readonly states = new Map<string, EntityState>();
	private areas = new Map<string, string>();
	private registry = new Map<string, { area?: string; name?: string }>();
	private exposed?: Set<string>;
	private ready?: Promise<void>;
	private retryTimer?: NodeJS.Timeout;
	private retryDelay = 2000;
	private closed = false;
	lastError?: string;
	/** The home's location from Home Assistant's config, for the web app's sky (sun, moon, seasons). */
	location?: { latitude: number; longitude: number };

	constructor(
		private readonly url: string,
		private readonly token: string,
		readonly scope: EntityScope = "exposed",
	) {
		super();
		this.ws = new HaWebSocket(url, token, 15000);
		this.ws.onClose((err) => {
			if (this.closed) return;
			log.warn(`Home Assistant connection lost (${err.message}); reconnecting`);
			this.ready = undefined;
			this.emit("disconnected");
			this.scheduleRetry();
		});
	}

	get connected(): boolean {
		return this.ws.connected && this.states.size > 0;
	}

	/** Connect and load everything; resolves once states are available. Retries in the background on failure. */
	start(): Promise<void> {
		this.ready ??= this.load().catch((err) => {
			this.lastError = (err as Error).message;
			this.ready = undefined;
			log.warn(`Could not load Home Assistant states: ${this.lastError}`);
			this.scheduleRetry();
			throw err;
		});
		return this.ready;
	}

	private scheduleRetry(): void {
		if (this.closed || this.retryTimer) return;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			this.start().catch(() => {});
		}, this.retryDelay);
		this.retryTimer.unref();
		this.retryDelay = Math.min(this.retryDelay * 2, 60_000);
	}

	private async load(): Promise<void> {
		const [states, entities, devices, areas, exposed, config] = await Promise.all([
			this.ws.command<any[]>({ type: "get_states" }),
			this.ws.command<RegistryEntity[]>({ type: "config/entity_registry/list" }).catch(() => [] as RegistryEntity[]),
			this.ws.command<{ id: string; area_id?: string | null }[]>({ type: "config/device_registry/list" }).catch(() => []),
			this.ws.command<{ area_id: string; name: string }[]>({ type: "config/area_registry/list" }).catch(() => []),
			this.scope === "exposed"
				? this.ws
						.command<{ exposed_entities?: Record<string, { conversation?: boolean }> }>({ type: "homeassistant/expose_entity/list" })
						.catch((err) => {
							log.warn(`Could not read which entities are exposed to Assist (${(err as Error).message}); the dashboard sees none. Set web.entities: all to show every entity.`);
							return { exposed_entities: {} as Record<string, { conversation?: boolean }> };
						})
				: undefined,
			this.ws.command<{ latitude?: unknown; longitude?: unknown }>({ type: "get_config" }).catch(() => undefined),
		]);
		const { latitude, longitude } = config ?? {};
		this.location = typeof latitude === "number" && typeof longitude === "number" && Number.isFinite(latitude + longitude) ? { latitude, longitude } : undefined;
		this.areas = new Map(areas.map((a) => [a.area_id, a.name]));
		const deviceArea = new Map(devices.map((d) => [d.id, d.area_id ?? undefined]));
		this.registry = new Map(
			entities.map((e) => [e.entity_id, { area: e.area_id ?? (e.device_id ? deviceArea.get(e.device_id) : undefined) ?? undefined, name: e.name ?? undefined }]),
		);
		if (exposed) {
			this.exposed = new Set(Object.entries(exposed.exposed_entities ?? {}).filter(([, v]) => v?.conversation).map(([k]) => k));
		}
		this.states.clear();
		for (const s of states) this.states.set(s.entity_id, this.convert(s));
		await this.ws.subscribe({ type: "subscribe_events", event_type: "state_changed" }, (event) => {
			const data = event?.data;
			if (!data?.entity_id) return;
			if (data.new_state) this.states.set(data.entity_id, this.convert(data.new_state));
			else this.states.delete(data.entity_id);
			if (this.inScope(data.entity_id)) this.emit("state", data.entity_id, this.states.get(data.entity_id));
			this.emit("change", data.entity_id);
		});
		this.retryDelay = 2000;
		this.lastError = undefined;
		log.info(`Home Assistant live: ${this.states.size} entities${this.exposed ? `, ${this.exposed.size} exposed to Assist` : ""}`);
		this.emit("ready");
	}

	private convert(s: any): EntityState {
		const attrs: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(s.attributes ?? {})) if (KEEP_ATTRIBUTES.has(k)) attrs[k] = v;
		const reg = this.registry.get(s.entity_id);
		return {
			entity_id: s.entity_id,
			state: String(s.state),
			name: String(s.attributes?.friendly_name ?? reg?.name ?? s.entity_id),
			area: reg?.area ? this.areas.get(reg.area) : undefined,
			unit: s.attributes?.unit_of_measurement,
			device_class: s.attributes?.device_class,
			attributes: attrs,
			last_changed: s.last_changed,
		};
	}

	/** Whether the dashboard may show (and the agent may look up) this entity. */
	inScope(entityId: string): boolean {
		if (this.scope === "all") return true;
		return this.exposed?.has(entityId) ?? false;
	}

	get(entityId: string): EntityState | undefined {
		return this.inScope(entityId) ? this.states.get(entityId) : undefined;
	}

	/**
	 * Any entity's state, in scope or not. Only for the ambient weather and sun, which the web app
	 * reduces to a handful of harmless fields; everything else goes through `get`.
	 */
	peek(entityId: string): EntityState | undefined {
		return this.states.get(entityId);
	}

	/** The first entity of a domain, preferring ones in scope. */
	firstOf(domain: string): string | undefined {
		let fallback: string | undefined;
		for (const id of [...this.states.keys()].sort()) {
			if (!id.startsWith(`${domain}.`)) continue;
			if (this.inScope(id)) return id;
			fallback ??= id;
		}
		return fallback;
	}

	/** Search entities in scope by words in the id, name or area; optionally by domain or area. */
	search(opts: { query?: string; domain?: string; area?: string; limit?: number } = {}): EntityState[] {
		const words = (opts.query ?? "")
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean);
		const out: { s: EntityState; score: number }[] = [];
		for (const s of this.states.values()) {
			if (!this.inScope(s.entity_id)) continue;
			if (opts.domain && !s.entity_id.startsWith(`${opts.domain}.`)) continue;
			if (opts.area && s.area?.toLowerCase() !== opts.area.toLowerCase()) continue;
			const hay = `${s.entity_id} ${s.name} ${s.area ?? ""} ${s.device_class ?? ""}`.toLowerCase();
			const score = words.filter((w) => hay.includes(w)).length;
			if (words.length && !score) continue;
			out.push({ s, score });
		}
		out.sort((a, b) => b.score - a.score || a.s.entity_id.localeCompare(b.s.entity_id));
		return out.slice(0, opts.limit ?? 40).map((x) => x.s);
	}

	/** Names of the areas that have entities in scope. */
	areaNames(): string[] {
		const names = new Set<string>();
		for (const s of this.states.values()) if (s.area && this.inScope(s.entity_id)) names.add(s.area);
		return [...names].sort();
	}

	/** Numeric history of entities over the last `hours`, downsampled to at most `points` per entity. */
	async history(entityIds: string[], hours: number, points = 120): Promise<Record<string, HistoryPoint[]>> {
		const ids = entityIds.filter((id) => this.inScope(id));
		if (!ids.length) return {};
		const end = new Date();
		const start = new Date(end.getTime() - hours * 3600_000);
		const res = await this.ws.command<Record<string, { s: string; lu: number; lc?: number }[]>>({
			type: "history/history_during_period",
			start_time: start.toISOString(),
			end_time: end.toISOString(),
			entity_ids: ids,
			minimal_response: true,
			no_attributes: true,
			significant_changes_only: false,
		});
		const out: Record<string, HistoryPoint[]> = {};
		for (const id of ids) {
			const raw = (res?.[id] ?? [])
				.map((p) => ({ t: Math.round((p.lu ?? p.lc ?? 0) * 1000), v: Number(p.s) }))
				.filter((p) => Number.isFinite(p.v) && p.t > 0);
			out[id] = downsample(raw, points);
		}
		return out;
	}

	/** Events of the calendars in scope from now until `days` ahead, soonest first. */
	async calendarEvents(entityIds: string[], days: number, now = new Date()): Promise<{ events: CalendarEvent[]; truncated: boolean }> {
		const ids = entityIds.filter((id) => id.startsWith("calendar.") && this.inScope(id));
		if (!ids.length) return { events: [], truncated: false };
		const res = await this.ws.command<{ response?: Record<string, { events?: Omit<CalendarEvent, "calendar">[] }> }>({
			type: "call_service",
			domain: "calendar",
			service: "get_events",
			service_data: { start_date_time: now.toISOString(), end_date_time: new Date(now.getTime() + days * 86_400_000).toISOString() },
			target: { entity_id: ids },
			return_response: true,
		});
		const events = ids.flatMap((calendar) =>
			(res?.response?.[calendar]?.events ?? []).map(({ summary, start, end, location }) => ({ calendar, summary, start, end, ...(location ? { location } : {}) })),
		);
		return soonestEvents(events);
	}

	/** The items of a to-do list in scope, in the list's own order. */
	async todoItems(entityId: string): Promise<TodoItem[]> {
		if (!entityId.startsWith("todo.") || !this.inScope(entityId)) return [];
		const res = await this.ws.command<{ items?: TodoItem[] }>({ type: "todo/item/list", entity_id: entityId });
		return (res?.items ?? []).map(({ uid, summary, status, due }) => ({ uid, summary, status, ...(due ? { due } : {}) }));
	}

	/** Call a service on one entity, if the dashboard allow-list permits it. Throws a readable error otherwise. */
	async callService(entityId: string, service: string, data: Record<string, unknown> = {}): Promise<void> {
		const domain = entityId.split(".")[0];
		const allowed = DASHBOARD_SERVICES[domain]?.[service];
		if (!allowed) throw new Error(`${domain}.${service} can't be used from the dashboard; ask the assistant instead`);
		const state = this.get(entityId);
		if (!state) throw new Error(`${entityId} is not available to the dashboard`);
		if (domain === "cover" && PROTECTED_COVERS.has(state.device_class ?? "")) throw new Error(`${state.name} can only be operated by asking the assistant`);
		const clean: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(data)) if (allowed.includes(k)) clean[k] = v;
		await this.ws.command({ type: "call_service", domain, service, service_data: clean, target: { entity_id: entityId } });
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.retryTimer);
		this.ws.close();
	}
}

/** Keep at most `n` points: the last value of each time bucket, plus the latest point. */
export function downsample(points: HistoryPoint[], n: number): HistoryPoint[] {
	if (points.length <= n) return points;
	const t0 = points[0].t;
	const span = points[points.length - 1].t - t0 || 1;
	const buckets = new Map<number, HistoryPoint>();
	for (const p of points) buckets.set(Math.min(n - 1, Math.floor(((p.t - t0) / span) * n)), p);
	return [...buckets.values()];
}
