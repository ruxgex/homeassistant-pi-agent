import type { EntityState } from "../live";

export const UNAVAILABLE = new Set(["unavailable", "unknown"]);

export function num(s: EntityState | undefined): number | undefined {
	if (!s || UNAVAILABLE.has(s.state)) return undefined;
	const n = Number(s.state);
	return Number.isFinite(n) ? n : undefined;
}

export function fmtNumber(n: number | undefined, decimals?: number): string {
	if (n === undefined) return "—";
	const d = decimals ?? (Math.abs(n) >= 100 ? 0 : Math.abs(n) >= 10 ? 1 : 2);
	return n.toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: 0 });
}

/** Home Assistant weather conditions in words. */
export const WEATHER_WORDS: Record<string, string> = {
	sunny: "Sunny",
	"clear-night": "Clear",
	partlycloudy: "Partly cloudy",
	cloudy: "Cloudy",
	fog: "Fog",
	rainy: "Rain",
	pouring: "Pouring",
	lightning: "Thunder",
	"lightning-rainy": "Thunderstorm",
	snowy: "Snow",
	"snowy-rainy": "Sleet",
	hail: "Hail",
	windy: "Windy",
	"windy-variant": "Windy",
	exceptional: "Exceptional",
};

const STATE_WORDS: Record<string, string> = {
	on: "On",
	off: "Off",
	open: "Open",
	closed: "Closed",
	opening: "Opening",
	closing: "Closing",
	locked: "Locked",
	unlocked: "Unlocked",
	home: "Home",
	not_home: "Away",
	playing: "Playing",
	paused: "Paused",
	idle: "Idle",
	standby: "Standby",
	unavailable: "Unavailable",
	unknown: "Unknown",
	heat: "Heat",
	cool: "Cool",
	heat_cool: "Auto",
	auto: "Auto",
	dry: "Dry",
	fan_only: "Fan",
	armed_away: "Armed away",
	armed_home: "Armed home",
	disarmed: "Disarmed",
	triggered: "Triggered",
	cleaning: "Cleaning",
	docked: "Docked",
	sunny: "Sunny",
	"clear-night": "Clear night",
	partlycloudy: "Partly cloudy",
	cloudy: "Cloudy",
	fog: "Fog",
	rainy: "Rain",
	pouring: "Pouring rain",
	"lightning-rainy": "Thunderstorm",
	lightning: "Lightning",
	snowy: "Snow",
	"snowy-rainy": "Sleet",
	hail: "Hail",
	windy: "Windy",
	"windy-variant": "Windy",
	exceptional: "Exceptional",
};

/** A short human state: "21.5 °C", "On", "Open". */
export function fmtState(s: EntityState | undefined): string {
	if (!s) return "—";
	const n = num(s);
	if (n !== undefined && s.entity_id.split(".")[0] !== "input_select") return `${fmtNumber(n)}${s.unit ? ` ${s.unit}` : ""}`;
	if (s.entity_id.startsWith("scene.") || s.entity_id.startsWith("button.")) return "";
	if (/^\d{4}-\d\d-\d\dT/.test(s.state)) return new Date(s.state).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
	if (s.entity_id.startsWith("weather.") && WEATHER_WORDS[s.state]) return WEATHER_WORDS[s.state];
	return STATE_WORDS[s.state] ?? s.state.replace(/_/g, " ");
}

export const isOn = (s: EntityState | undefined) => !!s && ["on", "open", "playing", "heat", "cool", "home", "unlocked"].includes(s.state);

/** Colour temperature in kelvin → rgb 0..255 (Tanner Helland's approximation). */
export function kelvinToRgb(k: number): [number, number, number] {
	const t = k / 100;
	const r = t <= 66 ? 255 : 329.698727446 * (t - 60) ** -0.1332047592;
	const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * (t - 60) ** -0.0755148492;
	const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
	const c = (v: number) => Math.min(255, Math.max(0, v));
	return [c(r), c(g), c(b)];
}

/** The colour a light shines with, in 0..1. */
export function lightColor(s: EntityState | undefined): [number, number, number] {
	const a = s?.attributes ?? {};
	if (Array.isArray(a.rgb_color)) return a.rgb_color.map((v: number) => v / 255) as [number, number, number];
	if (typeof a.color_temp_kelvin === "number") return kelvinToRgb(a.color_temp_kelvin).map((v) => v / 255) as [number, number, number];
	return [1, 0.82, 0.58];
}

/** A sensible 0..1 range for a numeric sensor, unless the widget sets props.min / props.max. */
export function rangeFor(s: EntityState | undefined, props: Record<string, any>): [number, number] {
	if (typeof props.min === "number" && typeof props.max === "number" && props.max > props.min) return [props.min, props.max];
	const unit = s?.unit ?? "";
	const dc = s?.device_class ?? "";
	if (unit === "%" || ["humidity", "battery", "moisture"].includes(dc)) return [0, 100];
	if (unit === "°C") return [0, 35];
	if (unit === "°F") return [32, 95];
	if (dc === "aqi") return [0, 300];
	if (unit === "ppm" || dc === "carbon_dioxide") return [400, 2000];
	const v = num(s) ?? 1;
	return [Math.min(0, v), Math.max(Math.abs(v) * 1.5, 1)];
}

