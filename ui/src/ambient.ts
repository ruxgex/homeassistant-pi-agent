/**
 * The world outside as the atmosphere of the whole app: Home Assistant's weather, sun and
 * location (the `ambient` part of the live state) plus the clock and the calendar → the skybox
 * behind everything and the weather on every card's glass.
 */
import { useEffect, useMemo, useState } from "react";
import { clockDay, type SkyParams, skyFor } from "./components";
import { type Environment, environment, type Season, SEASONS } from "./gl/sky";
import { type Ambient, useLive } from "./live";

/** Day or night by the local clock, rechecked every minute. */
export function useClockDay(): boolean {
	const [day, setDay] = useState(clockDay);
	useEffect(() => {
		const timer = window.setInterval(() => setDay(clockDay()), 60_000);
		return () => clearInterval(timer);
	}, []);
	return day;
}

/** Whether the sun is up: from Home Assistant when it knows, else from the clock. */
export function isDaytime(ambient: Ambient | null | undefined, clock: boolean): boolean {
	return ambient?.day ?? clock;
}

/**
 * Overrides for trying the sky out, from the page's query string:
 *   ?sky-at=2026-07-15T20:40   show that moment (local time) instead of now
 *   ?sky-speed=720             run the sky's clock 720× faster (a day in two minutes)
 *   ?sky-season=autumn         pin the land's season
 */
function skyQuery(): { at?: number; speed: number; season?: Season } {
	try {
		const q = new URLSearchParams(location.search);
		const at = q.get("sky-at") ? Date.parse(q.get("sky-at")!) : Number.NaN;
		const speed = Number(q.get("sky-speed") ?? 1);
		const season = q.get("sky-season") as Season | null;
		return {
			at: Number.isFinite(at) ? at : undefined,
			speed: Number.isFinite(speed) && speed > 0 ? speed : 1,
			season: season && SEASONS.includes(season) ? season : undefined,
		};
	} catch {
		return { speed: 1 };
	}
}
export const SKY_QUERY = skyQuery();
const QUERY_START = Date.now();

/** The time the sky shows: now (or the query's moment, at the query's speed), ticking. */
export function useSkyClock(): Date {
	const { at, speed } = SKY_QUERY;
	const read = () => new Date((at ?? QUERY_START) + (Date.now() - QUERY_START) * speed);
	const [date, setDate] = useState(read);
	useEffect(() => {
		// The sun moves a quarter of a degree a minute: every 20 s is smooth once eased.
		const timer = window.setInterval(() => setDate(read()), speed > 1 ? 200 : 20_000);
		return () => clearInterval(timer);
		// biome-ignore lint/correctness/useExhaustiveDependencies: fixed for the page's life
	}, []);
	return date;
}

const toCelsius = (v: number | undefined, unit: string | undefined) => (v === undefined ? undefined : unit?.includes("F") ? ((v - 32) * 5) / 9 : v);

/** Sun, moon, season and the sky's colours for `date`, at the home's location when known. */
export function useEnvironment(ambient: Ambient | null | undefined, date: Date, season?: Season): Environment {
	const lat = ambient?.latitude;
	const lon = ambient?.longitude;
	const temperature = toCelsius(ambient?.temperature, ambient?.temperatureUnit);
	const minute = Math.floor(date.getTime() / 15_000);
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the quarter-minute
	return useMemo(
		() =>
			environment({
				date,
				place: lat !== undefined && lon !== undefined ? { latitude: lat, longitude: lon } : undefined,
				sunElevation: ambient?.sunElevation,
				sunAzimuth: ambient?.sunAzimuth,
				temperature,
				humidity: ambient?.humidity,
				windBearing: ambient?.windBearing,
				season: season ?? SKY_QUERY.season,
			}),
		[minute, lat, lon, ambient?.sunElevation, ambient?.sunAzimuth, temperature, ambient?.humidity, ambient?.windBearing, season],
	);
}

/** The weather in a Home Assistant condition → the shared sky every card's glass shows. */
export function skyFromWeather(condition: string | undefined, env: Environment, sunUp: boolean, cloudCoverage?: number): SkyParams {
	// "sunny" after dark is a clear night; "clear-night" by day is just clear.
	const c = condition === "sunny" && !sunUp ? "clear-night" : condition === "clear-night" && sunUp ? "sunny" : condition;
	const base = skyFor(c, sunUp);
	const clouds = cloudCoverage === undefined ? base.clouds : base.clouds * 0.5 + Math.min(Math.max(cloudCoverage / 100, 0), 1) * 0.5;
	// Continuous through dusk, so glints fade with the light; stepped, so it rarely re-renders.
	return { ...base, clouds, day: Math.round(env.day * 20) / 20 };
}

/** The sky for the whole app, or undefined before Home Assistant reports any weather. */
export function useAmbientSky(): { ambient?: Ambient; sky?: SkyParams; env: Environment } {
	const ambient = useLive((s) => s.snapshot?.ambient ?? undefined);
	const date = useSkyClock();
	const env = useEnvironment(ambient, date);
	// Home Assistant's sun.sun knows best, unless the query moved the clock.
	const sunUp = SKY_QUERY.at === undefined && SKY_QUERY.speed === 1 && ambient?.day !== undefined ? ambient.day : env.sunElevation > -0.83;
	const condition = ambient?.condition;
	const known = !!ambient;
	const cover = ambient?.cloudCoverage;
	// biome-ignore lint/correctness/useExhaustiveDependencies: env is read for its day value only
	const sky = useMemo(() => (known ? skyFromWeather(condition, env, sunUp, cover) : undefined), [known, condition, sunUp, cover, Math.round(env.day * 20)]);
	return { ambient, sky, env };
}
