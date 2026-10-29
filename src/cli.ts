#!/usr/bin/env node
import { createInterface, type Interface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { getModels, getProviders } from "@mariozechner/pi-ai";
import { type ConfirmRequest, HomeAgent } from "./agent/home-agent.js";
import { modelLabel, parseModelRef } from "./agent/model.js";
import { ConfigError, loadConfig } from "./config/load.js";
import type { Config } from "./config/schema.js";
import { McpManager } from "./mcp/manager.js";
import { createLogger, type LogLevel, setLogLevel } from "./util/log.js";
import { defaultInputCommand, Microphone } from "./voice/audio/devices.js";
import { downloadWakeModels } from "./voice/models.js";
import { createWakeWordDetector, VoicePipeline } from "./voice/pipeline.js";
import { OpenWakeWord, OWW_FRAME_SAMPLES } from "./voice/wakeword/openwakeword.js";

const log = createLogger("casa");

const HELP = `casa — Home Assistant voice agent built on the pi agent harness

Usage:
  casa [chat]                 Interactive text chat with the agent
  casa ask "<request>"        Run one request and print the reply
  casa voice                  Wake word + microphone voice assistant
  casa tools                  Connect to MCP servers and list the tools the agent may use
  casa models [provider]      List known model providers / models
  casa download-models        Download openWakeWord models into voice.wakeWord.modelDir
  casa wake-test              Print live wake word scores (to tune the threshold)

Options:
  -c, --config <file>         Config file (default: ./config.yaml, $CASA_CONFIG)
  -m, --model <provider/id>   Override the model, e.g. openai/gpt-5.4-mini or ollama/qwen3:8b
  -y, --yes                   Approve tool calls that need confirmation without asking
  -v, --verbose               Debug logging
  -q, --quiet                 Only print errors
  -h, --help                  Show this help

Chat commands: /reset, /model <provider/id>, /tools, /exit
`;

function setup(values: { config?: string; model?: string; verbose?: boolean; quiet?: boolean }): Config {
	const { config, path } = loadConfig(values.config);
	const level: LogLevel = values.verbose ? "debug" : values.quiet ? "error" : (config.logLevel ?? "info");
	setLogLevel(level);
	log.debug(path ? `Loaded config from ${path}` : "No config file found, using defaults");
	if (values.model) config.agent.model = parseModelRef(values.model);
	return config;
}

async function connectMcp(config: Config): Promise<McpManager> {
	const mcp = new McpManager(config.mcpServers);
	if (mcp.connections.length === 0) {
		log.warn("No MCP servers configured: set `homeassistant` or `mcpServers` in the config so the agent can control your home.");
	}
	for (const s of await mcp.connectAll()) {
		if (!s.error) log.info(`MCP ${s.name}: ${s.tools} tools`);
	}
	return mcp;
}

function formatArgs(args: unknown): string {
	const json = JSON.stringify(args ?? {});
	return json.length > 160 ? `${json.slice(0, 157)}...` : json;
}

function terminalConfirm(rl: () => Interface | undefined, autoYes: boolean) {
	return async (req: ConfirmRequest): Promise<boolean> => {
		if (autoYes) return true;
		const iface = rl();
		if (!iface || !process.stdin.isTTY) {
			log.warn(`Blocked ${req.toolName}: needs confirmation (run interactively or pass --yes)`);
			return false;
		}
		const answer = await iface.question(`\n⚠️  Allow ${req.label} ${formatArgs(req.args)}? [y/N] `);
		return /^y(es)?$/i.test(answer.trim());
	};
}

async function runChat(config: Config, autoYes: boolean): Promise<void> {
	const mcp = await connectMcp(config);
	let rl: Interface | undefined;
	const agent = new HomeAgent({ config, mcp, mode: "text", confirm: terminalConfirm(() => rl, autoYes) });
	rl = createInterface({ input: process.stdin, output: process.stdout });
	console.log(`${config.agent.name} ready (${modelLabel(agent.model)}, ${agent.tools.length} tools). Type /exit to quit.\n`);

	const shutdown = async () => {
		rl?.close();
		await mcp.closeAll();
		process.exit(0);
	};
	rl.on("SIGINT", () => {
		if (agent.agent.state.isStreaming) agent.abort();
		else void shutdown();
	});

	for (;;) {
		let line: string;
		try {
			line = (await rl.question("you › ")).trim();
		} catch {
			break; // stdin closed
		}
		if (!line) continue;
		if (line === "/exit" || line === "/quit") break;
		if (line === "/reset") {
			agent.reset();
			console.log("(conversation cleared)\n");
			continue;
		}
		if (line === "/tools") {
			for (const t of agent.tools) console.log(`  ${t.name}${(t as any).mcp?.decision === "confirm" ? "  (confirm)" : ""}`);
			console.log();
			continue;
		}
		if (line.startsWith("/model")) {
			const ref = line.slice(6).trim();
			try {
				if (ref) agent.setModel(parseModelRef(ref));
				console.log(`(model: ${modelLabel(agent.model)})\n`);
			} catch (err) {
				console.log(`(${(err as Error).message})\n`);
			}
			continue;
		}

		process.stdout.write(`${config.agent.name.toLowerCase()} › `);
		let streamed = false;
		const result = await agent.ask(line, {
			onTextDelta: (d) => {
				streamed = true;
				process.stdout.write(d);
			},
			onTool: (e) => {
				if (e.phase === "start") process.stdout.write(`\n  ⚙ ${e.label} ${formatArgs(e.args)}\n`);
				else if (e.isError) process.stdout.write(`  ✗ ${e.result?.split("\n")[0] ?? "failed"}\n`);
			},
		});
		if (result.error) process.stdout.write(`\n[error] ${result.error}`);
		else if (!streamed) process.stdout.write(result.text);
		process.stdout.write("\n\n");
	}
	await shutdown();
}

async function runAsk(config: Config, request: string, autoYes: boolean): Promise<void> {
	const mcp = await connectMcp(config);
	let rl: Interface | undefined;
	const agent = new HomeAgent({ config, mcp, mode: "text", confirm: terminalConfirm(() => rl, autoYes) });
	if (process.stdin.isTTY) rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		const result = await agent.ask(request, {
			onTool: (e) => e.phase === "start" && log.info(`⚙ ${e.label} ${formatArgs(e.args)}`),
		});
		if (result.error) {
			console.error(`Error: ${result.error}`);
			process.exitCode = 1;
		} else {
			console.log(result.text);
		}
	} finally {
		rl?.close();
		await mcp.closeAll();
	}
}

