import { type CSSProperties, type FormEvent, type PointerEvent as RPointerEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { api, type CalendarResult, type TodoItem } from "../api";
import { isDaytime, useClockDay } from "../clock";
import { type EntityState, setOptimistic, useEntities, useEntity, useLive, type Widget } from "../live";
import { demoEvents, demoTasks } from "../demo";
import { LoadGate } from "./load-gate";
import { usePack } from "../themes/store";
import { agenda, clamp01, dayLabel, fmtCountdown, fmtNumber, fmtState, haDuration, isOn, lightColor, normalise, num, parseHaDate, rangeFor, relTime, rgbToHex, shortName, timerProgress, UNAVAILABLE, taskId, visibleDone } from "./format";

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

// ── plot: numbers the agent worked out ─────────────────────────────────────

interface PlotSeries {
	label: string;
	kind: "actual" | "forecast" | "simulated";
	points: [number, number][];
}

/** What isn't real is dashed, in a pattern per series, so scenarios differ in every theme. */
const PLOT_DASHES = ["6 4", "2 4", "10 4 2 4", "1 5"];
const plotDash = (s: PlotSeries, i: number) => (s.kind === "actual" ? undefined : PLOT_DASHES[i % PLOT_DASHES.length]);
const PLOT_TICKS = [0, 0.25, 0.5, 0.75, 1];

/** A series' value at `x`, or undefined outside the span it covers. */
function plotValue(points: [number, number][], x: number): number | undefined {
	for (let i = 1; i < points.length; i++) {
		const [x0, y0] = points[i - 1];
		const [x1, y1] = points[i];
		if (x >= x0 && x <= x1) return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
	}
	return undefined;
}

function PlotWidget({ widget, demo: _demo, ...c }: WidgetViewProps & Common) {
	const { panels, seriesColors } = usePack();
	const { CardPanel } = panels;
	const series = (widget.props.series ?? []) as PlotSeries[];
	const isTime = widget.props.xType === "time";
	const unit = typeof widget.props.unit === "string" ? widget.props.unit : "";
	const xs = series.flatMap((s) => s.points.map((p) => p[0]));
	const ys = series.flatMap((s) => s.points.map((p) => p[1]));
	const x0 = xs.length ? Math.min(...xs) : 0;
	const x1 = xs.length ? Math.max(...xs) : 1;
	const low = ys.length ? Math.min(...ys) : 0;
	const high = ys.length ? Math.max(...ys) : 1;
	// A little room above and below, so a line at its extreme isn't drawn on the card's edge.
	const pad = (high - low || Math.abs(high) || 1) * 0.08;
	const y0 = low - pad;
	const y1 = high + pad;
	const toX = (x: number) => (x1 > x0 ? ((x - x0) / (x1 - x0)) * 100 : 0);
	const toY = (y: number) => (1 - (y - y0) / (y1 - y0)) * 100;
	const fmtX = (x: number) => {
		if (!isTime) return fmtNumber(x);
		const hm: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
		return new Date(x).toLocaleString(undefined, x1 - x0 > 36 * 3600_000 ? { weekday: "short", ...hm } : hm);
	};
	const colors = series.map((_, i) => (i === 0 && widget.accent ? widget.accent : seriesColors[i % seriesColors.length]));
	const area = useRef<HTMLDivElement>(null);
	const [hover, setHover] = useState<number>();
	const onMove = (e: RPointerEvent) => {
		const r = area.current?.getBoundingClientRect();
		if (r?.width) setHover(x0 + clamp01((e.clientX - r.left) / r.width) * (x1 - x0));
	};
	const kinds = new Set(series.map((s) => s.kind));
	const badge = kinds.has("simulated") ? "Simulated" : kinds.has("forecast") ? "Forecast" : "";
	const computedAt = Number(widget.props.computedAt);
	const sub = [
		badge,
		Number.isFinite(computedAt) ? new Date(computedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "",
		isTime ? "" : widget.props.xLabel,
	]
		.filter(Boolean)
		.join(" · ");
	const now = Date.now();
	return (
		<CardPanel {...c} accent={widget.accent} tone="entities" onPointerMove={onMove} onPointerLeave={() => setHover(undefined)}>
			<div className="w-fill w-plot">
				<Title sub={sub}>{widget.title ?? "Plot"}</Title>
				<div className="w-legend">
					{series.map((s, i) => {
						const val = hover === undefined ? s.points.at(-1)?.[1] : plotValue(s.points, hover);
						return (
							<span key={s.label} className="legend-item">
								<svg className="plot-swatch" viewBox="0 0 18 6" aria-hidden="true">
									<line x1="0" x2="18" y1="3" y2="3" style={{ stroke: colors[i] }} strokeDasharray={plotDash(s, i)} />
								</svg>
								{s.label}
								<b>
									{fmtNumber(val)}
									{unit && val !== undefined ? ` ${unit}` : ""}
								</b>
							</span>
						);
					})}
				</div>
				<div className="plot-area" ref={area}>
					<svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={widget.title ?? "Plot"}>
						{[25, 50, 75].map((y) => (
							<line key={y} className="plot-grid" x1="0" x2="100" y1={y} y2={y} />
						))}
						{isTime && now > x0 && now < x1 ? <line className="plot-now" x1={toX(now)} x2={toX(now)} y1="0" y2="100" /> : null}
						{series.map((s, i) => (
							<polyline
								key={s.label}
								className="plot-line"
								points={s.points.map(([x, y]) => `${toX(x).toFixed(2)},${toY(y).toFixed(2)}`).join(" ")}
								style={{ stroke: colors[i] }}
								strokeDasharray={plotDash(s, i)}
							/>
						))}
						{hover !== undefined ? <line className="plot-now" x1={toX(hover)} x2={toX(hover)} y1="0" y2="100" /> : null}
					</svg>
					<span className="plot-y" style={{ top: 0 }}>
						{fmtNumber(high)}
						{unit ? ` ${unit}` : ""}
					</span>
					<span className="plot-y" style={{ bottom: 0 }}>
						{fmtNumber(low)}
						{unit ? ` ${unit}` : ""}
					</span>
					{hover !== undefined ? (
						<span className="plot-when" style={{ left: `clamp(24px, ${toX(hover)}%, calc(100% - 24px))` }}>
							{fmtX(hover)}
						</span>
					) : null}
				</div>
				<div className="plot-x">
					{PLOT_TICKS.map((t) => (
						<span key={t}>{fmtX(x0 + t * (x1 - x0))}</span>
					))}
				</div>
				{typeof widget.props.assumptions === "string" ? <div className="plot-note">{widget.props.assumptions}</div> : null}
			</div>
		</CardPanel>
	);
}

// ── bar chart ──────────────────────────────────────────────────────────────

/** Roughly how wide a column must be to carry its axis label, and its value on top. */
const BAR_LABEL_PX = 36;
const BAR_VALUE_PX = 44;

function BarWidget({ widget, demo: _demo, ...c }: WidgetViewProps & Common) {
	const { panels, seriesColors } = usePack();
	const { CardPanel } = panels;
	const states = useEntities(widget.entities);
	const live = widget.entities.length > 0;
	const area = states[0]?.area;
	const given = (widget.props.bars ?? []) as { label: string; value: number }[];
	const rows: { label: string; value?: number }[] = live ? states.map((s, i) => ({ label: shortName(s, area) || widget.entities[i], value: num(s) })) : given;
	const unit: string = (live ? states[0]?.unit : widget.props.unit) ?? "";
	const withUnit = (v?: number) => `${fmtNumber(v)}${unit && v !== undefined ? ` ${unit}` : ""}`;
	// Bars always start at zero: a shorter bar has to mean a smaller amount.
	const values = rows.flatMap((r) => (r.value === undefined ? [] : [r.value]));
	const high = Math.max(0, ...values);
	const low = Math.min(0, ...values);
	const span = high - low || 1;
	const zero = (high / span) * 100;

	const plot = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	useEffect(() => {
		const el = plot.current;
		if (!el) return;
		const ro = new ResizeObserver(() => setWidth(el.clientWidth));
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	const column = width / Math.max(rows.length, 1);
	const labelEvery = column ? Math.ceil(BAR_LABEL_PX / column) : 1;
	const [hover, setHover] = useState<number>();
	const active = hover === undefined ? undefined : rows[hover];

	const source = widget.props.source;
	const computedAt = Number(widget.props.computedAt);
	const about = [
		source === "simulated" ? "Simulated" : source === "forecast" ? "Forecast" : "",
		!live && Number.isFinite(computedAt) ? new Date(computedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "",
		unit,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<CardPanel {...c} accent={widget.accent} tone="entities">
			<div className="w-fill w-bars" style={{ "--bar": widget.accent ?? seriesColors[0] } as CSSProperties}>
				<Title sub={active ? `${active.label} · ${withUnit(active.value)}` : about}>{widget.title ?? "Comparison"}</Title>
				<div className={`bars${low < 0 ? " has-negative" : ""}`} ref={plot} role="img" aria-label={rows.map((r) => `${r.label} ${withUnit(r.value)}`).join(", ")}>
					{rows.map((r, i) => {
						const size = r.value === undefined ? 0 : (Math.abs(r.value) / span) * 100;
						const down = r.value !== undefined && r.value < 0;
						const edge = down ? { top: `${zero}%`, height: `${size}%` } : { bottom: `${100 - zero}%`, height: `${size}%` };
						return (
							<div key={r.label} className={`bar-col${i === hover ? " active" : ""}`} onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(undefined)}>
								<div className="bar-track" style={{ "--zero": `${zero}%` } as CSSProperties}>
									{r.value ? <i className={`bar-fill${down ? " down" : ""}`} style={edge} /> : null}
									{column >= BAR_VALUE_PX ? (
										<span className="bar-value" style={down ? { top: `${zero + size}%` } : { bottom: `${100 - zero + size}%` }}>
											{fmtNumber(r.value)}
										</span>
									) : null}
								</div>
								<span className="bar-label">{i % labelEvery === 0 ? r.label : ""}</span>
							</div>
						);
					})}
				</div>
				{typeof widget.props.assumptions === "string" ? <div className="plot-note">{widget.props.assumptions}</div> : null}
			</div>
		</CardPanel>
	);
}

// ── calendar and tasks: read from Home Assistant on demand ─────────────────

/** Data that isn't part of the live state: fetched when `key` changes and every few minutes. */
function useRemote<T>(load: () => Promise<T>, key: string, demo?: () => T) {
	const [value, setValue] = useState<T | undefined>(demo);
	const [failed, setFailed] = useState(false);
	const gate = useRef(new LoadGate()).current;
	const reload = () => {
		if (demo) return;
		const mine = gate.startLoad();
		load()
			.then((v) => {
				if (!gate.isCurrent(mine)) return;
				setValue(v);
				setFailed(false);
			})
			.catch((err) => {
				console.warn(err);
				if (gate.isCurrent(mine)) setFailed(true);
			});
	};
	/** Show a change at once, make it, then read the real state again. */
	const change = async (optimistic: (current: T | undefined) => T, action: () => Promise<unknown>) => {
		gate.startChange();
		setValue(optimistic);
		try {
			await action();
		} finally {
			if (gate.endChange()) reload();
		}
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed by what is loaded
	useEffect(() => {
		reload();
		const timer = window.setInterval(reload, 5 * 60_000);
		return () => clearInterval(timer);
	}, [key]);
	return { value, failed, change };
}

/** The current time, updated every `every` ms; pass 0 when nothing depends on it. */
function useNow(every: number): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!every) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), every);
		return () => clearInterval(timer);
	}, [every]);
	return now;
}

function CalendarWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { CardPanel } = usePack().panels;
	const states = useEntities(widget.entities);
	const days = Number(widget.props.days) || 7;
	const now = useNow(60_000);
	// A calendar's state flips when an event starts or ends, which is a good moment to read it again.
	const key = `${widget.entities.join(",")}|${days}|${states.map((s) => s?.state).join(",")}`;
	const { value, failed } = useRemote<CalendarResult>(() => api.calendar(widget.entities, days), key, demo ? () => ({ events: demoEvents(), truncated: false }) : undefined);
	const groups = agenda(value?.events ?? [], new Date(now));
	const several = widget.entities.length > 1;
	const nameOf = (id: string) => states[widget.entities.indexOf(id)]?.name ?? id;
	const sub = several ? `${widget.entities.length} calendars` : widget.title ? states[0]?.name : undefined;
	return (
		<CardPanel {...c} accent={widget.accent} tone="entities">
			<div className="w-fill">
				<Title sub={sub}>{widget.title ?? (several ? "Calendar" : (states[0]?.name ?? "Calendar"))}</Title>
				{value === undefined ? (
					<div className="w-empty">{failed ? "Couldn't read the calendar" : ""}</div>
				) : !groups.length ? (
					<div className="w-empty">{`Nothing in the next ${days === 1 ? "day" : `${days} days`}`}</div>
				) : (
					<div className="w-list agenda">
						{groups.map((g) => (
							<section key={g.day}>
								<h5>{g.day}</h5>
								{g.entries.map(({ event, when }) => {
									const meta = [several ? nameOf(event.calendar) : "", event.location].filter(Boolean).join(" · ");
									return (
										<div key={`${event.calendar}|${event.start}|${event.summary}`} className="agenda-event">
											<span className="agenda-when">{when}</span>
											<span className="agenda-what">
												<b>{event.summary}</b>
												{meta ? <small>{meta}</small> : null}
											</span>
										</div>
									);
								})}
							</section>
						))}
						{value.truncated ? <p className="agenda-more">{`There are more events than fit here: this list stops at ${groups.at(-1)?.day}.`}</p> : null}
					</div>
				)}
			</div>
		</CardPanel>
	);
}

