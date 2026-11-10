import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { ConfirmHandler } from "../src/agent/backend.js";
import type { AskResult, HomeAgent } from "../src/agent/home-agent.js";
import { buildConfig } from "../src/config/load.js";
import { setLogLevel } from "../src/util/log.js";
import type { Microphone, Speaker } from "../src/voice/audio/devices.js";
import { decodeWav, encodeWav, toMono16k } from "../src/voice/audio/wav.js";
import { describeAction, isAffirmative } from "../src/voice/i18n.js";
import type { VoiceState } from "../src/protocol.js";
import { VoicePipeline } from "../src/voice/pipeline.js";
import { HomeAssistantLanguage, regionalLanguage } from "../src/voice/language.js";
import { WyomingStt } from "../src/voice/stt.js";
import { cleanForSpeech, type TextToSpeech, WyomingTts } from "../src/voice/tts.js";
import { UtteranceRecorder } from "../src/voice/vad.js";
import type { WakeDetection, WakeWordDetector } from "../src/voice/wakeword/types.js";
import { WyomingDecoder, encodeEvent, type WyomingEvent } from "../src/voice/wyoming/client.js";

setLogLevel("silent");

const tone = (seconds: number, amp = 3000) => Int16Array.from({ length: Math.round(16000 * seconds) }, (_, i) => Math.round(Math.sin(i * 0.2) * amp));
const silence = (seconds: number) => new Int16Array(Math.round(16000 * seconds));

describe("wav", () => {
	it("round-trips PCM and resamples to 16 kHz mono", () => {
		const pcm = Int16Array.from([0, 1000, -1000, 32767, -32768, 5]);
		const decoded = decodeWav(encodeWav(pcm, 16000));
		expect(Array.from(toMono16k(decoded))).toEqual(Array.from(pcm));
		const stereo48k = new Int16Array(48000 * 2).fill(100);
		expect(toMono16k(decodeWav(encodeWav(stereo48k, 48000, 2))).length).toBe(16000);
	});
});

describe("UtteranceRecorder", () => {
	const cfg = { maxSeconds: 5, startTimeoutSec: 1, silenceSec: 0.5, energyRatio: 3, minEnergy: 300 };

	it("captures speech and ends after trailing silence", () => {
		const rec = new UtteranceRecorder(cfg, 50);
		expect(rec.feed(silence(0.3))).toBeUndefined();
		expect(rec.feed(tone(1))).toBeUndefined();
		const u = rec.feed(silence(1));
		expect(u?.reason).toBe("silence");
		expect(u!.durationSec).toBeGreaterThan(1.3);
		expect(u!.durationSec).toBeLessThan(2);
	});

	it("gives up when nobody speaks", () => {
		expect(new UtteranceRecorder(cfg).feed(silence(1.5))?.reason).toBe("no-speech");
	});

	it("caps the utterance length", () => {
		expect(new UtteranceRecorder(cfg).feed(tone(6))?.reason).toBe("max-length");
	});
});

describe("speech helpers", () => {
	it("expands bare language codes for Home Assistant", () => {
		expect(regionalLanguage("it")).toBe("it-IT");
		expect(regionalLanguage("en")).toBe("en-US");
		expect(regionalLanguage("de-CH")).toBe("de-CH");
		expect(regionalLanguage("it_IT")).toBe("it_IT");
	});

	it("uses whichever language form Home Assistant's engine accepts, and remembers it", async () => {
		const engine = (accepts: string, refusal = 415) => {
			const sent: string[] = [];
			return { sent, request: async (language: string) => (sent.push(language), new Response("{}", { status: language === accepts ? 200 : refusal })) };
		};

		// Wyoming's faster-whisper lists bare codes, so it never sees a regional one.
		const bare = engine("it");
		const forBare = new HomeAssistantLanguage("it");
		expect((await forBare.send(bare.request)).ok).toBe(true);
		expect(bare.sent).toEqual(["it"]);

		// Home Assistant Cloud refuses the bare code once.
		const cloud = engine("it-IT");
		const forCloud = new HomeAssistantLanguage("it");
		expect((await forCloud.send(cloud.request)).ok).toBe(true);
		expect((await forCloud.send(cloud.request)).ok).toBe(true);
		expect(cloud.sent).toEqual(["it", "it-IT", "it-IT"]);

		// TTS refuses with a 400.
		const tts = engine("en-US", 400);
		expect((await new HomeAssistantLanguage("en").send(tts.request)).ok).toBe(true);

		// Other failures aren't about the language.
		const down = engine("none", 500);
		expect((await new HomeAssistantLanguage("it").send(down.request)).status).toBe(500);
		expect(down.sent).toEqual(["it"]);

		// Nothing else to try, and the answer that comes back is the engine's.
		const neither = engine("none");
		const forNeither = new HomeAssistantLanguage("it");
		expect((await forNeither.send(neither.request)).status).toBe(415);
		expect(neither.sent).toEqual(["it", "it-IT"]);
		await forNeither.send(neither.request);
		expect(neither.sent).toEqual(["it", "it-IT", "it", "it-IT"]);
	});

	it("cleans markdown for TTS", () => {
		expect(cleanForSpeech("**Done!** The *kitchen* lights are off 💡 see [docs](http://x.y)")).toBe("Done! The kitchen lights are off see docs");
	});
	it("understands yes/no answers in several languages", () => {
		expect(isAffirmative("Yes, please", "en")).toBe(true);
		expect(isAffirmative("No, don't", "en")).toBe(false);
		expect(isAffirmative("Sì, procedi", "it-IT")).toBe(true);
		expect(isAffirmative("No, lascia stare", "it")).toBe(false);
		expect(isAffirmative("mmm", "en")).toBe(false);
	});
	it("describes Assist actions", () => {
		expect(describeAction("HassTurnOff", { name: "front door" })).toBe("turn off front door");
	});
});

