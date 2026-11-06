/**
 * The base theme: every panel as plain HTML and SVG, coloured only by design tokens. It ships in
 * the main bundle, so it is what a theme falls back on, and what the app shows if a theme's chunk
 * can't be loaded. Mono and Colorful are this theme with a different stylesheet.
 */
import "./base.css";
import { type CSSProperties, type PointerEvent as RPointerEvent, type ReactNode, useEffect, useState } from "react";
import { clamp01 } from "../../widgets/format";
import type { BackdropProps, GlowLight, PanelProps, PresenceProps, ThemePack, ThemePanels } from "../types";

/** A little longer than the fade in base.css. */
const EXIT_MS = 220;

function Panel({ accent, leaving, onLeft, revealDelay = 0, className, style, art, children, ...rest }: PanelProps & { art?: ReactNode }) {
	// biome-ignore lint/correctness/useExhaustiveDependencies: only the start of the exit matters
	useEffect(() => {
		if (!leaving) return;
		const timer = window.setTimeout(() => onLeft?.(), EXIT_MS);
		return () => clearTimeout(timer);
	}, [leaving]);
	const vars = { ...style, "--reveal-delay": `${revealDelay}ms`, ...(accent ? { "--accent": accent } : {}) } as CSSProperties;
	return (
		<div className={`panel${leaving ? " is-leaving" : ""} ${className ?? ""}`} style={vars} {...rest}>
			{art ? (
				<div className="panel-art" aria-hidden="true">
					{art}
				</div>
			) : null}
			<div className="panel-content">{children}</div>
		</div>
	);
}

const cssColor = (c: GlowLight["color"]) => (typeof c === "string" ? c : `rgb(${c.map((v) => Math.round(v * 255)).join(" ")})`);

/** Each light as a dot in its real colour, sized by its brightness. */
const LightPanel: ThemePanels["LightPanel"] = ({ lights, className, ...rest }) => (
	<Panel
		{...rest}
		className={`${lights.some((l) => l.on) ? "is-on " : ""}${className ?? ""}`}
		art={lights.map((l, i) => (
			<i
				key={i}
				className={`light-dot${l.on ? " on" : ""}`}
				style={{ left: `${l.x * 100}%`, top: `${(1 - l.y) * 100}%`, "--dot": cssColor(l.color), "--dot-scale": l.on ? 0.55 + l.level * 0.45 : 0.55 } as CSSProperties}
			/>
		))}
	/>
);

const SwitchPanel: ThemePanels["SwitchPanel"] = ({ on, className, ...rest }) => (
	<Panel {...rest} className={`${on ? "is-on " : ""}${className ?? ""}`} art={<i className="switch-track" />} />
);

const CardPanel: ThemePanels["CardPanel"] = ({ tone: _tone, ...rest }) => <Panel {...rest} />;

const GaugePanel: ThemePanels["GaugePanel"] = ({ value, ...rest }) => (
	<Panel
		{...rest}
		art={
			<svg className="gauge" viewBox="0 0 100 100">
				<circle className="gauge-track" cx="50" cy="50" r="46" />
				<circle className="gauge-fill" cx="50" cy="50" r="46" pathLength="100" strokeDasharray={`${clamp01(value) * 100} 100`} />
			</svg>
		}
	/>
);

const points = (values: number[]) => values.map((v, i) => `${(i / Math.max(values.length - 1, 1)) * 100},${(1 - clamp01(v)) * 100}`).join(" ");

const SparkPanel: ThemePanels["SparkPanel"] = ({ data, ...rest }) => (
	<Panel
		{...rest}
		art={
			data.length > 1 ? (
				<svg className="spark" viewBox="0 0 100 100" preserveAspectRatio="none">
					<polygon className="spark-area" points={`0,100 ${points(data)} 100,100`} />
					<polyline className="spark-line" points={points(data)} />
				</svg>
			) : null
		}
	/>
);

const ChartPanel: ThemePanels["ChartPanel"] = ({ series, colors, top = 110, onPointerMove, onPointerLeave, ...rest }) => {
	const [hover, setHover] = useState<number>();
	const move = (e: RPointerEvent<HTMLDivElement>) => {
		const r = e.currentTarget.getBoundingClientRect();
		setHover(clamp01(((e.clientX - r.left) / r.width - 0.04) / 0.92));
		onPointerMove?.(e);
	};
	const leave = (e: RPointerEvent<HTMLDivElement>) => {
		setHover(undefined);
		onPointerLeave?.(e);
	};
	const shown = series.slice(0, 4).filter((s) => s.length > 1);
	return (
		<Panel
			{...rest}
			onPointerMove={move}
			onPointerLeave={leave}
			art={
				<div className="chart" style={{ top }}>
					<svg viewBox="0 0 100 100" preserveAspectRatio="none">
						{[25, 50, 75].map((y) => (
							<line key={y} className="chart-grid" x1="0" x2="100" y1={y} y2={y} />
						))}
						{series.slice(0, 4).map((s, i) =>
							s.length > 1 ? <polyline key={i} className={`chart-line series-${i}`} points={points(s)} style={{ stroke: colors[i] }} /> : null,
						)}
					</svg>
					{hover !== undefined && shown.length ? (
						<>
							<i className="chart-cross" style={{ left: `${hover * 100}%` }} />
							{series.slice(0, 4).map((s, i) =>
								s.length > 1 ? (
									<i key={i} className="chart-mark" style={{ left: `${hover * 100}%`, top: `${(1 - clamp01(s[Math.round(hover * (s.length - 1))])) * 100}%`, background: colors[i] }} />
								) : null,
							)}
						</>
					) : null}
				</div>
			}
		/>
	);
};