/** Completed tasks kept in view: lists often hold years of them. */
const MAX_DONE_SHOWN = 5;

function TasksWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { CardPanel } = usePack().panels;
	const id = widget.entities[0];
	const s = useEntity(id);
	// The list's state is its number of open tasks, so it changes when someone ticks one elsewhere.
	const { value, failed, change } = useRemote<TodoItem[]>(() => api.todo(id), `${id}|${s?.state}`, demo ? demoTasks : undefined);
	const [draft, setDraft] = useState("");
	const items = value ?? [];
	const open = items.filter((t) => t.status !== "completed");
	const tickedHere = useRef(new Set<string>()).current;
	const done = visibleDone(items, tickedHere, MAX_DONE_SHOWN);
	const tick = (task: TodoItem) => {
		const status = task.status === "completed" ? "needs_action" : "completed";
		if (status === "completed") tickedHere.add(taskId(task));
		else tickedHere.delete(taskId(task));
		void change(
			(current) => (current ?? []).map((t) => (taskId(t) === taskId(task) ? { ...t, status } : t)),
			() => call(id, "update_item", { item: taskId(task), status }, demo),
		);
	};
	const add = async (e: FormEvent) => {
		e.preventDefault();
		const summary = draft.trim();
		if (!summary) return;
		setDraft("");
		await change(
			(current) => [...(current ?? []), { summary, status: "needs_action" }],
			() => call(id, "add_item", { item: summary }, demo),
		);
	};
	const today = new Date();
	today.setHours(0, 0, 0, 0);
	const row = (t: TodoItem) => {
		const due = t.due ? parseHaDate(t.due) : undefined;
		const late = !!due && t.status !== "completed" && due < today;
		return (
			<li key={taskId(t)}>
				<button type="button" className={`task${t.status === "completed" ? " done" : ""}`} role="checkbox" aria-checked={t.status === "completed"} onClick={() => tick(t)}>
					<i className="task-box" aria-hidden="true" />
					<span>{t.summary}</span>
					{due && t.status !== "completed" ? <small className={late ? "late" : ""}>{late ? `Overdue · ${dayLabel(due)}` : dayLabel(due)}</small> : null}
				</button>
			</li>
		);
	};
	const sub = value === undefined ? "" : open.length ? `${open.length} to do` : "All done";
	return (
		<CardPanel {...c} accent={widget.accent} tone="entities">
			<div className="w-fill w-tasks">
				<Title sub={sub}>{widget.title ?? s?.name ?? "Tasks"}</Title>
				{value === undefined && failed ? (
					<div className="w-empty">Couldn't read this list</div>
				) : (
					<ul className="w-list">
						{open.map(row)}
						{done.map(row)}
					</ul>
				)}
				<form className="task-add" onSubmit={add}>
					<input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Add a task" aria-label={`Add to ${widget.title ?? s?.name ?? "the list"}`} maxLength={255} />
					<button type="submit" className="round" aria-label="Add" disabled={!draft.trim()}>
						+
					</button>
				</form>
			</div>
		</CardPanel>
	);
}

