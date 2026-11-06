import { useState } from "react";
import { useDemoHome } from "./demo";
import { useLive } from "./live";
import { THEMES, useTheme } from "./themes/store";
import { ThemedBackdrop } from "./themes/ThemedBackdrop";
import type { Mood } from "./themes/types";
import { Dashboard } from "./widgets/Dashboard";

const MOODS: Mood[] = ["idle", "listening", "thinking", "speaking"];

/** `#components`: every widget kind in the active theme, on demo data whose values keep changing. */
export function Gallery() {
	const [mood, setMood] = useState<Mood>("idle");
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
				{snapshot ? <Dashboard widgets={snapshot.dashboard.widgets} demo onRemove={() => {}} /> : null}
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