/** A 270° ring, open at the bottom. */
const ThermostatPanel: ThemePanels["ThermostatPanel"] = ({ current, target, mode, ...rest }) => {
	const angle = ((135 + clamp01(target) * 270) * Math.PI) / 180;
	return (
		<Panel
			{...rest}
			art={
				<svg className={`dial mode-${mode}`} viewBox="0 0 100 100">
					<circle className="dial-track" cx="50" cy="50" r="47" pathLength="100" strokeDasharray="75 100" />
					<circle className="dial-fill" cx="50" cy="50" r="47" pathLength="100" strokeDasharray={`${clamp01(current) * 75} 100`} />
					<circle className="dial-target" cx={50 + 47 * Math.cos(angle)} cy={50 + 47 * Math.sin(angle)} r="3.5" />
				</svg>
			}
		/>
	);
};

const CONDITION_ICONS: Record<string, string> = {
	sun: "M12 7.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9ZM12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4",
	moon: "M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10Z",
	cloud: "M7 18.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.6 1.3 3.9 3.9 0 0 1-.6 7.7H7Z",
	partly: "M8 3.5v1.5M3.5 8H2M4.8 4.8l1 1M12.5 7a4.5 4.5 0 0 0-8.5 2.5M9 20.5a3.8 3.8 0 0 1-.5-7.6 5 5 0 0 1 9.7 1 3.3 3.3 0 0 1-.5 6.6H9Z",
	rain: "M7 14.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.6 1.3 3.9 3.9 0 0 1-.6 7.7H7ZM8.5 18l-1 3M13 18l-1 3M17.5 18l-1 3",
	snow: "M7 14.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.6 1.3 3.9 3.9 0 0 1-.6 7.7H7ZM8 18.5h.01M12 20.5h.01M16 18.5h.01",
	storm: "M7 14.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.6 1.3 3.9 3.9 0 0 1-.6 7.7H7ZM13 14l-3 4h4l-3 4",
	fog: "M7 12.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.6 1.3 3.9 3.9 0 0 1-.6 7.7H7ZM5 16.5h14M8 20.5h8",
	wind: "M3 9h11a3 3 0 1 0-3-3M3 14h15a3 3 0 1 1-3 3M3 19h7",
};

function conditionIcon(condition: string, day: boolean): string {
	switch (condition) {
		case "sunny":
			return day ? "sun" : "moon";
		case "clear-night":
			return "moon";
		case "partlycloudy":
			return "partly";
		case "rainy":
		case "pouring":
			return "rain";
		case "snowy":
		case "snowy-rainy":
		case "hail":
			return "snow";
		case "lightning":
		case "lightning-rainy":
		case "exceptional":
			return "storm";
		case "fog":
			return "fog";
		case "windy":
		case "windy-variant":
			return "wind";
		default:
			return "cloud";
	}
}

const WeatherPanel: ThemePanels["WeatherPanel"] = ({ condition, day, ...rest }) => (
	<Panel
		{...rest}
		art={
			<svg className="weather-icon" viewBox="0 0 24 24">
				<path d={CONDITION_ICONS[conditionIcon(condition, day)]} />
			</svg>
		}
	/>
);

const MediaPanel: ThemePanels["MediaPanel"] = ({ playing, volume, progress, ...rest }) => (
	<Panel
		{...rest}
		art={
			<>
				<div className={`eq${playing ? " playing" : ""}`} style={{ "--eq": 0.4 + clamp01(volume) * 0.6 } as CSSProperties}>
					{[0, 1, 2, 3].map((i) => (
						<i key={i} />
					))}
				</div>
				<div className="media-progress">
					<i style={{ transform: `scaleX(${clamp01(progress)})` }} />
				</div>
			</>
		}
	/>
);

/** The shade comes down from the top: the open part is the card itself. */
const CoverPanel: ThemePanels["CoverPanel"] = ({ position, ...rest }) => <Panel {...rest} art={<i className="shade" style={{ transform: `scaleY(${1 - clamp01(position)})` }} />} />;

function Backdrop({ className }: BackdropProps) {
	return <div className={`backdrop-flat ${className ?? ""}`} />;
}

function Presence({ className, mood = "idle", level = 0 }: PresenceProps) {
	return (
		<div className={`presence mood-${mood} ${className ?? ""}`} style={{ "--level": Math.min(level, 1) } as CSSProperties} aria-hidden="true">
			<i className="presence-ring" />
			<i className="presence-core" />
		</div>
	);
}

export const basePack: ThemePack = {
	panels: { LightPanel, SwitchPanel, CardPanel, GaugePanel, SparkPanel, ChartPanel, ThermostatPanel, WeatherPanel, MediaPanel, CoverPanel },
	Backdrop,
	Presence,
	seriesColors: ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)"],
};
