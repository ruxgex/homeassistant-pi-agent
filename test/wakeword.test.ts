import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { setLogLevel } from "../src/util/log.js";
import { decodeWav, toMono16k } from "../src/voice/audio/wav.js";
import { OpenWakeWord, resolveWakeModelPath, wakeModelName } from "../src/voice/wakeword/openwakeword.js";

setLogLevel("silent");

// Models are downloaded with `casa download-models` (config listing `alexa`), or point OWW_MODEL_DIR at them.
const modelDir = resolve(process.env.OWW_MODEL_DIR ?? "models");
const haveModels = ["melspectrogram.onnx", "embedding_model.onnx", "alexa_v0.1.onnx"].every((f) => existsSync(join(modelDir, f)));

/** Scores from the Python reference: `openwakeword.Model(...).predict_clip("alexa_test.wav", padding=1)`. */
const PYTHON_REFERENCE = [
	0, 0, 0, 0, 0, 0, 0, 0, 0.0001, 0, 0, 0, 0, 0, 0, 0, 0, 0.0015, 0.9938, 1, 1, 1, 1, 1, 1, 0.9971, 0.9703, 0.9995, 1, 0.9995, 0.9871, 0.98,
];

function paddedClip(): Int16Array {
	const pcm = toMono16k(decodeWav(readFileSync(new URL("./fixtures/alexa_test.wav", import.meta.url))));
	const audio = new Int16Array(16000 * 2 + pcm.length);
	audio.set(pcm, 16000);
	return audio;
}

describe("wake model resolution", () => {
	it("derives names from openWakeWord file names", () => {
		expect(wakeModelName("/x/hey_jarvis_v0.1.onnx")).toBe("hey_jarvis");
		expect(wakeModelName("./models/hey_casa.onnx")).toBe("hey_casa");
	});
	it("explains how to get a missing model", () => {
		expect(() => resolveWakeModelPath("/nonexistent", "hey_casa")).toThrow(/download-models/);
	});
});

describe.skipIf(!haveModels)("openWakeWord TypeScript port", () => {
	it("matches the Python reference scores frame by frame", async () => {
		const oww = await OpenWakeWord.create({ modelDir, models: ["alexa"], threshold: 0.5, patience: 1, cooldownSec: 0 });
		const audio = paddedClip();
		const scores: number[] = [];
		for (let i = 0; i + 1280 <= audio.length; i += 1280) {
			scores.push((await oww.scoreFrame(audio.subarray(i, i + 1280))).alexa);
		}
		expect(scores).toHaveLength(PYTHON_REFERENCE.length);
		scores.forEach((s, i) => expect(s).toBeCloseTo(PYTHON_REFERENCE[i], 3));
		await oww.close();
	});

	it("detects the wake word exactly once when audio arrives in arbitrary chunk sizes", async () => {
		const oww = await OpenWakeWord.create({ modelDir, models: ["alexa"], threshold: 0.5, patience: 2, cooldownSec: 2 });
		const audio = paddedClip();
		const detections = [];
		for (let i = 0; i < audio.length; i += 777) {
			const hit = await oww.process(audio.subarray(i, i + 777));
			if (hit) detections.push(hit);
		}
		expect(detections).toHaveLength(1);
		expect(detections[0].name).toBe("alexa");
		expect(detections[0].score).toBeGreaterThan(0.9);
		await oww.close();
	});

	it("stays quiet on silence and noise", async () => {
		const oww = await OpenWakeWord.create({ modelDir, models: ["alexa"], threshold: 0.5, patience: 1, cooldownSec: 0 });
		const noise = Int16Array.from({ length: 16000 * 3 }, (_, i) => Math.round(Math.sin(i * 0.37) * 400 + ((i * 7919) % 200) - 100));
		expect(await oww.process(noise)).toBeUndefined();
		await oww.close();
	});
});
