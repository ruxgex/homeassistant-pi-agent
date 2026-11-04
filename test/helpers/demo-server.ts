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
process.env.FAKE_CLAUDE_PLAN_FILE ??= join(dir, "plan.json");
writeFileSync(
	process.env.FAKE_CLAUDE_PLAN_FILE,
	JSON.stringify({
		calls: [
			{ tool: "mcp__casa_ui__find_entities", args: { query: "living" } },
			{
				tool: "mcp__casa_ui__show_dashboard",
				args: {
					title: "Living room",
					subtitle: "Evening",
					widgets: [
						{ kind: "light", title: "Kitchen", entities: ["light.kitchen"] },
						{ kind: "gauge", title: "Temperature", entities: ["sensor.living_temperature"], props: { min: 10, max: 30 } },
						{ kind: "stat", entities: ["sensor.living_temperature"], size: "m", props: { hours: 4 } },
						{ kind: "light", title: "Lamps", entities: ["light.kitchen", "light.living_room_lamp"], size: "m" },
						{ kind: "entities", title: "House", entities: ["lock.front_door", "cover.garage", "sensor.living_temperature"], size: "m" },
						{ kind: "note", title: "Tonight", props: { icon: "✦", text: "The **front door** is locked.\n- Kitchen lights at 78%\n- 21.5 °C inside" }, size: "m" },
					],
				},
			},
		],
		reply: "Here's the living room.",
	}),
);

const ha = await startMockHomeAssistant();
const config = buildConfig({
	homeassistant: { url: ha.url, token: HA_TOKEN },
	agent: { command: [process.execPath, new URL("./fake-claude.mjs", import.meta.url).pathname], workDir: join(dir, "work"), liveContext: false },
	voice: { stt: { provider: "wyoming" }, tts: { provider: "wyoming" }, audio: { chime: false } },
	web: { host: "127.0.0.1", port: Number(process.env.PORT ?? 8765), dashboardFile: join(dir, "dashboard.json") },
});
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
setInterval(() => ha.setState("sensor.living_temperature", (20 + Math.random() * 3).toFixed(1)), 4000);
