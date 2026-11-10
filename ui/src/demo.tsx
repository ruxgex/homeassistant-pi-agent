/** A made-up home for the screens that show widgets without a server: the component library and the theme picker. */
import { type ReactNode, useEffect } from "react";
import type { Widget } from "../../src/dashboard/types";
import type { CalendarEvent, EntityState, HistoryPoint, TodoItem } from "../../src/homeassistant/types";
import type { LiveSnapshot } from "../../src/protocol";
import { type Home, HomeProvider } from "./home";
import { haDuration, num, taskId, timerProgress } from "./widgets/format";

const HOUR = 3600_000;
const iso = () => new Date().toISOString();
const e = (entity_id: string, state: string, name: string, extra: Partial<EntityState> = {}): EntityState => ({
	entity_id,
	state,
	name,
	attributes: {},
	last_changed: iso(),
	...extra,
});

const ENTITIES: EntityState[] = [
	e("light.sofa", "on", "Sofa lamp", { area: "Living room", attributes: { brightness: 190, rgb_color: [255, 170, 90] } }),
	e("light.ceiling", "on", "Ceiling", { area: "Living room", attributes: { brightness: 140, color_temp_kelvin: 4200 } }),
	e("light.shelf", "on", "Shelf strip", { area: "Living room", attributes: { brightness: 255, rgb_color: [120, 90, 255] } }),
	e("light.reading", "off", "Reading light", { area: "Living room" }),
	e("switch.coffee", "on", "Coffee machine", { area: "Kitchen" }),
	e("sensor.humidity", "47", "Humidity", { unit: "%", device_class: "humidity", area: "Living room" }),
	e("sensor.power", "1240", "House power", { unit: "W", device_class: "power" }),
	e("sensor.living_temp", "21.6", "Living room", { unit: "°C", device_class: "temperature" }),
	e("sensor.bedroom_temp", "19.2", "Bedroom", { unit: "°C", device_class: "temperature" }),
	e("sensor.outdoor_temp", "11.4", "Outside", { unit: "°C", device_class: "temperature" }),
	e("climate.living", "heat", "Thermostat", {
		attributes: { current_temperature: 21.6, temperature: 22.5, hvac_action: "heating", min_temp: 7, max_temp: 30, target_temp_step: 0.5, temperature_unit: "°C" },
	}),
	e("weather.home", "rainy", "Home", { attributes: { temperature: 11.4, humidity: 82, wind_speed: 14, wind_speed_unit: "km/h", temperature_unit: "°C" } }),
	e("media_player.living", "playing", "Living room speaker", {
		attributes: { media_title: "Saudade", media_artist: "Bonobo", volume_level: 0.6, media_duration: 260, media_position: 70 },
	}),
	e("cover.bedroom", "open", "Bedroom blinds", { area: "Bedroom", attributes: { current_position: 62 } }),
	e("lock.front", "locked", "Front door", { area: "Hall" }),
	e("binary_sensor.window", "off", "Kitchen window", { area: "Kitchen" }),
	e("sensor.washer", "Rinsing", "Washing machine", { area: "Utility" }),
	e("scene.movie", "scening", "Movie night"),
	e("scene.dinner", "scening", "Dinner"),
	e("scene.relax", "scening", "Relax"),
	e("calendar.family", "off", "Family"),
	e("todo.shopping", "3", "Shopping list"),
	e("timer.pasta", "active", "Pasta", { attributes: { duration: "0:10:00", remaining: "0:10:00", finishes_at: new Date(Date.now() + 7 * 60_000).toISOString() } }),
];

const at = (days: number, hour: number, minute = 0) => {
	const d = new Date();
	d.setDate(d.getDate() + days);
	d.setHours(hour, minute, 0, 0);
	return d;
};
const dateOnly = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Later today, however late the gallery is opened. */
const soon = (hours: number) => new Date(Date.now() + hours * HOUR);

const demoEvents = (): CalendarEvent[] => [
	{ calendar: "calendar.family", summary: "Heating service", start: soon(1).toISOString(), end: soon(2).toISOString(), location: "Boiler room" },
	{ calendar: "calendar.family", summary: "Bins out", start: dateOnly(at(1, 0)), end: dateOnly(at(2, 0)) },
	{ calendar: "calendar.family", summary: "Dinner with Sam", start: at(1, 19, 30).toISOString(), end: at(1, 22).toISOString() },
	{ calendar: "calendar.family", summary: "Swimming lesson", start: at(3, 16).toISOString(), end: at(3, 17).toISOString(), location: "Town pool" },
];

const demoTasks = (): TodoItem[] => [
	{ uid: "1", summary: "Oat milk", status: "needs_action" },
	{ uid: "2", summary: "Descale the coffee machine", status: "needs_action", due: dateOnly(at(-1, 0)) },
	{ uid: "3", summary: "Replace hall bulb", status: "needs_action", due: dateOnly(at(2, 0)) },
	{ uid: "4", summary: "Pay the water bill", status: "completed" },
];

