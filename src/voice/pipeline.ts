import { EventEmitter } from "node:events";
import type { ConfirmRequest, HomeAgent } from "../agent/home-agent.js";
import type { Config } from "../config/schema.js";
import { createLogger } from "../util/log.js";
import { defaultInputCommand, Microphone, Speaker } from "./audio/devices.js";
import { chime } from "./audio/wav.js";
import { describeAction, isAffirmative, phrases } from "./i18n.js";
import { createStt, type SpeechToText } from "./stt.js";
import { cleanForSpeech, createTts, type TextToSpeech } from "./tts.js";
import { NoiseFloor, type Utterance, UtteranceRecorder } from "./vad.js";
import { OpenWakeWord } from "./wakeword/openwakeword.js";
import type { WakeWordDetector } from "./wakeword/types.js";
import { WyomingWakeWord } from "./wakeword/wyoming.js";

const log = createLogger("voice");

export type VoiceState = "idle" | "listening" | "thinking" | "speaking";

export interface VoiceEvents {
	state: [VoiceState];
	wake: [string];
	transcript: [string];
	reply: [string];
	error: [Error];
}

export async function createWakeWordDetector(config: Config): Promise<WakeWordDetector> {
	const ww = config.voice.wakeWord;
	if (ww.engine === "wyoming") {
		const w = ww.wyoming ?? { host: "127.0.0.1", port: 10400 };
		return new WyomingWakeWord(w.host, w.port, w.names ?? ww.models.filter((m) => !m.includes("/")));
	}
	return OpenWakeWord.create({
		modelDir: ww.modelDir,
		models: ww.models,
		threshold: ww.threshold,
		patience: ww.patience,
		cooldownSec: ww.cooldownSec,
	});
}

export interface VoicePipelineDeps {
	config: Config;
	agent: HomeAgent;
	wake: WakeWordDetector;
	stt?: SpeechToText;
	tts?: TextToSpeech;
	microphone?: Microphone;
	speaker?: Speaker;
}

/**
 * The voice loop: wake word → record until silence → STT → agent → TTS,
 * with follow-up turns, spoken confirmations and wake-word barge-in.
 */
export class VoicePipeline extends EventEmitter<VoiceEvents> {
	private readonly config: Config;
	private readonly agent: HomeAgent;
	private readonly wake: WakeWordDetector;
	private readonly stt: SpeechToText;
	private readonly tts: TextToSpeech;
	private readonly mic: Microphone;
	private readonly speaker: Speaker;
	private readonly noise = new NoiseFloor();
	private state: VoiceState = "idle";
	private queue: Int16Array[] = [];
	private draining = false;
	private recorder?: { rec: UtteranceRecorder; resolve: (u: Utterance) => void };
	private speech?: AbortController;
	private bargedIn = false;

	constructor(deps: VoicePipelineDeps) {
		super();
		this.config = deps.config;
		this.agent = deps.agent;
		this.wake = deps.wake;
		const voice = deps.config.voice;
		if (!deps.stt && !voice.stt) throw new Error("Voice mode needs voice.stt in the config (openai, wyoming or homeassistant)");
		this.stt = deps.stt ?? createStt(voice.stt!, deps.config.language, deps.config.homeassistant);
		this.tts = deps.tts ?? createTts(voice.tts, deps.config.language, deps.config.homeassistant);
		this.mic = deps.microphone ?? new Microphone(voice.audio.inputCommand ?? defaultInputCommand(voice.audio.device));
		this.speaker = deps.speaker ?? new Speaker(voice.audio.outputCommand);
		this.agent.confirm = (req) => this.confirmByVoice(req);
	}

	get currentState(): VoiceState {
		return this.state;
	}

	private setState(state: VoiceState): void {
		if (this.state === state) return;
		this.state = state;
		log.debug(`state → ${state}`);
		this.emit("state", state);
	}

	start(): void {
		this.mic.on("audio", (samples) => this.enqueue(samples));
		this.mic.on("error", (err) => this.emit("error", err));
		this.mic.start();
		log.info(`Listening for wake word: ${this.wake.names.join(", ")}`);
	}

	async stop(): Promise<void> {
		this.mic.stop();
		this.speech?.abort();
		this.agent.abort();
		await this.wake.close();
	}

	/** Feed audio directly (used by tests and alternative audio sources). */
	enqueue(samples: Int16Array): void {
		this.queue.push(samples);
		if (!this.draining) void this.drain();
	}

