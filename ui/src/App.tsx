import type { UIMessage } from "@tanstack/ai-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { useAmbientSky } from "./ambient";
import { ApiError, api, type SavedSummary } from "./api";
import { newId, Chat } from "./chat/Chat";
import { Aurora, HTML_MODE, type Mood, Orb, Skybox } from "./components";
import { Gallery } from "./Gallery";
import { connectLive, useLive } from "./live";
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

function readPref(key: string, fallback: boolean): boolean {
	try {
		const v = localStorage.getItem(`casa.${key}`);
		return v === null ? fallback : v === "1";
	} catch {
		return fallback;
	}
}

function writePref(key: string, value: boolean) {
	try {
		localStorage.setItem(`casa.${key}`, value ? "1" : "0");
	} catch {
		// private mode
	}
}

function greeting(): string {
	const h = new Date().getHours();
	return h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

const SUGGESTIONS = ["Show me the living room", "Build an energy dashboard", "What's the weather like?", "Which lights are on?"];

export function App() {
	const hash = useHash();
	const [auth, setAuth] = useState<"checking" | "ok" | "login">("checking");
	useEffect(() => {
		if (hash === "#components") return;
		api
			.status()
			.then(() => setAuth("ok"))
			.catch((err) => setAuth(err instanceof ApiError && err.status === 401 ? "login" : "ok"));
	}, [hash]);
	useEffect(() => {
		if (auth === "ok" && hash !== "#components") connectLive();
	}, [auth, hash]);

	if (hash === "#components") return <Gallery />;
	if (auth === "login") return <Login onDone={() => setAuth("ok")} />;
	if (auth === "checking") return <Backdrop />;
	return <Home />;
}

/**
 * Behind everything: the live sky outside (time of day, season, weather), or, with the menu's
 * "Live sky" off, the older lamp-lit room that only the weather tints.
 */
function Backdrop({ mood = "idle", level = 0, lamp = !readPref("sky", true) }: { mood?: Mood; level?: number; lamp?: boolean }) {
	const { sky, env } = useAmbientSky();
	return lamp ? <Aurora className="backdrop" mood={mood} level={level} sky={sky} /> : <Skybox className="backdrop" mood={mood} level={level} sky={sky} env={env} />;
}

function Home() {
	const snapshot = useLive((s) => s.snapshot);
	const connected = useLive((s) => s.connected);
	const level = useLive((s) => s.level);
	const [threadId, setThreadId] = useState(newId);
	const [speak, setSpeak] = useState(() => readPref("speak", false));
	const [liveSky, setLiveSky] = useState(() => readPref("sky", true));
	const [expanded, setExpanded] = useState(false);
	const [menu, setMenu] = useState(false);
	const [saves, setSaves] = useState<SavedSummary[]>();
	const [restored, setRestored] = useState<UIMessage[]>();
	const transcript = useRef<readonly UIMessage[]>([]);
	const onMessages = useCallback((m: readonly UIMessage[]) => {
		transcript.current = m;
	}, []);
	const toast = (t: string) => window.dispatchEvent(new CustomEvent("casa:toast", { detail: t }));
	const newConversation = () => {
		setRestored(undefined);
		setThreadId(newId());
		setExpanded(false);
		// A fresh start: forget the Claude session and wipe the screen it built (widgets + title).
		api
			.reset()
			.then(() => api.removeWidget().catch(() => undefined)) // 404 when web.dashboard is off
			.then(() => toast("New conversation"))
			.catch((err) => toast((err as Error).message));
	};
	const saveSession = () => {
		const name = window.prompt("Name this session", dashboard?.title || new Date().toLocaleString());
		if (!name?.trim()) return;
		api
			.save(name.trim(), transcript.current)
			.then(() => toast(`Saved “${name.trim()}”`))
			.catch((err) => toast((err as Error).message));
	};
	const openSaves = () => {
		api
			.saves()
			.then(setSaves)
			.catch((err) => toast((err as Error).message));
	};
	const loadSession = (s: SavedSummary) => {
		api
			.loadSave(s.id)
			.then((r) => {
				setRestored(r.messages as UIMessage[]);
				setThreadId(newId());
				setSaves(undefined);
				toast(`Loaded “${r.name}”`);
			})
			.catch((err) => toast((err as Error).message));
	};
	const deleteSession = (s: SavedSummary) => {
		if (!window.confirm(`Delete “${s.name}”?`)) return;
		api
			.deleteSave(s.id)
			.then(openSaves)
			.catch((err) => toast((err as Error).message));
	};
	const dashboard = snapshot?.dashboard;
	const widgets = dashboard?.widgets ?? [];
	const mood = (snapshot?.voice.state ?? "idle") as Mood;
	const ha = snapshot?.ha;
	const { ambient } = useAmbientSky();
	const outside = ambient?.condition ? (WEATHER_WORDS[ambient.condition] ?? ambient.condition.replace(/[-_]/g, " ")) : undefined;

	useEffect(() => {
		document.title = dashboard?.title ? `${dashboard.title} · Casa` : "Casa";
	}, [dashboard?.title]);

	const status = !connected ? "offline" : ha?.configured && !ha.connected ? "degraded" : "ok";
	const ask = (t: string) => window.dispatchEvent(new CustomEvent("casa:ask", { detail: t }));

	return (
		<div className={`app ${widgets.length ? "has-widgets" : "is-empty"}`}>
			<Backdrop mood={mood} level={level} lamp={!liveSky} />
			<header className="top">
				<div className="brand">
					<h1>{dashboard?.title || "Casa"}</h1>
					{dashboard?.subtitle ? <p>{dashboard.subtitle}</p> : null}
				</div>
				<div className="top-side">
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
					<button type="button" className={`status ${status}`} aria-label="Menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
						<i />
					</button>
				</div>
				{menu ? (
					<div className="menu" role="menu" onClick={() => !saves && setMenu(false)}>
						{saves ? (
							<>
								<button type="button" role="menuitem" onClick={() => setSaves(undefined)}>
									← Back
								</button>
								<hr />
								{saves.length ? (
									saves.map((s) => (
										<div key={s.id} className="save-row">
											<button type="button" role="menuitem" onClick={() => loadSession(s)}>
												<span>{s.name}</span>
												<span className="check">
													{s.widgets} widgets · {new Date(s.savedAt).toLocaleDateString()}
												</span>
											</button>
											<button type="button" aria-label={`Delete ${s.name}`} onClick={() => deleteSession(s)}>
												×
											</button>
										</div>
									))
								) : (
									<div className="menu-meta">Nothing saved yet.</div>
								)}
							</>
						) : (
							<>
						<button type="button" role="menuitem" onClick={newConversation}>
							New conversation
						</button>
						<button type="button" role="menuitem" onClick={saveSession}>
							Save this session…
						</button>
						<button
							type="button"
							role="menuitem"
							onClick={(e) => {
								e.stopPropagation();
								openSaves();
							}}
						>
							Saved sessions…
						</button>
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
						<button
							type="button"
							role="menuitemcheckbox"
							aria-checked={liveSky}
							onClick={() => {
								writePref("sky", !liveSky);
								setLiveSky(!liveSky);
							}}
						>
							Live sky backdrop <span className="check">{liveSky ? "on" : "off"}</span>
						</button>
						<button type="button" role="menuitemcheckbox" aria-checked={snapshot?.voice.muted} onClick={() => api.mute(!snapshot?.voice.muted)}>
							Wake word <span className="check">{snapshot?.voice.muted ? "muted" : "on"}</span>
						</button>
						{widgets.length ? (
							<button type="button" role="menuitem" onClick={() => api.removeWidget()}>
								Clear the dashboard
							</button>
						) : null}
						<hr />
						<a role="menuitem" href="#components">
							Component library
						</a>
						<a role="menuitem" href="/panel">
							Diagnostics panel
						</a>
						<div className="menu-meta">
							<span>{HTML_MODE === "html-in-canvas" ? "html-in-canvas" : "WebGL overlay"}</span>
							<span>{!connected ? "reconnecting" : !ha?.configured ? "no Home Assistant" : ha.connected ? "Home Assistant live" : `Home Assistant: ${ha.error ?? "connecting"}`}</span>
						</div>
							</>
						)}
					</div>
				) : null}
			</header>

			<main>
				{widgets.length ? (
					<Dashboard widgets={widgets} />
				) : snapshot ? (
					<div className="empty">
						<Orb className="hero-orb" mood={mood} level={level} />
						<h2>{greeting()}.</h2>
						<p>Ask for anything. Ask to see something, and it appears here.</p>
						<div className="suggest">
							{SUGGESTIONS.map((s) => (
								<button key={s} type="button" onClick={() => ask(s)}>
									{s}
								</button>
							))}
						</div>
					</div>
				) : null}
			</main>

			<Chat key={threadId} threadId={threadId} speak={speak} expanded={expanded} onExpand={setExpanded} initialMessages={restored} onMessages={onMessages} />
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
			<Backdrop />
			<form className="login" onSubmit={submit}>
				<Orb className="hero-orb small" />
				<input type="password" autoFocus placeholder="Password" value={token} onChange={(e) => setToken(e.target.value)} aria-label="Password" />
				{error ? <p className="error">{error}</p> : null}
			</form>
		</div>
	);
}
