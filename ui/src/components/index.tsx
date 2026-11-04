/**
 * Casa's WebGL component library. Every component is a <Surface>: a shader with live HTML
 * inside that, with html-in-canvas, is itself drawn through the shader (lit, refracted,
 * rippled, dissolved) and stays interactive. Components are presentational: they know
 * nothing about Home Assistant (see ../widgets for that).
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { hexToRgb } from "../gl/engine";
import { AURORA, ORB } from "../gl/effects/atmosphere";
import { GLASS, SKY } from "../gl/effects/ambient";
import { CHART, NEON, THERMAL, WAVE } from "../gl/effects/data";
import { FILL, GLOW, LIQUID, SHUTTER } from "../gl/effects/devices";
import { SKYBOX } from "../gl/effects/skybox";
import { angleDiff, type Environment, heading } from "../gl/sky";
import { Surface, type SurfaceProps } from "../gl/Surface";
import { type SkyParams, setSky } from "../gl/weather";

export { Surface } from "../gl/Surface";
export { HTML_MODE } from "../gl/engine";
export { clockDay, type SkyParams, skyFor } from "../gl/weather";

type CardProps = Omit<SurfaceProps, "effect" | "uniforms" | "snap"> & { children?: ReactNode };

export type Mood = "idle" | "listening" | "thinking" | "speaking";

export function moodWeights(mood: Mood): [number, number, number, number] {
	return [mood === "idle" ? 1 : 0, mood === "listening" ? 1 : 0, mood === "thinking" ? 1 : 0, mood === "speaking" ? 1 : 0];
}

const ENERGY: Record<Mood, number> = { idle: 0.25, listening: 0.8, thinking: 0.7, speaking: 0.9 };
/** Backdrop pace per mood: barely changes, so a reply never sets the whole screen moving. */
const AURORA_PACE: Record<Mood, number> = { idle: 0.03, listening: 0.034, thinking: 0.036, speaking: 0.035 };
/**
 * Orb pace per mood. Everything in the orb rides this one clock, so the range is kept narrow: the
 * mood shows in what moves (spiral arms, syllables, the mic), not in everything speeding up.
 */
const ORB_PACE: Record<Mood, number> = { idle: 1, listening: 1.25, thinking: 1.9, speaking: 1.45 };

/**
 * Full-screen backdrop behind everything; it is tinted by the assistant's mood, gently, and lit by
 * the weather outside. `sky` is the weather for the whole app: every card shows it on its glass.
 */
export function Aurora({ mood = "idle", level = 0, sky, ...rest }: CardProps & { mood?: Mood; level?: number; sky?: SkyParams }) {
	const key = sky ? Object.values(sky).join(",") : "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the values
	useEffect(() => setSky(sky), [key]);
	return (
		<Surface
			{...rest}
			effect={AURORA}
			html={false}
			reveal={false}
			rim={0}
			radius={0}
			resolution={0.42}
			easing={0.7}
			weather={0}
			phases={{ u_phase: AURORA_PACE[mood] * (1 + (sky?.wind ?? 0) * 0.8) }}
			uniforms={{ u_mood: moodWeights(mood), u_energy: ENERGY[mood], u_level: level }}
		/>
	);
}

function useAspect(): number {
	const read = () => (typeof window === "undefined" ? 1.6 : window.innerWidth / Math.max(window.innerHeight, 1));
	const [aspect, setAspect] = useState(read);
	useEffect(() => {
		const on = () => setAspect(read());
		window.addEventListener("resize", on);
		return () => window.removeEventListener("resize", on);
	}, []);
	return aspect;
}

/** Keeps an angle (degrees) continuous with its last value, so easing never spins the long way round. */
function useUnwrapped(deg: number): number {
	const last = useRef<number>(undefined);
	const v = last.current === undefined ? deg : last.current + angleDiff(deg, last.current);
	last.current = v;
	return v;
}

const RAD = Math.PI / 180;

/**
 * Full-screen backdrop: a live game skybox. The sun and moon are where they really are (`env`, see
 * gl/sky.ts), the sky's colours follow the time of day, the land follows the season, and `sky` (the
 * weather, shared with every card's glass) brings clouds, rain, snow, mist and lightning. The
 * assistant's mood shows as a soft pool of light under the composer.
 */
