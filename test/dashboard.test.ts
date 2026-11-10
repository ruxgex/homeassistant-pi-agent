import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatClient, fetchServerSentEvents } from "@tanstack/ai-client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeAgent } from "../src/agent/home-agent.js";
import { buildConfig } from "../src/config/load.js";
import { normalizeWidget } from "../src/dashboard/schema.js";
import { DashboardService } from "../src/dashboard/service.js";
import { DashboardStore } from "../src/dashboard/store.js";
import { dashboardTools } from "../src/dashboard/tools.js";
import { HaLive, soonestEvents } from "../src/homeassistant/live.js";
import { McpManager } from "../src/mcp/manager.js";
import { applyPatch, pointer } from "../src/util/json-patch.js";
import { setLogLevel } from "../src/util/log.js";
import type { Microphone, Speaker } from "../src/voice/audio/devices.js";
import { encodeWav } from "../src/voice/audio/wav.js";
import { VoicePipeline } from "../src/voice/pipeline.js";
import { ManualWakeWord } from "../src/voice/wakeword/types.js";
import { lastUserText } from "../src/web/agui.js";
import { WebPanel } from "../src/web/server.js";
import { HA_TOKEN, startMockHomeAssistant } from "./helpers/mock-ha.js";

setLogLevel("silent");

const FAKE_CLAUDE = new URL("./helpers/fake-claude.mjs", import.meta.url).pathname;

let ha: Awaited<ReturnType<typeof startMockHomeAssistant>>;
let dir: string;
let planFile: string;
const plan = (p: { calls?: { tool: string; args?: Record<string, unknown> }[]; reply?: string }) => writeFileSync(planFile, JSON.stringify(p));

beforeAll(async () => {
	ha = await startMockHomeAssistant();
});
afterAll(async () => {
	await ha.close();
});
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "casa-dash-"));
	planFile = join(dir, "plan.json");
	process.env.FAKE_CLAUDE_PLAN_FILE = planFile;
	ha.serviceCalls.length = 0;
	ha.states["light.kitchen"].state = "on";
	ha.states["sensor.living_temperature"].state = "21.5";
	ha.states["weather.forecast_home"].state = "rainy";
	ha.states["sun.sun"].state = "above_horizon";
});
afterEach(() => {
	delete process.env.FAKE_CLAUDE_PLAN_FILE;
	rmSync(dir, { recursive: true, force: true });
});

describe("json patch", () => {
	it("adds, replaces and removes without mutating the input", () => {
		const doc = { a: { "light.x": 1 }, list: [1, 2] };
		const next = applyPatch(doc, [
			{ op: "add", path: pointer("a", "sensor/y"), value: 2 },
			{ op: "replace", path: "/a/light.x", value: 3 },
			{ op: "remove", path: "/list/0" },
			{ op: "add", path: "/list/-", value: 9 },
		]);
		expect(next).toEqual({ a: { "light.x": 3, "sensor/y": 2 }, list: [2, 9] });
		expect(doc).toEqual({ a: { "light.x": 1 }, list: [1, 2] });
	});
});

