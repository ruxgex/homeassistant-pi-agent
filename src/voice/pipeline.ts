import { EventEmitter } from "node:events";
import { ConfirmBroker } from "../agent/confirm.js";
import type { AskResult, ConfirmRequest, HomeAgent, ToolEvent } from "../agent/home-agent.js";
import type { Config } from "../config/schema.js";
import { createLogger } from "../util/log.js";
import { defaultInputCommand, Microphone, Speaker } from "./audio/devices.js";
import { chime, rms } from "./audio/wav.js";
import { describeAction, isAffirmative, phrases } from "./i18n.js";
import { createStt, type SpeechToText } from "./stt.js";
import { cleanForSpeech, createTts, type TextToSpeech } from "./tts.js";
import { type EndReason, NoiseFloor, type Utterance, UtteranceRecorder } from "./vad.js";
import { OpenWakeWord } from "./wakeword/openwakeword.js";
import type { WakeWordDetector } from "./wakeword/types.js";
import { WyomingWakeWord } from "./wakeword/wyoming.js";

const log = createLogger("voice");

export type VoiceState = "idle" | "listening" | "thinking" | "speaking";

/** Where a request came from: the microphone (wake word / push-to-talk), typed text, or uploaded audio. */
export type TurnSource = "voice" | "text" | "audio";

export interface VoiceEvents {
	state: [VoiceState];
	/** Wake word name, or "manual" for push-to-talk. */
	wake: [string];
	request: [{ text: string; source: TurnSource }];
	transcript: [string];
	delta: [string];
	tool: [ToolEvent];
	reply: [string, AskResult?];
	utterance: [{ durationSec: number; reason: EndReason }];
	/** Peak microphone RMS, about ten times per second while the microphone runs. */
	level: [number];
	/** Per-model wake word scores for each analysed frame. */
	scores: [Record<string, number>];
	muted: [boolean];
	error: [Error];
}

/** Thrown when an action needs the assistant to be idle. */
export class BusyError extends Error {}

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
	/** Lets confirmations be answered from outside (the web panel) as well as by voice. */
	confirmations?: ConfirmBroker;
}

/**
 * The voice loop: wake word → record until silence → STT → agent → TTS,
 * with follow-up turns, spoken confirmations and wake-word barge-in.
 *
 * It also accepts typed requests (`runText`), recorded audio (`runAudio`) and push-to-talk (`trigger`),
 * so the assistant stays usable when the wake word, the microphone or speech recognition doesn't work.
 */
export class VoicePipeline extends EventEmitter<VoiceEvents> {
	readonly stt?: SpeechToText;
	readonly tts: TextToSpeech;
	readonly speaker: Speaker;
	readonly confirmations: ConfirmBroker;
	/** Audio of the last recorded utterance (16 kHz mono), handy to check what the microphone heard. */
	lastUtterance?: Int16Array;
	private readonly config: Config;
	private readonly agent: HomeAgent;
	private readonly wake: WakeWordDetector;
	private mic?: Microphone;
	private micStarted = false;
	/** Last microphone failure, cleared when audio arrives again. */
	micError?: string;
	private muted = false;
	private readonly noise = new NoiseFloor();
	private state: VoiceState = "idle";
	private queue: Int16Array[] = [];
	private draining = false;
	private recorder?: { rec: UtteranceRecorder; resolve: (u: Utterance) => void };
	private speech?: AbortController;
	private bargedIn = false;
	private cancelled = false;
	private turnSource: TurnSource = "voice";
	private levelPeak = 0;
	private levelAt = 0;

	constructor(deps: VoicePipelineDeps) {
		super();
		this.config = deps.config;
		this.agent = deps.agent;
		this.wake = deps.wake;
		const voice = deps.config.voice;
		this.stt = deps.stt ?? (voice.stt ? createStt(voice.stt, deps.config.language, deps.config.homeassistant) : undefined);
		this.tts = deps.tts ?? createTts(voice.tts, deps.config.language, deps.config.homeassistant);
		this.mic = deps.microphone;
		this.speaker = deps.speaker ?? new Speaker(voice.audio.outputCommand);
		this.confirmations = deps.confirmations ?? new ConfirmBroker();
		this.wake.onScores = (scores) => this.emit("scores", scores);
		this.agent.confirm = (req) => this.confirmAction(req);
	}

	get currentState(): VoiceState {
		return this.state;
	}

	get wakeWords(): string[] {
		return this.wake.names;
	}

	/** True once `start()` has started the microphone. */
	get micActive(): boolean {
		return this.micStarted;
	}

	get isMuted(): boolean {
		return this.muted;
	}

	/** Ignore the wake word (the microphone keeps running for the level meter and push-to-talk). */
	setMuted(muted: boolean): void {
		if (this.muted === muted) return;
		this.muted = muted;
		log.info(muted ? "Wake word muted" : "Wake word unmuted");
		this.emit("muted", muted);
	}

	private setState(state: VoiceState): void {
		if (this.state === state) return;
		this.state = state;
		log.debug(`state → ${state}`);
		this.emit("state", state);
	}