// ── timer ──────────────────────────────────────────────────────────────────

/** A countdown Claude started: it has a fixed end and nothing to control. */
function CountdownWidget({ widget, ...c }: WidgetViewProps & Common) {
	const { GaugePanel } = usePack().panels;
	const endsAt = Number(widget.props.endsAt);
	const total = Number(widget.props.seconds) * 1000;
	const [now, setNow] = useState(Date.now);
	const running = now < endsAt;
	useEffect(() => {
		if (!running) return;
		const timer = window.setInterval(() => setNow(Date.now()), 250);
		return () => clearInterval(timer);
	}, [running]);
	const left = Math.max(endsAt - now, 0);
	return (
		<GaugePanel {...c} accent={widget.accent} value={total ? left / total : 0}>
			<div className={`w-center w-timer${running ? "" : " finished"}`}>
				<div className="w-orb-value">
					<span>{running ? fmtCountdown(left) : "Done"}</span>
				</div>
				<div className="w-orb-label">{widget.title ?? "Timer"}</div>
			</div>
		</GaugePanel>
	);
}

function EntityTimerWidget({ widget, demo, ...c }: WidgetViewProps & Common) {
	const { GaugePanel } = usePack().panels;
	const id = widget.entities[0];
	const s = useEntity(id);
	const active = s?.state === "active";
	const now = useNow(active ? 250 : 0);
	const { left, total, state } = timerProgress(s, active ? now : Date.now());
	const known = state === "active" || state === "paused" || state === "idle";
	const startOrPause = () => {
		if (active) setOptimistic(id, { state: "paused", attributes: { remaining: haDuration(left) } });
		else setOptimistic(id, { state: "active", attributes: { finishes_at: new Date(Date.now() + left).toISOString() } });
		void call(id, active ? "pause" : "start", {}, demo);
	};
	const cancel = () => {
		setOptimistic(id, { state: "idle" });
		void call(id, "cancel", {}, demo);
	};
	return (
		<GaugePanel {...c} accent={widget.accent} value={total ? left / total : 0}>
			<div className={`w-center w-timer${state === "idle" ? " stopped" : ""}`}>
				<div className="w-orb-value">
					<span>{known ? fmtCountdown(left) : "—"}</span>
					{state === "paused" ? <span className="w-orb-unit">Paused</span> : null}
				</div>
				<div className="w-orb-label">{widget.title ?? s?.name}</div>
				{known ? (
					<div className="w-timer-actions">
						{state === "idle" ? <span /> : (
							<button type="button" className="round" aria-label="Cancel" onClick={cancel}>
								■
							</button>
						)}
						<button type="button" className="round" aria-label={active ? "Pause" : "Start"} onClick={startOrPause}>
							{active ? "❚❚" : "▶"}
						</button>
					</div>
				) : null}
			</div>
		</GaugePanel>
	);
}

function TimerWidget(props: WidgetViewProps & Common) {
	return props.widget.entities.length ? <EntityTimerWidget {...props} /> : <CountdownWidget {...props} />;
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
	plot: PlotWidget,
	bar: BarWidget,
	calendar: CalendarWidget,
	tasks: TasksWidget,
	timer: TimerWidget,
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
