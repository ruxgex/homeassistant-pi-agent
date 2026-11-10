import { spawn } from "node:child_process";
import type { HomeAssistantConfig, TtsConfig } from "../config/schema.js";
import { openAiApiKey } from "../util/api-key.js";
import { ensureOk } from "../util/http.js";
import type { Speaker } from "./audio/devices.js";
import { encodeWav } from "./audio/wav.js";
import { HomeAssistantLanguage, primaryLanguage } from "./language.js";
import { WyomingClient } from "./wyoming/client.js";

/** Speaks text. Implementations either synthesize audio for the speaker or drive their own output. */
export interface TextToSpeech {
	speak(text: string, speaker: Speaker, signal?: AbortSignal): Promise<void>;
	/** Makes the sound itself on the device instead of handing audio to the speaker. */
	readonly playsItself?: boolean;
}

/** Make text friendlier for speech engines: drop markdown, URLs and emoji. */
export function cleanForSpeech(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/https?:\/\/\S+/g, "")
		.replace(/^\s{0,3}#{1,6}\s+/gm, "")
		.replace(/^\s*[-*+]\s+/gm, "")
		.replace(/(\*\*|__|\*|_|~~)(.+?)\1/g, "$2")
		.replace(/\p{Extended_Pictographic}/gu, "")
		.replace(/\s+/g, " ")
		.trim();
}

async function fetchAudio(url: string, init: RequestInit, what: string): Promise<Buffer> {
	const res = await ensureOk(await fetch(url, init), what);
	return Buffer.from(await res.arrayBuffer());
}

/** OpenAI-compatible `/audio/speech` (OpenAI, speaches/kokoro, LocalAI, ...). */
export class OpenAiTts implements TextToSpeech {
	constructor(private readonly cfg: Extract<TtsConfig, { provider: "openai" }>) {}

	async speak(text: string, speaker: Speaker, signal?: AbortSignal): Promise<void> {
		const apiKey = openAiApiKey(this.cfg.baseUrl, this.cfg.apiKey);
		const audio = await fetchAudio(
			`${this.cfg.baseUrl}/audio/speech`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
				body: JSON.stringify({
					model: this.cfg.model,
					voice: this.cfg.voice,
					input: text,
					response_format: "wav",
					...(this.cfg.instructions ? { instructions: this.cfg.instructions } : {}),
				}),
				signal,
			},
			"Speech synthesis",
		);
		await speaker.play(audio, { signal });
	}
}

/** Wyoming TTS service, e.g. rhasspy/wyoming-piper. */
export class WyomingTts implements TextToSpeech {
	constructor(private readonly cfg: Extract<TtsConfig, { provider: "wyoming" }>) {}

	async synthesize(text: string): Promise<Buffer> {
		const client = new WyomingClient(this.cfg.host, this.cfg.port);
		await client.connect();
		try {
			client.send("synthesize", { text, ...(this.cfg.voice ? { voice: { name: this.cfg.voice } } : {}) });
			const start = await client.waitFor(["audio-start"], 60000);
			const chunks: Buffer[] = [];
			for (;;) {
				const e = await client.waitFor(["audio-chunk", "audio-stop"], 60000);
				if (e.type === "audio-stop") break;
				if (e.payload) chunks.push(e.payload);
			}
			return encodeWav(Buffer.concat(chunks), start.data.rate ?? 22050, start.data.channels ?? 1, start.data.width ?? 2);
		} finally {
			client.close();
		}
	}

	async speak(text: string, speaker: Speaker, signal?: AbortSignal): Promise<void> {
		await speaker.play(await this.synthesize(text), { signal });
	}
}

/** Home Assistant TTS (`/api/tts_get_url`): reuse Piper, Home Assistant Cloud, etc. configured in HA. */
export class HomeAssistantTts implements TextToSpeech {
	constructor(
		private readonly cfg: Extract<TtsConfig, { provider: "homeassistant" }>,
		private readonly ha: HomeAssistantConfig,
		language: string,
	) {
		this.language = new HomeAssistantLanguage(language);
	}

	private readonly language: HomeAssistantLanguage;

	async speak(text: string, speaker: Speaker, signal?: AbortSignal): Promise<void> {
		const auth = { Authorization: `Bearer ${this.ha.token}` };
		const res = await this.language.send((language) =>
			fetch(`${this.ha.url}/api/tts_get_url`, {
				method: "POST",
				headers: { ...auth, "Content-Type": "application/json" },
				body: JSON.stringify({
					engine_id: this.cfg.entity,
					message: text,
					language,
					options: { preferred_format: "wav", ...(this.cfg.voice ? { voice: this.cfg.voice } : {}) },
				}),
				signal,
			}),
		);
		const { url, path } = (await (await ensureOk(res, "Home Assistant TTS")).json()) as { url?: string; path?: string };
		// Prefer the relative path: HA's advertised URL may be an external address we can't reach.
		const target = path ? `${this.ha.url}${path}` : url;
		if (!target) throw new Error("Home Assistant TTS returned no URL");
		await speaker.play(await fetchAudio(target, { headers: auth, signal }, "Home Assistant TTS download"), { signal });
	}
}

/**
 * Runs a command to speak, e.g. `["espeak-ng", "-v", "it", "{text}"]` or a shell pipeline using $CASA_TEXT.
 * The text is also written to stdin for engines that read it there (piper).
 */
export class CommandTts implements TextToSpeech {
	readonly playsItself = true;

	constructor(
		private readonly command: string[],
		private readonly language: string,
	) {}

	speak(text: string, _speaker: Speaker, signal?: AbortSignal): Promise<void> {
		const [cmd, ...args] = this.command.map((a) => a.replaceAll("{text}", text).replaceAll("{language}", primaryLanguage(this.language)));
		return new Promise((resolve, reject) => {
			const proc = spawn(cmd, args, { stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, CASA_TEXT: text } });
			let stderr = "";
			proc.stderr!.on("data", (d) => (stderr += d.toString()));
			const onAbort = () => proc.kill();
			signal?.addEventListener("abort", onAbort, { once: true });
			proc.on("error", (err) => reject(new Error(`TTS command "${cmd}" failed: ${err.message}`)));
			proc.on("close", (code, sig) => {
				signal?.removeEventListener("abort", onAbort);
				if (code === 0 || sig) resolve();
				else reject(new Error(`TTS command "${cmd}" exited with ${code}: ${stderr.trim()}`));
			});
			proc.stdin!.on("error", () => {});
			proc.stdin!.end(text);
		});
	}
}

export class NoTts implements TextToSpeech {
	async speak(): Promise<void> {}
}

export function createTts(cfg: TtsConfig | undefined, language: string, ha?: HomeAssistantConfig): TextToSpeech {
	if (!cfg) return new NoTts();
	switch (cfg.provider) {
		case "openai":
			return new OpenAiTts(cfg);
		case "wyoming":
			return new WyomingTts(cfg);
		case "homeassistant":
			if (!ha) throw new Error('voice.tts.provider "homeassistant" needs the top-level "homeassistant" section');
			return new HomeAssistantTts(cfg, ha, language);
		case "command":
			return new CommandTts(cfg.command, language);
		case "none":
			return new NoTts();
	}
}
