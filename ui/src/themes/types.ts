/**
 * The contract a theme implements. Widgets (ui/src/widgets) own the behaviour and the content:
 * entity state, gestures, service calls and the text on each card. A theme supplies what that
 * content sits on (`panels`) and the app's atmosphere (`Backdrop`, `Presence`), plus its look as
 * CSS scoped to `:root[data-theme="<id>"]`. A theme only names what it changes: the rest comes
 * from the base theme, so a new panel can never break an older theme.
 */
import type { ComponentType, HTMLAttributes, ReactNode } from "react";
import type { VoiceState } from "../../../src/protocol";

export type Mood = VoiceState;

export interface PanelProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
	/** The colour someone asked for ("#rrggbb"). Themes are free to ignore it. */
	accent?: string;
	/**
	 * Play the exit, then call `onLeft`. The dashboard also gives up after a timeout (see
	 * widgets/Widgets.tsx), so a panel with no exit can't leave a ghost widget behind.
	 */
	leaving?: boolean;
	onLeft?: () => void;
	/** Wait this long (ms) before the entrance, for staggered reveals. */
	revealDelay?: number;
	children?: ReactNode;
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

export type CardTone = "scene" | "entities" | "note";

/** What each kind of widget draws its content on. */
export interface ThemePanels {
	LightPanel: ComponentType<PanelProps & { lights: GlowLight[] }>;
	SwitchPanel: ComponentType<PanelProps & { on: boolean }>;
	/** A plain card for scenes, lists and notes. */
	CardPanel: ComponentType<PanelProps & { tone: CardTone }>;
	/** `value` is 0..1. The widget centres its number at 50%, 56% of the panel. */
	GaugePanel: ComponentType<PanelProps & { value: number }>;
	/** `data` is normalised 0..1, oldest first. */
	SparkPanel: ComponentType<PanelProps & { data: number[] }>;
	/** Up to four series, normalised 0..1. The plot starts `top` CSS px below the panel's top. */
	ChartPanel: ComponentType<PanelProps & { series: number[][]; colors: string[]; top?: number }>;
	/** `current` and `target` are 0..1. The dial sits inside the ring geometry in styles.css (.w-climate). */
	ThermostatPanel: ComponentType<PanelProps & { current: number; target: number; mode: "heat" | "cool" | "idle" }>;
	/** `condition` is a Home Assistant weather condition. */
	WeatherPanel: ComponentType<PanelProps & { condition: string; day: boolean }>;
	/** `progress` is 0..1. */
	MediaPanel: ComponentType<PanelProps & { playing: boolean; volume: number; progress: number }>;
	/** `position` is 0 closed, 1 open. */
	CoverPanel: ComponentType<PanelProps & { position: number }>;
}

export interface BackdropProps {
	className?: string;
	mood?: Mood;
	level?: number;
	/** The current values of the theme's `options`. */
	options: Record<string, boolean>;
}

export interface PresenceProps {
	className?: string;
	mood?: Mood;
	level?: number;
}

/** A switch the theme adds to the app's menu. */
export interface ThemeOption {
	key: string;
	label: string;
	default: boolean;
}

export interface ThemePack {
	panels: ThemePanels;
	Backdrop: ComponentType<BackdropProps>;
	/** The assistant on screen: it listens, thinks and speaks. */
	Presence: ComponentType<PresenceProps>;
	/** Colours for chart series; any CSS colour the theme's own panels understand. */
	seriesColors: readonly string[];
	/** Always mounted while the theme is active (a custom cursor, say). */
	Overlay?: ComponentType;
	/** Replaces the backdrop in the component library, with the theme's own controls. */
	Lab?: ComponentType<{ mood: Mood; onWeather?: (condition: string) => void }>;
	/** Named parts, listed in the component library. */
	library?: readonly { name: string; about: string }[];
	/** One technical line for the menu and the component library. */
	note?: string;
	options?: readonly ThemeOption[];
	/** How many widgets can play their exit at once; see widgets/Dashboard.tsx. */
	widgetBudget?: number;
}

/** What a theme's module exports: only what differs from the base theme. */
export type ThemeDefinition = Partial<Omit<ThemePack, "panels">> & { panels?: Partial<ThemePanels> };
