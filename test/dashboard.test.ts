import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatClient, fetchServerSentEvents } from "@tanstack/ai-client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HomeAgent } from "../src/agent/home-agent.js";
import { buildConfig } from "../src/config/load.js";
import { normalizeWidget } from "../src/dashboard/schema.js";
import { DashboardService } from "../src/dashboard/service.js";
import { DashboardStore } from "../src/dashboard/store.js";
import { HaLive } from "../src/homeassistant/live.js";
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