	private async drain(): Promise<void> {
		this.draining = true;
		try {
			while (this.queue.length) {
				const chunk = this.queue.shift()!;
				await this.route(chunk).catch((err) => log.error("Audio processing failed", err));
			}
		} finally {
			this.draining = false;
		}
	}

	private async route(chunk: Int16Array): Promise<void> {
		switch (this.state) {
			case "idle": {
				this.noise.update(chunk);
				const hit = await this.wake.process(chunk);
				if (hit) {
					log.info(`Wake word "${hit.name}" detected (${hit.score.toFixed(2)})`);
					this.emit("wake", hit.name);
					this.setState("listening");
					void this.conversation();
				}
				break;
			}
			case "listening": {
				const utterance = this.recorder?.rec.feed(chunk);
				if (utterance && this.recorder) {
					const { resolve } = this.recorder;
					this.recorder = undefined;
					resolve(utterance);
				}
				break;
			}
			case "speaking": {
				if (!this.config.voice.bargeIn || !this.speech) break;
				const hit = await this.wake.process(chunk);
				if (hit) {
					log.info("Barge-in: wake word heard while speaking");
					this.bargedIn = true;
					this.speech.abort();
				}
				break;
			}
			default:
				break;
		}
	}

	/** Record one utterance from the microphone. */
	private listenOnce(): Promise<Utterance> {
		return new Promise((resolve) => {
			this.recorder = { rec: new UtteranceRecorder(this.config.voice.listen, this.noise.value), resolve };
			this.setState("listening");
		});
	}

	private async play(kind: "wake" | "done" | "error"): Promise<void> {
		if (!this.config.voice.audio.chime) return;
		await this.speaker.play(chime(kind)).catch((err) => log.debug("Chime failed", err));
	}

	private async say(text: string): Promise<void> {
		const spoken = cleanForSpeech(text);
		if (!spoken) return;
		this.speech = new AbortController();
		this.bargedIn = false;
		this.wake.reset();
		this.setState("speaking");
		try {
			await this.tts.speak(spoken, this.speaker, this.speech.signal);
		} catch (err) {
			if (!this.speech.signal.aborted) log.error("Speech failed", err);
		} finally {
			this.speech = undefined;
		}
	}

	private async hear(): Promise<string | undefined> {
		const utterance = await this.listenOnce();
		this.setState("thinking");
		if (utterance.reason === "no-speech") {
			log.debug("No speech detected");
			return undefined;
		}
		log.debug(`Recorded ${utterance.durationSec.toFixed(1)}s (${utterance.reason})`);
		const text = await this.stt.transcribe(utterance.audio);
		if (text) this.emit("transcript", text);
		return text || undefined;
	}

	/** One wake-word-initiated exchange, possibly spanning several follow-up turns. */
	private async conversation(): Promise<void> {
		try {
			await this.play("wake");
			for (let turn = 0; turn < 10; turn++) {
				// Fetch the home's state while the user is still talking.
				this.agent.prefetch();
				const text = await this.hear();
				if (!text) break;
				log.info(`You: ${text}`);

				const result = await this.agent.ask(text);
				const reply = result.error ? phrases(this.config.language).error : result.text;
				if (result.error) log.error(`Agent error: ${result.error}`);
				log.info(`${this.config.agent.name}: ${reply}`);
				this.emit("reply", reply);
				await this.say(reply);

				const wantsAnswer = this.config.voice.followUp && /[?？]\s*$/.test(reply.trim());
				if (!this.bargedIn && !wantsAnswer) break;
				if (this.bargedIn) await this.play("wake");
			}
		} catch (err) {
			log.error("Conversation failed", err);
			this.emit("error", err as Error);
			await this.play("error");
		} finally {
			this.recorder = undefined;
			this.wake.reset();
			this.setState("idle");
		}
	}

	/** Ask "Should I ...?" out loud and wait for a spoken yes/no. Called from the agent's tool policy. */
	private async confirmByVoice(req: ConfirmRequest): Promise<boolean> {
		const p = phrases(this.config.language);
		await this.say(p.confirm(describeAction(req.label, req.args)));
		const answer = await this.hear().catch(() => undefined);
		const ok = !!answer && isAffirmative(answer, this.config.language);
		log.info(`Confirmation for ${req.toolName}: "${answer ?? ""}" → ${ok ? "yes" : "no"}`);
		this.setState("thinking");
		return ok;
	}
}
