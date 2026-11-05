/**
 * The world outside the window, for the skybox: where the sun and moon are, what season it is,
 * how warm it is, and the colours of the sky that follow from all that.
 *
 * Everything here is pure (a date, a place and the weather in, numbers out), so the backdrop can
 * be driven by the real clock, by a time-lapse, or by a picked date in the component gallery.
 *
 * The sun and moon come from a low-precision ephemeris (good to a fraction of a degree for the
 * sun and a few degrees for the moon), which is plenty for a sky: sunrise, golden hour, sunset
 * and the blue hour land at the right minute for the house's location.
 */

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

export interface Place {
	latitude: number;
	longitude: number;
}

export interface Bodies {
	/** Degrees above the horizon (negative below). */
	sunElevation: number;
	/** Degrees from north, clockwise (east = 90). */
	sunAzimuth: number;
	moonElevation: number;
	moonAzimuth: number;
	/** 0 new → 0.5 full → 1 new. */
	moonPhase: number;
	/** Lit fraction of the disc, 0..1. */
	moonLight: number;
	/** Local sidereal angle (radians): the stars turn with it. */
	sidereal: number;
}

/** Days since J2000.0. */
function j2000(date: Date): number {
	return date.getTime() / 86_400_000 - 10_957.5;
}

const mod = (a: number, n: number) => ((a % n) + n) % n;

/** Ecliptic longitude (degrees, latitude ignored) → elevation and azimuth from `place` at `d`. */
function horizontal(lambda: number, d: number, place: Place): { elevation: number; azimuth: number; lst: number } {
	const eps = (23.439 - 0.000_000_4 * d) * RAD;
	const l = lambda * RAD;
	const ra = Math.atan2(Math.cos(eps) * Math.sin(l), Math.cos(l));
	const dec = Math.asin(Math.sin(eps) * Math.sin(l));
	const lst = mod(280.460_618_37 + 360.985_647_366_29 * d + place.longitude, 360) * RAD;
	const ha = lst - ra;
	const lat = place.latitude * RAD;
	const elevation = Math.asin(Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(ha)) * DEG;
	const azimuth = mod(Math.atan2(-Math.sin(ha), Math.tan(dec) * Math.cos(lat) - Math.sin(lat) * Math.cos(ha)) * DEG, 360);
	return { elevation, azimuth, lst };
}

/** The sun and the moon as seen from `place` at `date`. */
export function bodies(date: Date, place: Place): Bodies {
	const d = j2000(date);
	const g = mod(357.529 + 0.985_600_28 * d, 360) * RAD;
	const q = mod(280.459 + 0.985_647_36 * d, 360);
	const sunLambda = q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g);
	const sun = horizontal(sunLambda, d, place);

	// The moon: mean elongation from the sun plus its largest periodic terms.
	const L = mod(218.316 + 13.176_396 * d, 360);
	const M = mod(134.963 + 13.064_993 * d, 360) * RAD;
	const moonLambda = L + 6.289 * Math.sin(M);
	const moon = horizontal(moonLambda, d, place);
	const elong = mod(moonLambda - sunLambda, 360);
	const moonPhase = elong / 360;
	return {
		sunElevation: sun.elevation,
		sunAzimuth: sun.azimuth,
		moonElevation: moon.elevation,
		moonAzimuth: moon.azimuth,
		moonPhase,
		moonLight: (1 - Math.cos(elong * RAD)) / 2,
		sidereal: sun.lst,
	};
}

/**
 * Where the house probably is when Home Assistant doesn't say: mid-northern latitude, and the
 * longitude the browser's time zone implies (15° per hour of offset, ignoring summer time).
 */
export function guessPlace(date = new Date()): Place {
	const jan = new Date(date.getFullYear(), 0, 1).getTimezoneOffset();
	const jul = new Date(date.getFullYear(), 6, 1).getTimezoneOffset();
	return { latitude: 45, longitude: -Math.max(jan, jul) / 4 };
}

export interface Seasons {
	spring: number;
	summer: number;
	autumn: number;
	winter: number;
}

export type Season = keyof Seasons;
export const SEASONS: readonly Season[] = ["spring", "summer", "autumn", "winter"];

/**
 * How much of each season it is (the weights sum to 1). Meteorological seasons, blended over a
 * couple of weeks around each change, flipped south of the equator; near the equator it is
 * always summer and the weather does the rest.
 */
