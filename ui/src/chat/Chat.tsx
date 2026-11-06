import { fetchServerSentEvents, type UIMessage, useChat } from "@tanstack/ai-react";
import { type CSSProperties, type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { type Confirmation, onCustom, useLive } from "../live";
import { usePack } from "../themes/store";
import type { Mood } from "../themes/types";
import { useCoarsePointer } from "../touch";

/** crypto.randomUUID needs a secure context; the panel is often plain http on the LAN. */
export function newId(): string {
	if (isSecureContext && typeof globalThis.crypto?.randomUUID === "function") return crypto.randomUUID();
	return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** mcp__casa_ui__show_dashboard → "Building the dashboard"; mcp__homeassistant__HassTurnOn → "Turn on". */
export function toolLabel(name: string): string {
	const tool = name.split("__").pop() ?? name;
	const known: Record<string, string> = {
		show_dashboard: "Building the dashboard",
		add_widgets: "Adding widgets",
		remove_widgets: "Removing widgets",
		find_entities: "Looking around the house",
		get_dashboard: "Checking the screen",
		GetLiveContext: "Reading the house",
	};
	if (known[tool]) return known[tool];
	return tool
		.replace(/^Hass/, "")
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.replace(/_/g, " ")
		.replace(/^\w/, (c) => c.toUpperCase());
}

export function textOf(m: UIMessage): string {
	return m.parts
		.filter((p) => p.type === "text")
		.map((p) => (p as { content: string }).content)
		.join("");
}

interface ToolChip {
	id: string;
	name: string;
	done: boolean;
	error: boolean;
}

function toolsOf(messages: readonly UIMessage[], from: number): ToolChip[] {
	const chips: ToolChip[] = [];
	const results = new Map<string, boolean>();
	for (const m of messages.slice(from)) {
		for (const p of m.parts) {
			if (p.type === "tool-result") results.set(p.toolCallId, p.state === "error" || (typeof p.content === "string" && p.content.startsWith("Error:")));
		}
	}
	for (const m of messages.slice(from)) {
		for (const p of m.parts) {
			if (p.type === "tool-call") chips.push({ id: p.id, name: p.name, done: results.has(p.id) || p.state === "complete", error: results.get(p.id) === true || p.state === "error" });
		}
	}
	return chips;
}

const NO_CONFIRMATIONS: Confirmation[] = [];

interface VoiceTurn {
	user?: string;
	reply?: string;
	at: number;
}

/**
 * The only chrome: a pill with the assistant's presence and a text field, the latest exchange whispered above it,
 * and confirmations when a tool needs a yes. Runs on TanStack AI's `useChat` over AG-UI.
 */
export function Chat({
	speak,
	threadId,
	expanded,
	onExpand,
	initialMessages,
	onMessages,
}: {
	speak: boolean;
	threadId: string;
	expanded: boolean;
	onExpand: (v: boolean) => void;
	/** A restored transcript to start from (a loaded saved session). */
	initialMessages?: UIMessage[];
	/** Called whenever the transcript changes, so the app can save it. */
	onMessages?: (messages: readonly UIMessage[]) => void;
}) {
	const { Presence } = usePack();
	const connection = useMemo(() => fetchServerSentEvents("/api/agui", { headers: { "X-Casa": "1" } }), []);
	const forwardedProps = useMemo(() => ({ speak }), [speak]);
	const chat = useChat({ threadId, connection, forwardedProps, initialMessages });
	useEffect(() => onMessages?.(chat.messages), [chat.messages, onMessages]);
	const voice = useLive((s) => s.snapshot?.voice.state ?? "idle");
	const level = useLive((s) => s.level);
	const confirmations = useLive((s) => s.snapshot?.confirmations) ?? NO_CONFIRMATIONS;
	const [text, setText] = useState("");
	const [voiceTurn, setVoiceTurn] = useState<VoiceTurn>();
	const [lastActivity, setLastActivity] = useState(0);
	const [faded, setFaded] = useState(true);
	const [chatAt, setChatAt] = useState(0);
	const [talkPending, setTalkPending] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const touch = useCoarsePointer();

	// Spoken requests (wake word, push-to-talk) whisper here too.
	useEffect(
		() =>
			onCustom((name, value) => {
				if (name === "casa.request" && value?.source !== "text") setVoiceTurn({ user: value.text, at: Date.now() });
				else if (name === "casa.transcript") setVoiceTurn((v) => ({ ...v, user: value.text, at: Date.now() }));
				else if (name === "casa.reply") setVoiceTurn((v) => (v && Date.now() - v.at < 120_000 ? { ...v, reply: value.text, at: Date.now() } : v));
			}),
		[],
	);

	useEffect(() => {
		setLastActivity(Date.now());
	}, [chat.messages, voiceTurn, chat.isLoading]);
	useEffect(() => {
		setFaded(false);
		if (chat.isLoading || expanded) return;
		const t = window.setTimeout(() => setFaded(true), 14_000);
		return () => clearTimeout(t);
	}, [lastActivity, chat.isLoading, expanded]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "/" && document.activeElement?.tagName !== "INPUT") {
				e.preventDefault();
				input.current?.focus();
			}
			if (e.key === "Escape") {
				onExpand(false);
				if (chat.isLoading) chat.stop();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [chat, onExpand]);

	const send = (e?: FormEvent, value = text) => {
		e?.preventDefault();
		const t = value.trim();
		if (!t) return;
		setText("");
		setChatAt(Date.now());
		void chat.sendMessage(t);
	};

	useEffect(() => {
		const onSuggest = (e: Event) => send(undefined, (e as CustomEvent<string>).detail);
		window.addEventListener("casa:ask", onSuggest);
		return () => window.removeEventListener("casa:ask", onSuggest);
	});

	const messages = chat.messages;
	const lastUser = messages.map((m) => m.role).lastIndexOf("user");
	const showVoice = !!voiceTurn && voiceTurn.at > chatAt && !chat.isLoading;
	const user = showVoice ? voiceTurn?.user : lastUser >= 0 ? textOf(messages[lastUser]) : undefined;
	const reply = showVoice
		? voiceTurn?.reply
		: messages
				.slice(lastUser + 1)
				.filter((m) => m.role === "assistant")
				.map(textOf)
				.filter(Boolean)
				.join("\n\n");
	const tools = showVoice ? [] : toolsOf(messages, Math.max(lastUser, 0));
	const mood: Mood = chat.isLoading && voice === "idle" ? "thinking" : (voice as Mood);
	const busy = chat.isLoading || voice !== "idle";
	const fail = (err: unknown) => window.dispatchEvent(new CustomEvent("casa:toast", { detail: (err as Error).message }));
	const talkOrStop = () => {
		if (chat.isLoading) chat.stop();
		if (busy) {
			void api.cancel().catch(fail);
			return;
		}
		navigator.vibrate?.(10);
		setTalkPending(true);
		void api
			.talk()
			.catch(fail)
			.finally(() => setTalkPending(false));
	};
	// The orb on the empty screen talks too, and this is the one place that knows what a press should stop.
	useEffect(() => {
		const onTalk = () => {
			if (!talkPending) talkOrStop();
		};
		window.addEventListener("casa:talk", onTalk);
		return () => window.removeEventListener("casa:talk", onTalk);
	});
	const presence = <Presence mood={mood} level={level} className="orb-mini" />;

	return (
		<>
			{expanded ? (
				<div className="history" onClick={() => onExpand(false)}>
					<div className="history-inner" onClick={(e) => e.stopPropagation()}>
						{messages.length ? (
							messages.map((m) => {
								const t = textOf(m);
								const chips = m.parts.filter((p) => p.type === "tool-call");
								if (!t && !chips.length) return null;
								return (
									<div key={m.id} className={`h-msg ${m.role}`}>
										{chips.length ? (
											<div className="chips">
												{chips.map((p) => (
													<span key={(p as { id: string }).id} className="chip">
														{toolLabel((p as { name: string }).name)}
													</span>
												))}
											</div>
										) : null}
										{t ? <p>{t}</p> : null}
									</div>
								);
							})
						) : (
							<p className="h-empty">Nothing said yet.</p>
						)}
					</div>
				</div>
			) : null}

			<div className="dock">
				{confirmations.map((c: Confirmation) => (
					<ConfirmCard key={c.id} c={c} />
				))}

				{(user || reply || chat.error) && !expanded ? (
					<button type="button" className={`whisper ${faded ? "faded" : ""}`} onClick={() => onExpand(true)} aria-label="Show the conversation">
						{user ? <span className="w-user">{user}</span> : null}
						{tools.length ? (
							<span className="chips">
								{tools.map((t) => (
									<span key={t.id} className={`chip ${t.done ? "done" : "running"} ${t.error ? "error" : ""}`}>
										{toolLabel(t.name)}
									</span>
								))}
							</span>
						) : null}
						{reply ? <span className="w-reply">{reply}</span> : chat.isLoading ? <span className="w-reply thinking" aria-label="Thinking"><i /></span> : null}
						{chat.error ? <span className="w-reply error">{chat.error.message}</span> : null}
					</button>
				) : null}

				<form className="composer" onSubmit={send}>
					{touch ? (
						// A finger aiming for the field shouldn't start the microphone: the talk button has the job here.
						<div className="composer-orb">{presence}</div>
					) : (
						<button type="button" className="composer-orb" aria-label={busy ? "Stop" : "Talk (device microphone)"} title={busy ? "Stop" : "Talk on the device"} onClick={talkOrStop}>
							{presence}
						</button>
					)}
					<input
						ref={input}
						value={text}
						onChange={(e) => setText(e.target.value)}
						placeholder={voice === "listening" ? "Listening…" : innerWidth < 520 ? "Ask Casa…" : "Ask Casa anything, or to build a dashboard"}
						aria-label="Message"
						autoComplete="off"
						enterKeyHint="send"
					/>
					{text.trim() ? (
						<button type="submit" className="send" aria-label="Send">
							{touch ? (
								<svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
									<path d="M12 19V5M6 11l6-6 6 6" />
								</svg>
							) : (
								"↵"
							)}
						</button>
					) : touch ? (
						<button
							type="button"
							className={`talk${voice === "listening" ? " listening" : ""}${busy ? " busy" : ""}`}
							style={{ "--level": level } as CSSProperties}
							aria-label={busy ? "Stop" : "Talk (device microphone)"}
							disabled={talkPending}
							onClick={talkOrStop}
						>
							<svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
								{busy ? <rect x="7" y="7" width="10" height="10" rx="2" className="filled" /> : <path d="M12 3.5a3 3 0 0 0-3 3V12a3 3 0 0 0 6 0V6.5a3 3 0 0 0-3-3ZM5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" />}
							</svg>
						</button>
					) : null}
				</form>
			</div>
		</>
	);
}

function ConfirmCard({ c }: { c: Confirmation }) {
	const [busy, setBusy] = useState(false);
	const answer = (approve: boolean) => {
		setBusy(true);
		void api.confirm(c.id, approve).catch(() => setBusy(false));
	};
	const args = c.args && typeof c.args === "object" ? Object.values(c.args as Record<string, unknown>).filter((v) => typeof v === "string" || typeof v === "number") : [];
	return (
		<div className="confirm" role="alertdialog" aria-label="Confirm action">
			<div>
				<b>{c.label || toolLabel(c.toolName)}</b>
				{args.length ? <span>{args.join(" · ")}</span> : null}
			</div>
			<div className="confirm-actions">
				<button type="button" disabled={busy} onClick={() => answer(false)}>
					Decline
				</button>
				<button type="button" className="primary" disabled={busy} onClick={() => answer(true)}>
					Allow
				</button>
			</div>
		</div>
	);
}
