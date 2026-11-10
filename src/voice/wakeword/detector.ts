import type { Config } from "../../config/schema.js";
import { OpenWakeWord } from "./openwakeword.js";
import type { WakeWordDetector } from "./types.js";
import { WyomingWakeWord } from "./wyoming.js";

export async function createWakeWordDetector(config: Config): Promise<WakeWordDetector> {
	const ww = config.voice.wakeWord;
	if (ww.engine === "wyoming") {
		const w = ww.wyoming;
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
