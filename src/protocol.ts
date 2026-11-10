/**
 * What Casa's server and its web app say to each other, beyond the dashboard and Home Assistant
 * data. No runtime imports: the web app shares this file.
 */
import type { Dashboard } from "./dashboard/types.js";
import type { EntityState } from "./homeassistant/types.js";

export type VoiceState = "idle" | "listening" | "thinking" | "speaking";

/** Where a request came from: the microphone (wake word / push-to-talk), typed text, or uploaded audio. */
export type TurnSource = "voice" | "text" | "audio";

/** A tool call that needs the user's yes. */
export interface ConfirmRequest {
	toolName: string;
	label: string;
	server?: string;
	args: unknown;
}

export interface Confirmation extends ConfirmRequest {
	id: string;
	createdAt: number;
	expiresAt: number;
}

/**
 * The weather outside, reduced to what the web app needs to set its atmosphere: the whole
 * screen (backdrop and every card) shows it, not just a weather widget.
 */
export interface Ambient {
	/** Home Assistant weather condition (sunny, rainy, …); absent when only the sun is known. */
	condition?: string;
	/** Whether the sun is up (sun.sun); absent when unknown, and the browser uses its clock. */
	day?: boolean;
	temperature?: number;
	temperatureUnit?: string;
	humidity?: number;
	windSpeed?: number;
	windSpeedUnit?: string;
	/** Degrees the wind blows from. */
	windBearing?: number;
	/** Cloud cover in percent, when the weather integration reports it. */
	cloudCoverage?: number;
	/**
	 * The home's location (Home Assistant's config) to 0.1°, about 10 km: enough for the sky to
	 * place the sun and moon and know the season, no more.
	 */
	latitude?: number;
	longitude?: number;
	/** The sun's position from sun.sun, sent only when the location is unknown. */
	sunElevation?: number;
	sunAzimuth?: number;
}

/** The state every screen shares, kept in sync with AG-UI `STATE_SNAPSHOT` / `STATE_DELTA` (`GET /api/live`). */
export interface LiveSnapshot {
	dashboard: Dashboard;
	entities: Record<string, EntityState>;
	ambient: Ambient | null;
	voice: { state: VoiceState; muted: boolean };
	confirmations: Confirmation[];
	ha: { configured: boolean; connected: boolean; error?: string };
}

/** `GET /api/status`. */
export interface Status {
	name: string;
	version: string;
	language: string;
	startedAt: number;
	state: VoiceState;
	muted: boolean;
	micActive: boolean;
	micError?: string;
	wakeWords: string[];
	wakeWord: { engine: string; threshold: number; models: string[] };
	stt: string | null;
	tts: string;
	model: string;
	busy: boolean;
	/** Models worth offering in a model picker. */
	models: string[];
	tools: number;
	mcp: { name: string; connected: boolean; tools: number; error?: string }[];
	confirmations: Confirmation[];
	logLevel: string;
	auth: boolean;
}

/** The AG-UI `CUSTOM` events on `GET /api/live`: things that happen, not state. */
export interface CustomEvents {
	/** Microphone loudness, 0 (room noise) to 1 (loud speech), on a log scale. */
	"casa.level": { level: number };
	/** A request started; `source` says how it arrived. */
	"casa.request": { text: string; source: TurnSource };
	/** What speech recognition heard. */
	"casa.transcript": { text: string };
	"casa.reply": { text: string };
}

/** The loudness `casa.level` reports for a microphone RMS (16-bit samples). */
export function micLevel(rms: number): number {
	return Math.min(1, Math.max(0, (Math.log10(Math.max(1, rms)) - 2) / 2.3));
}

/** Starts the text of a tool result that is an error, in the AG-UI stream. */
export const TOOL_ERROR_PREFIX = "Error: ";

/** Header every POST to the API carries; browsers can't add it cross-site without CORS. */
export const CSRF_HEADER = { name: "X-Casa", value: "1" } as const;

/** Longest name a saved session may have. */
export const SAVE_NAME_MAX = 80;

export const VOICE_STATES: readonly VoiceState[] = ["idle", "listening", "thinking", "speaking"];
