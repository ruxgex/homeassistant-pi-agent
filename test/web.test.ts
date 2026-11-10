import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HomeAgent } from "../src/agent/home-agent.js";
import { buildConfig } from "../src/config/load.js";
import type { Config } from "../src/config/schema.js";
import { McpManager } from "../src/mcp/manager.js";
import { setLogLevel } from "../src/util/log.js";
import type { Microphone, Speaker } from "../src/voice/audio/devices.js";
import { encodeWav } from "../src/voice/audio/wav.js";
import { VoicePipeline } from "../src/voice/pipeline.js";
import type { TextToSpeech } from "../src/voice/tts.js";
import { ManualWakeWord } from "../src/voice/wakeword/types.js";
import type { PanelEvent } from "../src/web/events.js";
import { redactConfig, WebPanel } from "../src/web/server.js";
import { HA_TOKEN, startMockHomeAssistant } from "./helpers/mock-ha.js";

setLogLevel("silent");

const FAKE_CLAUDE = new URL("./helpers/fake-claude.mjs", import.meta.url).pathname;

let ha: Awaited<ReturnType<typeof startMockHomeAssistant>>;
let dir: string;
let planFile: string;

/** Script the fake `claude` (see test/helpers/fake-claude.mjs); re-read on every turn. */
const plan = (p: { calls?: { tool: string; args?: Record<string, unknown> }[]; reply?: string; sleepMs?: number }) =>
	writeFileSync(planFile, JSON.stringify(p));

beforeAll(async () => {
	ha = await startMockHomeAssistant();
});
afterAll(async () => {
	await ha.close();
});
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "casa-web-"));
	planFile = join(dir, "plan.json");
	process.env.FAKE_CLAUDE_PLAN_FILE = planFile;
	ha.calls.length = 0;
	Object.assign(ha.devices, { "kitchen lights": "on", "living room lamp": "off", "front door": "off" });
});
afterEach(() => {
	delete process.env.FAKE_CLAUDE_PLAN_FILE;
	rmSync(dir, { recursive: true, force: true });
});

const tone = (seconds: number) => Int16Array.from({ length: Math.round(16000 * seconds) }, (_, i) => Math.round(Math.sin(i * 0.2) * 3000));

interface Harness {
	base: string;
	config: Config;
	panel: WebPanel;
	pipeline: VoicePipeline;
	spoken: string[];
	transcribed: number[];
	post(path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
	events(): { list: PanelEvent[]; waitFor(pred: (e: PanelEvent) => boolean): Promise<PanelEvent>; close(): void };
	close(): Promise<void>;
}

async function start(opts: { web?: Record<string, unknown>; confirm?: string[] } = {}): Promise<Harness> {
	const config = buildConfig({
		homeassistant: { url: ha.url, token: HA_TOKEN, confirm: opts.confirm ?? [] },
		agent: { command: [process.execPath, FAKE_CLAUDE], workDir: join(dir, "work"), liveContext: false },
		voice: { stt: { provider: "wyoming" }, tts: { provider: "wyoming" }, audio: { chime: false } },
		web: { host: "127.0.0.1", port: 0, ...opts.web },
	});
	const mcp = new McpManager(config.mcpServers);
	await mcp.connectAll();
	const agent = new HomeAgent({ config, mcp, mode: "voice" });
	const spoken: string[] = [];
	const transcribed: number[] = [];
	const tts: TextToSpeech = {
		speak: async (text, speaker) => {
			spoken.push(text);
			await speaker.play(encodeWav(new Int16Array(160)));
		},
	};
	const pipeline = new VoicePipeline({
		config,
		agent,
		wake: new ManualWakeWord(),
		stt: {
			transcribe: async (audio) => {
				transcribed.push(audio.length);
				return "turn off the kitchen lights";
			},
		},
		tts,
		microphone: {} as Microphone,
		speaker: { play: async () => {} } as unknown as Speaker,
	});
	const panel = new WebPanel({ config, agent, mcp, pipeline });
	const port = await panel.listen(0, "127.0.0.1");
	const base = `http://127.0.0.1:${port}`;
	const streams: AbortController[] = [];

	return {
		base,
		config,
		panel,
		pipeline,
		spoken,
		transcribed,
		post: (path, body, headers = {}) =>
			fetch(`${base}${path}`, {
				method: "POST",
				headers: { "X-Casa": "1", ...(body instanceof Uint8Array ? { "Content-Type": "audio/wav" } : { "Content-Type": "application/json" }), ...headers },
				body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
			}),
		events() {
			const ctrl = new AbortController();
			streams.push(ctrl);
			const list: PanelEvent[] = [];
			const waiters: { pred: (e: PanelEvent) => boolean; resolve: (e: PanelEvent) => void }[] = [];
			void (async () => {
				const res = await fetch(`${base}/api/events`, { signal: ctrl.signal });
				const decoder = new TextDecoder();
				let buf = "";
				try {
					for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
						buf += decoder.decode(chunk, { stream: true });
						let idx: number;
						while ((idx = buf.indexOf("\n\n")) >= 0) {
							const frame = buf.slice(0, idx);
							buf = buf.slice(idx + 2);
							if (!frame.startsWith("data: ")) continue;
							const event = JSON.parse(frame.slice(6)) as PanelEvent;
							list.push(event);
							for (const w of waiters.splice(0)) (w.pred(event) ? w.resolve(event) : waiters.push(w));
						}
					}
				} catch {
					// aborted
				}
			})();
			return {
				list,
				waitFor: (pred) => {
					const hit = list.find(pred);
					if (hit) return Promise.resolve(hit);
					return new Promise((resolve) => waiters.push({ pred, resolve }));
				},
				close: () => ctrl.abort(),
			};
		},
		close: async () => {
			for (const s of streams) s.abort();
			await panel.close();
			await agent.close();
			await mcp.closeAll();
		},
	};
}

