import { useEffect, useRef } from "react";

const INTERACTIVE = "a,button,[role=button],summary,select,label,[data-cursor=hover]";
const TEXT = "input,textarea,[contenteditable=true]";

/** A warm glowing orb that trails the pointer, with a sharp core that stays exact. */
export function Cursor() {
	const core = useRef<HTMLDivElement>(null);
	const orb = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
		const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		const root = document.documentElement;
		root.classList.add("has-cursor");

		let x = innerWidth / 2, y = innerHeight / 2; // pointer
		let ox = x, oy = y; // orb
		let vx = 0, vy = 0; // orb velocity (spring)
		let scale = 1, scaleT = 1;
		let raf = 0, last = performance.now(), seen = false;
		const state = { hover: false, text: false, down: false };

		const apply = () => {
			orb.current?.setAttribute("data-state", state.text ? "text" : state.hover ? "hover" : state.down ? "down" : "idle");
			core.current?.setAttribute("data-state", state.text ? "text" : state.hover ? "hover" : "idle");
			scaleT = state.text ? 0.5 : state.hover ? 1.7 : state.down ? 0.7 : 1;
		};
		const onMove = (e: PointerEvent) => {
			x = e.clientX;
			y = e.clientY;
			if (!seen) {
				seen = true; ox = x; oy = y;
				core.current?.classList.add("on");
				orb.current?.classList.add("on");
			}
			const t = e.target as Element | null;
			state.text = !!t?.closest?.(TEXT);
			state.hover = !state.text && !!t?.closest?.(INTERACTIVE);
			apply();
		};
		const onDown = () => { state.down = true; apply(); };
		const onUp = () => { state.down = false; apply(); };
		const onLeave = () => {
			seen = false;
			core.current?.classList.remove("on");
			orb.current?.classList.remove("on");
		};

		const tick = (now: number) => {
			const dt = Math.min(0.05, (now - last) / 1000);
			last = now;
			if (reduce) { ox = x; oy = y; } else {
				const k = 220, c = 22; // critically-ish damped spring
				vx += ((x - ox) * k - vx * c) * dt;
				vy += ((y - oy) * k - vy * c) * dt;
				ox += vx * dt;
				oy += vy * dt;
			}
			scale += (scaleT - scale) * (1 - Math.exp(-dt * 14));
			// Stretch along the direction of travel, like a comet head.
			const speed = Math.hypot(vx, vy);
			const stretch = Math.min(0.45, speed / 2400);
			const angle = Math.atan2(vy, vx);
			if (core.current) core.current.style.transform = `translate3d(${x}px,${y}px,0)`;
			if (orb.current) {
				orb.current.style.transform =
					`translate3d(${ox}px,${oy}px,0) rotate(${angle}rad) scale(${scale * (1 + stretch)},${scale * (1 - stretch * 0.5)})`;
			}
			raf = requestAnimationFrame(tick);
		};

		addEventListener("pointermove", onMove, { passive: true });
		addEventListener("pointerdown", onDown);
		addEventListener("pointerup", onUp);
		document.documentElement.addEventListener("pointerleave", onLeave);
		raf = requestAnimationFrame(tick);
		return () => {
			cancelAnimationFrame(raf);
			root.classList.remove("has-cursor");
			removeEventListener("pointermove", onMove);
			removeEventListener("pointerdown", onDown);
			removeEventListener("pointerup", onUp);
			document.documentElement.removeEventListener("pointerleave", onLeave);
		};
	}, []);

	return (
		<>
			<div ref={orb} className="cursor-orb" aria-hidden="true" />
			<div ref={core} className="cursor-core" aria-hidden="true" />
		</>
	);
}
