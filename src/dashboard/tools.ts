import { type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import type { HaLive } from "../homeassistant/live.js";
import type { LocalTool } from "../mcp/local-server.js";
import { catalogText, MAX_WIDGETS, normalizeWidget, type Widget, type WidgetInput, WidgetSchema } from "./schema.js";
import type { DashboardStore } from "./store.js";

/** MCP server name, so Claude Code sees mcp__casa_ui__show_dashboard etc. */
export const DASHBOARD_SERVER = "casa_ui";

/** Added to the system prompt when the dashboard tools are available. */
export const DASHBOARD_INSTRUCTIONS = [
	"A screen (Casa's web app) shows a live dashboard that you build with the casa_ui tools. Widgets update by themselves as the home changes, and people can tap them to control devices.",
	"- When the user asks to see, show, monitor, compare or visualize something, or a visual answer clearly helps, build or update the dashboard. Don't change it for plain commands or questions unless asked.",
	"- First call find_entities to get exact entity ids, then show_dashboard (a new dashboard) or add_widgets (add to or update the current one). Pick the widget kind that suits each entity, give widgets short titles, and use size to make the important ones stand out.",
	"- For a prediction, simulation, what-if or experiment, read the real data first (history, forecasts), work out the numbers yourself and show them in a plot widget, with one series per scenario. Say they are estimates. Don't create Home Assistant sensors or helpers for this, and don't settle for a table when a line was asked for.",
	"- When someone asks for a timer, use a timer widget: with a timer entity if find_entities finds a free one, otherwise with props.seconds. The countdown makes no sound, so say so if it matters.",
	"- Keep what you say short: the screen carries the detail (e.g. \"Here's the living room.\").",
].join("\n");

const FindSchema = Type.Object({
	query: Type.Optional(Type.String({ description: "Words to match in entity id, name or area, e.g. 'living room temperature'" })),
	domain: Type.Optional(Type.String({ description: "Only this domain, e.g. light, sensor, climate" })),
	area: Type.Optional(Type.String({ description: "Only this area (exact name)" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 40 })),
});

const ShowSchema = Type.Object({
	title: Type.String({ description: "Dashboard title, e.g. 'Living room'", maxLength: 60 }),
	subtitle: Type.Optional(Type.String({ maxLength: 120 })),
	widgets: Type.Array(WidgetSchema, { minItems: 1, maxItems: MAX_WIDGETS }),
});

const AddSchema = Type.Object({
	widgets: Type.Array(WidgetSchema, { minItems: 1, maxItems: MAX_WIDGETS }),
	before: Type.Optional(Type.String({ description: "Insert new widgets before the widget with this id (default: at the end)" })),
});

const RemoveSchema = Type.Object({
	ids: Type.Optional(Type.Array(Type.String(), { description: "Widget ids to remove" })),
	all: Type.Optional(Type.Boolean({ description: "Clear the whole dashboard" })),
});

function check<T>(schema: TSchema, args: unknown): T {
	if (Value.Check(schema, args)) return args as T;
	const first = [...Value.Errors(schema, args)].slice(0, 3);
	throw new Error(`Invalid arguments: ${first.map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ")}`);
}

function describeState(s: { entity_id: string; name: string; state: string; unit?: string; area?: string; device_class?: string }): string {
	return [s.entity_id, s.name, `${s.state}${s.unit ? ` ${s.unit}` : ""}`, s.area ? `area: ${s.area}` : "", s.device_class ? `class: ${s.device_class}` : ""]
		.filter(Boolean)
		.join(" | ");
}

function summary(widgets: Widget[]): string {
	return widgets.map((w) => `${w.id} (${w.kind}${w.entities.length ? `: ${w.entities.join(", ")}` : ""})`).join("; ");
}

/** Sending a running countdown again is how Claude edits it, so that alone doesn't start it over. */
function keepCountdown(widget: Widget, input: WidgetInput, current: readonly Widget[]): Widget {
	if (widget.kind !== "timer" || widget.entities.length || input.props?.restart === true) return widget;
	const running = current.find((w) => w.id === widget.id && w.kind === "timer" && !w.entities.length);
	if (!running || running.props.seconds !== widget.props.seconds) return widget;
	return { ...widget, props: { ...widget.props, endsAt: running.props.endsAt } };
}

/** The casa_ui tools: Claude composes the dashboard with these. */
export function dashboardTools(store: DashboardStore, live?: HaLive): LocalTool[] {
	const normalizeAll = (inputs: WidgetInput[], taken: Set<string>) => {
		const ok: Widget[] = [];
		const problems: string[] = [];
		for (const [i, input] of inputs.entries()) {
			const r = normalizeWidget(input, live?.connected ? live : undefined, taken);
			if (r.widget) {
				ok.push(keepCountdown(r.widget, input, store.value.widgets));
				taken.add(r.widget.id);
			} else problems.push(`widget ${i + 1} (${input.title ?? input.kind}): ${r.problems.join("; ")}`);
		}
		return { ok, problems };
	};
	const report = (verb: string, ok: Widget[], problems: string[]) => {
		const lines = [];
		if (ok.length) lines.push(`${verb} ${ok.length} widget${ok.length === 1 ? "" : "s"}: ${summary(ok)}. The screen shows it now.`);
		if (problems.length) lines.push(`Not shown, fix and call add_widgets:\n${problems.join("\n")}`);
		return { text: lines.join("\n"), isError: !ok.length };
	};

	return [
		{
			name: "find_entities",
			description:
				"Search Home Assistant entities to put on the dashboard. Returns lines of 'entity_id | name | state | area | class'. Call with no arguments to list areas.",
			inputSchema: FindSchema,
			run: async (args) => {
				const a = check<{ query?: string; domain?: string; area?: string; limit?: number }>(FindSchema, args);
				if (!live) return { text: "Home Assistant is not configured, so only note widgets are possible.", isError: true };
				await live.start().catch(() => {});
				if (!live.connected) return { text: `Home Assistant is not reachable right now (${live.lastError ?? "connecting"}).`, isError: true };
				if (!a.query && !a.domain && !a.area) {
					return { text: `Areas: ${live.areaNames().join(", ") || "(none)"}\nSearch with query, domain or area to list entities.` };
				}
				const found = live.search(a);
				if (!found.length) return { text: "No matching entities. Try other words, a domain, or no area." };
				return { text: found.map(describeState).join("\n") };
			},
		},
		{
			name: "show_dashboard",
			description: `Replace the dashboard on the screen with a new one. Widget kinds:\n${catalogText()}`,
			inputSchema: ShowSchema,
			run: async (args) => {
				const a = check<{ title: string; subtitle?: string; widgets: WidgetInput[] }>(ShowSchema, args);
				if (live) await live.start().catch(() => {});
				const { ok, problems } = normalizeAll(a.widgets, new Set());
				if (!ok.length) return report("Showed", ok, problems);
				store.replace(a.title, ok, a.subtitle);
				return report(`Dashboard "${a.title}" with`, ok, problems);
			},
		},
		{
			name: "add_widgets",
			description: `Add widgets to the dashboard on the screen, or update existing ones by reusing their id. Widget kinds:\n${catalogText()}`,
			inputSchema: AddSchema,
			run: async (args) => {
				const a = check<{ widgets: WidgetInput[]; before?: string }>(AddSchema, args);
				if (live) await live.start().catch(() => {});
				const { ok, problems } = normalizeAll(a.widgets, new Set(store.value.widgets.map((w) => w.id)));
				if (ok.length) store.upsert(ok, a.before);
				return report("Added or updated", ok, problems);
			},
		},
		{
			name: "remove_widgets",
			description: "Remove widgets from the dashboard by id, or clear it with all: true.",
			inputSchema: RemoveSchema,
			run: async (args) => {
				const a = check<{ ids?: string[]; all?: boolean }>(RemoveSchema, args);
				if (a.all) {
					store.clear();
					return { text: "Dashboard cleared." };
				}
				const known = new Set(store.value.widgets.map((w) => w.id));
				const ids = (a.ids ?? []).filter((id) => known.has(id));
				if (!ids.length) return { text: `No such widgets. Current ids: ${[...known].join(", ") || "(none)"}`, isError: true };
				store.remove(ids);
				return { text: `Removed ${ids.join(", ")}.` };
			},
		},
		{
			name: "get_dashboard",
			description: "The dashboard currently on the screen: title and widgets (id, kind, entities, size).",
			inputSchema: Type.Object({}),
			run: () => {
				const d = store.value;
				if (!d.widgets.length) return { text: "The dashboard is empty." };
				return {
					text: JSON.stringify({ title: d.title, subtitle: d.subtitle, widgets: d.widgets.map(({ id, kind, title, entities, size }) => ({ id, kind, title, entities, size })) }),
				};
			},
		},
	];
}
