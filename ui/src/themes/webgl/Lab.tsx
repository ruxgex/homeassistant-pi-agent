import { useMemo, useState } from "react";
import { setDemoEntity } from "../../live";
import type { Mood } from "../types";
import { skyFromWeather, useEnvironment, useSkyClock } from "./ambient";
import { Skybox } from "./components";
import { type Season, SEASONS } from "./gl/sky";

const GALLERY_AMBIENT = { humidity: 70 };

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

/** The component library's sky: pick the weather, an hour or a season, to see a winter night on demand. */
export function Lab({ mood }: { mood: Mood }) {
	// ?sky-weather=snowy starts on another weather (handy for screenshots of the sky).
	const [weather, setWeather] = useState(() => new URLSearchParams(location.search).get("sky-weather") ?? "rainy");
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

	const pick = (c: string) => {
		setWeather(c);
		if (c === "clear-night" && sunUp) setHour(23);
		if (c !== "clear-night" && weather === "clear-night" && hour === 23) setHour(undefined);
		setDemoEntity("weather.home", { state: c });
	};

	return (
		<>
			{/* The weather picked here is the whole screen's, as in the app. */}
			<Skybox className="backdrop" mood={mood} sky={sky} env={env} />
			<div className="gallery-bar">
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
		</>
	);
}