export const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1);

/** Normalise series to 0..1 together (shared scale) or each on its own. */
export function normalise(series: number[][], shared: boolean): { data: number[][]; min: number; max: number } {
	const all = series.flat();
	if (!all.length) return { data: series, min: 0, max: 1 };
	const gmin = Math.min(...all);
	const gmax = Math.max(...all);
	const scale = (vals: number[], lo: number, hi: number) => {
		const pad = (hi - lo) * 0.12 || Math.abs(hi) * 0.1 || 1;
		return vals.map((v) => (v - (lo - pad)) / (hi + pad - (lo - pad)));
	};
	return {
		data: series.map((vals) => (shared || !vals.length ? scale(vals, gmin, gmax) : scale(vals, Math.min(...vals), Math.max(...vals)))),
		min: gmin,
		max: gmax,
	};
}

export const rgbToHex = (rgb: number[]) => `#${rgb.map((v) => Math.round(Math.min(Math.max(v, 0), 255)).toString(16).padStart(2, "0")).join("")}`;

export function shortName(s: EntityState | undefined, area?: string): string {
	if (!s) return "";
	let n = s.name;
	if (area && n.toLowerCase().startsWith(`${area.toLowerCase()} `)) {
		const rest = n.slice(area.length).trim();
		if (rest) n = rest[0].toUpperCase() + rest.slice(1);
	}
	return n;
}

export function relTime(iso: string | undefined): string {
	if (!iso) return "";
	const s = (Date.now() - Date.parse(iso)) / 1000;
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.round(s / 60)} min ago`;
	if (s < 86400) return `${Math.round(s / 3600)} h ago`;
	return `${Math.round(s / 86400)} d ago`;
}

/** Home Assistant's "H:MM:SS" (or "1 day, H:MM:SS", for a timer of a day or more) in milliseconds. */
export function parseDuration(text: unknown): number {
	const m = typeof text === "string" ? /^(?:(\d+) days?, )?(\d+):(\d\d):(\d\d)/.exec(text) : null;
	if (!m) return 0;
	return ((Number(m[1] ?? 0) * 24 + Number(m[2])) * 3600 + Number(m[3]) * 60 + Number(m[4])) * 1000;
}

/** Milliseconds as Home Assistant's "H:MM:SS", rounded up to a second. */
export function haDuration(ms: number): string {
	const total = Math.ceil(Math.max(ms, 0) / 1000);
	return `${Math.floor(total / 3600)}:${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/** Time left as "1:05:09" or "5:09", in whole seconds rounded up, so it reads 0:00 only at the end. */
export function fmtCountdown(ms: number): string {
	const total = Math.ceil(Math.max(ms, 0) / 1000);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = String(total % 60).padStart(2, "0");
	return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** A Home Assistant timer at `now`: how long is left of how long, and whether it is counting. */
export function timerProgress(s: EntityState | undefined, now: number): { left: number; total: number; state: string } {
	const a = s?.attributes ?? {};
	const total = parseDuration(a.duration);
	const state = s?.state ?? "unknown";
	if (state === "active") {
		const end = typeof a.finishes_at === "string" ? Date.parse(a.finishes_at) : Number.NaN;
		return { left: Math.max(Number.isFinite(end) ? end - now : parseDuration(a.remaining), 0), total, state };
	}
	return { left: state === "paused" ? parseDuration(a.remaining) : total, total, state };
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/** A Home Assistant date or date-time. A bare date is local midnight (Date.parse would make it UTC). */
export function parseHaDate(text: string): Date {
	const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text);
	return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(text);
}

/** "Today", "Tomorrow", otherwise a short date. */
export function dayLabel(date: Date, now = new Date()): string {
	const days = Math.round((startOfDay(date).getTime() - startOfDay(now).getTime()) / 86_400_000);
	if (days === 0) return "Today";
	if (days === 1) return "Tomorrow";
	return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

/** Completed tasks to keep in view: the latest few, and any ticked just now so they can be unticked. */
export function visibleDone<T extends { uid?: string; summary: string; status: string }>(items: readonly T[], tickedHere: ReadonlySet<string>, max: number): T[] {
	const done = items.filter((t) => t.status === "completed");
	return done.filter((t, i) => i >= done.length - max || tickedHere.has(taskId(t)));
}

export const taskId = (t: { uid?: string; summary: string }) => t.uid ?? t.summary;

export interface AgendaEntry<E> {
	event: E;
	/** "All day", "On now" for a timed event that began on an earlier day, or the start time. */
	when: string;
}

/** Events that haven't ended, by day. Something that began earlier shows under today, not in the past. */
export function agenda<E extends { start: string; end: string }>(events: readonly E[], now = new Date()): { day: string; entries: AgendaEntry<E>[] }[] {
	const days = new Map<string, AgendaEntry<E>[]>();
	const today = startOfDay(now);
	for (const event of events) {
		if (parseHaDate(event.end) <= now) continue;
		const start = parseHaDate(event.start);
		const allDay = !event.start.includes("T");
		const when = allDay ? "All day" : start < today ? "On now" : start.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
		const day = dayLabel(start < today ? today : start, now);
		days.set(day, [...(days.get(day) ?? []), { event, when }]);
	}
	return [...days].map(([day, entries]) => ({ day, entries }));
}
