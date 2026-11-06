import { useState } from "react";
import { useDemoHome } from "./demo";
import { useLive, type Widget } from "./live";
import { THEMES, useTheme } from "./themes/store";
import { ThemedBackdrop } from "./themes/ThemedBackdrop";
import type { Mood } from "./themes/types";
import { Dashboard } from "./widgets/Dashboard";

const MOODS: Mood[] = ["idle", "listening", "thinking", "speaking"];

/**
 * In Casa every widget is a WebGL context and browsers keep about 16 alive, counting the sky and
 * the orb. Past that they drop the oldest, so the library shows its widgets a page at a time.
 */
const PAGES: { name: string; kinds: readonly Widget["kind"][] }[] = [
	{ name: "Home", kinds: ["weather", "light", "gauge", "climate", "media", "cover", "toggle", "scene", "entities"] },
	{ name: "Data and plans", kinds: ["stat", "chart", "plot", "bar", "calendar", "tasks", "timer", "note"] },
];

/** `#components`: every widget kind in the active theme, on demo data whose values keep changing. */
export function Gallery() {
	const [mood, setMood] = useState<Mood>("idle");
	const [page, setPage] = useState(0);
	const { id, pack } = useTheme();
	const snapshot = useLive((s) => s.snapshot);
	useDemoHome();
	const { Lab, Presence, library, note } = pack;
	const name = THEMES.find((t) => t.id === id)?.name ?? "Base";

	return (
		<div className="app has-widgets gallery">
			{Lab ? null : <ThemedBackdrop mood={mood} />}
			<header className="top">
				<div className="brand">
					<h1>Component library</h1>
					<p>{note ? `${name} · ${note}` : `${name} · every widget on demo data`}</p>
				</div>
				<a className="back" href="#">
					Back
				</a>
			</header>
			<main>
				<div className="gallery-bar">
					<div className="seg">
						{MOODS.map((m) => (
							<button key={m} type="button" className={m === mood ? "on" : ""} onClick={() => setMood(m)}>
								{m}
							</button>
						))}
					</div>
					<Presence className="gallery-orb" mood={mood} level={mood === "listening" ? 0.5 : 0} />
				</div>
				{Lab ? <Lab mood={mood} /> : null}
				<div className="gallery-bar">
					<div className="seg">
						{PAGES.map((p, i) => (
							<button key={p.name} type="button" className={i === page ? "on" : ""} onClick={() => setPage(i)}>
								{p.name}
							</button>
						))}
					</div>
				</div>
				{/* A new key frees the page's contexts before the next page takes any. */}
				{snapshot ? <Dashboard key={page} widgets={snapshot.dashboard.widgets.filter((w) => PAGES[page].kinds.includes(w.kind))} demo onRemove={() => {}} /> : null}
				{library ? (
					<ul className="library">
						{library.map((c) => (
							<li key={c.name}>
								<b>{c.name}</b>
								<span>{c.about}</span>
							</li>
						))}
					</ul>
				) : null}
			</main>
		</div>
	);
}
