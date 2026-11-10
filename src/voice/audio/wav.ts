/** Casa records, detects and transcribes speech as mono 16-bit PCM at this rate. */
export const SAMPLE_RATE = 16000;

/** The bytes of PCM samples, without copying. */
export function pcmBytes(samples: Int16Array): Buffer {
	return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

const MIME_TYPES = { wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", mp3: "audio/mpeg" } as const;
export type AudioFormat = keyof typeof MIME_TYPES;

/** The container of an audio file, from its first bytes. */
export function audioFormat(buf: Buffer): AudioFormat | undefined {
	const head = buf.toString("ascii", 0, 4);
	if (head === "RIFF") return "wav";
	if (head === "OggS") return "ogg";
	if (head === "fLaC") return "flac";
	if (head.startsWith("ID3") || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return "mp3";
	return undefined;
}

export function audioMimeType(buf: Buffer): string {
	const format = audioFormat(buf);
	return format ? MIME_TYPES[format] : "application/octet-stream";
}

export interface PcmAudio {
	sampleRate: number;
	channels: number;
	/** Bytes per sample (2 for 16-bit). */
	width: number;
	data: Buffer;
}

export function encodeWav(pcm: Buffer | Int16Array, sampleRate = SAMPLE_RATE, channels = 1, width = 2): Buffer {
	const data = Buffer.isBuffer(pcm) ? pcm : pcmBytes(pcm);
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + data.length, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(channels, 22);
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * channels * width, 28);
	header.writeUInt16LE(channels * width, 32);
	header.writeUInt16LE(width * 8, 34);
	header.write("data", 36);
	header.writeUInt32LE(data.length, 40);
	return Buffer.concat([header, data]);
}

/** Parse a PCM WAV file (walks chunks, so LIST/fact chunks before `data` are fine). */
export function decodeWav(buf: Buffer): PcmAudio {
	if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("Not a WAV file");
	let offset = 12;
	let fmt: { channels: number; sampleRate: number; width: number } | undefined;
	while (offset + 8 <= buf.length) {
		const id = buf.toString("ascii", offset, offset + 4);
		let size = buf.readUInt32LE(offset + 4);
		const body = offset + 8;
		if (id === "fmt ") {
			fmt = { channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), width: buf.readUInt16LE(body + 14) / 8 };
		} else if (id === "data") {
			if (!fmt) throw new Error("WAV data chunk before fmt chunk");
			// Streamed WAVs may carry a placeholder size; clamp to what we actually have.
			if (size === 0 || size === 0xffffffff || body + size > buf.length) size = buf.length - body;
			return { ...fmt, data: buf.subarray(body, body + size) };
		}
		offset = body + size + (size % 2);
	}
	throw new Error("WAV file has no data chunk");
}

/** Convert 16-bit PCM to mono at SAMPLE_RATE using channel averaging and linear interpolation. */
export function toMono16k(audio: PcmAudio): Int16Array {
	if (audio.width !== 2) throw new Error(`Only 16-bit audio is supported (got ${audio.width * 8}-bit)`);
	const frames = audio.data.length / (2 * audio.channels);
	const mono = new Float32Array(frames);
	for (let i = 0; i < frames; i++) {
		let sum = 0;
		for (let c = 0; c < audio.channels; c++) sum += audio.data.readInt16LE((i * audio.channels + c) * 2);
		mono[i] = sum / audio.channels;
	}
	if (audio.sampleRate === SAMPLE_RATE) return Int16Array.from(mono, (v) => Math.round(v));
	const ratio = audio.sampleRate / SAMPLE_RATE;
	const out = new Int16Array(Math.floor(frames / ratio));
	for (let i = 0; i < out.length; i++) {
		const pos = i * ratio;
		const i0 = Math.floor(pos);
		const i1 = Math.min(i0 + 1, frames - 1);
		const t = pos - i0;
		out[i] = Math.round(mono[i0] * (1 - t) + mono[i1] * t);
	}
	return out;
}

/** A short two-tone chime played when the wake word is detected (and a falling one on errors). */
export function chime(kind: "wake" | "done" | "error" = "wake", sampleRate = 22050): Buffer {
	const notes = kind === "wake" ? [880, 1320] : kind === "done" ? [1320, 880] : [440, 330];
	const noteSamples = Math.floor(sampleRate * 0.09);
	const pcm = new Int16Array(noteSamples * notes.length);
	notes.forEach((freq, n) => {
		for (let i = 0; i < noteSamples; i++) {
			const env = Math.min(1, i / 200, (noteSamples - i) / 600);
			pcm[n * noteSamples + i] = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 9000 * env);
		}
	});
	return encodeWav(pcm, sampleRate);
}

export function rms(samples: Int16Array): number {
	if (samples.length === 0) return 0;
	let sum = 0;
	for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
	return Math.sqrt(sum / samples.length);
}
