import { type CSSProperties, type HTMLAttributes, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createProgram, HTML_MODE, hexToRgb, onFrame, REDUCED_MOTION, setUniform, syncGeometry, type UniformValue, uploadElement, WEBGL2 } from "./engine";
import { fragment } from "./glsl";
import { weatherUniforms } from "./weather";

/** One clock for every surface, so click times and u_time agree. */
const EPOCH = performance.now();
const now = () => ((performance.now() - EPOCH) / 1000) * (REDUCED_MOTION ? 0.2 : 1);

/** Integrated phase clocks: per surface, or shared by every surface that names the same `clock`. */
interface PhaseClock {
	phase: Record<string, number>;
	rate: Record<string, number>;
	/** Frame time (ms) it was last advanced to; 0 before the first frame. */
	last: number;
}
const sharedClocks = new Map<string, PhaseClock>();

/** Advance `clock` to frame time `t` (ms), easing each rate towards its target. Idempotent per frame. */
function advance(clock: PhaseClock, phases: Record<string, number> | undefined, t: number): void {
	if (clock.last === t) return;
	const dt = clock.last ? Math.min(Math.max((t - clock.last) / 1000, 0), 0.1) : 0;
	clock.last = t;
	for (const [name, target] of Object.entries(phases ?? {})) {
		const r = (clock.rate[name] ??= target);
		clock.rate[name] = r + (target - r) * (1 - Math.exp(-dt * 1.5));
		clock.phase[name] = (clock.phase[name] ?? 0) + dt * clock.rate[name] * (REDUCED_MOTION ? 0.2 : 1);
	}
}

export interface SurfaceProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
	/** GLSL defining `vec4 effect(vec2 uv, vec2 px)` (and any uniforms it declares). */
	effect: string;
	/** Uniform values, read every frame. Numbers ease towards new values unless listed in `snap`. */
	uniforms?: Record<string, UniformValue>;
	snap?: readonly string[];
	/** Starting values for eased uniforms (e.g. a line that draws in from 0). */
	from?: Record<string, number>;
	/**
	 * Uniforms that advance by the given rate per second. The rate eases, so a change of pace never
	 * makes the animation jump (multiplying u_time by a changing speed would).
	 */
	phases?: Record<string, number>;
	/**
	 * Share the `phases` with every other surface naming the same clock, so several instances of
	 * one component (the orb in the hero and in the composer) move in step instead of each
	 * counting from its own mount time.
	 */
	clock?: string;
	/** How fast eased uniforms follow their targets (1/s). Default 7; lower is gentler. */
	easing?: number;
	accent?: string | [number, number, number];
	radius?: number;
	rim?: number;
	/** Draw the children through the shader (html-in-canvas) when the browser can. Default true. */
	html?: boolean;
	/** Play the particle dissolve on mount. Default true. */
	reveal?: boolean;
	/** Wait this long (ms) before the reveal starts, for staggered entrances. */
	revealDelay?: number;
	/** Backing-store resolution relative to device pixels (lower for big, soft effects). */
	resolution?: number;
	/**
	 * How much the weather outside shows on this pane of glass (rain beading, frost creeping in,
	 * lightning in the rim, sun glinting). Default 1; 0 for surfaces that draw weather themselves.
	 */
	weather?: number;
	/** Dissolve out, then call `onLeft`. */
	leaving?: boolean;
	onLeft?: () => void;
	children?: ReactNode;
}

const PASSTHROUGH_ATTRS = { layoutsubtree: "", content: "drawable" } as Record<string, string>;

/**
 * The primitive of the component library: a WebGL surface with live HTML inside.
 *
 * With html-in-canvas the children are laid out inside the canvas, uploaded as a texture each
 * time they repaint, and composed by the shader (refracted, lit, rippled, dissolved), while
 * staying focusable and clickable. Without it the shader renders behind regular HTML.
 */
