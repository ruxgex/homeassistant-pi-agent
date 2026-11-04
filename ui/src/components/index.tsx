/**
 * Casa's WebGL component library. Every component is a <Surface>: a shader with live HTML
 * inside that, with html-in-canvas, is itself drawn through the shader (lit, refracted,
 * rippled, dissolved) and stays interactive. Components are presentational: they know
 * nothing about Home Assistant (see ../widgets for that).
 */
import type { ReactNode } from "react";
import { hexToRgb } from "../gl/engine";
import { AURORA, ORB } from "../gl/effects/atmosphere";
import { GLASS, SKY } from "../gl/effects/ambient";
import { CHART, NEON, THERMAL, WAVE } from "../gl/effects/data";
import { FILL, GLOW, LIQUID, SHUTTER } from "../gl/effects/devices";
import { Surface, type SurfaceProps } from "../gl/Surface";

export { Surface } from "../gl/Surface";
export { HTML_MODE } from "../gl/engine";

type CardProps = Omit<SurfaceProps, "effect" | "uniforms" | "snap"> & { children?: ReactNode };

export type Mood = "idle" | "listening" | "thinking" | "speaking";

export function moodWeights(mood: Mood): [number, number, number, number] {
	return [mood === "idle" ? 1 : 0, mood === "listening" ? 1 : 0, mood === "thinking" ? 1 : 0, mood === "speaking" ? 1 : 0];
}

const ENERGY: Record<Mood, number> = { idle: 0.25, listening: 0.8, thinking: 0.7, speaking: 0.9 };
/** Backdrop pace per mood: barely changes, so a reply never sets the whole screen moving. */
const AURORA_PACE: Record<Mood, number> = { idle: 0.03, listening: 0.034, thinking: 0.036, speaking: 0.035 };
/** Orb swirl pace per mood. */
const ORB_PACE: Record<Mood, number> = { idle: 1, listening: 1.4, thinking: 3, speaking: 1.6 };

/** Full-screen backdrop behind everything; it is tinted by the assistant's mood, gently. */
export function Aurora({ mood = "idle", level = 0, ...rest }: CardProps & { mood?: Mood; level?: number }) {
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
			phases={{ u_phase: AURORA_PACE[mood] }}
			uniforms={{ u_mood: moodWeights(mood), u_energy: ENERGY[mood], u_level: level }}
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
			rim={0}
			radius={0}
			easing={4}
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

export interface SkyParams {
	day: number;
	clouds: number;
	rain: number;
	snow: number;
	fog: number;
	storm: number;
	wind: number;
}

/** Home Assistant weather conditions → sky parameters. */
export function skyFor(condition: string, isDay = true): SkyParams {
	const p: SkyParams = { day: isDay ? 1 : 0, clouds: 0.1, rain: 0, snow: 0, fog: 0, storm: 0, wind: 0 };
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

/** A live sky (sun, moon, stars, clouds, rain beading on the glass, snow, fog, lightning). */
export function SkyPanel({ sky, ...rest }: CardProps & { sky: SkyParams }) {
	return (
		<Surface
			{...rest}
			effect={SKY}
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
	{ name: "Aurora", about: "Full-screen soft warm light; the mood tints it, gently." },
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
