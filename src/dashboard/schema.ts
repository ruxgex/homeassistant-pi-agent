import { type Static, Type } from "typebox";
import { NO_VALUE_STATES, PROTECTED_COVER_CLASSES } from "../homeassistant/types.js";
import { CALENDAR_DAYS, PLOT_SERIES_KINDS, type PlotSeries, type PlotSeriesKind, WIDGET_SIZES, type Widget, type WidgetKind, type WidgetSize } from "./types.js";

interface KindSpec {
	/** Entity domains it accepts; empty = any. */
	domains: readonly string[];
	/** Maximum number of entities (0 = none). */
	max: number;
	/** The widget also works without entities, on values given in its props. */
	optional?: boolean;
	numeric?: boolean;
	size: WidgetSize;
	about: string;
	/** Checks the kind's props and puts them in the form the web app draws; problems are written for Claude to fix. */
	props?: (props: Record<string, unknown>, ids: string[], entities: EntityLookup | undefined, problems: string[]) => Record<string, unknown>;
}

/**
 * The widget catalog the agent composes dashboards from. The web app renders every kind in the
 * theme each device picked (ui/src/widgets, ui/src/themes), so the descriptions here, which are
 * what Claude reads, say what a widget does and not what it looks like.
 */
export const WIDGET_KINDS: Record<WidgetKind, KindSpec> = {
	light: { domains: ["light"], max: 8, size: "s", about: "Lights in their real colour. Tap toggles, drag sets brightness. Several lights become a room strip." },
	toggle: { domains: ["switch", "input_boolean", "fan"], max: 8, size: "s", about: "On/off switches." },
	scene: { domains: ["scene"], max: 8, size: "m", about: "Buttons that activate scenes." },
	gauge: { domains: ["sensor", "number", "input_number"], max: 1, numeric: true, size: "s", about: "One value shown against its range. props: min, max, label." },
	stat: { domains: ["sensor", "number", "input_number"], max: 1, numeric: true, size: "m", about: "A big number with a sparkline. props: hours (default 24), decimals." },
	chart: { domains: ["sensor", "number", "input_number"], max: 4, numeric: true, size: "l", about: "Line chart of the recorded history of up to 4 numeric sensors; it can't show the future (use plot). props: hours (default 24)." },
	climate: { domains: ["climate"], max: 1, size: "m", about: "Thermostat dial; +/- changes the set point." },
	weather: { domains: ["weather"], max: 1, size: "m", about: "Conditions with temperature, humidity and wind. The top of the screen already shows the temperature and conditions outside, so add this only when asked for weather details." },
	media: { domains: ["media_player"], max: 1, size: "m", about: "Now playing with transport controls." },
	cover: {
		domains: ["cover"],
		max: 4,
		size: "s",
		props: (props, ids, entities, problems) => {
			for (const id of ids) {
				if (PROTECTED_COVER_CLASSES.has(entities?.get(id)?.device_class ?? "")) problems.push(`${id}: garage doors, gates and doors can't be operated from the dashboard; show them in an entities widget`);
			}
			return props;
		},
		about: "Blinds and shutters at their position; drag to move.",
	},
	entities: { domains: [], max: 12, size: "m", about: "A compact list of any entities and their states." },
	note: { domains: [], max: 0, size: "m", props: normalizeNote, about: "Text you write: summaries, tips, answers. props.text (markdown: # heading, **bold**, - lists), props.icon (one emoji)." },
	plot: {
		domains: [],
		max: 0,
		size: "l",
		props: (props, _ids, _entities, problems) => normalizePlot(props, problems),
		about:
			"Line chart of numbers you supply instead of a live sensor: forecasts, simulations, what-if scenarios and experiments (predicted consumption, a home battery's charge, two ways to charge a car). It doesn't update by itself. props: series (up to 4, one per scenario: {label, kind: actual|forecast|simulated, points: [{x, y}]}), where actual means measured, forecast comes from a forecast service and simulated is what you worked out yourself; x is an ISO time with offset or as a number, the same on every series; unit (one per plot, so use two plots for kWh and %); xLabel (for a number axis); assumptions (one short line saying what the numbers assume, required unless every series is actual).",
	},
	bar: {
		domains: ["sensor", "number", "input_number"],
		max: 8,
		optional: true,
		numeric: true,
		size: "m",
		props: (props, ids, entities, problems) => (ids.length ? checkLiveBars(props, ids, entities, problems) : normalizeBars(props, problems)),
		about:
			"Bar chart comparing amounts. Give either 2 to 8 numeric entities with the same unit, which stay live, or props.bars (2 to 24, [{label, value}] in reading order, labels short), for amounts you worked out or read from history such as energy per day. With props.bars: unit, source (actual|forecast|simulated, where actual means measured) and assumptions (one short line, required unless source is actual). Use a plot for a trend over time.",
	},
	calendar: { domains: ["calendar"], max: 4, size: "l", props: checkCalendar, about: `Upcoming events of up to 4 calendars, by day. props: days (how far ahead, default ${CALENDAR_DAYS.default}, at most ${CALENDAR_DAYS.max}).` },
	tasks: { domains: ["todo"], max: 1, size: "l", about: "One to-do list. People can tick off tasks and add new ones." },
	timer: {
		domains: ["timer"],
		max: 1,
		optional: true,
		size: "s",
		props: (props, ids, _entities, problems) => {
			if (!ids.length) return normalizeCountdown(props, problems);
			if (props.seconds !== undefined) problems.push("timer takes a timer entity or props.seconds, not both");
			return props;
		},
		about:
			"A countdown. Give a Home Assistant timer entity, which people can start, pause and cancel, or props.seconds (1 to 86400) for a one-off countdown that starts now and has no controls; sending it again with the same id and seconds keeps it running, so you can rename or resize it; to start it over, add props.restart: true.",
	},
};