export function Surface({
	effect,
	uniforms,
	snap,
	from,
	phases,
	clock,
	easing = 7,
	accent,
	radius = 22,
	rim = 1,
	html = true,
	reveal = true,
	revealDelay = 0,
	resolution = 1,
	weather = 1,
	leaving = false,
	onLeft,
	className,
	style,
	children,
	...rest
}: SurfaceProps) {
	const wrapRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const [size, setSize] = useState<{ w: number; h: number }>();
	const [failed, setFailed] = useState(!WEBGL2);
	const useHtml = html && HTML_MODE === "html-in-canvas" && !failed;

	const live = useRef({ uniforms, snap, from, phases, clock, easing, accent, radius, rim, leaving, onLeft, reveal, resolution, revealDelay, weather });
	live.current = { uniforms, snap, from, phases, clock, easing, accent, radius, rim, leaving, onLeft, reveal, resolution, revealDelay, weather };

	useLayoutEffect(() => {
		const el = wrapRef.current!;
		const measure = () => setSize((s) => (s && s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	useEffect(() => {
		if (failed) return;
		const wrap = wrapRef.current!;
		const canvas = canvasRef.current!;
		const gl = canvas.getContext("webgl2", { premultipliedAlpha: true, alpha: true, antialias: false });
		if (!gl) {
			setFailed(true);
			return;
		}
		let program: ReturnType<typeof createProgram>;
		try {
			program = createProgram(gl, fragment(effect));
		} catch {
			setFailed(true);
			return;
		}
		gl.useProgram(program.program);
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
		const texture = gl.createTexture();
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, texture);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
		gl.uniform1i(program.uniform("u_content"), 0);

		const s = {
			hover: 0,
			hoverTarget: 0,
			press: 0,
			pressTarget: 0,
			pointer: [0.5, 0.5],
			pointerTarget: [0.5, 0.5],
			eased: {} as Record<string, number>,
			easedVec: {} as Record<string, number[]>,
			own: { phase: {}, rate: {}, last: 0 } as PhaseClock,
			clicks: new Float32Array(16),
			click: 0,
			hasTexture: false,
			visible: true,
			born: performance.now() + live.current.revealDelay,
			leftAt: 0,
			left: false,
			last: performance.now(),
			w: 0,
			h: 0,
		};

		const toUv = (e: PointerEvent) => {
			const r = wrap.getBoundingClientRect();
			return [(e.clientX - r.left) / Math.max(r.width, 1), 1 - (e.clientY - r.top) / Math.max(r.height, 1)];
		};
		const onMove = (e: PointerEvent) => {
			s.pointerTarget = toUv(e);
			s.hoverTarget = 1;
		};
		const onLeave = () => {
			s.hoverTarget = 0;
			s.pressTarget = 0;
		};
		const onDown = (e: PointerEvent) => {
			const [x, y] = toUv(e);
			s.pressTarget = 1;
			s.clicks.set([x, y, now(), 0], (s.click++ % 4) * 4);
		};
		const onUp = () => {
			s.pressTarget = 0;
		};
		wrap.addEventListener("pointermove", onMove);
		wrap.addEventListener("pointerenter", onMove);
		wrap.addEventListener("pointerleave", onLeave);
		wrap.addEventListener("pointerdown", onDown);
		window.addEventListener("pointerup", onUp);

		const c = canvas as HTMLCanvasElement & Record<string, any>;
		const content = contentRef.current;
		if (useHtml && content) {
			c.onpaint = () => {
				gl.bindTexture(gl.TEXTURE_2D, texture);
				if (uploadElement(gl, canvas, content)) s.hasTexture = true;
				syncGeometry(canvas, content, canvas.width / Math.max(content.clientWidth, 1));
			};
			c.requestPaint?.();
		}

		const io = new IntersectionObserver(([entry]) => (s.visible = entry.isIntersecting), { rootMargin: "120px" });
		io.observe(wrap);

		const onLost = (e: Event) => {
			e.preventDefault();
			setFailed(true);
		};
		canvas.addEventListener("webglcontextlost", onLost);

		const stop = onFrame((t) => {
			const L = live.current;
			const dt = Math.min((t - s.last) / 1000, 0.1);
			s.last = t;

			// Reveal / leave progress.
			let reveal = 1;
			if (L.leaving) {
				if (!s.leftAt) s.leftAt = t;
				reveal = 1 - Math.min((t - s.leftAt) / 850, 1);
				if (reveal <= 0 && !s.left) {
					s.left = true;
					L.onLeft?.();
				}
			} else if (L.reveal) {
				s.leftAt = 0;
				const k = Math.min(Math.max((t - s.born) / 1100, 0), 1);
				reveal = 1 - (1 - k) ** 3;
			}

			// Phases keep advancing even off screen, so nothing jumps when a surface scrolls back in.
			let pc = s.own;
			if (L.clock) {
				pc = sharedClocks.get(L.clock) ?? { phase: {}, rate: {}, last: 0 };
				sharedClocks.set(L.clock, pc);
			}
			advance(pc, L.phases, t);
			if (!s.visible && reveal >= 1) return;

			// Backing store follows the CSS size.
			const dpr = Math.min(devicePixelRatio || 1, 2) * L.resolution;
			const w = canvas.clientWidth;
			const h = canvas.clientHeight;
			if (!w || !h) return;
			const bw = Math.round(w * dpr);
			const bh = Math.round(h * dpr);
			if (canvas.width !== bw || canvas.height !== bh) {
				canvas.width = bw;
				canvas.height = bh;
				if (useHtml) c.requestPaint?.();
			}
			s.w = w;
			s.h = h;

			const ease = 1 - Math.exp(-dt * L.easing);
			s.hover += (s.hoverTarget - s.hover) * (1 - Math.exp(-dt * 5));
			s.press += (s.pressTarget - s.press) * (1 - Math.exp(-dt * 14));
			s.pointer[0] += (s.pointerTarget[0] - s.pointer[0]) * (1 - Math.exp(-dt * 10));
			s.pointer[1] += (s.pointerTarget[1] - s.pointer[1]) * (1 - Math.exp(-dt * 10));

			gl.viewport(0, 0, bw, bh);
			gl.clearColor(0, 0, 0, 0);
			gl.clear(gl.COLOR_BUFFER_BIT);
			gl.useProgram(program.program);
			gl.bindTexture(gl.TEXTURE_2D, texture);
			setUniform(program, "u_time", now());
			setUniform(program, "u_size", [w, h]);
			setUniform(program, "u_dpr", dpr);
			setUniform(program, "u_pointer", s.pointer);
			setUniform(program, "u_hover", s.hover);
			setUniform(program, "u_press", s.press);
			setUniform(program, "u_reveal", reveal);
			setUniform(program, "u_radius", L.radius);
			setUniform(program, "u_rim", L.rim);
			setUniform(program, "u_accent", typeof L.accent === "string" || !L.accent ? hexToRgb(L.accent as string | undefined) : L.accent);
			setUniform(program, "u_html", useHtml && s.hasTexture ? 1 : 0);
			setUniform(program, "u_clicks", { vec: 4, data: s.clicks });
			const wu = weatherUniforms(t);
			setUniform(program, "u_wx", { vec: 4, data: wu.wx });
			setUniform(program, "u_wx2", { vec: 4, data: wu.wx2 });
			setUniform(program, "u_wx3", { vec: 4, data: wu.wx3 });
			setUniform(program, "u_wxfx", L.weather);
			for (const [name, value] of Object.entries(pc.phase)) setUniform(program, name, value);
			for (const [name, value] of Object.entries(L.uniforms ?? {})) {
				if (L.snap?.includes(name)) setUniform(program, name, value);
				else if (typeof value === "number") {
					const cur = s.eased[name] ?? L.from?.[name];
					s.eased[name] = cur === undefined ? value : cur + (value - cur) * ease;
					setUniform(program, name, s.eased[name]);
				} else if (Array.isArray(value)) {
					// vec2..vec4 ease component-wise.
					const cur = (s.easedVec[name] ??= [...value]);
					for (let i = 0; i < value.length; i++) cur[i] += (value[i] - cur[i]) * ease;
					setUniform(program, name, cur);
				} else setUniform(program, name, value);
			}
			program.draw();
		});

		return () => {
			stop();
			io.disconnect();
			c.onpaint = null;
			wrap.removeEventListener("pointermove", onMove);
			wrap.removeEventListener("pointerenter", onMove);
			wrap.removeEventListener("pointerleave", onLeave);
			wrap.removeEventListener("pointerdown", onDown);
			window.removeEventListener("pointerup", onUp);
			canvas.removeEventListener("webglcontextlost", onLost);
			// Free the context now: browsers cap how many can be alive at once.
			gl.getExtension("WEBGL_lose_context")?.loseContext();
		};
	}, [failed, effect, useHtml]);

	// Without WebGL nothing dissolves, so leaving finishes right away.
	useEffect(() => {
		if (failed && leaving) onLeft?.();
	}, [failed, leaving, onLeft]);

	const vars = { ...style, "--radius": `${radius}px`, "--reveal-delay": `${revealDelay + 350}ms` } as CSSProperties;
	const classes = ["surface", useHtml ? "surface-html" : "surface-overlay", failed ? "surface-failed" : "", leaving ? "is-leaving" : "", reveal ? "is-revealing" : "", className ?? ""]
		.filter(Boolean)
		.join(" ");

	if (useHtml) {
		return (
			<div ref={wrapRef} className={classes} style={vars} {...rest}>
				<canvas ref={canvasRef} key={effect} className="surface-gl" {...PASSTHROUGH_ATTRS}>
					<div ref={contentRef} className="surface-content" {...{ drawable: "" }} style={size ? { width: size.w, height: size.h } : undefined}>
						{children}
					</div>
				</canvas>
			</div>
		);
	}
	return (
		<div ref={wrapRef} className={classes} style={vars} {...rest}>
			{!failed && <canvas ref={canvasRef} key={effect} className="surface-gl" aria-hidden="true" />}
			<div ref={contentRef} className="surface-content">
				{children}
			</div>
		</div>
	);
}
