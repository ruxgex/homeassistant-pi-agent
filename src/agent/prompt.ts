export interface PromptOptions {
	name: string;
	language: string;
	mode: "voice" | "text";
	now?: Date;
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

export function buildSystemPrompt(opts: PromptOptions): string {
	const now = opts.now ?? new Date();
	const when = now.toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short" });
	const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;

	const base =
		opts.override ??
		[
			`You are ${opts.name}, a helpful home assistant that controls a smart home through Home Assistant and other connected tools.`,
			"",
			"Guidelines:",
			"- Use the available tools to look up device states and to control devices. Never claim an action happened unless a tool call succeeded.",
			"- Refer to devices, areas and floors by the names the user uses. If you are unsure which device is meant or what its state is, read the live state first (e.g. GetLiveContext) instead of guessing.",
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
		`Current date and time: ${when} (${tz}).`,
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
