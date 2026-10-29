export interface WakeDetection {
	name: string;
	score: number;
}

/** Consumes 16 kHz mono int16 audio and reports when a wake word is heard. */
export interface WakeWordDetector {
	readonly names: string[];
	process(samples: Int16Array): Promise<WakeDetection | undefined>;
	reset(): void;
	close(): Promise<void>;
}
