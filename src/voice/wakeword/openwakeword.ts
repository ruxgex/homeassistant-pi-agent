import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { InferenceSession as OrtSession } from "onnxruntime-node";
import { createLogger } from "../../util/log.js";
import type { WakeDetection, WakeWordDetector } from "./types.js";

const log = createLogger("openwakeword");

/** openWakeWord operates on 80 ms frames of 16 kHz, 16-bit mono audio. */
export const OWW_FRAME_SAMPLES = 1280;
const MEL_BINS = 32;
const EMBEDDING_WINDOW = 76; // mel frames per embedding (~775 ms)
const EMBEDDING_DIM = 96;
const MEL_CONTEXT_SAMPLES = 160 * 3; // extra samples fed to the melspectrogram for continuity
const MEL_BUFFER_MAX = 10 * 97; // ~10 s of mel frames
const FEATURE_BUFFER_MAX = 120; // ~10 s of embeddings
const WARMUP_PREDICTIONS = 5;

type Ort = typeof import("onnxruntime-node");

let ortPromise: Promise<Ort> | undefined;
async function loadOrt(): Promise<Ort> {
	ortPromise ??= import("onnxruntime-node").catch((err) => {
		ortPromise = undefined;
		throw new Error(
			`openWakeWord needs the optional dependency onnxruntime-node (${(err as Error).message}). ` +
				`Install it with "npm install onnxruntime-node", or use voice.wakeWord.engine: wyoming.`,
		);
	});
	return ortPromise;
}

export interface OpenWakeWordOptions {
	/** Directory holding melspectrogram.onnx, embedding_model.onnx and named wake word models. */
	modelDir: string;
	/** Model names (e.g. `hey_jarvis`) resolved in modelDir, or paths to .onnx files. */
	models: string[];
	threshold: number;
	patience: number;
	/** Seconds to ignore audio after a detection. */
	cooldownSec: number;
}

interface WakeModel {
	name: string;
	session: OrtSession;
	inputName: string;
	/** Number of embedding frames the classifier looks at (usually 16 ≈ 1.28 s). */
	frames: number;
	predictions: number;
	streak: number;
}

/** Resolve `hey_jarvis` to e.g. `<dir>/hey_jarvis_v0.1.onnx`, or pass a path through. */
export function resolveWakeModelPath(modelDir: string, nameOrPath: string): string {
	if (nameOrPath.endsWith(".tflite")) {
		throw new Error(
			`${nameOrPath}: the built-in engine needs the .onnx version of openWakeWord models. ` +
				`Convert it (python -m tf2onnx.convert --tflite model.tflite --output model.onnx) or use voice.wakeWord.engine: wyoming.`,
		);
	}
	if (nameOrPath.endsWith(".onnx") || nameOrPath.includes("/")) {
		if (!existsSync(nameOrPath)) throw new Error(`Wake word model not found: ${nameOrPath}`);
		return nameOrPath;
	}
	const files = existsSync(modelDir) ? readdirSync(modelDir).filter((f) => f.endsWith(".onnx")) : [];
	const exact = files.find((f) => f === `${nameOrPath}.onnx`);
	const versioned = files.filter((f) => f.startsWith(`${nameOrPath}_v`)).sort();
	const hit = exact ?? versioned[versioned.length - 1];
	if (!hit) {
		throw new Error(`Wake word model "${nameOrPath}" not found in ${modelDir}. Run "casa download-models" or point to a .onnx file.`);
	}
	return join(modelDir, hit);
}

export function wakeModelName(path: string): string {
	return basename(path, ".onnx").replace(/_v\d+(\.\d+)*$/, "");
}