describe("widgets", () => {
	const lookup = { get: (id: string) => ({ "sensor.t": { state: "21" }, "sensor.s": { state: "on" }, "light.a": { state: "on" } })[id] };

	it("fills in id and size and checks entities against the kind", () => {
		expect(normalizeWidget({ kind: "gauge", title: "Living temp", entities: ["sensor.t"] }, lookup).widget).toEqual({
			id: "living-temp",
			kind: "gauge",
			title: "Living temp",
			entities: ["sensor.t"],
			size: "s",
			props: {},
		});
		expect(normalizeWidget({ kind: "gauge", entities: ["light.a"] }, lookup).problems[0]).toMatch(/needs sensor/);
		expect(normalizeWidget({ kind: "stat", entities: ["sensor.s"] }, lookup).problems[0]).toMatch(/not numeric/);
		expect(normalizeWidget({ kind: "light", entities: ["light.nope"] }, lookup).problems[0]).toMatch(/unknown/);
		expect(normalizeWidget({ kind: "note", props: {} }).problems[0]).toMatch(/props.text/);
		expect(normalizeWidget({ kind: "note", title: "Hi", props: { text: "x" } }, undefined, new Set(["hi"])).widget?.id).toBe("hi-2");
	});

	it("keeps garage doors, gates and doors off the cover widget", () => {
		const covers = { get: (id: string) => ({ "cover.blind": { state: "open" }, "cover.garage": { state: "closed", device_class: "garage" } })[id] };
		expect(normalizeWidget({ kind: "cover", entities: ["cover.blind"] }, covers).problems).toEqual([]);
		expect(normalizeWidget({ kind: "cover", entities: ["cover.blind", "cover.garage"] }, covers).problems[0]).toMatch(/cover.garage: garage doors/);
		expect(normalizeWidget({ kind: "entities", entities: ["cover.garage"] }, covers).problems).toEqual([]);
	});

	it("stores, updates in place, removes and persists", async () => {
		const file = join(dir, "dash.json");
		const store = new DashboardStore(file);
		const w = (id: string, title = id) => ({ id, kind: "note" as const, title, entities: [], size: "m" as const, props: { text: "x" } });
		store.replace("Home", [w("a"), w("b")]);
		store.upsert([w("b", "B2"), w("c")], "b");
		expect(store.value.widgets.map((x) => `${x.id}:${x.title}`)).toEqual(["a:a", "c:c", "b:B2"]);
		store.remove(["a"]);
		store.resize("b", "xl");
		store.move("b", 0);
		store.saveNow();
		expect(new DashboardStore(file).value.widgets.map((x) => `${x.id}:${x.size}`)).toEqual(["b:xl", "c:m"]);
	});
});

describe("plot widget", () => {
	const line = (over: Record<string, unknown> = {}) => ({ label: "Charge now", points: [{ x: "2026-11-06T12:00:00+01:00", y: 40 }, { x: "2026-11-06T13:00:00+01:00", y: 50 }], ...over });
	const plot = (props: Record<string, unknown>) => normalizeWidget({ kind: "plot", title: "Car", props });

	it("stores times as numbers, sorts points and treats unlabelled data as a simulation", () => {
		const { widget, problems } = plot({
			unit: "%",
			assumptions: "7 kW charger",
			series: [line({ points: [{ x: "2026-11-06T13:00:00+01:00", y: 50 }, { x: "2026-11-06T12:00:00+01:00", y: 40 }] })],
		});
		expect(problems).toEqual([]);
		expect(widget).toMatchObject({ kind: "plot", size: "l", entities: [], props: { xType: "time", unit: "%", assumptions: "7 kW charger" } });
		expect(widget?.props.series).toEqual([
			{ label: "Charge now", kind: "simulated", points: [[Date.parse("2026-11-06T12:00:00+01:00"), 40], [Date.parse("2026-11-06T13:00:00+01:00"), 50]] },
		]);
		expect(widget?.props.computedAt).toEqual(expect.any(Number));
	});

	it("takes a number axis, and real data needs no assumptions", () => {
		const { widget } = plot({ xLabel: "Battery kWh", series: [{ label: "Saving", kind: "actual", points: [{ x: 5, y: 1 }, { x: 10, y: 2 }] }] });
		expect(widget?.props).toMatchObject({ xType: "number", xLabel: "Battery kWh" });
	});

	it("explains what to fix", () => {
		const assumptions = "x";
		expect(plot({}).problems[0]).toMatch(/props.series/);
		expect(plot({ series: [line()] }).problems[0]).toMatch(/assumptions/);
		expect(plot({ assumptions, series: [line({ label: "" })] }).problems[0]).toMatch(/label/);
		expect(plot({ assumptions, series: [line({ kind: "guess" })] }).problems[0]).toMatch(/kind must be/);
		expect(plot({ assumptions, series: [line({ points: [{ x: 1, y: 2 }] })] }).problems[0]).toMatch(/2 to 200 points/);
		expect(plot({ assumptions, series: [line({ points: [{ x: "soon", y: 2 }, { x: 2, y: 3 }] })] }).problems[0]).toMatch(/every point/);
		expect(plot({ assumptions, series: [line(), line({ label: "B", points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] })] }).problems[0]).toMatch(/time on every series or a number/);
		expect(plot({ assumptions, series: [line(), line(), line(), line(), line()] }).problems[0]).toMatch(/at most 4/);
		expect(normalizeWidget({ kind: "plot", entities: ["sensor.t"], props: { assumptions, series: [line()] } }).problems[0]).toMatch(/no entities/);
	});
});