export const WidgetSchema = Type.Object(
	{
		id: Type.Optional(Type.String({ description: "Stable id (lowercase, - or _). Reuse it to update a widget. Generated from the title when omitted." })),
		kind: Type.Union(
			(Object.keys(WIDGET_KINDS) as WidgetKind[]).map((k) => Type.Literal(k)),
			{ description: "Widget kind, see the tool description" },
		),
		title: Type.Optional(Type.String({ maxLength: 60 })),
		entities: Type.Optional(Type.Array(Type.String(), { description: "Home Assistant entity ids (from find_entities)", maxItems: 12 })),
		size: Type.Optional(
			Type.Union(
				WIDGET_SIZES.map((s) => Type.Literal(s)),
				{ description: "s = 1×1, m = 2×1, l = 2×2, xl = 4×2 grid cells" },
			),
		),
		accent: Type.Optional(Type.String({ description: "Accent colour as #rrggbb", pattern: "^#[0-9a-fA-F]{6}$" })),
		props: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Kind-specific options" })),
	},
	{ additionalProperties: false },
);

export type WidgetInput = Omit<Static<typeof WidgetSchema>, "kind" | "size"> & { kind: WidgetKind; size?: WidgetSize };

const MAX_PLOT_SERIES = 4;
const MAX_PLOT_POINTS = 200;
const MIN_BARS = 2;
const MAX_BARS = 24;
const MAX_TIMER_SECONDS = 86_400;

/** Text for the tool descriptions: one line per widget kind. */
export function catalogText(): string {
	return (Object.entries(WIDGET_KINDS) as [WidgetKind, KindSpec][])
		.map(([kind, k]) => `- ${kind}${k.domains.length ? ` (${k.optional ? "optional " : ""}${k.domains.join("/")}, up to ${k.max})` : ""}: ${k.about}`)
		.join("\n");
}

export function slug(text: string): string {
	return (
		text
			.toLowerCase()
			.normalize("NFKD")
			.replace(/[^\w\s-]/g, "")
			.trim()
			.replace(/[\s_]+/g, "-")
			.slice(0, 40) || "widget"
	);
}

/** Anything not said to be real is shown as a simulation, never as fact. */
const provenance = (v: unknown) => (v === undefined ? "simulated" : (v as PlotSeriesKind));

const trimmed = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

