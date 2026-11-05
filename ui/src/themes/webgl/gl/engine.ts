/**
 * The tiny WebGL2 engine under every component: html-in-canvas detection and element upload,
 * shader compilation, and one shared frame loop that only runs visible surfaces.
 *
 * html-in-canvas (WICG, Chrome behind chrome://flags/#canvas-draw-element) lets a canvas lay out
 * real DOM children and hand them to WebGL as a texture, so shaders can bend, light and dissolve
 * live, interactive HTML. Two generations of the API exist; both are supported:
 *   - current spec:  <canvas content="drawable"><div drawable>…  gl.texElementSubImage2D(…, el)
 *   - Chrome ≤ 153:  <canvas layoutsubtree>…                     gl.texElementImage2D(…, el)
 * Without it, components fall back to a shader layer behind regular HTML.
 */

type AnyGL = WebGL2RenderingContext & Record<string, any>;

export type HtmlMode = "html-in-canvas" | "overlay";

function detect(): HtmlMode {
	try {
		const forced = new URLSearchParams(location.search).get("gl");
		if (forced === "overlay") return "overlay";
		const c = document.createElement("canvas") as HTMLCanvasElement & Record<string, any>;
		const gl = c.getContext("webgl2") as AnyGL | null;
		const ok =
			!!gl &&
			typeof c.requestPaint === "function" &&
			"onpaint" in c &&
			(typeof gl.texElementSubImage2D === "function" || typeof gl.texElementImage2D === "function");
		gl?.getExtension("WEBGL_lose_context")?.loseContext();
		return ok ? "html-in-canvas" : "overlay";
	} catch {
		return "overlay";
	}
}

export const HTML_MODE: HtmlMode = typeof document === "undefined" ? "overlay" : detect();
export const WEBGL2 = typeof document !== "undefined" && (() => {
	try {
		const gl = document.createElement("canvas").getContext("webgl2");
		gl?.getExtension("WEBGL_lose_context")?.loseContext();
		return !!gl;
	} catch {
		return false;
	}
})();

export const REDUCED_MOTION = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

let uploadVariant: "sub" | "six" | "three" | undefined;

/** Copy the current rendering of `el` (a drawable child of `canvas`) into the bound TEXTURE_2D. */
export function uploadElement(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement, el: Element): boolean {
	const g = gl as AnyGL;
	const c = canvas as HTMLCanvasElement & Record<string, any>;
	const attempts: ["sub" | "six" | "three", () => void][] = [
		[
			"sub",
			() => {
				const size = c.getElementImageDefaultSize?.(el) ?? { width: Math.max(1, Math.round(el.clientWidth * devicePixelRatio)), height: Math.max(1, Math.round(el.clientHeight * devicePixelRatio)) };
				gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size.width, size.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
				g.texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, el);
			},
		],
		["six", () => g.texElementImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, el)],
		["three", () => g.texElementImage2D(gl.TEXTURE_2D, gl.RGBA8, el)],
	];
	const ordered = uploadVariant ? [...attempts.filter(([k]) => k === uploadVariant), ...attempts.filter(([k]) => k !== uploadVariant)] : attempts;
	for (const [kind, fn] of ordered) {
		if (kind === "sub" && typeof g.texElementSubImage2D !== "function") continue;
		if (kind !== "sub" && typeof g.texElementImage2D !== "function") continue;
		try {
			fn();
			uploadVariant = kind;
			return true;
		} catch {
			// try the next API shape
		}
	}
	return false;
}

/** Keep hit testing of a drawable element aligned with where the shader draws it (identity mapping). */
export function syncGeometry(canvas: HTMLCanvasElement, el: Element, scale: number): void {
	const c = canvas as HTMLCanvasElement & Record<string, any>;
	if (typeof c.updateElementGeometry === "function") {
		try {
			c.updateElementGeometry(el, { canvasTransform: new DOMMatrix().scale(scale) });
		} catch {
			// older builds hit-test at the layout position already
		}
	}
}

// ── shaders ───────────────────────────────────────────────────────────────

const VERTEX = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
	const shader = gl.createShader(type)!;
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
		const log = gl.getShaderInfoLog(shader) ?? "";
		const numbered = source
			.split("\n")
			.map((l, i) => `${String(i + 1).padStart(4)} ${l}`)
			.join("\n");
		console.error(`Shader compile error:\n${log}\n${numbered}`);
		throw new Error(`Shader compile error: ${log}`);
	}
	return shader;
}

export interface Program {
	gl: WebGL2RenderingContext;
	program: WebGLProgram;
	uniform(name: string): WebGLUniformLocation | null;
	draw(): void;
}

/** A full-screen quad program from a fragment shader. */
export function createProgram(gl: WebGL2RenderingContext, fragment: string): Program {
	const program = gl.createProgram()!;
	gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX));
	gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fragment));
	gl.bindAttribLocation(program, 0, "a_pos");
	gl.linkProgram(program);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`Shader link error: ${gl.getProgramInfoLog(program)}`);
	const vao = gl.createVertexArray();
	gl.bindVertexArray(vao);
	const buf = gl.createBuffer();
	gl.bindBuffer(gl.ARRAY_BUFFER, buf);
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
	gl.enableVertexAttribArray(0);
	gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
	const cache = new Map<string, WebGLUniformLocation | null>();
	return {
		gl,
		program,
		uniform(name) {
			if (!cache.has(name)) cache.set(name, gl.getUniformLocation(program, name));
			return cache.get(name)!;
		},
		draw() {
			gl.bindVertexArray(vao);
			gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
		},
	};
}

/** A uniform value: float, vecN, or an array (`{ vec, data }` for vecN arrays, Float32Array for float arrays). */
export type UniformValue = number | readonly number[] | Float32Array | { vec: 2 | 3 | 4; data: Float32Array };

export function setUniform(p: Program, name: string, value: UniformValue): void {
	const loc = p.uniform(name);
	if (!loc) return;
	const gl = p.gl;
	if (typeof value === "number") gl.uniform1f(loc, value);
	else if (value instanceof Float32Array) gl.uniform1fv(loc, value);
	else if ("vec" in value) {
		if (value.vec === 2) gl.uniform2fv(loc, value.data);
		else if (value.vec === 3) gl.uniform3fv(loc, value.data);
		else gl.uniform4fv(loc, value.data);
	} else if (value.length === 2) gl.uniform2f(loc, value[0], value[1]);
	else if (value.length === 3) gl.uniform3f(loc, value[0], value[1], value[2]);
	else if (value.length === 4) gl.uniform4f(loc, value[0], value[1], value[2], value[3]);
}

// ── frame loop ────────────────────────────────────────────────────────────

type Task = (now: number) => void;
const tasks = new Set<Task>();
let raf = 0;

function loop(now: number) {
	raf = 0;
	for (const t of tasks) t(now);
	if (tasks.size && !document.hidden) raf = requestAnimationFrame(loop);
}

/** Run `task` every frame until the returned function is called. One rAF drives every surface. */
export function onFrame(task: Task): () => void {
	tasks.add(task);
	if (!raf) raf = requestAnimationFrame(loop);
	return () => tasks.delete(task);
}

if (typeof document !== "undefined") {
	document.addEventListener("visibilitychange", () => {
		if (!document.hidden && tasks.size && !raf) raf = requestAnimationFrame(loop);
	});
}

/** "#rrggbb" → [r, g, b] in 0..1. */
export function hexToRgb(hex: string | undefined, fallback: [number, number, number] = [0.55, 0.6, 1]): [number, number, number] {
	const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
	if (!m) return fallback;
	const n = Number.parseInt(m[1], 16);
	return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