/** Small deterministic PRNG so the warm-up noise (and therefore scores) are reproducible. */
function lcg(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

/**
 * Native TypeScript port of openWakeWord's streaming pipeline:
 * audio → melspectrogram (ONNX) → speech embeddings (ONNX) → per-wake-word classifiers (ONNX).
 * Mirrors `openwakeword.utils.AudioFeatures` and `openwakeword.Model.predict` so stock and
 * custom-trained openWakeWord models (e.g. "hey casa") work unmodified.
 */
export class OpenWakeWord implements WakeWordDetector {
	private rawBuffer = new Float32Array(0);
	private melBuffer: Float32Array[] = [];
	private features: Float32Array[] = [];
	private initialFeatures: Float32Array[] = [];
	private pending = new Int16Array(0);
	private cooldownFrames = 0;
	onScores?: (scores: Record<string, number>) => void;

	private constructor(
		private readonly ort: Ort,
		private readonly melSession: OrtSession,
		private readonly embSession: OrtSession,
		private readonly models: WakeModel[],
		private readonly opts: OpenWakeWordOptions,
	) {}

	static async create(opts: OpenWakeWordOptions): Promise<OpenWakeWord> {
		const ort = await loadOrt();
		const sessionOpts: OrtSession.SessionOptions = { intraOpNumThreads: 1, interOpNumThreads: 1, executionProviders: ["cpu"] };
		const shared = (name: string) => {
			const p = join(opts.modelDir, name);
			if (!existsSync(p)) throw new Error(`Missing ${p}. Run "casa download-models" to fetch the openWakeWord feature models.`);
			return ort.InferenceSession.create(p, sessionOpts);
		};
		const [melSession, embSession] = await Promise.all([shared("melspectrogram.onnx"), shared("embedding_model.onnx")]);

		const models: WakeModel[] = [];
		for (const ref of opts.models) {
			const path = resolveWakeModelPath(opts.modelDir, ref);
			const session = await ort.InferenceSession.create(path, sessionOpts);
			const meta = session.inputMetadata[0];
			const dims = meta && meta.isTensor ? meta.shape : [];
			const frames = typeof dims[1] === "number" && dims[1] > 0 ? dims[1] : 16;
			models.push({ name: wakeModelName(path), session, inputName: session.inputNames[0], frames, predictions: 0, streak: 0 });
			log.info(`Loaded wake word "${wakeModelName(path)}" (${path}, ${frames} frames)`);
		}
		if (models.length === 0) throw new Error("No wake word models configured");

		const detector = new OpenWakeWord(ort, melSession, embSession, models, opts);
		await detector.initFeatureBuffer();
		return detector;
	}

	get names(): string[] {
		return this.models.map((m) => m.name);
	}

	/** Like openWakeWord, seed the feature history with embeddings of 4 s of low-level noise. */
	private async initFeatureBuffer(): Promise<void> {
		const rand = lcg(1234);
		const noise = new Float32Array(16000 * 4);
		for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(rand() * 2000) - 1000;
		const mel = await this.melspectrogram(noise);
		const windows: Float32Array[] = [];
		for (let i = 0; i + EMBEDDING_WINDOW <= mel.length; i += 8) windows.push(flatten(mel.slice(i, i + EMBEDDING_WINDOW)));
		this.initialFeatures = await this.embed(windows);
		this.reset();
	}

	reset(): void {
		this.rawBuffer = new Float32Array(0);
		this.melBuffer = Array.from({ length: EMBEDDING_WINDOW }, () => new Float32Array(MEL_BINS).fill(1));
		this.features = this.initialFeatures.slice();
		this.pending = new Int16Array(0);
		for (const m of this.models) {
			m.predictions = 0;
			m.streak = 0;
		}
	}

	private async melspectrogram(samples: Float32Array): Promise<Float32Array[]> {
		const input = new this.ort.Tensor("float32", samples, [1, samples.length]);
		const out = await this.melSession.run({ [this.melSession.inputNames[0]]: input });
		const tensor = out[this.melSession.outputNames[0]];
		const data = tensor.data as Float32Array;
		const frames = data.length / MEL_BINS;
		const rows: Float32Array[] = [];
		for (let f = 0; f < frames; f++) {
			const row = new Float32Array(MEL_BINS);
			// Same affine transform openWakeWord applies to match Google's speech_embedding frontend.
			for (let b = 0; b < MEL_BINS; b++) row[b] = data[f * MEL_BINS + b] / 10 + 2;
			rows.push(row);
		}
		return rows;
	}

	private async embed(windows: Float32Array[]): Promise<Float32Array[]> {
		if (windows.length === 0) return [];
		const batch = new Float32Array(windows.length * EMBEDDING_WINDOW * MEL_BINS);
		windows.forEach((w, i) => batch.set(w, i * EMBEDDING_WINDOW * MEL_BINS));
		const input = new this.ort.Tensor("float32", batch, [windows.length, EMBEDDING_WINDOW, MEL_BINS, 1]);
		const out = await this.embSession.run({ [this.embSession.inputNames[0]]: input });
		const data = out[this.embSession.outputNames[0]].data as Float32Array;
		return windows.map((_, i) => data.slice(i * EMBEDDING_DIM, (i + 1) * EMBEDDING_DIM));
	}

	/** Process one 1280-sample frame; returns per-model scores (0..1). */
	async scoreFrame(frame: Int16Array): Promise<Record<string, number>> {
		// Append to the raw buffer, keeping just enough context for the next melspectrogram.
		const keep = OWW_FRAME_SAMPLES + MEL_CONTEXT_SAMPLES;
		const merged = new Float32Array(Math.min(this.rawBuffer.length + frame.length, keep));
		const fromOld = merged.length - frame.length;
		merged.set(this.rawBuffer.subarray(this.rawBuffer.length - fromOld), 0);
		for (let i = 0; i < frame.length; i++) merged[fromOld + i] = frame[i];
		this.rawBuffer = merged;

		this.melBuffer.push(...(await this.melspectrogram(this.rawBuffer)));
		if (this.melBuffer.length > MEL_BUFFER_MAX) this.melBuffer.splice(0, this.melBuffer.length - MEL_BUFFER_MAX);

		const window = flatten(this.melBuffer.slice(-EMBEDDING_WINDOW));
		this.features.push(...(await this.embed([window])));
		if (this.features.length > FEATURE_BUFFER_MAX) this.features.splice(0, this.features.length - FEATURE_BUFFER_MAX);

		const scores: Record<string, number> = {};
		for (const m of this.models) {
			const feats = flatten(this.features.slice(-m.frames));
			const input = new this.ort.Tensor("float32", feats, [1, m.frames, EMBEDDING_DIM]);
			const out = await m.session.run({ [m.inputName]: input });
			let score = (out[m.session.outputNames[0]].data as Float32Array)[0] ?? 0;
			// openWakeWord zeroes the first predictions while buffers fill with real audio.
			if (m.predictions < WARMUP_PREDICTIONS) score = 0;
			m.predictions++;
			scores[m.name] = score;
		}
		return scores;
	}

	/** Feed arbitrary-length audio; returns a detection when a wake word fires. */
	async process(samples: Int16Array): Promise<WakeDetection | undefined> {
		const all = new Int16Array(this.pending.length + samples.length);
		all.set(this.pending);
		all.set(samples, this.pending.length);
		let offset = 0;
		let detection: WakeDetection | undefined;
		for (; offset + OWW_FRAME_SAMPLES <= all.length; offset += OWW_FRAME_SAMPLES) {
			const scores = await this.scoreFrame(all.subarray(offset, offset + OWW_FRAME_SAMPLES));
			this.onScores?.(scores);
			if (this.cooldownFrames > 0) {
				this.cooldownFrames--;
				continue;
			}
			for (const m of this.models) {
				const score = scores[m.name];
				m.streak = score >= this.opts.threshold ? m.streak + 1 : 0;
				if (!detection && m.streak >= this.opts.patience) detection = { name: m.name, score };
			}
			if (detection) {
				offset += OWW_FRAME_SAMPLES;
				break;
			}
		}
		this.pending = all.slice(offset);
		if (detection) {
			log.debug(`Detected ${detection.name} (${detection.score.toFixed(3)})`);
			this.reset();
			this.cooldownFrames = Math.ceil((this.opts.cooldownSec * 16000) / OWW_FRAME_SAMPLES);
		}
		return detection;
	}

	async close(): Promise<void> {
		await Promise.all([this.melSession, this.embSession, ...this.models.map((m) => m.session)].map((s) => s.release().catch(() => {})));
	}
}

function flatten(rows: Float32Array[]): Float32Array {
	const width = rows[0]?.length ?? 0;
	const out = new Float32Array(rows.length * width);
	rows.forEach((r, i) => out.set(r, i * width));
	return out;
}
