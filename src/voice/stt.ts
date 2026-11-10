import type { HomeAssistantConfig, SttConfig } from "../config/schema.js";
import { openAiApiKey } from "../util/api-key.js";
import { ensureOk } from "../util/http.js";
import { encodeWav, pcmBytes, SAMPLE_RATE } from "./audio/wav.js";
import { HomeAssistantLanguage, primaryLanguage } from "./language.js";
import { AUDIO_FORMAT, WyomingClient } from "./wyoming/client.js";

/** Transcribes a finished utterance (mono int16 at SAMPLE_RATE). */
export interface SpeechToText {
	transcribe(audio: Int16Array, signal?: AbortSignal): Promise<string>;
}

/** OpenAI-compatible `/audio/transcriptions` (OpenAI, Groq, speaches/faster-whisper-server, LocalAI, ...). */
export class OpenAiStt implements SpeechToText {
	constructor(
		private readonly cfg: Extract<SttConfig, { provider: "openai" }>,
		private readonly language: string,
	) {}

	async transcribe(audio: Int16Array, signal?: AbortSignal): Promise<string> {
		const form = new FormData();
		form.append("file", new Blob([new Uint8Array(encodeWav(audio))], { type: "audio/wav" }), "speech.wav");
		form.append("model", this.cfg.model);
		form.append("language", primaryLanguage(this.language));
		form.append("response_format", "json");
		if (this.cfg.prompt) form.append("prompt", this.cfg.prompt);
		const apiKey = openAiApiKey(this.cfg.baseUrl, this.cfg.apiKey);
		const res = await fetch(`${this.cfg.baseUrl}/audio/transcriptions`, {
			method: "POST",
			headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
			body: form,
			signal,
		});
		const json = (await (await ensureOk(res, "Transcription")).json()) as { text?: string };
		return (json.text ?? "").trim();
	}
}

/** Wyoming ASR service, e.g. rhasspy/wyoming-faster-whisper. */
export class WyomingStt implements SpeechToText {
	constructor(
		private readonly cfg: Extract<SttConfig, { provider: "wyoming" }>,
		private readonly language: string,
	) {}

	async transcribe(audio: Int16Array): Promise<string> {
		const client = new WyomingClient(this.cfg.host, this.cfg.port);
		await client.connect();
		try {
			client.send("transcribe", { language: primaryLanguage(this.language) });
			client.send("audio-start", { ...AUDIO_FORMAT });
			const pcm = pcmBytes(audio);
			const chunk = 2048 * 2;
			for (let i = 0; i < pcm.length; i += chunk) client.send("audio-chunk", { ...AUDIO_FORMAT }, pcm.subarray(i, i + chunk));
			client.send("audio-stop");
			const event = await client.waitFor(["transcript"], 60000);
			return String(event.data.text ?? "").trim();
		} finally {
			client.close();
		}
	}
}

/** Home Assistant's STT REST API: reuse whatever speech-to-text HA has (Cloud, Whisper add-on, ...). */
export class HomeAssistantStt implements SpeechToText {
	constructor(
		private readonly cfg: Extract<SttConfig, { provider: "homeassistant" }>,
		private readonly ha: HomeAssistantConfig,
		language: string,
	) {
		this.language = new HomeAssistantLanguage(language);
	}

	private readonly language: HomeAssistantLanguage;

	async transcribe(audio: Int16Array, signal?: AbortSignal): Promise<string> {
		const res = await this.language.send((language) =>
			fetch(`${this.ha.url}/api/stt/${encodeURIComponent(this.cfg.entity)}`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${this.ha.token}`,
					"X-Speech-Content": `format=wav; codec=pcm; sample_rate=${SAMPLE_RATE}; bit_rate=16; channel=1; language=${language}`,
					"Content-Type": "application/octet-stream",
				},
				// HA's pipeline feeds STT providers raw PCM; the header above describes it.
				body: new Uint8Array(pcmBytes(audio)),
				signal,
			}),
		);
		const json = (await (await ensureOk(res, "Home Assistant STT")).json()) as { text?: string; result?: string };
		if (json.result && json.result !== "success") throw new Error(`Home Assistant STT returned "${json.result}"`);
		return (json.text ?? "").trim();
	}
}

export function createStt(cfg: SttConfig, language: string, ha?: HomeAssistantConfig): SpeechToText {
	switch (cfg.provider) {
		case "openai":
			return new OpenAiStt(cfg, language);
		case "wyoming":
			return new WyomingStt(cfg, language);
		case "homeassistant":
			if (!ha) throw new Error('voice.stt.provider "homeassistant" needs the top-level "homeassistant" section');
			return new HomeAssistantStt(cfg, ha, language);
	}
}
