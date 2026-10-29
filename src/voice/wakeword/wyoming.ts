import { createLogger } from "../../util/log.js";
import { AUDIO_FORMAT, WyomingClient } from "../wyoming/client.js";
import type { WakeDetection, WakeWordDetector } from "./types.js";

const log = createLogger("wyoming-wake");

/**
 * Streams microphone audio to a Wyoming wake word service
 * (e.g. rhasspy/wyoming-openwakeword, or the Home Assistant openWakeWord add-on on port 10400).
 */
export class WyomingWakeWord implements WakeWordDetector {
	private client?: WyomingClient;
	private connecting?: Promise<void>;
	private detection?: WakeDetection;
	private retryAt = 0;

	constructor(
		private readonly host: string,
		private readonly port: number,
		readonly names: string[],
	) {}

	private async open(): Promise<void> {
		const client = new WyomingClient(this.host, this.port);
		client.onEvent = (event) => {
			if (event.type === "detection") {
				this.detection = { name: String(event.data.name ?? "wake"), score: 1 };
			}
		};
		await client.connect();
		client.send("detect", this.names.length ? { names: this.names } : {});
		client.send("audio-start", { ...AUDIO_FORMAT, timestamp: 0 });
		this.client = client;
		log.info(`Streaming to Wyoming wake word service ${this.host}:${this.port}`);
	}

	async process(samples: Int16Array): Promise<WakeDetection | undefined> {
		if (!this.client) {
			if (Date.now() < this.retryAt) return undefined;
			this.connecting ??= this.open()
				.catch((err) => {
					log.warn(`${(err as Error).message}; retrying in 5s`);
					this.retryAt = Date.now() + 5000;
				})
				.finally(() => (this.connecting = undefined));
			await this.connecting;
			if (!this.client) return undefined;
		}
		try {
			this.client.send("audio-chunk", { ...AUDIO_FORMAT }, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
		} catch (err) {
			log.warn(`Lost wake word connection: ${(err as Error).message}`);
			this.client.close();
			this.client = undefined;
		}
		const hit = this.detection;
		if (hit) this.reset();
		return hit;
	}

	reset(): void {
		this.detection = undefined;
		// Wyoming wake services stop after a detection; start a fresh detection session.
		this.client?.close();
		this.client = undefined;
	}

	async close(): Promise<void> {
		this.client?.close();
		this.client = undefined;
	}
}
