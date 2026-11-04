// Runs the web app against the mock Home Assistant and the fake `claude`, for trying the UI
// without a home: `npx tsx test/helpers/demo-server.ts` then open http://localhost:8765.
// The fake agent follows FAKE_CLAUDE_PLAN_FILE (see fake-claude.mjs).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeAgent } from "../../src/agent/home-agent.js";
import { buildConfig } from "../../src/config/load.js";
import { DashboardService } from "../../src/dashboard/service.js";
import { McpManager } from "../../src/mcp/manager.js";
import type { Microphone, Speaker } from "../../src/voice/audio/devices.js";
import { encodeWav } from "../../src/voice/audio/wav.js";
import { VoicePipeline } from "../../src/voice/pipeline.js";
import { ManualWakeWord } from "../../src/voice/wakeword/types.js";
import { WebPanel } from "../../src/web/server.js";
import { HA_TOKEN, startMockHomeAssistant } from "./mock-ha.js";

const dir = mkdtempSync(join(tmpdir(), "casa-demo-"));

const ha = await startMockHomeAssistant();
const config = buildConfig({
	homeassistant: { url: ha.url, token: HA_TOKEN },
	agent: { model: process.env.CASA_MODEL ?? "sonnet", effort: "low", workDir: join(dir, "work"), liveContext: true },
	voice: { stt: { provider: "wyoming" }, tts: { provider: "wyoming" }, audio: { chime: false } },
	web: { host: "127.0.0.1", port: Number(process.env.PORT ?? 8765), dashboardFile: join(dir, "dashboard.json") },
});
const more: Record<string, [string, Record<string, unknown>]> = {
	"light.bedroom": ["on", { friendly_name: "Bedroom light", brightness: 120, rgb_color: [255, 160, 90] }],
	"light.office": ["off", { friendly_name: "Office light" }],
	"climate.living": ["heat", { friendly_name: "Living thermostat", temperature: 21, current_temperature: 20.4, hvac_modes: ["off", "heat", "cool"], min_temp: 10, max_temp: 30 }],
	"cover.bedroom_blinds": ["open", { friendly_name: "Bedroom blinds", current_position: 70 }],
	"media_player.living_tv": ["playing", { friendly_name: "Living room speaker", media_title: "Midnight City", media_artist: "M83", volume_level: 0.4 }],
	"sensor.power": ["420", { friendly_name: "Power usage", unit_of_measurement: "W", device_class: "power" }],
	"sensor.bedroom_temperature": ["19.2", { friendly_name: "Bedroom temperature", unit_of_measurement: "°C", device_class: "temperature" }],
	"sensor.humidity": ["48", { friendly_name: "Living humidity", unit_of_measurement: "%", device_class: "humidity" }],
	"weather.home": ["rainy", { friendly_name: "Home weather", temperature: 14 }],
	"switch.coffee": ["off", { friendly_name: "Coffee machine" }],
};
for (const [id, [st, at]] of Object.entries(more)) ha.setState(id, st, at);
const mcp = new McpManager(config.mcpServers);
await mcp.connectAll();
const agent = new HomeAgent({ config, mcp, mode: "voice" });
const dashboard = new DashboardService(config);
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
await panel.listen();
// Something changes in the house every few seconds.
setInterval(() => {
	ha.setState("sensor.living_temperature", (20 + Math.random() * 3).toFixed(1));
	ha.setState("sensor.power", String(Math.round(300 + Math.random() * 400)));
}, 4000);
console.log("Demo with real Claude on mock HA: http://localhost:" + (process.env.PORT ?? 8765));
