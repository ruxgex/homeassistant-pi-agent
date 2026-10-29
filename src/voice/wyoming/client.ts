import { connect, type Socket } from "node:net";

export interface WyomingEvent {
	type: string;
	data: Record<string, any>;
	payload?: Buffer;
}

const PROTOCOL_VERSION = "1.5.4";

/** Encode one Wyoming event: a JSON header line, then optional JSON data and binary payload. */
export function encodeEvent(type: string, data?: Record<string, unknown>, payload?: Buffer): Buffer {
	const dataBuf = data && Object.keys(data).length ? Buffer.from(JSON.stringify(data), "utf8") : undefined;
	const header: Record<string, unknown> = { type, version: PROTOCOL_VERSION };
	if (dataBuf) header.data_length = dataBuf.length;
	if (payload?.length) header.payload_length = payload.length;
	return Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`, "utf8"), ...(dataBuf ? [dataBuf] : []), ...(payload?.length ? [payload] : [])]);
}

/** Incremental decoder for a Wyoming byte stream. Handles both inline `data` and `data_length` framing. */
export class WyomingDecoder {
	private buf: Buffer = Buffer.alloc(0);

	push(chunk: Buffer): WyomingEvent[] {
		this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
		const events: WyomingEvent[] = [];
		for (;;) {
			const nl = this.buf.indexOf(0x0a);
			if (nl < 0) break;
			const header = JSON.parse(this.buf.subarray(0, nl).toString("utf8")) as {
				type: string;
				data?: Record<string, unknown>;
				data_length?: number;
				payload_length?: number;
			};
			const dataLen = header.data_length ?? 0;
			const payloadLen = header.payload_length ?? 0;
			const total = nl + 1 + dataLen + payloadLen;
			if (this.buf.length < total) break;
			let data = header.data ?? {};
			if (dataLen) data = { ...data, ...JSON.parse(this.buf.subarray(nl + 1, nl + 1 + dataLen).toString("utf8")) };
			const payload = payloadLen ? Buffer.from(this.buf.subarray(nl + 1 + dataLen, total)) : undefined;
			events.push({ type: header.type, data, payload });
			this.buf = this.buf.subarray(total);
		}
		return events;
	}
}

/** A single TCP connection to a Wyoming service (openWakeWord, faster-whisper, piper, ...). */
export class WyomingClient {
	private socket?: Socket;
	private decoder = new WyomingDecoder();
	private queue: WyomingEvent[] = [];
	private waiters: { resolve: (e: WyomingEvent) => void; reject: (e: Error) => void }[] = [];
	private closedError?: Error;
	onEvent?: (event: WyomingEvent) => void;

	constructor(
		readonly host: string,
		readonly port: number,
	) {}

	async connect(timeoutMs = 5000): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			const socket = connect({ host: this.host, port: this.port });
			const timer = setTimeout(() => {
				socket.destroy();
				reject(new Error(`Wyoming ${this.host}:${this.port}: connection timed out`));
			}, timeoutMs);
			socket.once("connect", () => {
				clearTimeout(timer);
				resolve();
			});
			socket.once("error", (err) => {
				clearTimeout(timer);
				reject(new Error(`Wyoming ${this.host}:${this.port}: ${err.message}`));
			});
			socket.on("data", (chunk) => {
				for (const event of this.decoder.push(chunk)) this.dispatch(event);
			});
			socket.on("close", () => this.fail(new Error(`Wyoming ${this.host}:${this.port}: connection closed`)));
			socket.on("error", (err) => this.fail(err));
			this.socket = socket;
		});
	}

	private dispatch(event: WyomingEvent): void {
		if (this.onEvent) {
			this.onEvent(event);
			return;
		}
		const waiter = this.waiters.shift();
		if (waiter) waiter.resolve(event);
		else this.queue.push(event);
	}

	private fail(err: Error): void {
		this.closedError ??= err;
		for (const w of this.waiters.splice(0)) w.reject(err);
	}

	send(type: string, data?: Record<string, unknown>, payload?: Buffer): void {
		if (!this.socket || this.closedError) throw this.closedError ?? new Error("Wyoming client not connected");
		this.socket.write(encodeEvent(type, data, payload));
	}

	next(timeoutMs = 30000): Promise<WyomingEvent> {
		const queued = this.queue.shift();
		if (queued) return Promise.resolve(queued);
		if (this.closedError) return Promise.reject(this.closedError);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiters = this.waiters.filter((w) => w.resolve !== done);
				reject(new Error(`Wyoming ${this.host}:${this.port}: timed out waiting for a response`));
			}, timeoutMs);
			const done = (e: WyomingEvent) => {
				clearTimeout(timer);
				resolve(e);
			};
			this.waiters.push({
				resolve: done,
				reject: (err) => {
					clearTimeout(timer);
					reject(err);
				},
			});
		});
	}

	/** Wait for an event of one of the given types, skipping others. */
	async waitFor(types: string[], timeoutMs = 30000): Promise<WyomingEvent> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const event = await this.next(Math.max(1, deadline - Date.now()));
			if (types.includes(event.type)) return event;
			if (event.type === "error") throw new Error(`Wyoming error: ${event.data.text ?? JSON.stringify(event.data)}`);
		}
	}

	close(): void {
		this.socket?.destroy();
		this.socket = undefined;
	}
}

export const AUDIO_FORMAT = { rate: 16000, width: 2, channels: 1 } as const;
