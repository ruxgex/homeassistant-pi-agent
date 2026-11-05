import { type CSSProperties, type PointerEvent as RPointerEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { isDaytime, useClockDay } from "../clock";
import { type EntityState, setOptimistic, useEntities, useEntity, useLive, type Widget } from "../live";
import { usePack } from "../themes/store";
import { clamp01, fmtNumber, fmtState, isOn, lightColor, normalise, num, rangeFor, relTime, rgbToHex, shortName, UNAVAILABLE } from "./format";

/** A theme's exit may never finish (an offscreen shader doesn't draw): the widget goes anyway. */
const EXIT_LIMIT_MS = 1500;

export interface WidgetViewProps {
	widget: Widget;
	leaving?: boolean;
	onLeft?: () => void;
	revealDelay?: number;
	/** Demo mode (gallery): no service calls. */
	demo?: boolean;
}

type Common = Pick<WidgetViewProps, "leaving" | "onLeft" | "revealDelay"> & { accent?: string; className: string };

async function call(entity: string, service: string, data: Record<string, unknown> = {}, demo?: boolean) {
	if (demo) {
		window.dispatchEvent(new CustomEvent("casa:demo-service", { detail: { entity, service, data } }));
		return;
	}
	try {
		await api.service(entity, service, data);
	} catch (err) {
		console.warn(err);
		window.dispatchEvent(new CustomEvent("casa:toast", { detail: (err as Error).message }));
	}
}

function Title({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
	// "Kitchen / Kitchen": a subtitle that repeats the title says nothing.
	const same = typeof sub === "string" && typeof children === "string" && sub.trim().toLowerCase() === children.trim().toLowerCase();
	return (
		<div className="w-head">
			<div className="w-title">{children}</div>
			{sub && !same ? <div className="w-sub">{sub}</div> : null}
		</div>
	);
}

/** Horizontal drag sets a 0..1 value, a click without drag toggles. */
function useDragOrTap(onTap: () => void, onDrag: (v: number) => void, onCommit: (v: number) => void, axis: "x" | "y" = "x") {
	const st = useRef<{ x: number; y: number; dragging: boolean; rect?: DOMRect; v: number }>({ x: 0, y: 0, dragging: false, v: 0 });
	const value = (e: RPointerEvent) => {
		const r = st.current.rect!;
		return clamp01(axis === "x" ? (e.clientX - r.left) / r.width : 1 - (e.clientY - r.top) / r.height);
	};
	return {
		onPointerDown: (e: RPointerEvent) => {
			if ((e.target as HTMLElement).closest("button")) return;
			st.current = { x: e.clientX, y: e.clientY, dragging: false, rect: (e.currentTarget as HTMLElement).getBoundingClientRect(), v: 0 };
			(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		},
		onPointerMove: (e: RPointerEvent) => {
			const s = st.current;
			if (!s.rect) return;
			if (!s.dragging && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 8) s.dragging = true;
			if (s.dragging) {
				s.v = value(e);
				onDrag(s.v);
			}
		},
		onPointerUp: () => {
			const s = st.current;
			if (!s.rect) return;
			if (s.dragging) onCommit(s.v);
			else onTap();
			st.current = { x: 0, y: 0, dragging: false, v: 0 };
		},
		onPointerCancel: () => {
			st.current = { x: 0, y: 0, dragging: false, v: 0 };
		},
	};
}

// ── light ──────────────────────────────────────────────────────────────────

function LightWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { LightPanel } = usePack().panels;
	const states = useEntities(widget.entities);
	const [drag, setDrag] = useState<number>();
	const single = widget.entities.length === 1;
	const s0 = states[0];
	const level = (s?: EntityState) => (isOn(s) ? (typeof s?.attributes.brightness === "number" ? s.attributes.brightness / 255 : 1) : 0);
	const lights = states.map((s, i) => ({
		on: isOn(s) || (single && drag !== undefined && drag > 0),
		level: single && drag !== undefined ? drag : level(s),
		color: lightColor(s),
		x: single ? 0.76 : (i + 0.5) / states.length,
		y: single ? 0.66 : 0.62,
	}));
	const toggle = (id: string, s?: EntityState) => {
		setOptimistic(id, { state: isOn(s) ? "off" : "on" });
		void call(id, "toggle", {}, demo);
	};
	const gestures = useDragOrTap(
		() => single && toggle(widget.entities[0], s0),
		(v) => single && setDrag(v),
		(v) => {
			if (!single) return;
			const id = widget.entities[0];
			setOptimistic(id, v < 0.02 ? { state: "off" } : { state: "on", attributes: { brightness: Math.round(v * 255) } });
			void call(id, v < 0.02 ? "turn_off" : "turn_on", v < 0.02 ? {} : { brightness_pct: Math.max(1, Math.round(v * 100)) }, demo);
			setDrag(undefined);
		},
	);
	const anyOn = states.some(isOn);
	const accent = widget.accent ?? (anyOn ? rgbToHex(lightColor(states.find(isOn)).map((v) => v * 255)) : undefined);
	if (single) {
		const pct = Math.round((drag ?? level(s0)) * 100);
		return (
			<LightPanel {...c} accent={accent} lights={lights} {...gestures}>
				<div className="w-fill">
					<Title sub={s0?.area}>{widget.title ?? s0?.name ?? widget.entities[0]}</Title>
					<div className="w-foot">
						<div className={`w-big ${isOn(s0) || drag ? "" : "dim"}`}>{UNAVAILABLE.has(s0?.state ?? "") ? "—" : isOn(s0) || drag ? `${pct}%` : "Off"}</div>
						<div className="w-hint">tap · drag</div>
					</div>
				</div>
			</LightPanel>
		);
	}
	const area = widget.title ?? s0?.area ?? "Lights";
	return (
		<LightPanel {...c} accent={accent} lights={lights}>
			<div className="w-fill">
				<Title sub={`${states.filter(isOn).length} of ${states.length} on`}>{area}</Title>
				<div className="w-pills">
					{states.map((s, i) => (
						<button type="button" key={widget.entities[i]} className={`pill ${isOn(s) ? "on" : ""}`} onClick={() => toggle(widget.entities[i], s)}>
							<span className="pill-dot" style={{ background: isOn(s) ? rgbToHex(lightColor(s).map((v) => v * 255)) : undefined }} />
							{shortName(s, s0?.area) || widget.entities[i]}
						</button>
					))}
				</div>
			</div>
		</LightPanel>
	);
}

// ── toggle / scene ─────────────────────────────────────────────────────────

function ToggleWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { SwitchPanel } = usePack().panels;
	const states = useEntities(widget.entities);
	const on = states.filter(isOn).length / Math.max(states.length, 1);
	const toggle = (id: string, s?: EntityState) => {
		setOptimistic(id, { state: isOn(s) ? "off" : "on" });
		void call(id, "toggle", {}, demo);
	};
	const single = states.length === 1;
	return (
		<SwitchPanel {...c} accent={widget.accent} on={on > 0} onClick={single ? () => toggle(widget.entities[0], states[0]) : undefined}>
			<div className="w-fill" style={{ cursor: single ? "pointer" : undefined }}>
				<Title sub={single ? states[0]?.area : `${states.filter(isOn).length} of ${states.length} on`}>{widget.title ?? (single ? states[0]?.name : "Switches")}</Title>
				{single ? (
					<div className="w-foot">
						<div className={`w-big ${isOn(states[0]) ? "" : "dim"}`}>{fmtState(states[0])}</div>
					</div>
				) : (
					<div className="w-pills">
						{states.map((s, i) => (
							<button type="button" key={widget.entities[i]} className={`pill ${isOn(s) ? "on" : ""}`} onClick={() => toggle(widget.entities[i], s)}>
								{shortName(s) || widget.entities[i]}
							</button>
						))}
					</div>
				)}
			</div>
		</SwitchPanel>
	);
}

function SceneWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { CardPanel } = usePack().panels;
	const states = useEntities(widget.entities);
	return (
		<CardPanel {...c} accent={widget.accent} tone="scene">
			<div className="w-fill">
				<Title>{widget.title ?? "Scenes"}</Title>
				<div className="w-pills">
					{states.map((s, i) => (
						<button type="button" key={widget.entities[i]} className="pill" onClick={() => call(widget.entities[i], "turn_on", {}, demo)}>
							{shortName(s) || widget.entities[i]}
						</button>
					))}
				</div>
			</div>
		</CardPanel>
	);
}