/** Check a plot's data and put it in the form the web app draws. Problems are written for Claude to fix. */
function normalizePlot(props: Record<string, unknown>, problems: string[]): Record<string, unknown> {
	const input = props.series;
	if (!Array.isArray(input) || !input.length) {
		problems.push("plot needs props.series");
		return props;
	}
	if (input.length > MAX_PLOT_SERIES) problems.push(`plot takes at most ${MAX_PLOT_SERIES} series`);
	const axes = new Set<"time" | "number">();
	const series: PlotSeries[] = [];
	for (const [i, raw] of input.entries()) {
		const s = (raw ?? {}) as { label?: unknown; kind?: unknown; points?: unknown };
		const name = trimmed(s.label, 40) ?? "";
		if (!name) problems.push(`series ${i + 1} needs a label`);
		else if (series.some((other) => other.label === name)) problems.push(`series ${i + 1}: the label "${name}" is already used`);
		const kind = provenance(s.kind);
		if (!PLOT_SERIES_KINDS.includes(kind)) problems.push(`series ${i + 1}: kind must be ${PLOT_SERIES_KINDS.join(", ")}`);
		const rawPoints = Array.isArray(s.points) ? s.points : [];
		if (rawPoints.length < 2 || rawPoints.length > MAX_PLOT_POINTS) problems.push(`series ${i + 1} needs 2 to ${MAX_PLOT_POINTS} points`);
		const points: [number, number][] = [];
		for (const p of rawPoints as { x?: unknown; y?: unknown }[]) {
			const x = typeof p?.x === "string" ? Date.parse(p.x) : p?.x;
			if (typeof x !== "number" || !Number.isFinite(x) || typeof p?.y !== "number" || !Number.isFinite(p.y)) {
				problems.push(`series ${i + 1}: every point needs a time or number x and a number y, got ${JSON.stringify(p)}`);
				break;
			}
			axes.add(typeof p.x === "string" ? "time" : "number");
			points.push([x, p.y]);
		}
		series.push({ label: name, kind, points: points.sort((a, b) => a[0] - b[0]) });
	}
	if (axes.size > 1) problems.push("plot: x must be a time on every series or a number on every series");
	const assumptions = trimmed(props.assumptions, 300);
	if (!assumptions && series.some((s) => s.kind !== "actual")) problems.push("plot needs props.assumptions: one short line saying what the numbers assume");
	const unit = trimmed(props.unit, 12);
	const xLabel = trimmed(props.xLabel, 30);
	return {
		series,
		xType: axes.has("time") ? "time" : "number",
		...(unit ? { unit } : {}),
		...(xLabel ? { xLabel } : {}),
		...(assumptions ? { assumptions } : {}),
		computedAt: Date.now(),
	};
}

/** Check the amounts Claude gives a bar chart. Live bars read their entities and need none of this. */
function normalizeBars(props: Record<string, unknown>, problems: string[]): Record<string, unknown> {
	const input = props.bars;
	if (!Array.isArray(input) || input.length < MIN_BARS || input.length > MAX_BARS) {
		problems.push(`bar needs ${MIN_BARS} to ${WIDGET_KINDS.bar.max} entities or props.bars with ${MIN_BARS} to ${MAX_BARS} bars`);
		return props;
	}
	const bars: { label: string; value: number }[] = [];
	for (const [i, raw] of input.entries()) {
		const b = (raw ?? {}) as { label?: unknown; value?: unknown };
		const label = trimmed(b.label, 24);
		if (!label || typeof b.value !== "number" || !Number.isFinite(b.value)) {
			problems.push(`bar ${i + 1} needs a label and a number value, got ${JSON.stringify(raw)}`);
			continue;
		}
		bars.push({ label, value: b.value });
	}
	if (new Set(bars.map((b) => b.label)).size < bars.length) problems.push("bar: each label must be different");
	const source = provenance(props.source);
	if (!PLOT_SERIES_KINDS.includes(source)) problems.push(`bar: source must be ${PLOT_SERIES_KINDS.join(", ")}`);
	const assumptions = trimmed(props.assumptions, 300);
	if (!assumptions && source !== "actual") problems.push("bar needs props.assumptions unless source is actual: one short line saying what the numbers assume");
	const unit = trimmed(props.unit, 12);
	return { bars, source, ...(unit ? { unit } : {}), ...(assumptions ? { assumptions } : {}), computedAt: Date.now() };
}