/** A car charging over the next 12 hours, in two ways, after the morning's real readings. */
const planned = (hours: number[], values: number[]): [number, number][] => hours.map((h, i) => [Date.now() + h * HOUR, values[i]]);

const widgets = (): Widget[] => [
	{ id: "weather", kind: "weather", entities: ["weather.home"], size: "m", props: {} },
	{ id: "sofa", kind: "light", title: "Sofa lamp", entities: ["light.sofa"], size: "s", props: {} },
	{ id: "humidity", kind: "gauge", entities: ["sensor.humidity"], size: "s", props: {} },
	{ id: "living-lights", kind: "light", title: "Living room", entities: ["light.ceiling", "light.shelf", "light.reading"], size: "m", props: {} },
	{ id: "power", kind: "stat", entities: ["sensor.power"], size: "m", props: { hours: 24 } },
	{ id: "temps", kind: "chart", title: "Temperatures", entities: ["sensor.living_temp", "sensor.bedroom_temp", "sensor.outdoor_temp"], size: "l", props: { hours: 24 } },
	{
		id: "ev",
		kind: "plot",
		title: "Car charge",
		entities: [],
		size: "l",
		props: {
			xType: "time",
			unit: "%",
			computedAt: Date.now(),
			assumptions: "60 kWh battery, 7 kW charger, 80% by morning, night rate from 23:00.",
			series: [
				{ label: "So far", kind: "actual", points: planned([-4, -2, 0], [52, 46, 41]) },
				{ label: "Charge now", kind: "simulated", points: planned([0, 3, 6, 12], [41, 76, 80, 80]) },
				{ label: "Charge tonight", kind: "simulated", points: planned([0, 5, 8, 12], [41, 41, 76, 80]) },
			],
		},
	},
	{
		id: "energy",
		kind: "bar",
		title: "Energy this week",
		entities: [],
		size: "m",
		props: {
			unit: "kWh",
			source: "actual",
			computedAt: Date.now(),
			bars: [
				{ label: "Mon", value: 11.2 },
				{ label: "Tue", value: 9.4 },
				{ label: "Wed", value: 13.8 },
				{ label: "Thu", value: 8.1 },
				{ label: "Fri", value: 10.6 },
				{ label: "Sat", value: 15.3 },
				{ label: "Sun", value: 14.2 },
			],
		},
	},
	{ id: "agenda", kind: "calendar", entities: ["calendar.family"], size: "l", props: {} },
	{ id: "shopping", kind: "tasks", entities: ["todo.shopping"], size: "l", props: {} },
	{ id: "pasta", kind: "timer", entities: ["timer.pasta"], size: "s", props: {} },
	{ id: "tea", kind: "timer", title: "Tea", entities: [], size: "s", props: { seconds: 45, endsAt: Date.now() + 45_000 } },
	{ id: "rooms", kind: "bar", title: "Rooms now", entities: ["sensor.living_temp", "sensor.bedroom_temp", "sensor.outdoor_temp"], size: "m", props: {} },
	{ id: "thermostat", kind: "climate", entities: ["climate.living"], size: "m", props: {} },
	{ id: "music", kind: "media", entities: ["media_player.living"], size: "m", props: {} },
	{ id: "blinds", kind: "cover", entities: ["cover.bedroom"], size: "s", props: {} },
	{ id: "coffee", kind: "toggle", entities: ["switch.coffee"], size: "s", props: {} },
	{ id: "status", kind: "entities", title: "House", entities: ["lock.front", "binary_sensor.window", "sensor.washer", "sensor.outdoor_temp"], size: "m", props: {} },
	{
		id: "note",
		kind: "note",
		title: "Tonight",
		entities: [],
		size: "m",
		props: { icon: "✦", text: "Rain until **22:00**, then clearing.\n- Heating holds 22.5° until bedtime\n- Washing finishes in ~25 min" },
	},
];

/** The widgets to try a theme on: one of each kind that shows it off, not the whole library. */
export const PREVIEW_WIDGETS = ["sofa", "coffee", "power", "thermostat", "music", "humidity", "blinds", "status"];

const initialSnapshot = (): LiveSnapshot => ({
	dashboard: { title: "Component library", subtitle: "Every widget kind on demo data", widgets: widgets(), updatedAt: Date.now() },
	entities: Object.fromEntries(ENTITIES.map((x) => [x.entity_id, x])),
	voice: { state: "idle", muted: false },
	confirmations: [],
	ha: { configured: true, connected: true },
	ambient: { condition: "rainy", temperature: 11.4, temperatureUnit: "°C", humidity: 82, windSpeed: 14, windSpeedUnit: "km/h" },
});

// Built on first use and dropped on unmount, so each mount starts from fresh timestamps.
let snapshot: LiveSnapshot | undefined;
let tasks: TodoItem[] | undefined;
const live = () => (snapshot ??= initialSnapshot());
const todos = () => (tasks ??= demoTasks());
const listeners = new Set<() => void>();

function publish(next: LiveSnapshot) {
	snapshot = next;
	for (const l of listeners) l();
}