// ── numbers ────────────────────────────────────────────────────────────────

function GaugeWidget({ widget, demo: _demo, ...c }: WidgetViewProps & Common) {
	const { GaugePanel } = usePack().panels;
	const s = useEntity(widget.entities[0]);
	const [lo, hi] = rangeFor(s, widget.props);
	const v = num(s);
	return (
		<GaugePanel {...c} accent={widget.accent} value={v === undefined ? 0 : (v - lo) / (hi - lo)}>
			<div className="w-center">
				<div className="w-orb-value">
					<span>{fmtNumber(v, widget.props.decimals)}</span>
					{s?.unit ? <span className="w-orb-unit">{s.unit}</span> : null}
				</div>
				<div className="w-orb-label">{widget.title ?? widget.props.label ?? s?.name}</div>
			</div>
		</GaugePanel>
	);
}

/** History for numeric entities: fetched once, then extended with live states. */
function useHistory(ids: string[], hours: number, demo?: boolean): Record<string, { t: number; v: number }[]> {
	const [series, setSeries] = useState<Record<string, { t: number; v: number }[]>>({});
	const key = ids.join(",");
	useEffect(() => {
		if (demo || !ids.length) return;
		let stop = false;
		const load = () =>
			api
				.history(ids, hours)
				.then((r) => !stop && setSeries(r.series))
				.catch(() => {});
		void load();
		const timer = window.setInterval(load, 5 * 60_000);
		return () => {
			stop = true;
			clearInterval(timer);
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [key, hours, demo]);
	const live = useEntities(ids);
	return useMemo(() => {
		const out: Record<string, { t: number; v: number }[]> = {};
		ids.forEach((id, i) => {
			const v = num(live[i]);
			const pts = [...(series[id] ?? demoSeries(id, demo, v))];
			if (v !== undefined && (!pts.length || pts[pts.length - 1].v !== v)) pts.push({ t: Date.now(), v });
			out[id] = pts;
		});
		return out;
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [series, live, key]);
}

/** A plausible day of history ending near `end`, for the gallery. */
function demoSeries(id: string, demo?: boolean, end = 20): { t: number; v: number }[] {
	if (!demo) return [];
	let seed = [...id].reduce((a, ch) => a + ch.charCodeAt(0), 0);
	const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
	const scale = Math.max(Math.abs(end) * 0.12, 0.5);
	const walk: number[] = [];
	let v = 0;
	let drift = 0;
	for (let i = 0; i < 48; i++) {
		drift = drift * 0.8 + (rnd() - 0.5) * 0.25;
		walk.push((v += drift + Math.sin(i / 7 + seed) * 0.25));
	}
	const last = walk[walk.length - 1];
	return walk.map((w, i) => ({ t: Date.now() - (48 - i) * 1800_000, v: end + (w - last) * scale }));
}

function StatWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { SparkPanel } = usePack().panels;
	const s = useEntity(widget.entities[0]);
	const hours = Number(widget.props.hours) || 24;
	const hist = useHistory(widget.entities, hours, demo)[widget.entities[0]] ?? [];
	const vals = hist.map((p) => p.v);
	const { data } = normalise([vals], true);
	const v = num(s);
	const delta = vals.length > 1 && v !== undefined ? v - vals[0] : undefined;
	return (
		<SparkPanel {...c} accent={widget.accent} data={data[0]}>
			<div className="w-fill">
				<Title sub={`${hours} h`}>{widget.title ?? s?.name}</Title>
				<div className="w-stat">
					<span className="w-huge">{fmtNumber(v, widget.props.decimals)}</span>
					<span className="w-unit">{s?.unit}</span>
					{delta !== undefined && Math.abs(delta) > 1e-9 ? (
						<span className={`w-delta ${delta > 0 ? "up" : "down"}`}>
							{delta > 0 ? "▲" : "▼"} {fmtNumber(Math.abs(delta))}
						</span>
					) : null}
				</div>
			</div>
		</SparkPanel>
	);
}

function ChartWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { panels, seriesColors } = usePack();
	const { ChartPanel } = panels;
	const states = useEntities(widget.entities);
	const hours = Number(widget.props.hours) || 24;
	const hist = useHistory(widget.entities, hours, demo);
	const series = widget.entities.map((id) => (hist[id] ?? []).map((p) => p.v));
	const units = new Set(states.map((s) => s?.unit ?? ""));
	const { data, min, max } = normalise(series, units.size <= 1);
	const colors = widget.entities.map((_, i) => (i === 0 && widget.accent ? widget.accent : seriesColors[i % seriesColors.length]));
	const [hover, setHover] = useState<number>();
	// The plot starts under the title and legend, however many lines the legend wraps to.
	const head = useRef<HTMLDivElement>(null);
	const [top, setTop] = useState(110);
	useEffect(() => {
		const el = head.current;
		if (!el) return;
		const measure = () => setTop(Math.round(el.offsetTop + el.offsetHeight));
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	const onMove = (e: RPointerEvent) => {
		const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
		setHover(clamp01(((e.clientX - r.left) / r.width - 0.04) / 0.92));
	};
	const at = (vals: number[], x: number) => vals[Math.round(x * (vals.length - 1))];
	return (
		<ChartPanel {...c} accent={widget.accent} series={data} colors={colors} top={top} onPointerMove={onMove} onPointerLeave={() => setHover(undefined)}>
			<div className="w-fill">
				<div ref={head}>
					<Title sub={`${hours} h${units.size === 1 && max > min ? ` · ${fmtNumber(min)}–${fmtNumber(max)} ${[...units][0]}` : ""}`}>{widget.title ?? "Trend"}</Title>
					<div className="w-legend">
						{widget.entities.map((id, i) => {
							const vals = series[i];
							const val = hover !== undefined && vals.length ? at(vals, hover) : num(states[i]);
							return (
								<span key={id} className="legend-item">
									<i style={{ "--dot": colors[i] } as CSSProperties} />
									{shortName(states[i]) || id}
									<b>
										{fmtNumber(val)}
										{states[i]?.unit ? ` ${states[i]!.unit}` : ""}
									</b>
								</span>
							);
						})}
					</div>
				</div>
				{hover !== undefined && series[0]?.length ? (
					<div className="w-when" style={{ left: `clamp(36px, ${(0.04 + hover * 0.92) * 100}%, calc(100% - 36px))` }}>
						{new Date(Date.now() - (1 - hover) * hours * 3600_000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
					</div>
				) : null}
			</div>
		</ChartPanel>
	);
}

// ── climate / weather / media / cover ──────────────────────────────────────

function ClimateWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { ThermostatPanel } = usePack().panels;
	const id = widget.entities[0];
	const s = useEntity(id);
	const a = s?.attributes ?? {};
	const lo = typeof a.min_temp === "number" ? a.min_temp : 7;
	const hi = typeof a.max_temp === "number" ? a.max_temp : 30;
	const step = typeof a.target_temp_step === "number" ? a.target_temp_step : 0.5;
	const current = typeof a.current_temperature === "number" ? a.current_temperature : undefined;
	const target = typeof a.temperature === "number" ? a.temperature : undefined;
	const action = String(a.hvac_action ?? s?.state ?? "");
	const mode = action === "heating" || (s?.state === "heat" && !a.hvac_action) ? "heat" : action === "cooling" ? "cool" : "idle";
	const unit = a.temperature_unit ?? "°";
	const set = (delta: number) => {
		if (target === undefined) return;
		const next = Math.min(hi, Math.max(lo, Math.round((target + delta) / step) * step));
		setOptimistic(id, { attributes: { temperature: next } });
		void call(id, "set_temperature", { temperature: next }, demo);
	};
	return (
		<ThermostatPanel
			{...c}
			accent={widget.accent}
			current={current === undefined ? 0 : (current - lo) / (hi - lo)}
			target={target === undefined ? 0 : (target - lo) / (hi - lo)}
			mode={mode}
		>
			<div className="w-fill w-climate">
				<Title sub={mode === "heat" ? "Heating" : mode === "cool" ? "Cooling" : fmtState(s)}>{widget.title ?? s?.name}</Title>
				<div className="w-foot">
					<div className="w-big">
						{fmtNumber(current, 1)}
						<span className="w-unit">{unit === "°" ? "°" : unit}</span>
					</div>
				</div>
				<div className="w-dial">
						<div className="w-target">
							<small>set to</small>
							<b>
								{fmtNumber(target, 1)}
								<sup>°</sup>
							</b>
						</div>
						<div className="w-steppers">
							<button type="button" className="round" aria-label="Lower" onClick={() => set(-step)}>
								−
							</button>
							<button type="button" className="round" aria-label="Raise" onClick={() => set(step)}>
								+
							</button>
						</div>
					</div>
			</div>
		</ThermostatPanel>
	);
}

function WeatherWidget({ widget, demo: _demo, ...c }: WidgetViewProps & Common) {
	const { WeatherPanel } = usePack().panels;
	const s = useEntity(widget.entities[0]);
	const a = s?.attributes ?? {};
	const sun = useLive((x) => x.snapshot?.entities["sun.sun"]);
	const ambient = useLive((x) => x.snapshot?.ambient);
	const clock = useClockDay();
	const isDay = sun ? sun.state === "above_horizon" : isDaytime(ambient, clock);
	const cond = s?.state ?? "sunny";
	return (
		<WeatherPanel {...c} accent={widget.accent} condition={cond} day={isDay}>
			<div className="w-fill">
				<Title sub={fmtState(s)}>{widget.title ?? s?.name ?? "Weather"}</Title>
				<div className="w-foot">
					<div className="w-big">
						{fmtNumber(typeof a.temperature === "number" ? a.temperature : undefined, 1)}
						<span className="w-unit">{a.temperature_unit ?? "°"}</span>
					</div>
					<div className="w-meta">
						{typeof a.humidity === "number" ? <span>{Math.round(a.humidity)}% humidity</span> : null}
						{typeof a.wind_speed === "number" ? (
							<span>
								{fmtNumber(a.wind_speed, 0)} {a.wind_speed_unit ?? ""} wind
							</span>
						) : null}
					</div>
				</div>
			</div>
		</WeatherPanel>
	);
}

function MediaWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { MediaPanel } = usePack().panels;
	const id = widget.entities[0];
	const s = useEntity(id);
	const a = s?.attributes ?? {};
	const playing = s?.state === "playing";
	const [tick, setTick] = useState(0);
	useEffect(() => {
		if (!playing) return;
		const t = window.setInterval(() => setTick((n) => n + 1), 1000);
		return () => clearInterval(t);
	}, [playing]);
	const dur = Number(a.media_duration) || 0;
	const pos = (Number(a.media_position) || 0) + (playing ? tick : 0);
	return (
		<MediaPanel {...c} accent={widget.accent} playing={playing} volume={typeof a.volume_level === "number" ? a.volume_level : 0.5} progress={dur ? Math.min(pos / dur, 1) : 0}>
			<div className="w-fill">
				<Title sub={s?.name}>{widget.title ?? "Now playing"}</Title>
				<div className="w-media">
					<div className="w-track">
						<b>{a.media_title ?? fmtState(s)}</b>
						<span>{a.media_artist ?? a.app_name ?? ""}</span>
					</div>
					<div className="w-transport">
						<button type="button" className="round" aria-label="Previous" onClick={() => call(id, "media_previous_track", {}, demo)}>
							‹‹
						</button>
						<button
							type="button"
							className="round big"
							aria-label={playing ? "Pause" : "Play"}
							onClick={() => {
								setOptimistic(id, { state: playing ? "paused" : "playing" });
								void call(id, "media_play_pause", {}, demo);
							}}
						>
							{playing ? "❚❚" : "▶"}
						</button>
						<button type="button" className="round" aria-label="Next" onClick={() => call(id, "media_next_track", {}, demo)}>
							››
						</button>
					</div>
				</div>
			</div>
		</MediaPanel>
	);
}

function CoverWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { CoverPanel } = usePack().panels;
	const [sel, setSel] = useState(0);
	const states = useEntities(widget.entities);
	const id = widget.entities[Math.min(sel, widget.entities.length - 1)];
	const s = useEntity(id);
	const posOf = (x?: EntityState) => (typeof x?.attributes.current_position === "number" ? x.attributes.current_position / 100 : x?.state === "open" ? 1 : 0);
	const [drag, setDrag] = useState<number>();
	const gestures = useDragOrTap(
		() => {
			const open = posOf(s) < 0.5;
			setOptimistic(id, { state: open ? "opening" : "closing", attributes: { current_position: open ? 100 : 0 } });
			void call(id, open ? "open_cover" : "close_cover", {}, demo);
		},
		(v) => setDrag(v),
		(v) => {
			const p = Math.round(v * 100);
			setOptimistic(id, { attributes: { current_position: p } });
			void call(id, "set_cover_position", { position: p }, demo);
			setDrag(undefined);
		},
		"y",
	);
	const pos = drag ?? posOf(s);
	return (
		<CoverPanel {...c} accent={widget.accent} position={pos} {...gestures}>
			<div className="w-fill">
				<Title sub={states.length > 1 ? undefined : s?.area}>{widget.title ?? s?.name}</Title>
				{states.length > 1 ? (
					<div className="w-pills">
						{states.map((x, i) => (
							<button type="button" key={widget.entities[i]} className={`pill ${i === sel ? "on" : ""}`} onClick={() => setSel(i)}>
								{shortName(x) || widget.entities[i]}
							</button>
						))}
					</div>
				) : null}
				<div className="w-foot">
					<div className="w-big">{Math.round(pos * 100)}%</div>
					<div className="w-hint">{fmtState(s)} · drag</div>
				</div>
			</div>
		</CoverPanel>
	);
}

// ── lists and notes ────────────────────────────────────────────────────────

function EntitiesWidget({ widget, demo: _demo, ...c }: WidgetViewProps & Common) {
	const { CardPanel } = usePack().panels;
	const states = useEntities(widget.entities);
	const area = states[0]?.area;
	return (
		<CardPanel {...c} accent={widget.accent} tone="entities">
			<div className="w-fill">
				<Title>{widget.title ?? area ?? "Status"}</Title>
				<ul className="w-list">
					{states.map((s, i) => (
						<li key={widget.entities[i]} className={isOn(s) ? "on" : ""}>
							<span>{shortName(s, area) || widget.entities[i]}</span>
							<b title={relTime(s?.last_changed)}>{fmtState(s)}</b>
						</li>
					))}
				</ul>
			</div>
		</CardPanel>
	);
}

/** Markdown-lite: # headings, **bold**, - lists, paragraphs. No HTML is ever injected. */
function Markdown({ text }: { text: string }) {
	const inline = (line: string) =>
		line.split(/(\*\*[^*]+\*\*)/g).map((part, i) => (part.startsWith("**") && part.endsWith("**") ? <b key={i}>{part.slice(2, -2)}</b> : part));
	const blocks: ReactNode[] = [];
	let list: string[] = [];
	const flush = () => {
		if (list.length) blocks.push(<ul key={`l${blocks.length}`}>{list.map((l, i) => <li key={i}>{inline(l)}</li>)}</ul>);
		list = [];
	};
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (/^[-*•]\s+/.test(line)) {
			list.push(line.replace(/^[-*•]\s+/, ""));
			continue;
		}
		flush();
		if (!line) continue;
		const h = /^(#{1,3})\s+(.*)$/.exec(line);
		blocks.push(h ? <h4 key={blocks.length}>{inline(h[2])}</h4> : <p key={blocks.length}>{inline(line)}</p>);
	}
	flush();
	return <div className="md">{blocks}</div>;
}

function NoteWidget({ widget, demo: _demo, ...c }: WidgetViewProps & Common) {
	const { CardPanel } = usePack().panels;
	return (
		<CardPanel {...c} accent={widget.accent} tone="note">
			<div className="w-fill w-note">
				{widget.title ? (
					<Title>
						{typeof widget.props.icon === "string" ? <span className="w-icon">{widget.props.icon}</span> : null}
						{widget.title}
					</Title>
				) : null}
				<Markdown text={String(widget.props.text ?? "")} />
			</div>
		</CardPanel>
	);
}

const VIEWS: Record<Widget["kind"], (p: WidgetViewProps & Common) => ReactNode> = {
	light: LightWidget,
	toggle: ToggleWidget,
	scene: SceneWidget,
	gauge: GaugeWidget,
	stat: StatWidget,
	chart: ChartWidget,
	climate: ClimateWidget,
	weather: WeatherWidget,
	media: MediaWidget,
	cover: CoverWidget,
	entities: EntitiesWidget,
	note: NoteWidget,
};

export function WidgetView(props: WidgetViewProps) {
	const { leaving, onLeft } = props;
	// biome-ignore lint/correctness/useExhaustiveDependencies: only the start of the exit matters
	useEffect(() => {
		if (!leaving) return;
		const timer = window.setTimeout(() => onLeft?.(), EXIT_LIMIT_MS);
		return () => clearTimeout(timer);
	}, [leaving]);
	const View = VIEWS[props.widget.kind] ?? EntitiesWidget;
	return <View {...props} className={`widget size-${props.widget.size} kind-${props.widget.kind}`} />;
}
