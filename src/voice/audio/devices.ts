import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../../util/log.js";

const log = createLogger("audio");

const commandCache = new Map<string, boolean>();
export function commandExists(cmd: string): boolean {
	if (!commandCache.has(cmd)) {
		const res = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" });
		commandCache.set(cmd, res.status === 0);
	}
	return commandCache.get(cmd)!;
}

/** Default recorder producing raw 16 kHz, 16-bit, mono PCM on stdout. */
export function defaultInputCommand(device?: string): string[] {
	if (process.platform === "darwin" || (!commandExists("arecord") && commandExists("sox"))) {
		return ["sox", "-q", "-d", "-t", "raw", "-r", "16000", "-e", "signed-integer", "-b", "16", "-c", "1", "-"];
	}
	if (commandExists("arecord") || process.platform === "linux") {
		return ["arecord", "-q", "-t", "raw", "-f", "S16_LE", "-r", "16000", "-c", "1", ...(device ? ["-D", device] : []), "-"];
	}
	if (commandExists("ffmpeg")) {
		return ["ffmpeg", "-loglevel", "quiet", "-f", "dshow", "-i", `audio=${device ?? "default"}`, "-ac", "1", "-ar", "16000", "-f", "s16le", "-"];
	}
	throw new Error("No audio recorder found. Install alsa-utils (arecord) or sox, or set voice.audio.inputCommand.");
}

/**
 * Continuously captures microphone audio by running a recorder process.
 * Emits `audio` events with Int16Array chunks of 16 kHz mono samples.
 */
export class Microphone extends EventEmitter<{ audio: [Int16Array]; error: [Error] }> {
	private proc?: ChildProcess;
	private stopped = true;
	private leftover?: Buffer;
	private failures = 0;

	constructor(private readonly command: string[]) {
		super();
	}

	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.spawn();
	}

	private spawn(): void {
		const [cmd, ...args] = this.command;
		log.debug(`Starting recorder: ${this.command.join(" ")}`);
		const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
		this.proc = proc;
		const startedAt = Date.now();
		proc.stdout!.on("data", (chunk: Buffer) => {
			let buf = this.leftover ? Buffer.concat([this.leftover, chunk]) : chunk;
			const usable = buf.length - (buf.length % 2);
			this.leftover = usable < buf.length ? Buffer.from(buf.subarray(usable)) : undefined;
			buf = buf.subarray(0, usable);
			if (!buf.length) return;
			// Copy into an aligned buffer; Node's pooled Buffers may have odd byte offsets.
			const samples = new Int16Array(buf.length / 2);
			Buffer.from(samples.buffer).set(buf);
			this.emit("audio", samples);
		});
		proc.stderr!.on("data", (d: Buffer) => log.debug(`recorder: ${d.toString().trim()}`));
		proc.on("error", (err) => this.emit("error", new Error(`Recorder "${cmd}" failed: ${err.message}`)));
		proc.on("close", (code) => {
			if (this.stopped) return;
			this.failures = Date.now() - startedAt > 10000 ? 0 : this.failures + 1;
			if (this.failures > 5) {
				this.emit("error", new Error(`Recorder "${cmd}" keeps exiting (code ${code}). Check voice.audio.inputCommand / device.`));
				return;
			}
			log.warn(`Recorder exited with code ${code}, restarting`);
			setTimeout(() => !this.stopped && this.spawn(), 1000);
		});
	}

	stop(): void {
		this.stopped = true;
		this.proc?.kill();
		this.proc = undefined;
	}
}

export interface PlayOptions {
	signal?: AbortSignal;
}

/**
 * Plays audio files through a player command. `{file}` in the command is replaced with a temp file path;
 * without it the audio is piped to stdin.
 */
export class Speaker {
	constructor(private readonly command?: string[]) {}

	private resolveCommand(isWav: boolean): string[] {
		if (this.command) return this.command;
		if (process.platform === "darwin") return ["afplay", "{file}"];
		if (isWav && commandExists("aplay")) return ["aplay", "-q", "{file}"];
		if (commandExists("ffplay")) return ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", "{file}"];
		if (commandExists("mpv")) return ["mpv", "--really-quiet", "--no-video", "{file}"];
		if (!isWav && commandExists("mpg123")) return ["mpg123", "-q", "{file}"];
		if (commandExists("paplay")) return ["paplay", "{file}"];
		if (isWav) return ["aplay", "-q", "{file}"];
		throw new Error("No audio player found for this format. Install ffmpeg (ffplay), mpv or mpg123, or set voice.audio.outputCommand.");
	}

	async play(audio: Buffer, opts: PlayOptions = {}): Promise<void> {
		if (opts.signal?.aborted) return;
		const isWav = audio.toString("ascii", 0, 4) === "RIFF";
		const ext = isWav ? "wav" : audio.toString("ascii", 0, 3) === "ID3" || (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0) ? "mp3" : "audio";
		const template = this.resolveCommand(isWav);
		const usesFile = template.some((a) => a.includes("{file}"));
		let dir: string | undefined;
		let file = "";
		if (usesFile) {
			dir = mkdtempSync(join(tmpdir(), "casa-"));
			file = join(dir, `speech.${ext}`);
			writeFileSync(file, audio);
		}
		const [cmd, ...args] = template.map((a) => a.replaceAll("{file}", file));
		try {
			await new Promise<void>((resolve, reject) => {
				const proc = spawn(cmd, args, { stdio: [usesFile ? "ignore" : "pipe", "ignore", "pipe"] });
				let stderr = "";
				proc.stderr!.on("data", (d) => (stderr += d.toString()));
				const onAbort = () => proc.kill();
				opts.signal?.addEventListener("abort", onAbort, { once: true });
				proc.on("error", (err) => reject(new Error(`Player "${cmd}" failed: ${err.message}`)));
				proc.on("close", (code, sig) => {
					opts.signal?.removeEventListener("abort", onAbort);
					if (code === 0 || sig || opts.signal?.aborted) resolve();
					else reject(new Error(`Player "${cmd}" exited with ${code}: ${stderr.trim()}`));
				});
				if (!usesFile) {
					proc.stdin!.on("error", () => {});
					proc.stdin!.end(audio);
				}
			});
		} finally {
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	}
}