export function seasons(date: Date, latitude = 45): Seasons {
	const start = Date.UTC(date.getUTCFullYear(), 0, 1);
	let doy = (date.getTime() - start) / 86_400_000;
	if (latitude < 0) doy = mod(doy + 182.6, 365.25);
	// Starts (day of year) of spring, summer, autumn and winter in the north.
	const starts = [59, 151, 243, 334];
	const B = 12;
	const up = (x: number) => {
		const t = Math.min(Math.max((x + B) / (2 * B), 0), 1);
		return t * t * (3 - 2 * t);
	};
	const w = starts.map((s, i) => {
		const e = starts[(i + 1) % 4];
		const span = mod(e - s, 365.25);
		const into = mod(doy - s + B * 2, 365.25) - B * 2;
		return up(into) * (1 - up(into - span));
	});
	const sum = w.reduce((a, b) => a + b, 0) || 1;
	const tropic = 1 - smooth(14, 24, Math.abs(latitude));
	const out = { spring: w[0] / sum, summer: w[1] / sum, autumn: w[2] / sum, winter: w[3] / sum };
	return {
		spring: out.spring * (1 - tropic),
		summer: out.summer * (1 - tropic) + tropic,
		autumn: out.autumn * (1 - tropic),
		winter: out.winter * (1 - tropic),
	};
}

function smooth(a: number, b: number, x: number): number {
	const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
	return t * t * (3 - 2 * t);
}

type RGB = [number, number, number];

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const mixRgb = (a: RGB, b: RGB, t: number): RGB => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

/**
 * The sky by the sun's elevation: from deep night through astronomical, nautical and civil
 * twilight (the blue hour), sunrise and sunset reds, golden hour, to the blue of a clear noon.
 * zenith/horizon: the gradient; glow: light scattered around the sun; light: what lights the
 * land and the clouds.
 */
const KEYS: { e: number; zenith: RGB; horizon: RGB; glow: RGB; light: RGB }[] = [
	{ e: -18, zenith: [0.012, 0.018, 0.045], horizon: [0.065, 0.08, 0.14], glow: [0.0, 0.0, 0.0], light: [0.08, 0.1, 0.16] },
	{ e: -12, zenith: [0.016, 0.026, 0.068], horizon: [0.075, 0.088, 0.16], glow: [0.06, 0.05, 0.1], light: [0.085, 0.1, 0.17] },
	{ e: -6, zenith: [0.03, 0.05, 0.14], horizon: [0.26, 0.17, 0.24], glow: [0.5, 0.22, 0.2], light: [0.08, 0.075, 0.13] },
	{ e: -2, zenith: [0.07, 0.11, 0.26], horizon: [0.72, 0.36, 0.24], glow: [0.95, 0.38, 0.14], light: [0.18, 0.12, 0.13] },
	{ e: 2, zenith: [0.13, 0.23, 0.46], horizon: [0.95, 0.56, 0.3], glow: [1.0, 0.52, 0.18], light: [0.42, 0.27, 0.2] },
	{ e: 8, zenith: [0.19, 0.36, 0.66], horizon: [0.88, 0.72, 0.56], glow: [1.0, 0.72, 0.4], light: [0.62, 0.5, 0.4] },
	{ e: 20, zenith: [0.17, 0.4, 0.78], horizon: [0.68, 0.8, 0.94], glow: [1.0, 0.9, 0.72], light: [0.78, 0.76, 0.72] },
	{ e: 50, zenith: [0.11, 0.34, 0.78], horizon: [0.62, 0.78, 0.95], glow: [1.0, 0.96, 0.88], light: [0.88, 0.88, 0.86] },
];

export interface SkyColors {
	zenith: RGB;
	horizon: RGB;
	glow: RGB;
	light: RGB;
	/** The sun's disc: deep orange on the horizon, white-gold high up. */
	sun: RGB;
	/** How dark it is: 1 at astronomical night (stars fully out). */
	night: number;
}

export function skyColors(sunElevation: number, s: Seasons = { spring: 0, summer: 1, autumn: 0, winter: 0 }): SkyColors {
	const e = Math.min(Math.max(sunElevation, KEYS[0].e), KEYS[KEYS.length - 1].e);
	let i = 0;
	while (i < KEYS.length - 2 && e > KEYS[i + 1].e) i++;
	const a = KEYS[i];
	const b = KEYS[i + 1];
	const t = smooth(0, 1, (e - a.e) / (b.e - a.e));
	let zenith = mixRgb(a.zenith, b.zenith, t);
	let horizon = mixRgb(a.horizon, b.horizon, t);
	const glow = mixRgb(a.glow, b.glow, t);
	const light = mixRgb(a.light, b.light, t);
	// Summer: a warmer, hazier horizon. Winter: a paler, crisper, colder sky. Autumn: golden.
	const day = smooth(-4, 10, sunElevation);
	horizon = mixRgb(horizon, [horizon[0] * 1.06 + 0.02, horizon[1] * 1.02 + 0.01, horizon[2] * 0.9], s.summer * day * 0.6);
	horizon = mixRgb(horizon, [horizon[0] * 1.08, horizon[1] * 0.98, horizon[2] * 0.84], s.autumn * day * 0.5);
	zenith = mixRgb(zenith, [zenith[0] * 1.1 + 0.02, zenith[1] * 1.05 + 0.02, zenith[2] * 0.95], s.winter * day * 0.5);
	horizon = mixRgb(horizon, [horizon[0] * 0.95 + 0.03, horizon[1] * 0.98 + 0.03, horizon[2] + 0.02], s.winter * day * 0.5);
	const high = smooth(-1, 30, sunElevation);
	const sun = mixRgb([1.0, 0.36, 0.1], [1.0, 0.95, 0.84], high);
	return { zenith, horizon, glow, light, sun, night: 1 - smooth(-16, -4, sunElevation) };
}