export function Skybox({ mood = "idle", level = 0, sky, env, ...rest }: CardProps & { mood?: Mood; level?: number; sky?: SkyParams; env: Environment }) {
	const key = sky ? Object.values(sky).join(",") : "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the values
	useEffect(() => setSky(sky), [key]);
	const aspect = useAspect();
	// Wider on a landscape screen, narrower on a portrait one, so the sun's arc keeps its shape.
	const fov = Math.min(Math.max(100 * Math.sqrt(aspect / 1.6), 60), 130);
	const yaw = useUnwrapped(heading(env, fov));
	const sidereal = useUnwrapped(env.sidereal / RAD);
	const near = (az: number) => (yaw + angleDiff(az, yaw)) * RAD;
	const c = env.colors;
	// Wind from the west unless the weather says otherwise; it blows towards bearing + 180°.
	const to = ((env.windBearing ?? 250) + 180) * RAD;
	const across = Math.sin(to - yaw * RAD);
	const s = env.seasons;
	return (
		<Surface
			{...rest}
			effect={SKYBOX}
			html={false}
			reveal={false}
			rim={0}
			radius={0}
			resolution={0.6}
			easing={0.7}
			weather={0}
			uniforms={{
				u_mood: moodWeights(mood),
				u_energy: ENERGY[mood],
				u_level: level,
				u_yaw: yaw * RAD,
				u_fov: fov * RAD,
				u_hz: aspect < 1 ? 0.36 : 0.3,
				u_sun: [near(env.sunAzimuth), env.sunElevation * RAD],
				u_moon: [near(env.moonAzimuth), env.moonElevation * RAD, env.moonPhase, env.moonLight],
				u_zenith: c.zenith,
				u_horizon: c.horizon,
				u_glow: c.glow,
				u_light: c.light,
				u_sunCol: c.sun,
				u_night: c.night,
				u_season: [s.spring, s.summer, s.autumn, s.winter],
				u_env: [env.heat, env.cold, env.haze, env.aurora],
				u_sidereal: sidereal * RAD,
				u_windVec: [Math.sin(to), Math.cos(to)],
				u_windX: Math.sign(across || 1) * Math.max(Math.abs(across), 0.35),
				u_south: env.place.latitude < 0 ? 1 : 0,
			}}
		/>
	);
}

/** The assistant's presence: a warm, breathing orb that listens, thinks and speaks. */
export function Orb({ mood = "idle", level = 0, ...rest }: CardProps & { mood?: Mood; level?: number }) {
	return (
		<Surface
			{...rest}
			effect={ORB}
			html={false}
			reveal={false}
			weather={0}
			rim={0}
			radius={0}
			easing={4}
			clock="orb"
			phases={{ u_phase: ORB_PACE[mood] }}
			uniforms={{ u_mood: moodWeights(mood), u_energy: ENERGY[mood], u_level: level }}
		/>
	);
}

export interface GlowLight {
	on: boolean;
	/** Brightness 0..1. */
	level: number;
	/** "#rrggbb" or rgb 0..1. */
	color: string | [number, number, number];
	/** Position in the card, uv with y up. */
	x: number;
	y: number;
}

/** Lights as volumetric glows in their real colours; the HTML inside is lit by them. */
export function GlowPanel({ lights, ...rest }: CardProps & { lights: GlowLight[] }) {
	const lp = new Float32Array(32);
	const lc = new Float32Array(32);
	lights.slice(0, 8).forEach((l, i) => {
		lp.set([l.x, l.y, l.on ? 1 : 0, l.level], i * 4);
		lc.set([...(typeof l.color === "string" ? hexToRgb(l.color) : l.color), 0], i * 4);
	});
	return <Surface {...rest} effect={GLOW} uniforms={{ u_count: Math.min(lights.length, 8), u_lp: { vec: 4, data: lp }, u_lc: { vec: 4, data: lc } }} snap={["u_count"]} />;
}

/** A switch that floods with liquid when on; taps send ripples through the HTML. */
export function FillPanel({ on, ...rest }: CardProps & { on: boolean }) {
	return <Surface {...rest} effect={FILL} uniforms={{ u_on: on ? 1 : 0 }} />;
}

/** A glass orb of liquid filled to `value` (0..1), with caustics and bubbles; the HTML is refracted. */
export function LiquidOrb({ value, ...rest }: CardProps & { value: number }) {
	return <Surface {...rest} effect={LIQUID} uniforms={{ u_value: Math.min(Math.max(value, 0), 1) }} />;
}

/** Pack up to 4 series of 0..1 values into the 64-sample uniform layout the data shaders use. */
function packSeries(series: number[][]): { data: Float32Array; n: number } {
	const n = 64;
	const data = new Float32Array(256);
	series.slice(0, 4).forEach((values, s) => {
		if (!values.length) return;
		for (let i = 0; i < n; i++) {
			const f = (i / (n - 1)) * (values.length - 1);
			const a = values[Math.floor(f)];
			const b = values[Math.min(Math.ceil(f), values.length - 1)];
			data[s * n + i] = a + (b - a) * (f - Math.floor(f));
		}
	});
	return { data, n: series.some((v) => v.length > 1) ? n : 0 };
}

