import { createWriteStream, existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const OWW_RELEASE = "https://github.com/dscripka/openWakeWord/releases/download/v0.5.1";

/** Feature extractors every openWakeWord model needs. */
export const OWW_FEATURE_MODELS = ["melspectrogram.onnx", "embedding_model.onnx"];

/** Pre-trained wake words published with openWakeWord. */
export const OWW_STOCK_MODELS: Record<string, string> = {
	alexa: "alexa_v0.1.onnx",
	hey_jarvis: "hey_jarvis_v0.1.onnx",
	hey_mycroft: "hey_mycroft_v0.1.onnx",
	hey_rhasspy: "hey_rhasspy_v0.1.onnx",
};

async function download(url: string, dest: string): Promise<void> {
	const res = await fetch(url, { redirect: "follow" });
	if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}): ${url}`);
	const tmp = `${dest}.part`;
	await pipeline(Readable.fromWeb(res.body as any), createWriteStream(tmp));
	renameSync(tmp, dest);
}

/** Fetch the openWakeWord feature models plus any stock wake words referenced by name. */
export async function downloadWakeModels(modelDir: string, names: string[], log: (msg: string) => void = console.log): Promise<void> {
	mkdirSync(modelDir, { recursive: true });
	const files = [...OWW_FEATURE_MODELS];
	for (const name of names) {
		if (name.includes("/") || name.endsWith(".onnx")) continue;
		const file = OWW_STOCK_MODELS[name];
		if (file) files.push(file);
		else log(`"${name}" is not a stock openWakeWord model; train it (see README) and place ${name}.onnx in ${modelDir}`);
	}
	for (const file of files) {
		const dest = join(modelDir, file);
		if (existsSync(dest)) {
			log(`✓ ${file} (already present)`);
			continue;
		}
		log(`↓ ${file}`);
		await download(`${OWW_RELEASE}/${file}`, dest);
	}
}