export interface EnvironmentInput {
	date: Date;
	place?: Place;
	/** Home Assistant's own sun position, used when the location is unknown. */
	sunElevation?: number;
	sunAzimuth?: number;
	/** °C. */
	temperature?: number;
	humidity?: number;
	/** Degrees the wind comes from. */
	windBearing?: number;
	/** Pin the season (the gallery's season picker); otherwise it follows the date. */
	season?: Season;
}

/** Everything the skybox shows that isn't the weather itself. */
export interface Environment extends Bodies {
	place: Place;
	/** Whether `place` came from Home Assistant (otherwise guessed from the time zone). */
	located: boolean;
	seasons: Seasons;
	colors: SkyColors;
	/** 0 at sunset/sunrise and below, 1 by full daylight: for cards and glints. */
	day: number;
	/** Hot-day heat shimmer and haze, 0..1. */
	heat: number;
	/** How cold it is (snow lies on the ground), 0..1. */
	cold: number;
	/** Humid haze, 0..1. */
	haze: number;
	/** Northern (or southern) lights on dark nights far from the equator, 0..1. */
	aurora: number;
	windBearing?: number;
}

export function environment(input: EnvironmentInput): Environment {
	const place = input.place ?? guessPlace(input.date);
	const b = bodies(input.date, place);
	if (!input.place && input.sunElevation !== undefined) {
		b.sunElevation = input.sunElevation;
		if (input.sunAzimuth !== undefined) b.sunAzimuth = input.sunAzimuth;
	}
	const s: Seasons = input.season ? { spring: 0, summer: 0, autumn: 0, winter: 0, [input.season]: 1 } : seasons(input.date, place.latitude);
	const temp = input.temperature;
	const heat = temp === undefined ? s.summer * 0.25 : smooth(24, 34, temp);
	const cold = temp === undefined ? s.winter * 0.45 : smooth(4, -3, temp) * (0.35 + 0.65 * Math.max(s.winter, s.autumn * 0.5, s.spring * 0.4));
	const haze = Math.min(1, (input.humidity === undefined ? 0.35 : smooth(40, 95, input.humidity)) * 0.7 + s.summer * 0.25);
	const colors = skyColors(b.sunElevation, s);
	const aurora = colors.night * smooth(50, 64, Math.abs(place.latitude)) * (0.35 + 0.65 * Math.max(s.winter, s.autumn * 0.7, s.spring * 0.5));
	return {
		...b,
		place,
		located: !!input.place,
		seasons: s,
		colors,
		day: smooth(-6, 4, b.sunElevation),
		heat,
		cold,
		haze,
		aurora,
		windBearing: input.windBearing,
	};
}

/** Shortest signed difference a − b in degrees, in (−180, 180]. */
export function angleDiff(a: number, b: number): number {
	return mod(a - b + 180, 360) - 180;
}

/**
 * Which way the window looks. By day it follows the sun, keeping it to the right of centre (the
 * title sits top left), so sunrise and sunset are always in view; through the blue hour it
 * turns to face the moon if it's up, else the equator, where the stars wheel past.
 */
export function heading(env: Pick<Environment, "sunAzimuth" | "sunElevation" | "moonAzimuth" | "moonElevation" | "place">, fov: number): number {
	const offset = fov * 0.22;
	const equator = env.place.latitude >= 0 ? 180 : 0;
	const moonUp = smooth(-2, 10, env.moonElevation);
	const night = equator + angleDiff(env.moonAzimuth - offset, equator) * moonUp;
	const sunUp = smooth(-14, -3, env.sunElevation);
	const sunYaw = env.sunAzimuth - offset;
	return night + angleDiff(sunYaw, night) * sunUp;
}
