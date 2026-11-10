import { LIVE_CONTEXT_TOOL } from "../homeassistant/types.js";

const HOME_STATE_TAG = "home_state";
const HOME_STATE = new RegExp(`<${HOME_STATE_TAG}>[\\s\\S]*?</${HOME_STATE_TAG}>\\s*`, "g");

/** A user message from `buildUserMessage` without its snapshot of the home. */
export function stripHomeState(message: string): string {
	return message.replace(HOME_STATE, "");
}

/** Voice replies are spoken; text replies are read. */
export type AgentMode = "voice" | "text";

export interface PromptOptions {
	name: string;
	language: string;
	mode: AgentMode;
	/** Instructions and prompts published by MCP servers. */
	serverContext?: { server: string; text: string }[];
	instructions?: string;
	/** Replaces the built-in base prompt; server context and instructions are still appended. */
	override?: string;
}

function languageName(code: string): string {
	try {
		return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
	} catch {
		return code;
	}
}

/**
 * The system prompt. It holds nothing that changes between requests (the time and the home's
 * state travel with each message), so a Claude process can be started long before it is used and
 * the prompt stays cacheable.
 */
export function buildSystemPrompt(opts: PromptOptions): string {
	const base =
		opts.override ??
		[
			`You are ${opts.name}, a helpful home assistant that controls a smart home through Home Assistant and other connected tools.`,
			"",
			"Guidelines:",
			"- Use the available tools to look up device states and to control devices. Never claim an action happened unless a tool call succeeded.",
			`- Refer to devices, areas and floors by the names the user uses. If you are unsure which device is meant or what its state is, read the live state first (e.g. ${LIVE_CONTEXT_TOOL}) instead of guessing.`,
			"- Act right away on clear requests. Ask one short clarifying question only when a request is ambiguous or could be unsafe.",
			"- Group related changes into as few tool calls as possible (e.g. turn off a whole area instead of each light).",
			"- If a tool fails, or the user declines an action, say so briefly and suggest what they can do.",
			"- If a request is not about the home, answer it helpfully anyway.",
		].join("\n");

	const style =
		opts.mode === "voice"
			? [
					"Your replies are spoken aloud by a text-to-speech engine:",
					"- Answer in one or two short, natural sentences. For successful actions a brief confirmation is enough (e.g. \"Done, the kitchen lights are off.\").",
					"- Plain text only: no markdown, lists, emojis, URLs or entity IDs. Write numbers and units the way they are spoken.",
					"- End with a question only when you genuinely need an answer from the user; the microphone reopens after questions.",
				].join("\n")
			: "Keep replies brief and to the point.";

	const sections = [
		base,
		style,
		`Always reply in ${languageName(opts.language)} (${opts.language}), regardless of the language of tool output.`,
		[
			"How requests arrive:",
			"- Each user message starts with the current date and time.",
			`- It may include <${HOME_STATE_TAG}>, a snapshot of Home Assistant's live context taken just before the request. Use it to resolve device names and to answer questions about states; call ${LIVE_CONTEXT_TOOL} only if you need fresher data, for example to check the result of an action.`,
			"- It may include <handled_by_home_assistant>: earlier requests that Home Assistant's own intent matcher already carried out. Treat them as part of this conversation.",
			"- The user's words follow in <request>.",
		].join("\n"),
	];
	if (opts.instructions?.trim()) sections.push(`Additional instructions:\n${opts.instructions.trim()}`);
	const ctx = (opts.serverContext ?? []).filter((c) => c.text.trim());
	if (ctx.length) {
		sections.push(
			["Context provided by connected tool servers:", ...ctx.map((c) => `<server name="${c.server}">\n${c.text.trim()}\n</server>`)].join(
				"\n",
			),
		);
	}
	return sections.join("\n\n");
}

export interface UserMessageOptions {
	text: string;
	now?: Date;
	/** Home Assistant GetLiveContext output. */
	liveContext?: string;
	/** Exchanges the Home Assistant fast path handled since Claude's last turn. */
	handled?: { request: string; reply: string }[];
}

/** The message sent to Claude for one request: time, home state, recent fast-path exchanges, then the request. */
export function buildUserMessage(opts: UserMessageOptions): string {
	const now = opts.now ?? new Date();
	const when = now.toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short" });
	const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const parts = [`Current date and time: ${when} (${tz}).`];
	if (opts.liveContext?.trim()) parts.push(`<${HOME_STATE_TAG}>\n${opts.liveContext.trim()}\n</${HOME_STATE_TAG}>`);
	if (opts.handled?.length) {
		parts.push(
			`<handled_by_home_assistant>\n${opts.handled.map((h) => `User: ${h.request}\nHome Assistant: ${h.reply}`).join("\n\n")}\n</handled_by_home_assistant>`,
		);
	}
	parts.push(`<request>\n${opts.text}\n</request>`);
	return parts.join("\n\n");
}

/** A reply that asks the user something; voice mode reopens the microphone after one (see the prompt). */
export function endsWithQuestion(reply: string): boolean {
	return /[?？]\s*$/.test(reply);
}