describe("Wyoming", () => {
	let server: Server | undefined;
	afterEach(() => server?.close());

	async function serve(handler: (event: WyomingEvent, send: (t: string, d?: object, p?: Buffer) => void) => void): Promise<number> {
		server = createServer((socket) => {
			const decoder = new WyomingDecoder();
			const send = (t: string, d?: object, p?: Buffer) => socket.write(encodeEvent(t, d as Record<string, unknown>, p));
			socket.on("data", (chunk) => decoder.push(chunk).forEach((e) => handler(e, send)));
		});
		await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
		return (server!.address() as AddressInfo).port;
	}

	it("decodes inline data and split frames", () => {
		const d = new WyomingDecoder();
		const legacy = Buffer.from(`${JSON.stringify({ type: "transcript", data: { text: "hi" } })}\n`);
		const modern = encodeEvent("audio-chunk", { rate: 16000 }, Buffer.from([1, 2, 3, 4]));
		const all = Buffer.concat([legacy, modern]);
		const events = [...d.push(all.subarray(0, 30)), ...d.push(all.subarray(30))];
		expect(events.map((e) => e.type)).toEqual(["transcript", "audio-chunk"]);
		expect(events[0].data.text).toBe("hi");
		expect(events[1].data.rate).toBe(16000);
		expect([...events[1].payload!]).toEqual([1, 2, 3, 4]);
	});

	it("transcribes through a Wyoming ASR service", async () => {
		let bytes = 0;
		let language = "";
		const port = await serve((e, send) => {
			if (e.type === "transcribe") language = e.data.language;
			if (e.type === "audio-chunk") bytes += e.payload?.length ?? 0;
			if (e.type === "audio-stop") send("transcript", { text: " spegni le luci " });
		});
		const stt = new WyomingStt({ provider: "wyoming", host: "127.0.0.1", port }, "it-IT");
		expect(await stt.transcribe(tone(0.5))).toBe("spegni le luci");
		expect(bytes).toBe(16000);
		expect(language).toBe("it");
	});

	it("synthesizes through a Wyoming TTS service", async () => {
		const port = await serve((e, send) => {
			if (e.type !== "synthesize") return;
			send("audio-start", { rate: 22050, width: 2, channels: 1 });
			send("audio-chunk", { rate: 22050, width: 2, channels: 1 }, Buffer.alloc(441 * 2));
			send("audio-chunk", { rate: 22050, width: 2, channels: 1 }, Buffer.alloc(441 * 2));
			send("audio-stop");
		});
		const wav = decodeWav(await new WyomingTts({ provider: "wyoming", host: "127.0.0.1", port }).synthesize("ciao"));
		expect(wav.sampleRate).toBe(22050);
		expect(wav.data.length).toBe(441 * 4);
	});
});

/** Fake wake word engine: fires on frames whose first sample is the magic marker. */
class MarkerWake implements WakeWordDetector {
	names = ["hey_casa"];
	async process(samples: Int16Array): Promise<WakeDetection | undefined> {
		return samples[0] === 12345 ? { name: "hey_casa", score: 0.99 } : undefined;
	}
	reset() {}
	async close() {}
}

