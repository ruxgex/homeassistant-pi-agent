export interface WakeDetection {
	name: string;
	score: number;
}

/** Consumes 16 kHz mono int16 audio and reports when a wake word is heard. */
export interface WakeWordDetector {
	readonly names: string[];
	/** Optional: called with per-model scores (0..1) for every analysed frame, e.g. to draw live meters. */
	onScores?: (scores: Record<string, number>) => void;
	process(samples: Int16Array): Promise<WakeDetection | undefined>;
	reset(): void;
	close(): Promise<void>;
}

/** A detector that never fires: lets the assistant run (push-to-talk, text) when no wake word engine is available. */
export class ManualWakeWord implements WakeWordDetector {
	readonly names: string[] = [];
	async process(): Promise<WakeDetection | undefined> {
		return undefined;
	}
	reset(): void {}
	async close(): Promise<void> {}
}
