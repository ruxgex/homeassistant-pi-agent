/**
 * The weather outside as one shared atmosphere. The backdrop and every card read the same eased
 * values each frame (`u_wx`, `u_wx2`), so rain starts on the whole screen at once and a lightning
 * flash lights every pane of glass at the same instant.
 */
import { REDUCED_MOTION } from "./engine";

export interface SkyParams {
	day: number;
	clouds: number;
	rain: number;
	snow: number;
	fog: number;
	storm: number;
	wind: number;
}

export const CLEAR_SKY: SkyParams = { day: 1, clouds: 0.1, rain: 0, snow: 0, fog: 0, storm: 0, wind: 0 };

/** Home Assistant weather conditions → sky parameters. */
export function skyFor(condition: string | undefined, isDay = true): SkyParams {
	const p: SkyParams = { ...CLEAR_SKY, day: isDay ? 1 : 0 };
	switch (condition) {
		case "clear-night":
			return { ...p, day: 0 };
		case "partlycloudy":
			return { ...p, clouds: 0.5 };
		case "cloudy":
			return { ...p, clouds: 0.9 };
		case "fog":
			return { ...p, clouds: 0.6, fog: 1 };
		case "rainy":
			return { ...p, clouds: 0.9, rain: 0.7 };
		case "pouring":
			return { ...p, clouds: 1, rain: 1, wind: 0.6 };
		case "lightning":
		case "lightning-rainy":
			return { ...p, clouds: 1, rain: condition === "lightning" ? 0.2 : 0.8, storm: 1, wind: 0.5 };
		case "snowy":
			return { ...p, clouds: 0.85, snow: 1 };
		case "snowy-rainy":
		case "hail":
			return { ...p, clouds: 0.9, snow: 0.6, rain: 0.5 };
		case "windy":
		case "windy-variant":
			return { ...p, clouds: 0.45, wind: 1 };
		case "exceptional":
			return { ...p, clouds: 1, storm: 0.6, wind: 1 };
		default:
			return p;
	}
}

/** Whether it is daytime by the local clock, for when Home Assistant has no sun entity. */
export function clockDay(date = new Date()): boolean {
	const h = date.getHours();
	return h >= 7 && h < 20;
}

const KEYS = ["clouds", "rain", "snow", "fog", "storm", "wind", "day"] as const;
/** Before Home Assistant reports anything: a calm, clear sky at the local time of day. */
const neutral = (): SkyParams => ({ ...CLEAR_SKY, clouds: 0, day: clockDay() ? 1 : 0 });

let target: SkyParams | undefined;
let settled = false;
const cur: SkyParams = neutral();
let last = 0;
let flash = 0;
let strikes: { at: number; amp: number }[] = [];
let nextStrike = 0;
const wx = new Float32Array(4);
const wx2 = new Float32Array(4);
const wx3 = new Float32Array(4);
let bolt = { seed: 0.5, at: -1e9 };

/** Set the weather the whole app should show. Transitions take a few seconds. */
export function setSky(sky: SkyParams | undefined): void {
	// The first real weather is shown as it is: opening the app shouldn't play a storm rolling in.
	if (sky && !settled) Object.assign(cur, sky);
	if (sky) settled = true;
	target = sky;
}

export function currentSky(): Readonly<SkyParams> {
	return cur;
}

/**
 * The shared weather uniforms at frame time `t` (performance.now() ms). The first surface to ask
 * in a frame advances the easing; the rest get the same values.
 */
export function weatherUniforms(t: number): { wx: Float32Array; wx2: Float32Array; wx3: Float32Array } {
	if (t !== last) {
		const dt = last ? Math.min((t - last) / 1000, 0.1) : 0;
		last = t;
		const goal = target ?? neutral();
		// Gentle: weather changes over a few seconds, never in a jump.
		const k = 1 - Math.exp(-dt * 0.45);
		for (const key of KEYS) cur[key] += (goal[key] - cur[key]) * k;

		// Lightning: a strike and a weaker re-strike every few seconds, all surfaces in sync.
		// Off with reduced motion: full-screen flashes are exactly what that setting asks to avoid.
		if (!REDUCED_MOTION && cur.storm > 0.3) {
			if (!nextStrike) nextStrike = t + 1500;
			if (t >= nextStrike) {
				const amp = 0.6 + Math.random() * 0.4;
				strikes.push({ at: t, amp }, { at: t + 110 + Math.random() * 90, amp: amp * 0.55 });
				// Where the bolt comes down, for the skybox: the same strike every card flashes with.
				bolt = { seed: Math.random(), at: t };
				nextStrike = t + 4000 + Math.random() * 7000;
			}
		} else nextStrike = 0;
		strikes = strikes.filter((s) => t - s.at < 1500);
		flash = 0;
		for (const s of strikes) if (t >= s.at) flash += s.amp * Math.exp(-(t - s.at) / 110);
		flash = Math.min(flash, 1) * Math.min(cur.storm, 1);

		wx[0] = cur.clouds;
		wx[1] = cur.rain;
		wx[2] = cur.snow;
		wx[3] = cur.fog;
		wx2[0] = cur.storm;
		wx2[1] = cur.wind;
		wx2[2] = cur.day;
		wx2[3] = flash;
		wx3[0] = bolt.seed;
		wx3[1] = (t - bolt.at) / 1000;
	}
	return { wx, wx2, wx3 };
}
