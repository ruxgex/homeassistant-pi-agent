import { type CSSProperties, useEffect, useState } from "react";
import type { Widget } from "../../../src/dashboard/types";
import { DemoHome, PREVIEW_WIDGETS } from "../demo";
import { useHomeState } from "../home";
import { Dashboard } from "../widgets/Dashboard";
import { chooseTheme, endPreview, RECOMMENDED, showTheme, THEMES, type ThemeId, themeName as name, useTheme } from "./store";
import { ThemedBackdrop } from "./ThemedBackdrop";

/**
 * First run (and `#themes` from the menu): pick how Casa looks on this device. The whole screen
 * becomes the theme being tried, on a made-up home, so the preview is the real thing. Nothing is
 * kept until it's confirmed.
 */
export function ThemePage({ firstRun }: { firstRun: boolean }) {
	return (
		<DemoHome>
			<Picker firstRun={firstRun} />
		</DemoHome>
	);
}

function Picker({ firstRun }: { firstRun: boolean }) {
	const { chosen, pack } = useTheme();
	const [selected, setSelected] = useState<ThemeId>(chosen ?? RECOMMENDED);
	const [loading, setLoading] = useState<ThemeId>();
	const [failed, setFailed] = useState<string>();
	const all = useHomeState((s) => s?.dashboard.widgets);
	useEffect(() => endPreview, []);

	const tryOn = (id: ThemeId) => {
		const before = selected;
		setSelected(id);
		setFailed(undefined);
		setLoading(id);
		void showTheme(id).then((ok) => {
			setLoading((l) => (l === id ? undefined : l));
			if (ok) return;
			setSelected(before);
			setFailed(`Couldn't load ${name(id)}. Check the connection to Casa and try again.`);
		});
	};

	const confirm = () => {
		setLoading(selected);
		void chooseTheme(selected).then((ok) => {
			setLoading(undefined);
			if (!ok) setFailed(`Couldn't load ${name(selected)}. Check the connection to Casa and try again.`);
			else if (!firstRun) location.hash = "";
		});
	};

	const widgets: Widget[] = PREVIEW_WIDGETS.flatMap((id) => all?.find((w) => w.id === id) ?? []);
	const { Presence } = pack;

	return (
		<div className="app has-widgets theme-page">
			<ThemedBackdrop />
			<header className="top">
				<div className="brand">
					<h1>{firstRun ? "How should Casa look?" : "Theme"}</h1>
					<p>Try each one on this screen. It only changes this device{firstRun ? ", and you can switch later from the menu" : ""}.</p>
				</div>
				{firstRun ? null : (
					<a className="back" href="#">
						Back
					</a>
				)}
			</header>
			<main>
				<div className="theme-options" role="radiogroup" aria-label="Theme">
					{THEMES.map((t) => (
						<label key={t.id} className={`theme-option${t.id === selected ? " on" : ""}${t.id === loading ? " loading" : ""}`}>
							<input type="radio" name="theme" checked={t.id === selected} onChange={() => tryOn(t.id)} />
							<span
								className="theme-thumb"
								aria-hidden="true"
								style={{ "--thumb-page": t.colors.page, "--thumb-tile": t.colors.tile, "--thumb-tile2": t.colors.tile2, "--thumb-ink": t.colors.ink } as CSSProperties}
							>
								<i />
								<i />
								<i />
							</span>
							<span className="theme-text">
								<b>{t.name}</b>
								<span>{t.about}</span>
							</span>
						</label>
					))}
				</div>
				{failed ? (
					<p className="error theme-error" role="alert">
						{failed}
					</p>
				) : null}
				{widgets.length ? <Dashboard widgets={widgets} editable={false} /> : null}
			</main>
			<div className="dock theme-dock">
				<div className="theme-confirm">
					<div className="composer-orb">
						<Presence className="orb-mini" />
					</div>
					<span>{chosen === selected ? `${name(selected)} is your theme` : `Trying ${name(selected)}`}</span>
					<button type="button" className="theme-use" disabled={!!loading} onClick={confirm}>
						{firstRun ? `Start with ${name(selected)}` : chosen === selected ? "Done" : `Switch to ${name(selected)}`}
					</button>
				</div>
			</div>
		</div>
	);
}