describe("VoicePipeline", () => {
	function setup(replies: string[], transcripts: string[], onAsk?: (agent: HomeAgent) => Promise<void>) {
		const config = buildConfig({ voice: { stt: { provider: "wyoming" }, audio: { chime: false }, listen: { startTimeoutSec: 1, silenceSec: 0.3 } } });
		const asked: string[] = [];
		const spoken: string[] = [];
		const states: VoiceState[] = [];
		const agent = {
			confirm: undefined as ConfirmHandler | undefined,
			setConfirmHandler(handler: ConfirmHandler) {
				this.confirm = handler;
			},
			ask: async (text: string): Promise<AskResult> => {
				asked.push(text);
				await onAsk?.(agent);
				return { text: replies.shift() ?? "ok", model: "faux/x", toolCalls: [] };
			},
			abort() {},
			prefetch() {},
		} as unknown as HomeAgent;
		const tts: TextToSpeech = { speak: async (text) => void spoken.push(text) };
		const stt = { transcribe: async () => transcripts.shift() ?? "" };
		const pipeline = new VoicePipeline({
			config,
			agent,
			wake: new MarkerWake(),
			stt,
			tts,
			microphone: {} as Microphone,
			speaker: { play: async () => {} } as unknown as Speaker,
		});
		pipeline.on("state", (s) => states.push(s));
		return { pipeline, asked, spoken, states, agent };
	}

	const waitFor = async (cond: () => boolean) => {
		for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
		expect(cond()).toBe(true);
	};

	const say = (p: VoicePipeline) => {
		p.enqueue(tone(0.6));
		p.enqueue(silence(0.6));
	};

	it("runs wake word → STT → agent → TTS and goes back to idle", async () => {
		const { pipeline, asked, spoken, states } = setup(["Done, the lights are off."], ["turn off the lights"]);
		pipeline.enqueue(silence(0.2));
		const wake = silence(0.08);
		wake[0] = 12345;
		pipeline.enqueue(wake);
		await waitFor(() => pipeline.currentState === "listening");
		say(pipeline);
		await waitFor(() => spoken.length === 1 && pipeline.currentState === "idle");
		expect(asked).toEqual(["turn off the lights"]);
		expect(spoken).toEqual(["Done, the lights are off."]);
		expect(states).toEqual(["listening", "thinking", "speaking", "idle"]);
	});

	it("keeps listening without the wake word when the agent asks a question", async () => {
		const { pipeline, asked, spoken } = setup(["Which room?", "Okay, kitchen lights off."], ["turn off the lights", "the kitchen"]);
		const wake = silence(0.08);
		wake[0] = 12345;
		pipeline.enqueue(wake);
		await waitFor(() => pipeline.currentState === "listening");
		say(pipeline);
		await waitFor(() => spoken.length === 1);
		await waitFor(() => pipeline.currentState === "listening");
		say(pipeline);
		await waitFor(() => spoken.length === 2 && pipeline.currentState === "idle");
		expect(asked).toEqual(["turn off the lights", "the kitchen"]);
	});

	it("returns to idle when nothing is said after the wake word", async () => {
		const { pipeline, asked } = setup([], []);
		const wake = silence(0.08);
		wake[0] = 12345;
		pipeline.enqueue(wake);
		await waitFor(() => pipeline.currentState === "listening");
		pipeline.enqueue(silence(1.2));
		await waitFor(() => pipeline.currentState === "idle");
		expect(asked).toEqual([]);
	});

	const wakeFrame = () => {
		const wake = silence(0.08);
		wake[0] = 12345;
		return wake;
	};

	it("ignores the wake word while muted", async () => {
		const { pipeline } = setup([], []);
		pipeline.setMuted(true);
		pipeline.enqueue(wakeFrame());
		await new Promise((r) => setTimeout(r, 30));
		expect(pipeline.currentState).toBe("idle");
		pipeline.setMuted(false);
		pipeline.enqueue(wakeFrame());
		await waitFor(() => pipeline.currentState === "listening");
	});

	it("handles typed requests and refuses to overlap them", async () => {
		let release!: () => void;
		const { pipeline, spoken } = setup(["Done."], [], () => new Promise<void>((r) => (release = r)));
		const run = pipeline.runText("lights off", { speak: true });
		expect(pipeline.currentState).toBe("thinking");
		await expect(pipeline.runText("again")).rejects.toThrow(/busy/);
		release();
		expect((await run).text).toBe("Done.");
		expect(spoken).toEqual(["Done."]);
		expect(pipeline.currentState).toBe("idle");
	});

	it("lets the panel answer a spoken confirmation", async () => {
		let approved: boolean | undefined;
		const { pipeline, spoken } = setup(["ok"], ["turn off the lights"], async (agent) => {
			approved = await (agent as unknown as { confirm: ConfirmHandler }).confirm({ toolName: "HassTurnOff", label: "HassTurnOff", args: { name: "lights" } });
		});
		pipeline.confirmations.on("request", (c) => setTimeout(() => pipeline.confirmations.answer(c.id, true), 20));
		pipeline.enqueue(wakeFrame());
		await waitFor(() => pipeline.currentState === "listening");
		say(pipeline);
		await waitFor(() => approved !== undefined);
		expect(approved).toBe(true);
		expect(spoken[0]).toBe("Should I turn off lights?");
		await waitFor(() => pipeline.currentState === "idle");
	});
});
