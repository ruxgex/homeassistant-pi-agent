/** The dashboard as Casa's server stores it and sends it to the web app. No runtime imports: the web app shares this file. */

export type WidgetKind = "light" | "toggle" | "scene" | "gauge" | "stat" | "chart" | "climate" | "weather" | "media" | "cover" | "entities" | "note" | "plot" | "bar" | "calendar" | "tasks" | "timer";
export const WIDGET_SIZES = ["s", "m", "l", "xl"] as const;
export type WidgetSize = (typeof WIDGET_SIZES)[number];

export interface Widget {
	id: string;
	kind: WidgetKind;
	title?: string;
	entities: string[];
	size: WidgetSize;
	accent?: string;
	props: Record<string, any>;
}

export interface Dashboard {
	title: string;
	subtitle?: string;
	widgets: Widget[];
	updatedAt: number;
}

export function emptyDashboard(): Dashboard {
	return { title: "", widgets: [], updatedAt: 0 };
}

/** In the Casa theme each widget is a WebGL context, and browsers keep ~16 alive (the backdrop and orb use two). */
export const MAX_WIDGETS = 12;

/** How far ahead a calendar widget looks. */
export const CALENDAR_DAYS = { default: 7, max: 31 } as const;

export const PLOT_SERIES_KINDS = ["actual", "forecast", "simulated"] as const;
export type PlotSeriesKind = (typeof PLOT_SERIES_KINDS)[number];

/** What the web app draws: x as a number (ms since the epoch on a time axis), sorted by x. */
export interface PlotSeries {
	label: string;
	kind: PlotSeriesKind;
	points: [number, number][];
}

/** A named snapshot of a session: the dashboard the agent built and the chat that led to it. */
export interface SavedSession {
	id: string;
	name: string;
	savedAt: number;
	dashboard: Dashboard;
	/** The chat as the browser shows it (opaque to the server). */
	messages: unknown[];
}

export type SavedSummary = Pick<SavedSession, "id" | "name" | "savedAt"> & { widgets: number; messages: number };
