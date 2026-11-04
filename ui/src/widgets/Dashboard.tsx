import { type KeyboardEvent, type PointerEvent as RPointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../api";
import type { Widget } from "../live";
import { WidgetView } from "./Widgets";

/** Each widget is a WebGL context and browsers keep ~16 alive; old widgets skip their exit past this. */
const CONTEXT_BUDGET = 13;

type Size = Widget["size"];
const SIZES: Size[] = ["s", "m", "l", "xl"];
/** Grid cells (columns × rows) each size spans; see .cell.size-* in styles.css. */
const SPAN: Record<Size, [number, number]> = { s: [1, 1], m: [2, 1], l: [2, 2], xl: [4, 2] };

interface Slot {
	widget: Widget;
	leaving: boolean;
	delay: number;
}

/** A widget being dragged to a new place. */
interface Moving {
	kind: "move";
	id: string;
	/** Where the pointer grabbed it, from the cell's top-left corner. */
	grabX: number;
	grabY: number;
	x: number;
	y: number;
	/** The cell last swapped with, so hovering over it doesn't swap back and forth. */
	over?: string;
	before: string[];
}

/** A widget being resized from its corner. */
interface Resizing {
	kind: "resize";
	id: string;
	x0: number;
	y0: number;
	w0: number;
	h0: number;
	col: number;
	row: number;
	gap: number;
	cols: number;
	moved: boolean;
	before: Size;
}

export interface DashboardProps {
	widgets: Widget[];
	demo?: boolean;
	onRemove?: (id: string) => void;
	/** Commit a move to a position (0-based). Defaults to the server; in demo mode it stays on screen. */
	onMove?: (id: string, index: number) => Promise<unknown> | void;
	/** Commit a new size. Defaults to the server; in demo mode it stays on screen. */
	onResize?: (id: string, size: Size) => Promise<unknown> | void;
}

/** The size whose span is closest to a (fractional) number of columns and rows. */
function nearestSize(cols: number, rows: number, gridCols: number): Size {
	let best: Size = "s";
	let dist = Infinity;
	for (const s of SIZES) {
		const [c, r] = SPAN[s];
		const d = Math.hypot(Math.min(c, gridCols) - cols, r - rows);
		if (d < dist - 1e-6) {
			best = s;
			dist = d;
		}
	}
	return best;
}

function toast(text: string) {
	window.dispatchEvent(new CustomEvent("casa:toast", { detail: text }));
}

/**
 * The agent-built grid. New widgets dissolve in one after another, removed ones burn away
 * where they stood, and updated ones change in place. People can also rearrange it by hand:
 * the grip (top right, beside the ×) drags a widget to another place, the corner (bottom right) resizes it.
 */
export function Dashboard({ widgets, demo, onRemove, onMove, onResize }: DashboardProps) {
	const [slots, setSlots] = useState<Slot[]>(() => widgets.map((w, i) => ({ widget: w, leaving: false, delay: i * 90 })));
	const prev = useRef(widgets);
	// Changes made by hand, shown until the dashboard from the server catches up with them.
	const [order, setOrder] = useState<string[]>();
	const [sizes, setSizes] = useState<Record<string, Size>>({});
	const [active, setActive] = useState<Moving | Resizing>();
	const drag = useRef<Moving | Resizing>(undefined);
	const grid = useRef<HTMLDivElement>(null);
	const cells = useRef(new Map<string, HTMLDivElement>());
	const lastPos = useRef(new Map<string, { x: number; y: number }>());

	useEffect(() => {
		if (prev.current === widgets) return;
		const before = prev.current;
		prev.current = widgets;
		setOrder(undefined);
		setSizes({});
		setSlots((old) => {
			const ids = new Set(widgets.map((w) => w.id));
			const known = new Set(before.map((w) => w.id));
			let fresh = 0;
			const next: Slot[] = widgets.map((w) => ({ widget: w, leaving: false, delay: known.has(w.id) ? 0 : 120 + fresh++ * 110 }));
			const gone = old.filter((s) => !ids.has(s.widget.id) && !s.leaving);
			if (next.length + gone.length + old.filter((s) => s.leaving).length <= CONTEXT_BUDGET) {
				for (const g of gone) {
					const at = old.findIndex((s) => s.widget.id === g.widget.id);
					next.splice(Math.min(at, next.length), 0, { ...g, leaving: true });
				}
			}
			return next;
		});
	}, [widgets]);

	const dropSlot = (id: string) => setSlots((s) => s.filter((x) => !(x.leaving && x.widget.id === id)));

	const ids = order ?? slots.map((s) => s.widget.id);
	const rank = new Map(ids.map((id, i) => [id, i]));
	const shown = [...slots].sort((a, b) => (rank.get(a.widget.id) ?? Infinity) - (rank.get(b.widget.id) ?? Infinity));

	/** Keep the dragged cell under the pointer wherever the grid has put its slot. */
	const follow = () => {
		const d = drag.current;
		if (d?.kind !== "move") return;
		const el = cells.current.get(d.id);
		const g = grid.current?.getBoundingClientRect();
		if (!el || !g) return;
		el.style.transform = `translate(${d.x - g.left - d.grabX - el.offsetLeft}px, ${d.y - g.top - d.grabY - el.offsetTop}px) scale(1.02)`;
	};

	// Cells glide to their new places when the layout changes (FLIP); the dragged one follows the pointer.
	useLayoutEffect(() => {
		const moving = drag.current?.kind === "move" ? drag.current.id : undefined;
		const seen = new Map<string, { x: number; y: number }>();
		for (const [id, el] of cells.current) {
			const now = { x: el.offsetLeft, y: el.offsetTop };
			seen.set(id, now);
			const was = lastPos.current.get(id);
			if (id === moving || !was || (was.x === now.x && was.y === now.y)) continue;
			el.style.transition = "none";
			el.style.transform = `translate(${was.x - now.x}px, ${was.y - now.y}px)`;
			void el.offsetWidth;
			el.style.transition = "";
			el.style.transform = "";
		}
		lastPos.current = seen;
		follow();
	});

	const commitMove = (id: string, next: string[]) => {
		// The server's list holds only the widgets that are staying.
		const index = next.filter((x) => widgets.some((w) => w.id === x)).indexOf(id);
		const done = onMove ? onMove(id, index) : demo ? undefined : api.layoutWidget(id, { index });
		Promise.resolve(done).catch((err: Error) => {
			setOrder(undefined);
			toast(err.message);
		});
	};

	const commitSize = (id: string, size: Size) => {
		const done = onResize ? onResize(id, size) : demo ? undefined : api.layoutWidget(id, { size });
		Promise.resolve(done).catch((err: Error) => {
			setSizes((s) => {
				const { [id]: _, ...rest } = s;
				return rest;
			});
			toast(err.message);
		});
	};

	// While dragging, the pointer is followed on the window: reordering moves cells in the DOM,
	// which would drop a pointer capture on the handle.
	const live = useRef({ move: (_: PointerEvent) => {}, end: (_: PointerEvent, _cancelled?: boolean) => {} });
	const unlisten = useRef<() => void>(undefined);
	useEffect(() => () => unlisten.current?.(), []);

	const start = (e: RPointerEvent<HTMLElement>, d: Moving | Resizing) => {
		if (e.button !== 0 || drag.current) return;
		e.preventDefault();
		drag.current = d;
		setActive(d);
		const pointer = e.pointerId;
		const move = (ev: PointerEvent) => ev.pointerId === pointer && live.current.move(ev);
		const up = (ev: PointerEvent) => ev.pointerId === pointer && live.current.end(ev);
		const cancel = (ev: PointerEvent) => ev.pointerId === pointer && live.current.end(ev, true);
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
		window.addEventListener("pointercancel", cancel);
		unlisten.current = () => {
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
			window.removeEventListener("pointercancel", cancel);
			unlisten.current = undefined;
		};
	};

	const startMove = (e: RPointerEvent<HTMLElement>, id: string) => {
		const el = cells.current.get(id);
		if (!el) return;
		const r = el.getBoundingClientRect();
		start(e, { kind: "move", id, grabX: e.clientX - r.left, grabY: e.clientY - r.top, x: e.clientX, y: e.clientY, before: ids });
	};

	const startResize = (e: RPointerEvent<HTMLElement>, w: Widget) => {
		const el = cells.current.get(w.id);
		const g = grid.current;
		if (!el || !g) return;
		const css = getComputedStyle(g);
		const cols = css.gridTemplateColumns.split(" ").filter(Boolean).length || 4;
		const gap = Number.parseFloat(css.columnGap) || 0;
		const col = (g.clientWidth - gap * (cols - 1)) / cols;
		const row = Number.parseFloat(css.gridAutoRows) || el.offsetHeight / SPAN[w.size][1];
		start(e, { kind: "resize", id: w.id, x0: e.clientX, y0: e.clientY, w0: el.offsetWidth, h0: el.offsetHeight, col, row, gap, cols, moved: false, before: sizes[w.id] ?? w.size });
	};

	const onPointerMove = (e: PointerEvent) => {
		const d = drag.current;
		if (!d) return;
		if (d.kind === "move") {
			d.x = e.clientX;
			d.y = e.clientY;
			follow();
			// Over another widget: take its place.
			let over: string | undefined;
			for (const [id, el] of cells.current) {
				if (id === d.id) continue;
				const r = el.getBoundingClientRect();
				if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) over = id;
			}
			if (over === d.over) return;
			d.over = over;
			if (!over) return;
			const next = ids.filter((x) => x !== d.id);
			const to = ids.indexOf(over);
			next.splice(to, 0, d.id);
			setOrder(next);
			return;
		}
		const dx = e.clientX - d.x0;
		const dy = e.clientY - d.y0;
		if (Math.hypot(dx, dy) > 6) d.moved = true;
		if (!d.moved) return;
		const size = nearestSize((d.w0 + dx + d.gap) / (d.col + d.gap), (d.h0 + dy + d.gap) / (d.row + d.gap), d.cols);
		setSizes((s) => (s[d.id] === size ? s : { ...s, [d.id]: size }));
	};

	const onPointerUp = (_: PointerEvent, cancelled = false) => {
		const d = drag.current;
		unlisten.current?.();
		if (!d) return;
		drag.current = undefined;
		setActive(undefined);
		if (d.kind === "move") {
			// Settle into the slot it was dropped on.
			const el = cells.current.get(d.id);
			if (el) {
				el.style.transition = "transform 0.26s cubic-bezier(0.2, 0.8, 0.2, 1)";
				el.style.transform = "";
				el.addEventListener("transitionend", () => (el.style.transition = ""), { once: true });
			}
			if (cancelled) setOrder(d.before);
			else if (ids.join() !== d.before.join()) commitMove(d.id, ids);
			return;
		}
		const now = sizes[d.id] ?? d.before;
		if (cancelled) {
			setSizes((s) => ({ ...s, [d.id]: d.before }));
		} else if (!d.moved) {
			// A tap on the corner steps through the sizes.
			const next = SIZES[(SIZES.indexOf(d.before) + 1) % SIZES.length];
			setSizes((s) => ({ ...s, [d.id]: next }));
			commitSize(d.id, next);
		} else if (now !== d.before) commitSize(d.id, now);
	};

	/** Arrow keys on the grip move the widget one place. */
	const onGripKey = (e: KeyboardEvent, id: string) => {
		const step = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : 0;
		if (!step) return;
		e.preventDefault();
		const at = ids.indexOf(id);
		const to = Math.max(0, Math.min(ids.length - 1, at + step));
		if (to === at) return;
		const next = ids.filter((x) => x !== id);
		next.splice(to, 0, id);
		setOrder(next);
		commitMove(id, next);
	};

	live.current = { move: onPointerMove, end: onPointerUp };

	return (
		<div ref={grid} className={`grid${active ? ` arranging ${active.kind === "move" ? "moving" : "resizing"}` : ""}`}>
			{shown.map((s) => {
				const size = sizes[s.widget.id] ?? s.widget.size;
				const widget = size === s.widget.size ? s.widget : { ...s.widget, size };
				const name = s.widget.title ?? s.widget.kind;
				const busy = active?.id === s.widget.id;
				return (
					<div
						key={s.widget.id}
						ref={(el) => {
							if (el) cells.current.set(s.widget.id, el);
							else cells.current.delete(s.widget.id);
						}}
						className={`cell size-${size}${busy ? ` ${active.kind === "move" ? "dragging" : "sizing"}` : ""}`}
					>
						<WidgetView widget={widget} leaving={s.leaving} onLeft={() => dropSlot(s.widget.id)} revealDelay={s.delay} demo={demo} />
						{!s.leaving ? (
							<>
								<button
									type="button"
									className="cell-x"
									aria-label={`Remove ${name}`}
									onClick={() => (onRemove ? onRemove(s.widget.id) : void api.removeWidget(s.widget.id))}
								>
									×
								</button>
								<button
									type="button"
									className="cell-grip"
									aria-label={`Move ${name} (drag, or use the arrow keys)`}
									title="Drag to move"
									onPointerDown={(e) => startMove(e, s.widget.id)}
									onKeyDown={(e) => onGripKey(e, s.widget.id)}
								>
									<svg viewBox="0 0 12 12" aria-hidden="true">
										{[3, 6, 9].flatMap((y) => [4.5, 7.5].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.1" />))}
									</svg>
								</button>
								<button
									type="button"
									className="cell-size"
									aria-label={`Resize ${name}, now ${size.toUpperCase()} (drag, or press to change)`}
									title="Drag to resize · tap to change size"
									onPointerDown={(e) => startResize(e, widget)}
									onClick={(e) => {
										// Pointer taps are handled on release; this is the keyboard.
										if (e.detail === 0) {
											const next = SIZES[(SIZES.indexOf(size) + 1) % SIZES.length];
											setSizes((x) => ({ ...x, [s.widget.id]: next }));
											commitSize(s.widget.id, next);
										}
									}}
								>
									<svg viewBox="0 0 12 12" aria-hidden="true">
										<path d="M10.5 4.5v6h-6M10.5 10.5 5 5" />
									</svg>
									{busy && active.kind === "resize" ? <span className="cell-size-tag">{size.toUpperCase()}</span> : null}
								</button>
							</>
						) : null}
					</div>
				);
			})}
		</div>
	);
}