/** A holographic figure over a neon sparkline (`data` normalised 0..1, oldest first). */
export function NeonSpark({ data, ...rest }: CardProps & { data: number[] }) {
	const packed = packSeries([data]);
	return <Surface {...rest} effect={NEON} uniforms={{ u_data: { vec: 4, data: packed.data }, u_n: packed.n, u_series: 1, u_draw: packed.n ? 1 : 0 }} snap={["u_n", "u_series"]} from={{ u_draw: 0 }} />;
}

/**
 * Up to four series (`series[i]` normalised 0..1) with grid and pointer crosshair. The plot fills
 * the card below `top` CSS px (the height of the title and legend above it).
 */
export function NeonChart({ series, colors, top = 110, ...rest }: CardProps & { series: number[][]; colors: string[]; top?: number }) {
	const packed = packSeries(series);
	const cols = new Float32Array(16);
	colors.slice(0, 4).forEach((c, i) => cols.set([...hexToRgb(c), 1], i * 4));
	return (
		<Surface
			{...rest}
			effect={CHART}
			uniforms={{ u_data: { vec: 4, data: packed.data }, u_n: packed.n, u_series: Math.min(series.length, 4), u_colors: { vec: 4, data: cols }, u_draw: packed.n ? 1 : 0, u_top: top }}
			snap={["u_n", "u_series", "u_top"]}
			from={{ u_draw: 0 }}
		/>
	);
}

/** Thermostat ring: `current` and `target` as 0..1 along the ring, heat haze or frost by `mode`. */
export function ThermalRing({ current, target, mode, ...rest }: CardProps & { current: number; target: number; mode: "heat" | "cool" | "idle" }) {
	return <Surface {...rest} effect={THERMAL} uniforms={{ u_current: current, u_target: target, u_heat: mode === "heat" ? 1 : mode === "cool" ? -1 : 0 }} />;
}

/** A live sky (sun, moon, stars, clouds, rain beading on the glass, snow, fog, lightning). */
export function SkyPanel({ sky, ...rest }: CardProps & { sky: SkyParams }) {
	return (
		<Surface
			{...rest}
			effect={SKY}
			weather={0}
			uniforms={{ u_day: sky.day, u_clouds: sky.clouds, u_rain: sky.rain, u_snow: sky.snow, u_fog: sky.fog, u_storm: sky.storm, u_wind: sky.wind }}
		/>
	);
}

/** Now playing: light ribbons that move with the music and a progress line (0..1). */
export function WavePanel({ playing, volume, progress, ...rest }: CardProps & { playing: boolean; volume: number; progress: number }) {
	return <Surface {...rest} effect={WAVE} uniforms={{ u_playing: playing ? 1 : 0, u_volume: volume, u_progress: progress }} snap={["u_progress"]} />;
}

/** A roller shutter at `position` (0 closed, 1 open) with daylight leaking through. */
export function ShutterPanel({ position, ...rest }: CardProps & { position: number }) {
	return <Surface {...rest} effect={SHUTTER} uniforms={{ u_pos: Math.min(Math.max(position, 0), 1) }} />;
}

/** Liquid glass with drifting caustics and a magnifying lens under the pointer. */
export function GlassPanel({ lens = 1, ...rest }: CardProps & { lens?: number }) {
	return <Surface {...rest} effect={GLASS} uniforms={{ u_lens: lens }} />;
}

export const LIBRARY = [
	{ name: "Skybox", about: "The backdrop: a live sky and landscape for the real time of day, season and weather." },
	{ name: "Aurora", about: "Full-screen soft warm light; the mood tints it, the weather outside lights it." },
	{ name: "Orb", about: "Warm agent presence that listens, thinks and speaks." },
	{ name: "GlowPanel", about: "Volumetric light in real colours; lights the HTML inside." },
	{ name: "FillPanel", about: "Liquid that floods the card when on; ripples on tap." },
	{ name: "LiquidOrb", about: "Glass orb of liquid with caustics, bubbles, refraction." },
	{ name: "NeonSpark", about: "A big figure over a self-drawing sparkline." },
	{ name: "NeonChart", about: "Up to four series, grid and pointer crosshair." },
	{ name: "ThermalRing", about: "Cold-to-hot ring with heat haze or frost on the HTML." },
	{ name: "SkyPanel", about: "Live sky; rain beads on the glass and refracts the HTML." },
	{ name: "WavePanel", about: "Light ribbons that move with the music." },
	{ name: "ShutterPanel", about: "Roller shutter with daylight leaking through the slats." },
	{ name: "GlassPanel", about: "Liquid glass caustics and a dispersive pointer lens." },
] as const;

export { hexToRgb };
export const rgbToHex = (rgb: number[]) => `#${rgb.map((v) => Math.round(Math.min(Math.max(v, 0), 255)).toString(16).padStart(2, "0")).join("")}`;
