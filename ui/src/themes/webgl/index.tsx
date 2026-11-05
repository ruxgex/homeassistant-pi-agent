/**
 * Casa: the original look. Every panel is a WebGL surface and the backdrop is the real sky outside.
 * This module (with ./gl) loads only on a device that shows this theme.
 */
import "./webgl.css";
import { useAmbientSky } from "./ambient";
import { Aurora, FillPanel, GlassPanel, GlowPanel, HTML_MODE, LIBRARY, LiquidOrb, NeonChart, NeonSpark, Orb, ShutterPanel, SkyPanel, skyFor, Skybox, ThermalRing, WavePanel } from "./components";
import { Cursor } from "./Cursor";
import { Lab } from "./Lab";
import type { BackdropProps, CardTone, ThemeDefinition } from "../types";

/** Series colours: amber, sage, rose, dusty blue. */
const SERIES_COLORS = ["#eba45e", "#86c5a6", "#e0909c", "#8fb3d9"];

const TONES: Record<CardTone, string> = { scene: "#d58b6c", entities: "#c9a27a", note: "#d8b48a" };

/** Behind everything: the live sky outside, or the older lamp-lit room that only the weather tints. */
function Backdrop({ options, ...rest }: BackdropProps) {
	const { sky, env } = useAmbientSky();
	return options.sky === false ? <Aurora {...rest} sky={sky} /> : <Skybox {...rest} sky={sky} env={env} />;
}

const webgl: ThemeDefinition = {
	panels: {
		LightPanel: GlowPanel,
		SwitchPanel: ({ accent = "#e3a15e", ...rest }) => <FillPanel {...rest} accent={accent} />,
		CardPanel: ({ tone, accent = TONES[tone], ...rest }) => <GlassPanel {...rest} accent={accent} lens={tone === "scene" ? 0.6 : 1} />,
		GaugePanel: ({ accent = "#7cc3a4", ...rest }) => <LiquidOrb {...rest} accent={accent} />,
		SparkPanel: ({ accent = "#e8b46a", ...rest }) => <NeonSpark {...rest} accent={accent} />,
		ChartPanel: ({ accent, colors, ...rest }) => <NeonChart {...rest} colors={colors} accent={accent ?? colors[0]} />,
		ThermostatPanel: ({ accent, mode, ...rest }) => <ThermalRing {...rest} mode={mode} accent={accent ?? (mode === "cool" ? "#7fb2d9" : "#f08a4b")} />,
		WeatherPanel: ({ condition, day, accent = "#a9c6dc", ...rest }) => <SkyPanel {...rest} accent={accent} sky={skyFor(condition === "sunny" && !day ? "clear-night" : condition, day && condition !== "clear-night")} />,
		MediaPanel: ({ accent = "#e0909c", ...rest }) => <WavePanel {...rest} accent={accent} />,
		CoverPanel: ({ accent = "#f0c48a", ...rest }) => <ShutterPanel {...rest} accent={accent} />,
	},
	Backdrop,
	Presence: Orb,
	seriesColors: SERIES_COLORS,
	Overlay: Cursor,
	Lab,
	library: LIBRARY,
	note: HTML_MODE === "html-in-canvas" ? "html-in-canvas: the HTML is drawn through each shader" : "WebGL overlay: enable chrome://flags/#canvas-draw-element for html-in-canvas",
	options: [{ key: "sky", label: "Live sky backdrop", default: true }],
	// Each widget is a WebGL context and browsers keep ~16 alive; old widgets skip their exit past this.
	widgetBudget: 13,
};

export default webgl;