/** A countdown without an entity: the end is fixed here, so every screen shows the same time left. */
function normalizeCountdown(props: Record<string, unknown>, problems: string[]): Record<string, unknown> {
	const { seconds } = props;
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 1 || seconds > MAX_TIMER_SECONDS) {
		problems.push(`timer needs a timer entity or props.seconds from 1 to ${MAX_TIMER_SECONDS}`);
		return props;
	}
	return { seconds: Math.round(seconds), endsAt: Date.now() + Math.round(seconds) * 1000 };
}

/** Live bars read their entities: they only need to be comparable. */
function checkLiveBars(props: Record<string, unknown>, ids: string[], entities: EntityLookup | undefined, problems: string[]): Record<string, unknown> {
	if (props.bars !== undefined) problems.push("bar takes entities or props.bars, not both");
	if (ids.length < MIN_BARS) problems.push(`bar needs at least ${MIN_BARS} entities to compare (use gauge or stat for one)`);
	const units = new Set(ids.map((id) => entities?.get(id)?.unit ?? ""));
	if (entities && units.size > 1) problems.push(`bar entities must share one unit, got ${[...units].map((u) => u || "none").join(", ")}`);
	return props;
}

function checkCalendar(props: Record<string, unknown>, _ids: string[], _entities: EntityLookup | undefined, problems: string[]): Record<string, unknown> {
	const { days } = props;
	if (days !== undefined && (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > CALENDAR_DAYS.max)) {
		problems.push(`calendar: days must be a whole number from 1 to ${CALENDAR_DAYS.max}`);
	}
	return props;
}

function normalizeNote(props: Record<string, unknown>, _ids: string[], _entities: EntityLookup | undefined, problems: string[]): Record<string, unknown> {
	if (typeof props.text !== "string" || !props.text.trim()) {
		problems.push("note needs props.text");
		return props;
	}
	return { ...props, text: props.text.slice(0, 2000) };
}

export interface EntityLookup {
	/** The entity's state if it exists and the dashboard may show it. */
	get(entityId: string): { state: string; unit?: string; device_class?: string } | undefined;
}

/**
 * Check one widget from the agent and fill in defaults. Returns the widget, or a list of
 * problems written for Claude to fix (unknown entities, wrong domain, non-numeric sensors).
 */
export function normalizeWidget(input: WidgetInput, entities?: EntityLookup, taken: Set<string> = new Set()): { widget?: Widget; problems: string[] } {
	const spec = WIDGET_KINDS[input.kind];
	const problems: string[] = [];
	const ids = [...new Set((input.entities ?? []).map((e) => e.trim()).filter(Boolean))];
	if (spec.max === 0 && ids.length) problems.push(`${input.kind} widgets take no entities`);
	if (spec.max > 0 && !ids.length && !spec.optional) problems.push(`${input.kind} needs at least one entity`);
	if (ids.length > spec.max && spec.max > 0) problems.push(`${input.kind} takes at most ${spec.max} entities`);
	for (const id of ids) {
		const domain = id.split(".")[0];
		if (spec.domains.length && !spec.domains.includes(domain)) {
			problems.push(`${id}: ${input.kind} needs ${spec.domains.join("/")} entities`);
			continue;
		}
		if (!entities) continue;
		const s = entities.get(id);
		if (!s) problems.push(`${id}: unknown or not available to the dashboard (use find_entities)`);
		else if (spec.numeric && !Number.isFinite(Number(s.state)) && !NO_VALUE_STATES.has(s.state)) {
			problems.push(`${id}: state "${s.state}" is not numeric`);
		}
	}
	const given = { ...(input.props ?? {}) };
	const props = spec.props ? spec.props(given, ids, entities, problems) : given;
	if (problems.length) return { problems };
	let id = input.id?.trim() ? slug(input.id) : slug(input.title ?? `${input.kind}-${ids[0]?.split(".")[1] ?? ""}`);
	if (!input.id) {
		const base = id;
		for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
	}
	return {
		problems,
		widget: {
			id,
			kind: input.kind,
			...(input.title ? { title: input.title.slice(0, 60) } : {}),
			entities: ids,
			size: input.size ?? spec.size,
			...(input.accent ? { accent: input.accent.toLowerCase() } : {}),
			props,
		},
	};
}
