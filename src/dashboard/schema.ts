import { type Static, Type } from "typebox";

/**
 * The widget catalog the agent composes dashboards from. Every kind is rendered by a WebGL
 * component in the web app (ui/src/widgets); the descriptions here are what Claude reads.
 */
export type WidgetKind = "light" | "toggle" | "scene" | "gauge" | "stat" | "chart" | "climate" | "weather" | "media" | "cover" | "entities" | "note";
export const WIDGET_SIZES = ["s", "m", "l", "xl"] as const;
export type WidgetSize = (typeof WIDGET_SIZES)[number];

interface KindSpec {
	/** Entity domains it accepts; empty = any. */
	domains: readonly string[];
	/** Maximum number of entities (0 = none). */
	max: number;
	numeric?: boolean;
	size: WidgetSize;
	about: string;
}

export const WIDGET_KINDS: Record<WidgetKind, KindSpec> = {
	light: { domains: ["light"], max: 8, size: "s", about: "Lights as glowing tiles in their real colour. Tap toggles, drag sets brightness. Several lights become a room strip." },
	toggle: { domains: ["switch", "input_boolean", "fan"], max: 8, size: "s", about: "On/off switches with a ripple." },
	scene: { domains: ["scene"], max: 8, size: "m", about: "Buttons that activate scenes." },
	gauge: { domains: ["sensor", "number", "input_number"], max: 1, numeric: true, size: "s", about: "Liquid orb filled to the value. props: min, max, label." },
	stat: { domains: ["sensor", "number", "input_number"], max: 1, numeric: true, size: "m", about: "Big holographic number with a neon sparkline. props: hours (default 24), decimals." },
	chart: { domains: ["sensor", "number", "input_number"], max: 4, numeric: true, size: "l", about: "Neon line chart of up to 4 numeric sensors. props: hours (default 24)." },
	climate: { domains: ["climate"], max: 1, size: "m", about: "Thermostat dial with heat haze; +/- changes the set point." },
	weather: { domains: ["weather"], max: 1, size: "m", about: "Live sky with temperature, humidity and wind. The whole screen already shows the weather outside (light, rain on the glass, snow, fog), so add this only when asked for weather details." },
	media: { domains: ["media_player"], max: 1, size: "m", about: "Now playing with a live waveform and transport controls." },
	cover: { domains: ["cover"], max: 4, size: "s", about: "Blinds and shutters drawn at their position; drag to move." },
	entities: { domains: [], max: 12, size: "m", about: "A compact glass list of any entities and their states." },
	note: { domains: [], max: 0, size: "m", about: "Text you write: summaries, tips, answers. props.text (markdown: # heading, **bold**, - lists), props.icon (one emoji)." },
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

export interface Widget {
	id: string;
	kind: WidgetKind;
	title?: string;
	entities: string[];
	size: WidgetSize;
	accent?: string;
	props: Record<string, unknown>;
}

export interface Dashboard {
	title: string;
	subtitle?: string;
	widgets: Widget[];
	updatedAt: number;
}

/** Each widget is a WebGL context in the browser, which keeps ~16 alive (the backdrop and orb use two). */
export const MAX_WIDGETS = 12;

export function emptyDashboard(): Dashboard {
	return { title: "", widgets: [], updatedAt: 0 };
}

/** Text for the tool descriptions: one line per widget kind. */
export function catalogText(): string {
	return (Object.entries(WIDGET_KINDS) as [WidgetKind, KindSpec][])
		.map(([kind, k]) => `- ${kind}${k.domains.length ? ` (${k.domains.join("/")}, up to ${k.max})` : ""}: ${k.about}`)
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

export interface EntityLookup {
	/** The entity's state if it exists and the dashboard may show it. */
	get(entityId: string): { state: string } | undefined;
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
	if (spec.max > 0 && !ids.length) problems.push(`${input.kind} needs at least one entity`);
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
		 else if (spec.numeric && !Number.isFinite(Number(s.state)) && !["unavailable", "unknown"].includes(s.state)) {
			problems.push(`${id}: state "${s.state}" is not numeric`);
		}
	}
	const props = { ...(input.props ?? {}) };
	if (input.kind === "note") {
		if (typeof props.text !== "string" || !props.text.trim()) problems.push("note needs props.text");
		else props.text = props.text.slice(0, 2000);
	}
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