async function runVoice(config: Config): Promise<void> {
	const ww = config.voice.wakeWord;
	if (ww.engine === "openwakeword") {
		// Fetch the feature extractors and stock wake words on first run; custom models must be provided.
		await downloadWakeModels(ww.modelDir, ww.models, (m) => log.debug(m)).catch((err) => log.warn(`Could not download wake word models: ${(err as Error).message}`));
	}
	const mcp = await connectMcp(config);
	const agent = new HomeAgent({ config, mcp, mode: "voice" });
	const wake = await createWakeWordDetector(config);
	const voice = new VoicePipeline({ config, agent, wake });
	voice.on("error", (err) => log.error(err.message));
	const stop = async () => {
		log.info("Shutting down");
		await voice.stop();
		await mcp.closeAll();
		process.exit(0);
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	log.info(`${config.agent.name} voice assistant ready (${modelLabel(agent.model)}, ${agent.tools.length} tools)`);
	voice.start();
	await new Promise(() => {});
}

async function runTools(config: Config): Promise<void> {
	const mcp = new McpManager(config.mcpServers);
	const status = await mcp.connectAll();
	const tools = mcp.getTools();
	for (const s of status) {
		console.log(`\n${s.name}${s.error ? `  ✗ ${s.error}` : ""}`);
		const conn = mcp.connections.find((c) => c.name === s.name)!;
		for (const remote of conn.tools) {
			const exposed = tools.find((t) => t.mcp.server === s.name && t.mcp.remoteName === remote.name);
			const tag = !exposed ? "denied " : exposed.mcp.decision === "confirm" ? "confirm" : "allowed";
			console.log(`  [${tag}] ${exposed?.name ?? remote.name}  ${(remote.description ?? "").split("\n")[0].slice(0, 90)}`);
		}
		if (conn.prompts.length) console.log(`  (+${conn.prompts.length} prompt(s) added to the system prompt)`);
	}
	await mcp.closeAll();
}

function runModels(provider?: string): void {
	if (!provider) {
		console.log(getProviders().join("\n"));
		console.log("\nLocal / custom: ollama, lmstudio, vllm, llamacpp, litellm, or any provider with api + baseUrl.");
		return;
	}
	for (const m of getModels(provider as never)) console.log(`${provider}/${m.id}${m.reasoning ? "  (reasoning)" : ""}`);
}

async function runWakeTest(config: Config): Promise<void> {
	const ww = config.voice.wakeWord;
	const oww = await OpenWakeWord.create({ modelDir: ww.modelDir, models: ww.models, threshold: ww.threshold, patience: 1, cooldownSec: 0 });
	const mic = new Microphone(config.voice.audio.inputCommand ?? defaultInputCommand(config.voice.audio.device));
	let pending = new Int16Array(0);
	let busy = Promise.resolve();
	console.log(`Say "${oww.names.join('" or "')}". Scores above 0.10 are printed; threshold is ${ww.threshold}. Ctrl+C to stop.`);
	mic.on("audio", (samples) => {
		busy = busy.then(async () => {
			const all = new Int16Array(pending.length + samples.length);
			all.set(pending);
			all.set(samples, pending.length);
			let o = 0;
			for (; o + OWW_FRAME_SAMPLES <= all.length; o += OWW_FRAME_SAMPLES) {
				const scores = await oww.scoreFrame(all.subarray(o, o + OWW_FRAME_SAMPLES));
				for (const [name, score] of Object.entries(scores)) {
					if (score >= 0.1) console.log(`${new Date().toISOString().slice(11, 22)} ${name.padEnd(16)} ${score.toFixed(3)} ${score >= ww.threshold ? "← DETECTED" : ""}`);
				}
			}
			pending = all.slice(o);
		});
	});
	mic.on("error", (err) => {
		console.error(err.message);
		process.exit(1);
	});
	mic.start();
	await new Promise(() => {});
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			config: { type: "string", short: "c" },
			model: { type: "string", short: "m" },
			yes: { type: "boolean", short: "y" },
			verbose: { type: "boolean", short: "v" },
			quiet: { type: "boolean", short: "q" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		console.log(HELP);
		return;
	}
	const [command = "chat", ...rest] = positionals;
	if (command === "models") return runModels(rest[0]);

	const config = setup(values);
	switch (command) {
		case "chat":
			return runChat(config, !!values.yes);
		case "ask": {
			const request = rest.join(" ").trim();
			if (!request) throw new ConfigError('Usage: casa ask "turn off the kitchen lights"');
			return runAsk(config, request, !!values.yes);
		}
		case "voice":
			return runVoice(config);
		case "tools":
			return runTools(config);
		case "download-models":
			return downloadWakeModels(config.voice.wakeWord.modelDir, config.voice.wakeWord.models);
		case "wake-test":
			return runWakeTest(config);
		default:
			console.error(`Unknown command "${command}"\n`);
			console.log(HELP);
			process.exitCode = 1;
	}
}

main().catch((err) => {
	if (err instanceof ConfigError) console.error(err.message);
	else log.error(err);
	process.exit(1);
});