describe("web panel", () => {
	it("serves the UI and reports status", async () => {
		const h = await start();
		try {
			const panel = await fetch(`${h.base}/panel`);
			expect(panel.status).toBe(200);
			expect(await panel.text()).toContain("<title>Casa control panel</title>");
			// The web app when it is built (npm run build:ui), the classic panel otherwise.
			const page = await (await fetch(`${h.base}/`)).text();
			expect(page).toMatch(/<title>(Casa|Casa control panel)<\/title>/);
			const asset = /src="(\/assets\/[^"]+\.js)"/.exec(page)?.[1];
			if (asset) expect((await fetch(`${h.base}${asset}`)).headers.get("content-type")).toMatch(/javascript/);
			expect((await fetch(`${h.base}/assets/..%2F..%2Fpackage.json`)).status).toBe(404);
			const status = await (await fetch(`${h.base}/api/status`)).json();
			expect(status).toMatchObject({ name: "Casa", state: "idle", model: "haiku", stt: "wyoming", tts: "wyoming", micActive: false });
			expect(status.mcp).toEqual([{ name: "homeassistant", connected: true, tools: 4 }]);
		} finally {
			await h.close();
		}
	});

	it("rejects POSTs without the X-Casa header (cross-site requests)", async () => {
		const h = await start();
		try {
			const res = await fetch(`${h.base}/api/agent/reset`, { method: "POST" });
			expect(res.status).toBe(403);
		} finally {
			await h.close();
		}
	});

	it("runs a typed request and streams the conversation as events", async () => {
		const h = await start();
		const events = h.events();
		try {
			await events.waitFor((e) => e.type === "hello");
			plan({ calls: [{ tool: "mcp__homeassistant__HassTurnOff", args: { name: "kitchen lights" } }], reply: "The kitchen lights are off." });
			const res = await h.post("/api/chat", { text: "turn off the kitchen lights", speak: true });
			expect(res.status).toBe(200);
			expect((await res.json()).text).toBe("The kitchen lights are off.");
			expect(ha.devices["kitchen lights"]).toBe("off");
			expect(h.spoken).toEqual(["The kitchen lights are off."]);
			await events.waitFor((e) => e.type === "reply");
			const types = events.list.map((e) => e.type).filter((t) => ["request", "tool", "reply"].includes(t));
			expect(types).toEqual(["request", "tool", "tool", "reply"]);
			expect(events.list.find((e) => e.type === "request")).toMatchObject({ text: "turn off the kitchen lights", source: "text" });
			expect(events.list.find((e) => e.type === "tool" && e.phase === "end")).toMatchObject({ toolName: "mcp__homeassistant__HassTurnOff", label: "HassTurnOff", isError: false });

			// A client connecting later gets the conversation as history.
			const late = h.events();
			const hello = await late.waitFor((e) => e.type === "hello");
			expect((hello.history as PanelEvent[]).some((e) => e.type === "reply" && e.text === "The kitchen lights are off.")).toBe(true);
		} finally {
			await h.close();
		}
	});

	it("starts a new conversation in one request", async () => {
		const h = await start();
		const events = h.events();
		try {
			await events.waitFor((e) => e.type === "hello");
			plan({ reply: "Hello." });
			await h.post("/api/chat", { text: "hi" });
			const res = await h.post("/api/conversation/new");
			expect(res.status).toBe(200);
			await events.waitFor((e) => e.type === "reset");
			const types = events.list.map((e) => e.type).filter((t) => t === "reply" || t === "reset");
			expect(types).toEqual(["reply", "reset"]);
		} finally {
			await h.close();
		}
	});

	it("lets the panel approve a tool that needs confirmation", async () => {
		const h = await start({ confirm: ["HassTurnOff"] });
		const events = h.events();
		try {
			await events.waitFor((e) => e.type === "hello");
			plan({ calls: [{ tool: "mcp__homeassistant__HassTurnOff", args: { name: "kitchen lights" } }], reply: "Done." });
			const chat = h.post("/api/chat", { text: "lights off", speak: false });
			const ask = await events.waitFor((e) => e.type === "confirm");
			const id = (ask.confirmation as { id: string }).id;
			expect((await (await fetch(`${h.base}/api/status`)).json()).confirmations).toHaveLength(1);
			expect((await h.post(`/api/confirm/${id}`, { approve: true })).status).toBe(200);
			expect((await (await chat).json()).text).toBe("Done.");
			expect(ha.calls.map((c) => c.name)).toEqual(["HassTurnOff"]);
			expect(await events.waitFor((e) => e.type === "confirm-resolved")).toMatchObject({ confirmId: id, approved: true, by: "panel" });
			expect((await h.post(`/api/confirm/${id}`, { approve: true })).status).toBe(404);
		} finally {
			await h.close();
		}
	});

	it("tests TTS in the browser and STT with uploaded audio", async () => {
		const h = await start();
		try {
			const tts = await h.post("/api/tts", { text: "Hello there", target: "browser" });
			expect(tts.headers.get("content-type")).toBe("audio/wav");
			expect(Buffer.from(await tts.arrayBuffer()).toString("ascii", 0, 4)).toBe("RIFF");

			const device = await h.post("/api/tts", { text: "Hello device", target: "device" });
			expect((await device.json()).played).toBe("device");
			expect(h.spoken).toEqual(["Hello there", "Hello device"]);

			const wav = new Uint8Array(encodeWav(tone(0.5), 16000));
			const stt = await (await h.post("/api/stt", wav)).json();
			expect(stt.text).toBe("turn off the kitchen lights");
			expect(stt.durationSec).toBeCloseTo(0.5);

			expect((await h.post("/api/stt", new Uint8Array([1, 2, 3]))).status).toBe(400);
		} finally {
			await h.close();
		}
	});

	it("runs a request recorded in the browser and keeps it as the last utterance", async () => {
		const h = await start();
		try {
			plan({ reply: "Okay." });
			const wav = new Uint8Array(encodeWav(tone(0.3), 16000));
			const out = await (await h.post("/api/voice/utterance?speak=0", wav)).json();
			expect(out.transcript).toBe("turn off the kitchen lights");
			expect(out.result.text).toBe("Okay.");
			expect(h.spoken).toEqual([]);
			const last = await fetch(`${h.base}/api/voice/last-utterance.wav`);
			expect(last.status).toBe(200);
			expect((await last.arrayBuffer()).byteLength).toBe(44 + 0.3 * 16000 * 2);
		} finally {
			await h.close();
		}
	});

	it("switches to a model whose id has a slash, as OpenAI-compatible endpoints name them", async () => {
		const h = await start();
		try {
			const res = await h.post("/api/agent/model", { model: "qwen/qwen3.8-27b" });
			expect(await res.json()).toEqual({ model: "qwen/qwen3.8-27b" });
			expect((await h.post("/api/agent/model", { model: "not a model" })).status).toBe(400);
		} finally {
			await h.close();
		}
	});

	it("lists tools with their policy and runs one manually", async () => {
		const h = await start({ confirm: ["HassTurnOff"] });
		try {
			const [server] = await (await fetch(`${h.base}/api/tools`)).json();
			expect(server.connected).toBe(true);
			const decisions = Object.fromEntries(server.tools.map((t: any) => [t.name, t.decision]));
			expect(decisions).toMatchObject({ HassTurnOff: "confirm", HassTurnOn: "allow", GetLiveContext: "allow" });
			expect(server.tools.find((t: any) => t.name === "HassTurnOn").exposedName).toBe("mcp__homeassistant__HassTurnOn");
			const run = await (await h.post("/api/tools/call", { name: "mcp__homeassistant__GetLiveContext", args: {} })).json();
			expect(run.ok).toBe(true);
			expect(run.result).toContain("kitchen lights: on");
			expect((await h.post("/api/tools/call", { name: "Nope" })).status).toBe(404);
		} finally {
			await h.close();
		}
	});

	it("reports busy and missing microphone as errors", async () => {
		const h = await start();
		try {
			const ptt = await h.post("/api/voice/trigger");
			expect(ptt.status).toBe(500);
			expect((await ptt.json()).error).toContain("microphone is not running");

			plan({ reply: "slow", sleepMs: 400 });
			const first = h.post("/api/chat", { text: "one", speak: false });
			await new Promise((r) => setTimeout(r, 100));
			expect((await h.post("/api/chat", { text: "two" })).status).toBe(409);
			expect((await (await first).json()).text).toBe("slow");
		} finally {
			await h.close();
		}
	});

	it("requires the password when web.token is set", async () => {
		const h = await start({ web: { token: "s3cret" } });
		try {
			expect((await fetch(`${h.base}/`)).status).toBe(200); // the UI itself shows the login form
			expect((await fetch(`${h.base}/api/status`)).status).toBe(401);
			expect((await fetch(`${h.base}/api/events`)).status).toBe(401);
			expect((await h.post("/api/login", { token: "wrong" })).status).toBe(401);
			const login = await h.post("/api/login", { token: "s3cret" });
			expect(login.status).toBe(200);
			const cookie = login.headers.get("set-cookie")!.split(";")[0];
			expect(cookie).not.toContain("s3cret");
			expect((await fetch(`${h.base}/api/status`, { headers: { cookie } })).status).toBe(200);
			expect((await fetch(`${h.base}/api/status`, { headers: { Authorization: "Bearer s3cret" } })).status).toBe(200);
			const config = await (await fetch(`${h.base}/api/config`, { headers: { cookie } })).json();
			expect(JSON.stringify(config)).not.toContain("s3cret");
			expect(JSON.stringify(config)).not.toContain(HA_TOKEN);
		} finally {
			await h.close();
		}
	});
});

describe("redactConfig", () => {
	it("hides tokens, API keys, headers and env", () => {
		const out = redactConfig({
			homeassistant: { url: "http://ha", token: "abc" },
			agent: { model: { provider: "openai", id: "x", apiKey: "sk-1" } },
			mcpServers: { a: { headers: { Authorization: "Bearer z" }, env: { KEY: "v" }, args: ["--flag"] } },
		});
		expect(out).toEqual({
			homeassistant: { url: "http://ha", token: "••••••" },
			agent: { model: { provider: "openai", id: "x", apiKey: "••••••" } },
			mcpServers: { a: { headers: { Authorization: "••••••" }, env: { KEY: "••••••" }, args: ["--flag"] } },
		});
	});
});
