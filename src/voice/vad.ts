import type { ListenConfig } from "../config/schema.js";
import { rms } from "./audio/wav.js";

const SAMPLE_RATE = 16000;
const FRAME = 480; // 30 ms
const PREROLL_FRAMES = 10; // 300 ms of audio kept before speech onset

/** Tracks ambient loudness so the speech threshold adapts to the room. */
export class NoiseFloor {
	private level = 0;

	update(samples: Int16Array): void {
		for (let i = 0; i + FRAME <= samples.length; i += FRAME) {
			const e = rms(samples.subarray(i, i + FRAME));
			// Fall quickly, rise slowly: speech bursts barely move the estimate.
			this.level = this.level === 0 ? e : e < this.level ? this.level * 0.9 + e * 0.1 : this.level * 0.995 + e * 0.005;
		}
	}

	get value(): number {
		return this.level;
	}
}

export type EndReason = "silence" | "max-length" | "no-speech";

export interface Utterance {
	audio: Int16Array;
	reason: EndReason;
	durationSec: number;
}

/**
 * Energy-based end-of-utterance detector. Feed microphone audio after the wake word;
 * `feed` returns the utterance once the speaker stops (or limits are hit).
 */
export class UtteranceRecorder {
	private frames: Int16Array[] = [];
	private preroll: Int16Array[] = [];
	private pending = new Int16Array(0);
	private speechFrames = 0;
	private silenceFrames = 0;
	private totalFrames = 0;
	private started = false;
	readonly threshold: number;

	constructor(
		private readonly cfg: ListenConfig,
		noiseFloor = 0,
	) {
		this.threshold = Math.max(cfg.minEnergy, noiseFloor * cfg.energyRatio);
	}

	feed(samples: Int16Array): Utterance | undefined {
		const all = new Int16Array(this.pending.length + samples.length);
		all.set(this.pending);
		all.set(samples, this.pending.length);
		let offset = 0;
		for (; offset + FRAME <= all.length; offset += FRAME) {
			const frame = all.slice(offset, offset + FRAME);
			const result = this.feedFrame(frame);
			if (result) return result;
		}
		this.pending = all.slice(offset);
		return undefined;
	}

	private feedFrame(frame: Int16Array): Utterance | undefined {
		this.totalFrames++;
		const loud = rms(frame) >= this.threshold;
		const frameSec = FRAME / SAMPLE_RATE;

		if (!this.started) {
			this.preroll.push(frame);
			if (this.preroll.length > PREROLL_FRAMES) this.preroll.shift();
			this.speechFrames = loud ? this.speechFrames + 1 : 0;
			// Require ~90 ms of consecutive energy to count as speech onset (ignores clicks).
			if (this.speechFrames >= 3) {
				this.started = true;
				this.frames.push(...this.preroll);
				this.preroll = [];
			} else if (this.totalFrames * frameSec >= this.cfg.startTimeoutSec) {
				return this.finish("no-speech");
			}
			return undefined;
		}

		this.frames.push(frame);
		this.silenceFrames = loud ? 0 : this.silenceFrames + 1;
		if (this.silenceFrames * frameSec >= this.cfg.silenceSec) return this.finish("silence");
		if (this.frames.length * frameSec >= this.cfg.maxSeconds) return this.finish("max-length");
		return undefined;
	}

	private finish(reason: EndReason): Utterance {
		const len = this.frames.reduce((n, f) => n + f.length, 0);
		const audio = new Int16Array(len);
		let o = 0;
		for (const f of this.frames) {
			audio.set(f, o);
			o += f.length;
		}
		return { audio, reason, durationSec: len / SAMPLE_RATE };
	}
}