	start(): void {
		if (!this.stt) throw new Error("Voice mode needs voice.stt in the config (openai, wyoming or homeassistant)");
		if (this.micStarted) return;
		const audio = this.config.voice.audio;
		this.mic ??= new Microphone(audio.inputCommand ?? defaultInputCommand(audio.device));
		this.mic.on("audio", (samples) => {
			this.micError = undefined;
			this.enqueue(samples);
		});
		this.mic.on("error", (err) => {
			this.micError = err.message;
			this.emit("error", err);
		});
		this.mic.start();
		this.micStarted = true;
		log.info(this.wake.names.length ? `Listening for wake word: ${this.wake.names.join(", ")}` : "Microphone running (no wake word: use push-to-talk)");
	}

	async stop(): Promise<void> {
		this.mic?.stop();
		this.micStarted = false;
		this.cancel();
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
				this.trackLevel(chunk);
				await this.route(chunk).catch((err) => log.error("Audio processing failed", err));
			}
		} finally {
			this.draining = false;
		}
	}

	private trackLevel(chunk: Int16Array): void {
		if (this.listenerCount("level") === 0) return;
		this.levelPeak = Math.max(this.levelPeak, rms(chunk));
		const now = Date.now();
		if (now - this.levelAt >= 100) {
			this.emit("level", Math.round(this.levelPeak));
			this.levelPeak = 0;
			this.levelAt = now;
		}
	}

	private async route(chunk: Int16Array): Promise<void> {
		switch (this.state) {
			case "idle": {
				this.noise.update(chunk);
				if (this.muted) break;
				const hit = await this.wake.process(chunk);
				if (hit && this.state === "idle") {
					log.info(`Wake word "${hit.name}" detected (${hit.score.toFixed(2)})`);
					this.beginConversation(hit.name);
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
				if (!this.config.voice.bargeIn || !this.speech || this.muted) break;
				const hit = await this.wake.process(chunk);
				if (hit) {
					log.info("Barge-in: wake word heard while speaking");
					this.bargeIn();
				}
				break;
			}
			default:
				break;
		}
	}

	private beginConversation(wakeName: string): void {
		this.emit("wake", wakeName);
		this.turnSource = "voice";
		this.setState("listening");
		void this.conversation();
	}

	private bargeIn(): void {
		this.bargedIn = true;
		this.speech?.abort();
	}

	/**
	 * Push-to-talk: start listening on the microphone as if the wake word had been heard.
	 * While the assistant is replying to a spoken request, this interrupts it (like barge-in).
	 */
	trigger(): void {
		if (!this.micStarted) throw new Error("The microphone is not running");
		if (this.state === "speaking" && this.turnSource === "voice" && this.speech) {
			log.info("Barge-in: push-to-talk while speaking");
			this.bargeIn();
			return;
		}
		if (this.state !== "idle") throw new BusyError(`The assistant is busy (${this.state})`);
		log.info("Push-to-talk");
		this.beginConversation("manual");
	}

	/** Stop whatever is happening: speech, the agent run, listening and pending confirmations. */
	cancel(): void {
		this.cancelled = true;
		this.speech?.abort();
		this.agent.abort();
		this.confirmations.cancelAll();
		this.cancelListening();
	}

	private cancelListening(): void {
		const pending = this.recorder;
		this.recorder = undefined;
		pending?.resolve({ audio: new Int16Array(0), reason: "no-speech", durationSec: 0 });
	}

	/** Record one utterance from the microphone. */
	private listenOnce(): Promise<Utterance> {
		return new Promise((resolve) => {
			const listen = this.config.voice.listen;
			// The recorder counts audio frames; this wall-clock limit covers a microphone that delivers nothing.
			const timer = setTimeout(
				() => {
					if (this.recorder?.resolve !== done) return;
					log.warn("No audio from the microphone while listening");
					this.cancelListening();
				},
				(listen.startTimeoutSec + listen.maxSeconds + 2) * 1000,
			);
			const done = (u: Utterance) => {
				clearTimeout(timer);
				resolve(u);
			};
			this.recorder = { rec: new UtteranceRecorder(listen, this.noise.value), resolve: done };
			this.setState("listening");
		});
	}

	private async play(kind: "wake" | "done" | "error"): Promise<void> {
		if (!this.config.voice.audio.chime) return;
		await this.playChime(kind).catch((err) => log.debug("Chime failed", err));
	}

	/** Play a chime on the speaker regardless of `voice.audio.chime` (used to test audio output). */
	playChime(kind: "wake" | "done" | "error" = "wake"): Promise<void> {
		return this.speaker.play(chime(kind));
	}

	private async say(text: string, rethrow = false): Promise<void> {
		const spoken = cleanForSpeech(text);
		if (!spoken) return;
		this.speech = new AbortController();
		this.bargedIn = false;
		this.wake.reset();
		this.setState("speaking");
		try {
			await this.tts.speak(spoken, this.speaker, this.speech.signal);
		} catch (err) {
			if (!this.speech.signal.aborted) {
				log.error("Speech failed", err);
				if (rethrow) throw err;
			}
		} finally {
			this.speech = undefined;
		}
	}

	/** Transcribe audio with the configured STT (16 kHz mono). */
	async transcribe(audio: Int16Array): Promise<string> {
		if (!this.stt) throw new Error("No speech-to-text configured (voice.stt)");
		return this.stt.transcribe(audio);
	}

	private async hear(): Promise<string | undefined> {
		const utterance = await this.listenOnce();
		this.setState("thinking");
		if (utterance.reason === "no-speech") {
			log.debug("No speech detected");
			return undefined;
		}
		log.debug(`Recorded ${utterance.durationSec.toFixed(1)}s (${utterance.reason})`);
		this.lastUtterance = utterance.audio;
		this.emit("utterance", { durationSec: utterance.durationSec, reason: utterance.reason });
		const text = await this.transcribe(utterance.audio);
		if (text) this.emit("transcript", text);
		return text || undefined;
	}

	/** Run one request through the agent, publish the reply and optionally speak it. */
	private async respond(text: string, source: TurnSource, speak: boolean): Promise<AskResult> {
		this.emit("request", { text, source });
		this.setState("thinking");
		const result = await this.agent.ask(text, {
			onTextDelta: (d) => this.emit("delta", d),
			onTool: (e) => this.emit("tool", e),
		});
		if (this.cancelled) return result;
		const reply = result.error ? phrases(this.config.language).error : result.text;
		if (result.error) log.error(`Agent error: ${result.error}`);
		log.info(`${this.config.agent.name}: ${reply}`);
		this.emit("reply", reply, result);
		if (speak) await this.say(reply);
		return result;
	}

	/** One wake-word-initiated exchange, possibly spanning several follow-up turns. */
	private async conversation(): Promise<void> {
		this.cancelled = false;
		try {
			await this.play("wake");
			for (let turn = 0; turn < 10; turn++) {
				// Fetch the home's state while the user is still talking.
				this.agent.prefetch();
				const text = await this.hear();
				if (!text || this.cancelled) break;
				log.info(`You: ${text}`);

				const result = await this.respond(text, "voice", true);
				if (this.cancelled) break;
				const wantsAnswer = this.config.voice.followUp && /[?？]\s*$/.test(result.text.trim());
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

	private beginTurn(source: TurnSource): void {
		if (this.state !== "idle") throw new BusyError(`The assistant is busy (${this.state})`);
		this.turnSource = source;
		this.cancelled = false;
		this.setState("thinking");
	}

	private endTurn(): void {
		this.wake.reset();
		this.setState("idle");
	}

	/** Handle a typed request. Confirmations are answered from the panel; the reply is spoken if `speak`. */
	async runText(text: string, opts: { speak?: boolean } = {}): Promise<AskResult> {
		this.beginTurn("text");
		try {
			return await this.respond(text, "text", opts.speak ?? true);
		} finally {
			this.endTurn();
		}
	}

	/** Handle a recorded request (16 kHz mono), e.g. from the browser's microphone. */
	async runAudio(audio: Int16Array, opts: { speak?: boolean } = {}): Promise<{ transcript: string; result?: AskResult }> {
		if (!this.stt) throw new Error("No speech-to-text configured (voice.stt)");
		this.beginTurn("audio");
		try {
			this.lastUtterance = audio;
			// Fetch the home's state while speech recognition runs.
			this.agent.prefetch();
			const transcript = await this.transcribe(audio);
			if (transcript) this.emit("transcript", transcript);
			if (!transcript || this.cancelled) return { transcript };
			return { transcript, result: await this.respond(transcript, "audio", opts.speak ?? true) };
		} finally {
			this.endTurn();
		}
	}

	/** Speak a text on the device (TTS test). Errors are thrown instead of only being logged. */
	async speak(text: string): Promise<void> {
		this.beginTurn("text");
		try {
			await this.say(text, true);
		} finally {
			this.endTurn();
		}
	}

	/**
	 * Ask before running a tool that needs confirmation. The request always shows up in the panel;
	 * during spoken conversations it is also asked out loud, and the first answer wins.
	 */
	private async confirmAction(req: ConfirmRequest): Promise<boolean> {
		const ticket = this.confirmations.request(req);
		if (this.turnSource !== "voice") return (await ticket.result) === true;

		let settled = false;
		const lang = this.config.language;
		const byVoice = (async () => {
			await this.say(phrases(lang).confirm(describeAction(req.label, req.args)));
			if (settled) return undefined;
			const answer = await this.hear().catch(() => undefined);
			if (settled) return undefined;
			const ok = !!answer && isAffirmative(answer, lang);
			log.info(`Confirmation for ${req.toolName}: "${answer ?? ""}" → ${ok ? "yes" : "no"}`);
			return ok;
		})();

		const winner = await Promise.race([
			ticket.result.then((approved) => ({ voice: false, approved })),
			byVoice.then((approved) => ({ voice: true, approved })),
		]);
		settled = true;
		if (winner.voice) {
			ticket.settle(winner.approved === true, "voice");
		} else {
			// Answered from the panel (or timed out): stop asking out loud.
			this.speech?.abort();
			this.cancelListening();
		}
		this.setState("thinking");
		return winner.approved === true;
	}
}
