import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { Widget } from "../live";
import { WidgetView } from "./Widgets";

/** Each widget is a WebGL context and browsers keep ~16 alive; old widgets skip their exit past this. */
const CONTEXT_BUDGET = 13;

interface Slot {
	widget: Widget;
	leaving: boolean;
	delay: number;
}

/**
 * The agent-built grid. New widgets dissolve in one after another, removed ones burn away
 * where they stood, and updated ones change in place.
 */
export function Dashboard({ widgets, demo, onRemove }: { widgets: Widget[]; demo?: boolean; onRemove?: (id: string) => void }) {
	const [slots, setSlots] = useState<Slot[]>(() => widgets.map((w, i) => ({ widget: w, leaving: false, delay: i * 90 })));
	const prev = useRef(widgets);

	useEffect(() => {
		if (prev.current === widgets) return;
		const before = prev.current;
		prev.current = widgets;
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

	const drop = (id: string) => setSlots((s) => s.filter((x) => !(x.leaving && x.widget.id === id)));

	return (
		<div className="grid">
			{slots.map((s) => (
				<div key={s.widget.id} className={`cell size-${s.widget.size}`}>
					<WidgetView widget={s.widget} leaving={s.leaving} onLeft={() => drop(s.widget.id)} revealDelay={s.delay} demo={demo} />
					{!s.leaving ? (
						<button
							type="button"
							className="cell-x"
							aria-label={`Remove ${s.widget.title ?? s.widget.kind}`}
							onClick={() => (onRemove ? onRemove(s.widget.id) : void api.removeWidget(s.widget.id))}
						>
							×
						</button>
					) : null}
				</div>
			))}
		</div>
	);
}
