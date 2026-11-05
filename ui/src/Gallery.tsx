import { useEffect, useMemo, useState } from "react";
import { skyFromWeather, useEnvironment, useSkyClock } from "./ambient";
import { HTML_MODE, LIBRARY, type Mood, Orb, Skybox } from "./components";
import { type Season, SEASONS } from "./gl/sky";
import { type EntityState, getLiveEntity as liveEntity, type LiveSnapshot, endDemo, setDemoEntity, setDemoSnapshot, useLive, type Widget } from "./live";
import { Dashboard } from "./widgets/Dashboard";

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
];

const WIDGETS: Widget[] = [
	{ id: "weather", kind: "weather", entities: ["weather.home"], size: "m", props: {} },
	{ id: "sofa", kind: "light", title: "Sofa lamp", entities: ["light.sofa"], size: "s", props: {} },
	{ id: "humidity", kind: "gauge", entities: ["sensor.humidity"], size: "s", props: {} },
	{ id: "living-lights", kind: "light", title: "Living room", entities: ["light.ceiling", "light.shelf", "light.reading"], size: "m", props: {} },
	{ id: "power", kind: "stat", entities: ["sensor.power"], size: "m", props: { hours: 24 } },
	{ id: "temps", kind: "chart", title: "Temperatures", entities: ["sensor.living_temp", "sensor.bedroom_temp", "sensor.outdoor_temp"], size: "l", props: { hours: 24 } },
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

const SNAPSHOT: LiveSnapshot = {
	dashboard: { title: "Component library", subtitle: "Every widget kind on demo data", widgets: WIDGETS, updatedAt: Date.now() },
	entities: Object.fromEntries(ENTITIES.map((x) => [x.entity_id, x])),
	voice: { state: "idle", muted: false },
	confirmations: [],
	ha: { configured: true, connected: true },
	ambient: { condition: "rainy", temperature: 11.4, temperatureUnit: "°C", humidity: 82, windSpeed: 14, windSpeedUnit: "km/h" },
};

const GALLERY_AMBIENT = { humidity: 70 };

const MOODS: Mood[] = ["idle", "listening", "thinking", "speaking"];
const SKIES: Record<string, string> = {
	sunny: "Sunny",
	partlycloudy: "Partly cloudy",
	cloudy: "Overcast",
	rainy: "Rain",
	snowy: "Snow",
	fog: "Fog",
	"lightning-rainy": "Storm",
	"clear-night": "Clear night",
};

/** Middle of each season in the north (month, 0-based). */
const SEASON_MONTH: Record<Season, number> = { spring: 3, summer: 6, autumn: 9, winter: 0 };

const hhmm = (h: number) => `${String(Math.floor(h)).padStart(2, "0")}:${String(Math.round((h % 1) * 60)).padStart(2, "0")}`;

/** `#components`: the WebGL library on demo data, with values that keep changing. */
export function Gallery() {
	const [mood, setMood] = useState<Mood>("idle");
	// ?sky-weather=snowy starts on another weather (handy for screenshots of the sky).
	const [weather, setWeather] = useState(() => new URLSearchParams(location.search).get("sky-weather") ?? "rainy");
	// The sky: now, or a picked hour and season, to see sunrise, sunset or a winter night on demand.
	const [hour, setHour] = useState<number>();
	const [season, setSeason] = useState<Season>();
	const now = useSkyClock();
	const date = useMemo(() => {
		const d = new Date(now);
		if (season) d.setMonth(SEASON_MONTH[season], 15);
		if (hour !== undefined) d.setHours(Math.floor(hour), Math.round((hour % 1) * 60), 0, 0);
		return d;
	}, [now, hour, season]);
	// No demo temperature: the season's own (snow lying in winter, heat haze in summer).
	const env = useEnvironment(GALLERY_AMBIENT, date);
	const sunUp = env.sunElevation > -0.83;
	const sky = skyFromWeather(weather === "clear-night" ? "sunny" : weather, env, sunUp);
	const snapshot = useLive((s) => s.snapshot);
	useEffect(() => {
		setDemoSnapshot(SNAPSHOT);
		let n = 0;
		const timer = window.setInterval(() => {
			n++;
			const ents = SNAPSHOT.entities;
			setDemoEntity("sensor.power", { state: String(Math.round(900 + Math.random() * 900)) });
			setDemoEntity("sensor.humidity", { state: String(Math.round(40 + 20 * (0.5 + 0.5 * Math.sin(n / 3)))) });
			setDemoEntity("climate.living", { attributes: { ...ents["climate.living"].attributes, current_temperature: 21.6 + Math.sin(n / 4) * 0.6 } });
		}, 2500);
		// Taps in the gallery act on the demo entities.
		const onService = (ev: Event) => {
			const { entity, service, data } = (ev as CustomEvent).detail as { entity: string; service: string; data: Record<string, any> };
			const cur = SNAPSHOT.entities[entity] && liveEntity(entity);
			if (!cur) return;
			const a = cur.attributes;
			if (service === "toggle") setDemoEntity(entity, { state: cur.state === "on" ? "off" : "on" });
			else if (service === "turn_on") setDemoEntity(entity, { state: "on", attributes: { ...a, ...(data.brightness_pct ? { brightness: Math.round(data.brightness_pct * 2.55) } : {}) } });
			else if (service === "turn_off") setDemoEntity(entity, { state: "off" });
			else if (service === "set_temperature") setDemoEntity(entity, { attributes: { ...a, temperature: data.temperature } });
			else if (service === "set_cover_position") setDemoEntity(entity, { attributes: { ...a, current_position: data.position } });
			else if (service === "open_cover" || service === "close_cover") setDemoEntity(entity, { state: service === "open_cover" ? "open" : "closed", attributes: { ...a, current_position: service === "open_cover" ? 100 : 0 } });
			else if (service === "media_play_pause") setDemoEntity(entity, { state: cur.state === "playing" ? "paused" : "playing" });
		};
		window.addEventListener("casa:demo-service", onService);
		return () => {
			clearInterval(timer);
			window.removeEventListener("casa:demo-service", onService);
			endDemo();
		};
	}, []);

	const pick = (c: string) => {
		setWeather(c);
		if (c === "clear-night" && sunUp) setHour(23);
		if (c !== "clear-night" && weather === "clear-night" && hour === 23) setHour(undefined);
		setDemoEntity("weather.home", { state: c });
	};

	return (
		<div className="app has-widgets gallery">
			{/* The weather picked here is the whole screen's, as in the app. */}
			<Skybox className="backdrop" mood={mood} sky={sky} env={env} />
			<header className="top">
				<div className="brand">
					<h1>Component library</h1>
					<p>
						{LIBRARY.length} WebGL components · {HTML_MODE === "html-in-canvas" ? "html-in-canvas: the HTML is drawn through each shader" : "overlay mode: enable chrome://flags/#canvas-draw-element for html-in-canvas"}
					</p>
				</div>
				<a className="back" href="#">
					Back
				</a>
			</header>
			<main>
				<div className="gallery-bar">
					<div className="seg">
						{MOODS.map((m) => (
							<button key={m} type="button" className={m === mood ? "on" : ""} onClick={() => setMood(m)}>
								{m}
							</button>
						))}
					</div>
					<Orb className="gallery-orb" mood={mood} level={mood === "listening" ? 0.5 : 0} />
					<div className="seg">
						{Object.entries(SKIES).map(([c, label]) => (
							<button key={c} type="button" className={c === weather ? "on" : ""} onClick={() => pick(c)}>
								{label}
							</button>
						))}
					</div>
				</div>
				<div className="gallery-bar sky-bar">
					<div className="seg">
						<button type="button" className={season ? "" : "on"} onClick={() => setSeason(undefined)}>
							today
						</button>
						{SEASONS.map((x) => (
							<button key={x} type="button" className={x === season ? "on" : ""} onClick={() => setSeason(x)}>
								{x}
							</button>
						))}
					</div>
					<label className="sky-time">
						<span>{hhmm(date.getHours() + date.getMinutes() / 60)}</span>
						<input
							type="range"
							min={0}
							max={23.75}
							step={0.25}
							value={hour ?? date.getHours() + date.getMinutes() / 60}
							onChange={(e) => setHour(Number(e.target.value))}
							aria-label="Time of day"
						/>
						<button type="button" className={hour === undefined ? "on" : ""} onClick={() => setHour(undefined)}>
							now
						</button>
					</label>
					<span className="sky-meta">
						sun {env.sunElevation.toFixed(0)}° · moon {Math.round(env.moonLight * 100)}% lit
					</span>
				</div>
				{snapshot ? <Dashboard widgets={snapshot.dashboard.widgets} demo onRemove={() => {}} /> : null}
				<ul className="library">
					{LIBRARY.map((c) => (
						<li key={c.name}>
							<b>{c.name}</b>
							<span>{c.about}</span>
						</li>
					))}
				</ul>
			</main>
		</div>
	);
}
