import type { UIMessage } from "@tanstack/ai-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, type SavedSummary } from "./api";
import { newId, Chat, textOf } from "./chat/Chat";
import { Gallery } from "./Gallery";
import { connectLive, onCustom, useLive } from "./live";
import { readPref, writePref } from "./prefs";
import { ArmedButton, NameSheet } from "./SessionControls";
import { THEMES, useTheme } from "./themes/store";
import { ThemedBackdrop } from "./themes/ThemedBackdrop";
import { ThemePage } from "./themes/ThemePage";
import { useCoarsePointer, useKeyboardInset } from "./touch";
import type { Mood } from "./themes/types";
import { Dashboard } from "./widgets/Dashboard";
import { fmtNumber, WEATHER_WORDS } from "./widgets/format";

function useHash(): string {
	const [hash, setHash] = useState(location.hash);
	useEffect(() => {
		const on = () => setHash(location.hash);
		window.addEventListener("hashchange", on);
		return () => window.removeEventListener("hashchange", on);
	}, []);
	return hash;
}

function greeting(): string {
	const h = new Date().getHours();
	return h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

const NAME_LENGTH = 40;
const RECENT_SAVES = 3;

function saveDetails(s: SavedSummary): string {
	return `${s.widgets} ${s.widgets === 1 ? "widget" : "widgets"} · ${new Date(s.savedAt).toLocaleDateString()}`;
}

/** Names to offer for a session: what's on screen, what was asked first, and when. */
function sessionNames(title: string | undefined, messages: readonly UIMessage[]): string[] {
	const first = messages.find((m) => m.role === "user");
	const asked = first ? textOf(first).trim().replace(/\s+/g, " ") : "";
	const short = asked.length > NAME_LENGTH ? `${asked.slice(0, NAME_LENGTH).replace(/\s+\S*$/, "")}…` : asked;
	const when = new Date().toLocaleString(undefined, { weekday: "long", hour: "2-digit", minute: "2-digit" });
	return [...new Set([title?.trim(), short, when].filter((n): n is string => !!n))];
}

function Icon({ d }: { d: string }) {
	return (
		<svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
			<path d={d} />
		</svg>
	);
}

const ICONS = {
	menu: "M4 8h16M4 16h16",
	fresh: "M12 5v14M5 12h14",
	save: "M6 3.5h12v17l-6-4-6 4v-17Z",
	saved: "M4 6.5h16M4 12h16M4 17.5h10",
	back: "M15 5l-7 7 7 7",
};

const SUGGESTIONS = ["Show me the living room", "Build an energy dashboard", "What's the weather like?", "Which lights are on?"];

export function App() {
	const hash = useHash();
	const [auth, setAuth] = useState<"checking" | "ok" | "login">("checking");
	const { chosen } = useTheme();
	const picking = !chosen || hash === "#themes";
	const demo = useLive((s) => s.demo);
	useEffect(() => {
		if (hash === "#components") return;
		api
			.status()
			.then(() => setAuth("ok"))
			.catch((err) => setAuth(err instanceof ApiError && err.status === 401 ? "login" : "ok"));
	}, [hash]);
	// The picker and the gallery run on a made-up home; the real one connects when they're done.
	useEffect(() => {
		if (auth === "ok" && hash !== "#components" && !picking) connectLive();
	}, [auth, hash, picking]);

	if (hash === "#components") return <Gallery />;
	if (auth === "login") return <Login onDone={() => setAuth("ok")} />;
	if (auth === "checking") return <ThemedBackdrop />;
	if (picking) return <ThemePage firstRun={!chosen} />;
	// Leaving the gallery or the picker: Home must never render the made-up home as if it were real.
	if (demo) return <ThemedBackdrop />;
	return <Home />;
}

function Home() {
	const snapshot = useLive((s) => s.snapshot);
	const connected = useLive((s) => s.connected);
	const level = useLive((s) => s.level);
	const [threadId, setThreadId] = useState(newId);
	const [speak, setSpeak] = useState(() => readPref("speak", false));
	const { id: themeId, pack } = useTheme();
	const { Presence } = pack;
	// A theme's menu switches live in prefs; changing one re-renders the backdrop, which reads them.
	const [, setOptionsChanged] = useState(0);
	const [expanded, setExpanded] = useState(false);
	const [menu, setMenu] = useState<"main" | "saves">();
	const [saves, setSaves] = useState<SavedSummary[]>();
	const [naming, setNaming] = useState<string[]>();
	const [chatting, setChatting] = useState(false);
	const touch = useCoarsePointer();
	const [restored, setRestored] = useState<UIMessage[]>();
	const transcript = useRef<readonly UIMessage[]>([]);
	const onMessages = useCallback((m: readonly UIMessage[]) => {
		transcript.current = m;
		setChatting(m.length > 0);
	}, []);
	const toast = (t: string) => window.dispatchEvent(new CustomEvent("casa:toast", { detail: t }));
	useKeyboardInset();
	// A spoken conversation isn't in the transcript, but it is a conversation.
	useEffect(
		() =>
			onCustom((name, value) => {
				if (name === "casa.transcript" || (name === "casa.request" && value?.source !== "text")) setChatting(true);
			}),
		[],
	);
	useEffect(() => {
		if (!menu) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setMenu(undefined);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [menu]);
	const newConversation = () => {
		setMenu(undefined);
		setRestored(undefined);
		setThreadId(newId());
		setExpanded(false);
		// A fresh start: stop any turn still running, or it would rebuild the screen just wiped;
		// then forget the Claude session and wipe the screen it built (widgets + title).
		api
			.cancel()
			.catch(() => undefined) // 404 without voice
			.then(() => api.reset())
			.then(() => api.removeWidget().catch(() => undefined)) // 404 when web.dashboard is off
			.then(() => toast("New conversation"))
			.catch((err) => toast((err as Error).message));
	};
	// For what's merely shown on the empty screen: a failure (saving can be switched off) isn't worth a toast.
	const syncSaves = () =>
		api
			.saves()
			.then(setSaves)
			.catch(() => undefined);
	const saveSession = (name: string) =>
		api.save(name, transcript.current).then(() => {
			setNaming(undefined);
			void syncSaves();
			toast(`Saved “${name}”`);
		});
	const refreshSaves = () =>
		api
			.saves()
			.then(setSaves)
			.catch((err) => {
				toast((err as Error).message);
				setMenu("main");
			});
	const openSaves = () => {
		setMenu("saves");
		void refreshSaves();
	};
	const loadSession = (s: SavedSummary) => {
		api
			.loadSave(s.id)
			.then((r) => {
				setRestored(r.messages as UIMessage[]);
				setThreadId(newId());
				setMenu(undefined);
				toast(`Loaded “${r.name}”`);
			})
			.catch((err) => toast((err as Error).message));
	};
	const deleteSession = (s: SavedSummary) => {
		api
			.deleteSave(s.id)
			.then(refreshSaves)
			.catch((err) => toast((err as Error).message));
	};
	const dashboard = snapshot?.dashboard;
	const widgets = dashboard?.widgets ?? [];
	const nothingYet = !widgets.length && !chatting;
	const showRecent = nothingYet && !!saves?.length;
	// biome-ignore lint/correctness/useExhaustiveDependencies: refetched each time the screen empties
	useEffect(() => {
		if (nothingYet) void syncSaves();
	}, [nothingYet]);
	const mood = (snapshot?.voice.state ?? "idle") as Mood;
	const ha = snapshot?.ha;
	const ambient = useLive((s) => s.snapshot?.ambient ?? undefined);
	const outside = ambient?.condition ? (WEATHER_WORDS[ambient.condition] ?? ambient.condition.replace(/[-_]/g, " ")) : undefined;

	useEffect(() => {
		document.title = dashboard?.title ? `${dashboard.title} · Casa` : "Casa";
	}, [dashboard?.title]);

	const status = !connected ? "offline" : ha?.configured && !ha.connected ? "degraded" : "ok";
	const ask = (t: string) => window.dispatchEvent(new CustomEvent("casa:ask", { detail: t }));

	return (
		<div className={`app ${widgets.length ? "has-widgets" : "is-empty"}`}>
			<ThemedBackdrop mood={mood} level={level} />
			<header className={`top${menu ? " menu-open" : ""}`}>
				<div className="brand">
					<h1>{dashboard?.title || "Casa"}</h1>
					{dashboard?.subtitle ? <p>{dashboard.subtitle}</p> : null}
				</div>
				<div className="top-side">
					{chatting || widgets.length ? (
						<button type="button" className="new-chat" aria-label="New conversation" onClick={newConversation}>
							<Icon d={ICONS.fresh} />
							<span>New conversation</span>
						</button>
					) : null}
					{outside || ambient?.temperature !== undefined ? (
						// The screen itself shows the weather; this says it in words, and asks for more on tap.
						<button type="button" className="outside" title="Ask about the weather" onClick={() => ask("What's the weather like?")}>
							{ambient?.temperature !== undefined ? (
								<b>
									{fmtNumber(ambient.temperature, 0)}
									{ambient.temperatureUnit?.startsWith("°") ? "°" : (ambient.temperatureUnit ?? "°")}
								</b>
							) : null}
							{outside ? <span>{outside}</span> : null}
						</button>
					) : null}
					<button type="button" className={`status ${status}`} aria-label="Menu" aria-expanded={!!menu} onClick={() => setMenu((m) => (m ? undefined : "main"))}>
						<Icon d={ICONS.menu} />
						<i />
					</button>
				</div>
				{menu ? <div className="menu-scrim" onClick={() => setMenu(undefined)} /> : null}
				{menu === "saves" ? (
					<div className="menu" role="menu" aria-label="Saved sessions">
						<div className="menu-head">
							<button type="button" aria-label="Back" onClick={() => setMenu("main")}>
								<Icon d={ICONS.back} />
							</button>
							<h2>Saved sessions</h2>
						</div>
						{!saves ? (
							<div className="menu-meta" role="status">
								Loading…
							</div>
						) : saves.length ? (
							saves.map((s) => (
								<div key={s.id} className="save-row">
									<button type="button" role="menuitem" onClick={() => loadSession(s)}>
										<span className="save-name">{s.name}</span>
										<span className="check">{saveDetails(s)}</span>
									</button>
									<ArmedButton className="save-delete" aria-label={`Delete ${s.name}`} armedLabel="Delete" onConfirm={() => deleteSession(s)}>
										×
									</ArmedButton>
								</div>
							))
						) : (
							<div className="menu-empty">
								<p>Nothing saved yet.</p>
								<p>Save a session to come back to its chat and dashboard later.</p>
							</div>
						)}
					</div>
				) : menu ? (
					<div className="menu" role="menu">
						<div className="menu-primary">
							<button type="button" role="menuitem" onClick={newConversation}>
								<Icon d={ICONS.fresh} />
								New conversation
							</button>
							<button
								type="button"
								role="menuitem"
								onClick={() => {
									setMenu(undefined);
									setNaming(sessionNames(dashboard?.title, transcript.current));
								}}
							>
								<Icon d={ICONS.save} />
								Save session…
							</button>
							<button type="button" role="menuitem" onClick={openSaves}>
								<Icon d={ICONS.saved} />
								Saved sessions…
							</button>
						</div>
						<button
							type="button"
							role="menuitemcheckbox"
							aria-checked={speak}
							onClick={() => {
								writePref("speak", !speak);
								setSpeak(!speak);
							}}
						>
							Speak replies on the device <span className="check">{speak ? "on" : "off"}</span>
						</button>
						{pack.options?.map((o) => {
							const on = readPref(o.key, o.default);
							return (
								<button
									key={o.key}
									type="button"
									role="menuitemcheckbox"
									aria-checked={on}
									onClick={() => {
										writePref(o.key, !on);
										setOptionsChanged((n) => n + 1);
									}}
								>
									{o.label} <span className="check">{on ? "on" : "off"}</span>
								</button>
							);
						})}
						<button type="button" role="menuitemcheckbox" aria-checked={snapshot?.voice.muted} onClick={() => api.mute(!snapshot?.voice.muted)}>
							Wake word <span className="check">{snapshot?.voice.muted ? "muted" : "on"}</span>
						</button>
						{widgets.length ? (
							<ArmedButton
								role="menuitem"
								armedLabel="Clear every widget?"
								onConfirm={() => {
									setMenu(undefined);
									void api.removeWidget();
								}}
							>
								Clear the dashboard
							</ArmedButton>
						) : null}
						<hr />
						<a role="menuitem" href="#themes" onClick={() => setMenu(undefined)}>
							Theme <span className="check">{THEMES.find((t) => t.id === themeId)?.name ?? "Base"}</span>
						</a>
						<a role="menuitem" href="#components" onClick={() => setMenu(undefined)}>
							Component library
						</a>
						<a role="menuitem" href="/panel">
							Diagnostics panel
						</a>
						<div className="menu-meta">
							{pack.note ? <span>{pack.note.split(":")[0]}</span> : null}
							<span>{!connected ? "reconnecting" : !ha?.configured ? "no Home Assistant" : ha.connected ? "Home Assistant live" : `Home Assistant: ${ha.error ?? "connecting"}`}</span>
						</div>
					</div>
				) : null}
			</header>

			<main>
				{widgets.length ? (
					<Dashboard widgets={widgets} />
				) : snapshot ? (
					<div className={`empty${showRecent ? " has-saves" : ""}`}>
						<button type="button" className="hero-talk" aria-label={mood === "idle" ? "Talk (device microphone)" : "Stop"} onClick={() => window.dispatchEvent(new Event("casa:talk"))}>
							<Presence className="hero-orb" mood={mood} level={level} />
						</button>
						<h2>{greeting()}.</h2>
						<p>{mood === "listening" ? "Listening…" : `${touch ? "Tap" : "Click"} the orb to talk, or type below. Ask to see something, and it appears here.`}</p>
						<div className="suggest">
							{SUGGESTIONS.map((s) => (
								<button key={s} type="button" onClick={() => ask(s)}>
									{s}
								</button>
							))}
						</div>
						{showRecent ? (
							<section className="recent" aria-labelledby="recent-title">
								<div className="recent-head">
									<h3 id="recent-title">Saved sessions</h3>
									{saves && saves.length > RECENT_SAVES ? (
										<button type="button" onClick={openSaves}>
											See all {saves.length}
										</button>
									) : null}
								</div>
								<div className="recent-list">
									{saves?.slice(0, RECENT_SAVES).map((s) => (
										<button key={s.id} type="button" onClick={() => loadSession(s)}>
											<span className="save-name">{s.name}</span>
											<span className="recent-meta">{saveDetails(s)}</span>
										</button>
									))}
								</div>
							</section>
						) : null}
					</div>
				) : null}
			</main>

			<Chat key={threadId} threadId={threadId} speak={speak} expanded={expanded} onExpand={setExpanded} initialMessages={restored} onMessages={onMessages} />
			{naming ? <NameSheet suggestions={naming} onSave={saveSession} onClose={() => setNaming(undefined)} /> : null}
			<Toasts />
		</div>
	);
}

function Toasts() {
	const [toasts, setToasts] = useState<{ id: number; text: string }[]>([]);
	useEffect(() => {
		const on = (e: Event) => {
			const id = Date.now() + Math.random();
			setToasts((t) => [...t.slice(-2), { id, text: String((e as CustomEvent).detail) }]);
			window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
		};
		window.addEventListener("casa:toast", on);
		return () => window.removeEventListener("casa:toast", on);
	}, []);
	return (
		<div className="toasts" aria-live="polite">
			{toasts.map((t) => (
				<div key={t.id} className="toast">
					{t.text}
				</div>
			))}
		</div>
	);
}

function Login({ onDone }: { onDone: () => void }) {
	const { Presence } = useTheme().pack;
	const [token, setToken] = useState("");
	const [error, setError] = useState<string>();
	const submit = (e: FormEvent) => {
		e.preventDefault();
		api
			.login(token)
			.then(onDone)
			.catch((err) => setError((err as Error).message));
	};
	return (
		<div className="app is-empty">
			<ThemedBackdrop />
			<form className="login" onSubmit={submit}>
				<Presence className="hero-orb small" />
				<input type="password" autoFocus placeholder="Password" value={token} onChange={(e) => setToken(e.target.value)} aria-label="Password" />
				{error ? <p className="error">{error}</p> : null}
			</form>
		</div>
	);
}