describe("bar widget", () => {
	const bars = (props: Record<string, unknown>, entities?: string[]) => normalizeWidget({ kind: "bar", title: "Energy", entities, props });
	const two = [
		{ label: "Mon", value: 12 },
		{ label: "Tue", value: 9.5 },
	];

	it("keeps amounts Claude supplies, marked simulated unless said otherwise", () => {
		const { widget, problems } = bars({ bars: two, unit: "kWh", assumptions: "Same weather as last week" });
		expect(problems).toEqual([]);
		expect(widget).toMatchObject({ size: "m", entities: [], props: { bars: two, unit: "kWh", source: "simulated", assumptions: "Same weather as last week" } });
		expect(bars({ bars: two, source: "actual" }).problems).toEqual([]);
	});

	it("explains what is wrong", () => {
		expect(bars({}).problems[0]).toMatch(/2 to 8 entities or props.bars/);
		expect(bars({ bars: two.slice(0, 1), source: "actual" }).problems[0]).toMatch(/2 to 24 bars/);
		expect(bars({ bars: two }).problems[0]).toMatch(/assumptions/);
		expect(bars({ bars: two, source: "guess", assumptions: "x" }).problems[0]).toMatch(/source must be/);
		expect(bars({ bars: [two[0], two[0]], source: "actual" }).problems[0]).toMatch(/must be different/);
		expect(bars({ bars: [two[0], { label: "Tue", value: "lots" }], source: "actual" }).problems[0]).toMatch(/bar 2 needs/);
		expect(bars({}, ["sensor.a"]).problems[0]).toMatch(/at least 2 entities/);
		expect(bars({ bars: two }, ["sensor.a", "sensor.b"]).problems[0]).toMatch(/not both/);
	});

	it("takes live entities only when they share a unit", () => {
		const lookup = (units: Record<string, string>) => ({ get: (id: string) => ({ state: "1", unit: units[id] }) });
		const ids = ["sensor.a", "sensor.b"];
		expect(normalizeWidget({ kind: "bar", entities: ids }, lookup({ "sensor.a": "kWh", "sensor.b": "kWh" })).problems).toEqual([]);
		expect(normalizeWidget({ kind: "bar", entities: ids }, lookup({ "sensor.a": "kWh", "sensor.b": "W" })).problems[0]).toMatch(/share one unit, got kWh, W/);
	});
});

describe("timer widget", () => {
	it("fixes the end of a one-off countdown, so every screen agrees", () => {
		const before = Date.now();
		const { widget } = normalizeWidget({ kind: "timer", title: "Pasta", props: { seconds: 600 } });
		expect(widget).toMatchObject({ size: "s", entities: [], props: { seconds: 600 } });
		expect(widget!.props.endsAt).toBeGreaterThanOrEqual(before + 600_000);
	});

	it("takes an entity or seconds", () => {
		expect(normalizeWidget({ kind: "timer", entities: ["timer.pasta"] }).problems).toEqual([]);
		expect(normalizeWidget({ kind: "timer" }).problems[0]).toMatch(/props.seconds from 1/);
		expect(normalizeWidget({ kind: "timer", props: { seconds: 0 } }).problems[0]).toMatch(/props.seconds from 1/);
		expect(normalizeWidget({ kind: "timer", entities: ["timer.pasta"], props: { seconds: 60 } }).problems[0]).toMatch(/not both/);
		expect(normalizeWidget({ kind: "timer", entities: ["sensor.a"] }).problems[0]).toMatch(/needs timer entities/);
	});
});