/** Change one entity of the made-up home. */
export function setDemoEntity(id: string, patch: Partial<EntityState>): void {
	const current = live().entities[id];
	if (!current) return;
	publish({ ...live(), entities: { ...live().entities, [id]: { ...current, ...patch, last_changed: new Date().toISOString() } } });
}

function setWidgets(widgets: Widget[]) {
	publish({ ...live(), dashboard: { ...live().dashboard, widgets, updatedAt: Date.now() } });
}

/** A plausible day of history ending at the entity's value now. */
function demoSeries(id: string): HistoryPoint[] {
	const end = num(live().entities[id]) ?? 20;
	let seed = [...id].reduce((a, ch) => a + ch.charCodeAt(0), 0);
	const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
	const scale = Math.max(Math.abs(end) * 0.12, 0.5);
	const walk: number[] = [];
	let v = 0;
	let drift = 0;
	for (let i = 0; i < 48; i++) {
		drift = drift * 0.8 + (rnd() - 0.5) * 0.25;
		walk.push((v += drift + Math.sin(i / 7 + seed) * 0.25));
	}
	const last = walk[walk.length - 1];
	return walk.map((w, i) => ({ t: Date.now() - (48 - i) * 1800_000, v: end + (w - last) * scale }));
}

/** Taps act on the made-up home as Home Assistant would. */
function service(entity: string, service: string, data: Record<string, any>): void {
	if (entity.startsWith("todo.")) {
		if (service === "add_item") tasks = [...todos(), { uid: String(Date.now()), summary: String(data.item), status: "needs_action" }];
		if (service === "update_item") tasks = todos().map((t) => (taskId(t) === data.item ? { ...t, status: String(data.status) } : t));
		return;
	}
	const cur = live().entities[entity];
	if (!cur) return;
	const a = cur.attributes;
	if (service === "toggle") setDemoEntity(entity, { state: cur.state === "on" ? "off" : "on" });
	else if (service === "turn_on") setDemoEntity(entity, { state: "on", attributes: { ...a, ...(data.brightness_pct ? { brightness: Math.round(data.brightness_pct * 2.55) } : {}) } });
	else if (service === "turn_off") setDemoEntity(entity, { state: "off" });
	else if (service === "set_temperature") setDemoEntity(entity, { attributes: { ...a, temperature: data.temperature } });
	else if (service === "set_cover_position") setDemoEntity(entity, { attributes: { ...a, current_position: data.position } });
	else if (service === "open_cover" || service === "close_cover") setDemoEntity(entity, { state: service === "open_cover" ? "open" : "closed", attributes: { ...a, current_position: service === "open_cover" ? 100 : 0 } });
	else if (entity.startsWith("timer.") && service === "start") setDemoEntity(entity, { state: "active", attributes: { ...a, finishes_at: new Date(Date.now() + timerProgress(cur, Date.now()).left).toISOString() } });
	else if (entity.startsWith("timer.") && service === "pause") setDemoEntity(entity, { state: "paused", attributes: { ...a, remaining: haDuration(timerProgress(cur, Date.now()).left) } });
	else if (entity.startsWith("timer.") && service === "cancel") setDemoEntity(entity, { state: "idle" });
	else if (service === "media_play_pause") setDemoEntity(entity, { state: cur.state === "playing" ? "paused" : "playing" });
}

const demoHome: Home = {
	subscribe: (cb) => {
		listeners.add(cb);
		return () => void listeners.delete(cb);
	},
	snapshot: live,
	service: async (entity, name, data = {}) => {
		service(entity, name, data);
		return true;
	},
	history: async (entities) => Object.fromEntries(entities.map((id) => [id, demoSeries(id)])),
	calendar: async () => ({ events: demoEvents(), truncated: false }),
	todo: async () => todos(),
	removeWidget: async (id) => {
		setWidgets(id ? live().dashboard.widgets.filter((w) => w.id !== id) : []);
		return true;
	},
	layoutWidget: async (id, { index, size }) => {
		const widgets = live().dashboard.widgets.map((w) => (w.id === id && size ? { ...w, size } : w));
		const from = widgets.findIndex((w) => w.id === id);
		if (index !== undefined && from >= 0) widgets.splice(index, 0, ...widgets.splice(from, 1));
		setWidgets(widgets);
		return true;
	},
};

/** While mounted, what's inside shows the made-up home: values keep changing and taps act on it. */
export function DemoHome({ children }: { children: ReactNode }) {
	useEffect(() => {
		let n = 0;
		const timer = window.setInterval(() => {
			n++;
			setDemoEntity("sensor.power", { state: String(Math.round(900 + Math.random() * 900)) });
			setDemoEntity("sensor.humidity", { state: String(Math.round(40 + 20 * (0.5 + 0.5 * Math.sin(n / 3)))) });
			const climate = live().entities["climate.living"];
			setDemoEntity("climate.living", { attributes: { ...climate.attributes, current_temperature: 21.6 + Math.sin(n / 4) * 0.6 } });
		}, 2500);
		return () => {
			clearInterval(timer);
			snapshot = undefined;
			tasks = undefined;
		};
	}, []);
	return <HomeProvider value={demoHome}>{children}</HomeProvider>;
}
