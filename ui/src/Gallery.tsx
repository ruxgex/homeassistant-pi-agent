import { useState } from "react";
import type { WidgetKind } from "../../src/dashboard/types";
import { VOICE_STATES } from "../../src/protocol";
import { DemoHome, setDemoEntity } from "./demo";
import { useHomeState } from "./home";
import { themeName, useTheme } from "./themes/store";
import { ThemedBackdrop } from "./themes/ThemedBackdrop";
import type { Mood } from "./themes/types";
import { Dashboard } from "./widgets/Dashboard";

/**
 * In Casa every widget is a WebGL context and browsers keep about 16 alive, counting the sky and
 * the orb. Past that they drop the oldest, so the library shows its widgets a page at a time.
 */
const PAGES = ["Home", "Data and plans"] as const;
const PAGE_OF: Record<WidgetKind, (typeof PAGES)[number]> = {
	weather: "Home",
	light: "Home",
	gauge: "Home",
	climate: "Home",
	media: "Home",
	cover: "Home",
	toggle: "Home",
	scene: "Home",
	entities: "Home",
	stat: "Data and plans",
	chart: "Data and plans",
	plot: "Data and plans",
	bar: "Data and plans",
	calendar: "Data and plans",
	tasks: "Data and plans",
	timer: "Data and plans",
	note: "Data and plans",
};

/** `#components`: every widget kind in the active theme, on demo data whose values keep changing. */
export function Gallery() {
	return (
		<DemoHome>
			<Library />
		</DemoHome>
	);
}

function Library() {
	const [mood, setMood] = useState<Mood>("idle");
	const [page, setPage] = useState(0);
	const { id, pack } = useTheme();
	const widgets = useHomeState((s) => s?.dashboard.widgets) ?? [];
	const { Lab, Presence, library, note } = pack;
	const name = themeName(id);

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
						{VOICE_STATES.map((m) => (
							<button key={m} type="button" className={m === mood ? "on" : ""} onClick={() => setMood(m)}>
								{m}
							</button>
						))}
					</div>
					<Presence className="gallery-orb" mood={mood} level={mood === "listening" ? 0.5 : 0} />
				</div>
				{Lab ? <Lab mood={mood} onWeather={(state) => setDemoEntity("weather.home", { state })} /> : null}
				<div className="gallery-bar">
					<div className="seg">
						{PAGES.map((p, i) => (
							<button key={p} type="button" className={i === page ? "on" : ""} onClick={() => setPage(i)}>
								{p}
							</button>
						))}
					</div>
				</div>
				{/* A new key frees the page's contexts before the next page takes any. */}
				<Dashboard key={page} widgets={widgets.filter((w) => PAGE_OF[w.kind] === PAGES[page])} />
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