describe("editing a countdown", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "casa-countdown-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const pasta = (props: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ widgets: [{ kind: "timer", id: "pasta", title: "Pasta", props, ...extra }] });

	it("keeps it running unless told to start over", async () => {
		const store = new DashboardStore(join(dir, "d.json"));
		const tools = dashboardTools(store);
		const tool = (name: string) => tools.find((t) => t.name === name)!;
		const endsAt = () => store.value.widgets.find((w) => w.id === "pasta")!.props.endsAt as number;
		let now = 1_000_000;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			await tool("add_widgets").run(pasta({ seconds: 600 }));
			const end = endsAt();
			expect(end).toBe(1_000_000 + 600_000);

			now += 420_000;
			await tool("add_widgets").run(pasta({ seconds: 600 }, { title: "Spaghetti", size: "m" }));
			expect(endsAt()).toBe(end);
			expect(store.value.widgets[0].title).toBe("Spaghetti");
			await tool("show_dashboard").run({ title: "Dinner", ...pasta({ seconds: 600 }) });
			expect(endsAt()).toBe(end);

			await tool("add_widgets").run(pasta({ seconds: 600, restart: true }));
			expect(endsAt()).toBe(now + 600_000);
			expect(store.value.widgets[0].props.restart).toBeUndefined();

			const restarted = endsAt();
			now += 1000;
			await tool("add_widgets").run(pasta({ seconds: 300 }));
			expect(endsAt()).toBe(now + 300_000);
			expect(endsAt()).not.toBe(restarted);
		} finally {
			clock.mockRestore();
		}
	});
});

describe("plot series", () => {
	it("need labels of their own", () => {
		const points = [
			{ x: 1, y: 1 },
			{ x: 2, y: 2 },
		];
		const long = "x".repeat(50);
		const plot = (a: string, b: string) => normalizeWidget({ kind: "plot", props: { assumptions: "a guess", series: [{ label: a, points }, { label: b, points }] } }).problems;
		expect(plot("Car", "Car")[0]).toMatch(/already used/);
		expect(plot(long, `${long}y`)[0]).toMatch(/already used/);
		expect(plot("Now", "Tonight")).toEqual([]);
	});
});

describe("calendar order", () => {
	it("puts an all-day event at the start of its own day, here", () => {
		const local = (...args: [number, number, number, number, number]) => new Date(...args).toISOString();
		const events = [
			{ start: local(2030, 0, 2, 0, 30), summary: "just after midnight" },
			{ start: "2030-01-02", summary: "all day" },
			{ start: local(2030, 0, 1, 23, 30), summary: "the night before" },
		];
		expect(soonestEvents(events).events.map((e) => e.summary)).toEqual(["the night before", "all day", "just after midnight"]);
	});

	it("says when later events were left out", () => {
		const events = [{ start: "2030-01-03" }, { start: "2030-01-01" }, { start: "2030-01-02" }];
		expect(soonestEvents(events, 2)).toEqual({ events: [{ start: "2030-01-01" }, { start: "2030-01-02" }], truncated: true });
		expect(soonestEvents(events, 3).truncated).toBe(false);
	});
});

describe("calendar and tasks widgets", () => {
	it("need the right entities", () => {
		expect(normalizeWidget({ kind: "calendar", entities: ["calendar.family"], props: { days: 14 } }).problems).toEqual([]);
		expect(normalizeWidget({ kind: "calendar" }).problems[0]).toMatch(/at least one entity/);
		expect(normalizeWidget({ kind: "calendar", entities: ["calendar.family"], props: { days: 90 } }).problems[0]).toMatch(/days must be/);
		expect(normalizeWidget({ kind: "tasks", entities: ["todo.shopping"] }).problems).toEqual([]);
		expect(normalizeWidget({ kind: "tasks", entities: ["todo.a", "todo.b"] }).problems[0]).toMatch(/at most 1/);
	});
});

describe("Home Assistant live", () => {
	it("loads states and areas, keeps only entities exposed to Assist, and follows changes", async () => {
		const live = new HaLive(ha.url, HA_TOKEN);
		try {
			await live.start();
			expect(live.get("sensor.living_temperature")).toMatchObject({ state: "21.5", unit: "°C", area: "Living room" });
			expect(live.get("sensor.secret")).toBeUndefined();
			expect(live.search({ query: "living" }).map((s) => s.entity_id)).toEqual(["light.living_room_lamp", "sensor.living_temperature"]);
			expect(live.areaNames()).toEqual(["Kitchen", "Living room"]);
			const changed = new Promise((r) => live.once("state", (id, s) => r([id, s?.state])));
			ha.setState("light.living_room_lamp", "on");
			expect(await changed).toEqual(["light.living_room_lamp", "on"]);
			ha.setState("light.living_room_lamp", "off");
			expect((await live.history(["sensor.living_temperature", "sensor.secret"], 4))["sensor.living_temperature"].map((p) => p.v)).toEqual([20, 20.5, 21, 21.5]);
		} finally {
			live.close();
		}
	});

	it("reads calendars and to-do lists in scope, without their private details", async () => {
		const live = new HaLive(ha.url, HA_TOKEN);
		try {
			await live.start();
			expect(await live.calendarEvents(["calendar.family", "sensor.secret", "todo.shopping"], 7)).toEqual({
				events: [
					{ calendar: "calendar.family", summary: "Holiday", start: "2030-01-01", end: "2030-01-02" },
					{ calendar: "calendar.family", summary: "Dentist", start: "2030-01-02T09:00:00+00:00", end: "2030-01-02T09:30:00+00:00", location: "Main St" },
				],
				truncated: false,
			});
			expect(ha.serviceCalls.at(-1)).toMatchObject({ domain: "calendar", service: "get_events", target: { entity_id: ["calendar.family"] } });
			expect(await live.todoItems("todo.shopping")).toEqual([
				{ uid: "1", summary: "Milk", status: "needs_action", due: "2030-01-02" },
				{ uid: "2", summary: "Eggs", status: "completed" },
			]);
			expect(await live.todoItems("sensor.secret")).toEqual([]);
			// The widget counts down from these.
			expect(live.get("timer.pasta")?.attributes).toMatchObject({ duration: "0:10:00", remaining: "0:10:00", finishes_at: "2030-01-01T10:10:00+00:00" });
		} finally {
			live.close();
		}
	});

	it("lets the dashboard run timers and tick off tasks, but nothing else on them", async () => {
		const live = new HaLive(ha.url, HA_TOKEN);
		try {
			await live.start();
			await live.callService("timer.pasta", "pause");
			expect(ha.serviceCalls.at(-1)).toMatchObject({ domain: "timer", service: "pause" });
			await live.callService("todo.shopping", "update_item", { item: "1", status: "completed", rename: "x" });
			expect(ha.serviceCalls.at(-1)).toMatchObject({ domain: "todo", service: "update_item", data: { item: "1", status: "completed" } });
			await expect(live.callService("todo.shopping", "remove_item", { item: "1" })).rejects.toThrow(/can't be used from the dashboard/);
			await expect(live.callService("timer.pasta", "change", { duration: "1:00:00" })).rejects.toThrow(/can't be used from the dashboard/);
		} finally {
			live.close();
		}
	});

	it("only calls allow-listed services, and never opens garage doors or locks", async () => {
		const live = new HaLive(ha.url, HA_TOKEN, "all");
		try {
			await live.start();
			await live.callService("light.kitchen", "turn_on", { brightness_pct: 40, entity_id: "light.other" });
			expect(ha.serviceCalls.at(-1)).toEqual({ domain: "light", service: "turn_on", data: { brightness_pct: 40 }, target: { entity_id: "light.kitchen" } });
			await expect(live.callService("lock.front_door", "unlock")).rejects.toThrow(/can't be used from the dashboard/);
			await expect(live.callService("cover.garage", "open_cover")).rejects.toThrow(/only be operated by asking/);
			await expect(live.callService("light.kitchen", "turn_on_everything")).rejects.toThrow();
		} finally {
			live.close();
		}
	});
});

describe("generative dashboard over AG-UI", () => {
	async function start() {
		const config = buildConfig({
			homeassistant: { url: ha.url, token: HA_TOKEN },
			agent: { command: [process.execPath, FAKE_CLAUDE], workDir: join(dir, "work"), liveContext: false },
			voice: { stt: { provider: "wyoming" }, tts: { provider: "wyoming" }, audio: { chime: false } },
			web: { host: "127.0.0.1", port: 0 },
		});
		const mcp = new McpManager(config.mcpServers);
		await mcp.connectAll();
		const agent = new HomeAgent({ config, mcp, mode: "voice" });
		const dashboard = new DashboardService(config, { file: join(dir, "dashboard.json") });
		dashboard.attach(agent);
		dashboard.start();
		const pipeline = new VoicePipeline({
			config,
			agent,
			wake: new ManualWakeWord(),
			stt: { transcribe: async () => "" },
			tts: { speak: async (_t, speaker) => speaker.play(encodeWav(new Int16Array(160))) },
			microphone: {} as Microphone,
			speaker: { play: async () => {} } as unknown as Speaker,
		});
		const panel = new WebPanel({ config, agent, mcp, pipeline, dashboard });
		const base = `http://127.0.0.1:${await panel.listen(0, "127.0.0.1")}`;
		const ctrl = new AbortController();
		const live: any[] = [];
		void (async () => {
			const res = await fetch(`${base}/api/live`, { signal: ctrl.signal });
			let buf = "";
			try {
				for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
					buf += Buffer.from(chunk).toString("utf8");
					let i: number;
					while ((i = buf.indexOf("\n\n")) >= 0) {
						const frame = buf.slice(0, i);
						buf = buf.slice(i + 2);
						if (frame.startsWith("data: ")) live.push(JSON.parse(frame.slice(6)));
					}
				}
			} catch {
				// aborted
			}
		})();
		const waitFor = async (pred: () => boolean, ms = 5000) => {
			const end = Date.now() + ms;
			while (!pred()) {
				if (Date.now() > end) throw new Error("timed out");
				await new Promise((r) => setTimeout(r, 20));
			}
		};
		const post = (path: string, body: unknown) =>
			fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Casa": "1" }, body: JSON.stringify(body) });
		return {
			base,
			live,
			waitFor,
			post,
			dashboard,
			close: async () => {
				ctrl.abort();
				await panel.close();
				await dashboard.close();
				await agent.close();
				await mcp.closeAll();
			},
		};
	}

	const showDashboard = {
		tool: "mcp__casa_ui__show_dashboard",
		args: {
			title: "Living room",
			widgets: [
				{ kind: "light", entities: ["light.kitchen"], title: "Kitchen" },
				{ kind: "gauge", entities: ["sensor.living_temperature"] },
				{ kind: "gauge", entities: ["sensor.secret"] },
			],
		},
	};

	it("streams a run as AG-UI events that TanStack AI's ChatClient understands, and syncs the dashboard to every screen", async () => {
		const h = await start();
		try {
			await h.waitFor(() => h.live.length > 0);
			expect(h.live[0]).toMatchObject({ type: "STATE_SNAPSHOT", snapshot: { dashboard: { widgets: [] }, voice: { state: "idle" } } });

			plan({ calls: [showDashboard], reply: "Here's the living room." });
			const chunks: { type: string }[] = [];
			const client = new ChatClient({
				threadId: "thread-1",
				connection: fetchServerSentEvents(`${h.base}/api/agui`, { headers: { "X-Casa": "1" } }),
				onChunk: (c) => chunks.push(c),
			});
			await client.sendMessage("show me the living room");

			expect(chunks.map((c) => c.type)).toEqual([
				"RUN_STARTED",
				"TOOL_CALL_START",
				"TOOL_CALL_ARGS",
				"TOOL_CALL_END",
				"TOOL_CALL_RESULT",
				"TEXT_MESSAGE_START",
				...chunks.filter((c) => c.type === "TEXT_MESSAGE_CONTENT").map(() => "TEXT_MESSAGE_CONTENT"),
				"TEXT_MESSAGE_END",
				"RUN_FINISHED",
			]);
			const messages = client.getMessages();
			const assistant = messages.filter((m) => m.role === "assistant");
			const parts = assistant.flatMap((m) => m.parts);
			expect(parts.find((p) => p.type === "tool-call")).toMatchObject({ name: "mcp__casa_ui__show_dashboard" });
			expect(parts.filter((p) => p.type === "text").map((p) => (p as { content: string }).content).join("")).toBe("Here's the living room.");
			const result = parts.find((p) => p.type === "tool-result") as { content: string } | undefined;
			expect(result?.content).toMatch(/Dashboard "Living room" with 2 widgets/);
			expect(result?.content).toMatch(/sensor.secret: unknown or not available/);

			// Every screen gets the new dashboard and the states of what it shows.
			await h.waitFor(() => h.live.some((e) => e.type === "STATE_DELTA" && e.delta.some((op: any) => op.path === "/dashboard")));
			let state = h.live[0].snapshot;
			for (const e of h.live.slice(1)) if (e.type === "STATE_DELTA") state = applyPatch(state, e.delta);
			expect(state.dashboard.title).toBe("Living room");
			expect(state.dashboard.widgets.map((w: any) => w.kind)).toEqual(["light", "gauge"]);
			expect(Object.keys(state.entities).sort()).toEqual(["light.kitchen", "sensor.living_temperature"]);

			// Live state follows Home Assistant.
			ha.setState("sensor.living_temperature", "22.5");
			await h.waitFor(() => h.live.some((e) => e.type === "STATE_DELTA" && e.delta.some((op: any) => op.path === "/entities/sensor.living_temperature" && op.value?.state === "22.5")));

			// Taps act on shown entities only.
			expect((await h.post("/api/ha/service", { entity_id: "light.kitchen", service: "toggle" })).status).toBe(200);
			expect(ha.serviceCalls.at(-1)).toMatchObject({ domain: "light", service: "toggle" });
			expect((await h.post("/api/ha/service", { entity_id: "lock.front_door", service: "unlock" })).status).toBe(403);
			expect((await h.post("/api/ha/service", { entity_id: "light.kitchen", service: "delete" })).status).toBe(400);
			const hist = await (await fetch(`${h.base}/api/ha/history?entities=sensor.living_temperature&hours=4`)).json();
			expect(hist.series["sensor.living_temperature"]).toHaveLength(4);
			expect((await fetch(`${h.base}/api/ha/history?entities=sensor.secret`)).status).toBe(403);

			// Calendars and to-do lists are readable only once they are on the dashboard.
			expect((await fetch(`${h.base}/api/ha/calendar?entities=calendar.family`)).status).toBe(403);
			expect((await fetch(`${h.base}/api/ha/todo?entity=todo.shopping`)).status).toBe(403);
			expect((await fetch(`${h.base}/api/ha/todo`)).status).toBe(403);
			h.dashboard.store.upsert([
				normalizeWidget({ kind: "calendar", id: "cal", entities: ["calendar.family"] }).widget!,
				normalizeWidget({ kind: "tasks", id: "shop", entities: ["todo.shopping"] }).widget!,
			]);
			const cal = await (await fetch(`${h.base}/api/ha/calendar?entities=calendar.family&days=999`)).json();
			expect(cal.days).toBe(31);
			expect(cal.events.map((e: { summary: string }) => e.summary)).toEqual(["Holiday", "Dentist"]);
			expect(cal.truncated).toBe(false);
			const todo = await (await fetch(`${h.base}/api/ha/todo?entity=todo.shopping`)).json();
			expect(todo.items.map((i: { summary: string }) => i.summary)).toEqual(["Milk", "Eggs"]);
			h.dashboard.store.remove(["cal", "shop"]);

			// Rearranging it by hand: moving and resizing widgets.
			expect((await h.post("/api/dashboard/layout", { id: "kitchen", index: 1 })).status).toBe(200);
			expect(h.dashboard.store.value.widgets.map((w) => w.kind)).toEqual(["gauge", "light"]);
			expect((await h.post("/api/dashboard/layout", { id: "kitchen", size: "l", index: 0 })).status).toBe(200);
			expect(h.dashboard.store.value.widgets.map((w) => `${w.kind}:${w.size}`)).toEqual(["light:l", "gauge:s"]);
			expect((await h.post("/api/dashboard/layout", { id: "kitchen", size: "huge" })).status).toBe(400);
			expect((await h.post("/api/dashboard/layout", { id: "kitchen", index: 0.5 })).status).toBe(400);
			expect((await h.post("/api/dashboard/layout", { id: "nope", index: 0 })).status).toBe(404);

			// Dismissing a widget from the screen.
			await h.post("/api/dashboard/remove", { id: "kitchen" });
			expect(h.dashboard.store.value.widgets.map((w) => w.kind)).toEqual(["gauge"]);
			h.dashboard.store.saveNow();
			expect(JSON.parse(readFileSync(join(dir, "dashboard.json"), "utf8"))).toMatchObject({ title: "Living room", widgets: [{ kind: "gauge" }] });
		} finally {
			await h.close();
		}
	});

	it("shares the weather outside as the whole app's atmosphere, without exposing the entities", async () => {
		const h = await start();
		try {
			const ambient = () => {
				let state = h.live[0].snapshot;
				for (const e of h.live.slice(1)) if (e.type === "STATE_DELTA") state = applyPatch(state, e.delta);
				return state.ambient;
			};
			await h.waitFor(() => h.live.length > 0 && ambient()?.condition === "rainy");
			// The location (Home Assistant's config, to 0.1°) lets the browser place the sun and moon itself.
			expect(ambient()).toEqual({
				condition: "rainy",
				day: true,
				temperature: 11.4,
				temperatureUnit: "°C",
				humidity: 82,
				windSpeed: 14,
				windSpeedUnit: "km/h",
				windBearing: 250,
				cloudCoverage: 75,
				latitude: 52.4,
				longitude: 4.9,
			});

			ha.setState("weather.forecast_home", "snowy", { temperature: -1, temperature_unit: "°C" });
			ha.setState("sun.sun", "below_horizon");
			await h.waitFor(() => ambient()?.condition === "snowy" && ambient()?.day === false);
			expect(ambient()).toEqual({ condition: "snowy", day: false, temperature: -1, temperatureUnit: "°C", latitude: 52.4, longitude: 4.9 });

			// The weather and the sun aren't exposed to Assist: neither the agent nor the screen's taps reach them.
			plan({ calls: [{ tool: "mcp__casa_ui__find_entities", args: { query: "forecast" } }], reply: "Nothing." });
			const body = await (await h.post("/api/agui", { threadId: "t", messages: [{ id: "1", role: "user", content: "weather?" }] })).text();
			expect(body).not.toContain("weather.forecast_home");
			expect((await h.post("/api/ha/service", { entity_id: "weather.forecast_home", service: "reload" })).status).toBe(403);
		} finally {
			await h.close();
		}
	});

	it("gives the agent find_entities, and reports a busy assistant as RUN_ERROR", async () => {
		const h = await start();
		try {
			plan({ calls: [{ tool: "mcp__casa_ui__find_entities", args: { query: "living" } }], reply: "Found them." });
			const res = await h.post("/api/agui", { threadId: "t", runId: "r1", messages: [{ id: "1", role: "user", content: "what is in the living room" }] });
			const body = await res.text();
			expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
			const events = body
				.split("\n\n")
				.filter((f) => f.startsWith("data: "))
				.map((f) => JSON.parse(f.slice(6)));
			const result = events.find((e) => e.type === "TOOL_CALL_RESULT");
			expect(result.content).toContain("sensor.living_temperature | Living room temperature | 21.5 °C | area: Living room | class: temperature");
			expect(result.content).not.toContain("sensor.secret");
			expect(events.at(-1)).toMatchObject({ type: "RUN_FINISHED", threadId: "t", runId: "r1" });

			const empty = await (await h.post("/api/agui", { threadId: "t", messages: [] })).text();
			expect(empty).toContain('"type":"RUN_ERROR"');
		} finally {
			await h.close();
		}
	});
});

describe("lastUserText", () => {
	it("reads string and multi-part content", () => {
		expect(lastUserText({ messages: [{ id: "1", role: "user", content: "a" }, { id: "2", role: "assistant", content: "b" }] as never })).toBe("a");
		expect(lastUserText({ messages: [{ id: "1", role: "user", content: [{ type: "text", text: "hi there" }] }] as never })).toBe("hi there");
	});
});
