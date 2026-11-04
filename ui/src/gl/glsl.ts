/**
 * GLSL shared by every surface. An effect defines `vec4 effect(vec2 uv, vec2 px)` returning a
 * premultiplied colour; `content(uv)` is the live HTML (transparent when html-in-canvas is off).
 * The finishing pass adds the glass rim, the pointer specular, the weather outside on the glass
 * (rain beading, frost, lightning, sun glints; see gl/weather.ts) and the particle dissolve that
 * plays when a widget appears or leaves.
 *
 * Coordinates: uv is 0..1 with y up; px is CSS pixels from the bottom-left corner.
 */
export const PRELUDE = /* glsl */ `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform float u_time;
uniform vec2 u_size;      // CSS pixels
uniform float u_dpr;
uniform vec2 u_pointer;   // uv, y up
uniform float u_hover;    // 0..1
uniform float u_press;    // 0..1
uniform float u_reveal;   // 0 hidden → 1 shown
uniform float u_radius;   // corner radius, CSS px
uniform float u_rim;      // rim strength
uniform vec3 u_accent;
uniform float u_html;     // 1 when u_content holds the HTML
uniform sampler2D u_content;
uniform vec4 u_clicks[4]; // xy uv, z start time, w unused
uniform vec4 u_wx;        // the weather outside, eased, the same on every surface: clouds, rain, snow, fog
uniform vec4 u_wx2;       // storm, wind, day (1) / night (0), lightning flash
uniform float u_wxfx;     // how much of the weather shows on this surface's glass

const float PI = 3.14159265359;
const float TAU = 6.28318530718;

vec4 content(vec2 uv) {
  if (u_html < 0.5) return vec4(0.0);
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return vec4(0.0);
  // Element snapshots arrive with straight alpha; everything here is premultiplied.
  vec4 c = texture(u_content, vec2(uv.x, 1.0 - uv.y));
  return vec4(c.rgb * c.a, c.a);
}

vec4 over(vec4 top, vec4 bottom) { return top + bottom * (1.0 - top.a); }

float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }

float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), u.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 r = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = r * p * 2.03 + 11.7; a *= 0.5; }
  return v;
}

vec3 palette(float t, vec3 a, vec3 b, vec3 c, vec3 d) { return a + b * cos(TAU * (c * t + d)); }

float sdRoundBox(vec2 p, vec2 b, float r) { vec2 q = abs(p) - b + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
float sdCircle(vec2 p, float r) { return length(p) - r; }
float sdSegment(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h); }

/** Ripples from recent clicks: returns a uv offset. */
vec2 clickRipple(vec2 uv, float strength) {
  vec2 off = vec2(0.0);
  float aspect = u_size.x / max(u_size.y, 1.0);
  for (int i = 0; i < 4; i++) {
    vec4 c = u_clicks[i];
    float age = u_time - c.z;
    if (c.z <= 0.0 || age < 0.0 || age > 1.6) continue;
    vec2 d = (uv - c.xy) * vec2(aspect, 1.0);
    float r = length(d);
    float wave = sin(r * 38.0 - age * 16.0) * exp(-r * 3.5) * (1.0 - age / 1.6);
    off += normalize(d + 1e-4) * wave * strength;
  }
  return off;
}
`;

export const POSTLUDE = /* glsl */ `
/**
 * The weather outside, on this pane of glass. Kept to the edges and kept faint where the text
 * sits, so every figure stays legible: sun glints along the rim, rain beads (a few run down),
 * frost creeps in from the edges, mist settles at the bottom and lightning lights the rim.
 * d is the signed distance to the card's edge in CSS px (< 0 inside).
 */
vec4 weatherGlass(vec4 col, vec2 uv, vec2 px, float d) {
  float fx = u_wxfx;
  if (fx < 0.01) return col;
  float clouds = u_wx.x, rain = u_wx.y * fx, snow = u_wx.z * fx, fog = u_wx.w * fx;
  float day = u_wx2.z, flash = u_wx2.w * fx;
  float inside = -d;
  float rim = exp(-abs(d + 0.6) * 0.6);

  float sun = day * clamp(1.0 - clouds * 1.2, 0.0, 1.0) * fx;
  if (sun > 0.01) {
    float side = smoothstep(0.45, 1.0, uv.x * 0.45 + uv.y * 0.55);
    float sweep = 0.55 + 0.45 * sin(u_time * 0.3 + uv.x * 2.6 - uv.y * 1.8);
    float g = rim * side * sweep * sun * 0.55;
    vec3 warm = vec3(1.0, 0.85, 0.6);
    col.rgb += warm * g;
    col.a = max(col.a, g);
    col = over(vec4(warm, 1.0) * 0.035 * sun * side, col);
  }

  if (rain > 0.01) {
    // Fewer beads in the middle of the card, where the content is.
    float mid = smoothstep(0.62, 0.1, length((uv - 0.5) * vec2(1.0, 1.25)));
    vec2 g = px / 22.0;
    vec2 cell = floor(g);
    vec2 h = hash22(cell + 3.7);
    float alive = step(1.0 - min(rain, 1.0) * 0.4 * (1.0 - 0.75 * mid), h.x) * smoothstep(0.0, 0.3, rain);
    vec2 f = fract(g) - 0.5;
    vec2 c = (h - 0.5) * 0.5;
    float r = 0.12 + 0.2 * fract(h.y * 7.31);
    vec2 n = (f - c) / r;
    float bead = smoothstep(1.0, 0.7, length(n * vec2(1.0, 1.12))) * alive;
    // A bead is a lens: it flips the light, so it is bright below and dark above, with a glint.
    float lit = smoothstep(0.1, -0.9, n.y);
    float glint = smoothstep(0.32, 0.0, length(n - vec2(-0.3, 0.34)));
    // A few drops run down the glass, leaving a thin wet trail.
    float colW = 34.0;
    float ci = floor(px.x / colW);
    float hc = hash12(vec2(ci, 9.1));
    float runs = step(1.0 - rain * 0.3, hc) * smoothstep(0.0, 0.3, rain);
    float y = (1.0 - fract(u_time * (0.03 + 0.05 * hc) + hc * 13.0)) * (u_size.y + 60.0) - 30.0;
    float x = (ci + 0.3 + 0.4 * hc) * colW + sin(px.y * 0.045 + hc * 20.0) * 2.5;
    vec2 q = vec2(px.x - x, px.y - y);
    float run = smoothstep(4.2, 2.6, length(q * vec2(1.0, 0.8))) * runs;
    float trail = smoothstep(1.3, 0.3, abs(q.x)) * step(0.0, q.y) * exp(-q.y / 46.0) * runs * 0.5;
    float wet = max(bead, run);
    col = over(vec4(0.0, 0.0, 0.0, wet * 0.14), col);
    vec3 wc = mix(vec3(1.0, 0.9, 0.78), vec3(0.85, 0.9, 1.0), day);
    float l = bead * (lit * 0.14 + glint * 0.32 + 0.03) + run * (smoothstep(0.0, -4.0, q.y) * 0.25 + 0.12) + trail * 0.07;
    col.rgb += wc * l;
    col.a = max(col.a, clamp(l, 0.0, 1.0));
  }

  if (snow > 0.01) {
    float n = fbm(px * 0.04 + 1.3);
    float reach = (8.0 + 30.0 * n) * snow * smoothstep(0.0, 0.3, snow);
    float frost = smoothstep(reach, reach * 0.15, inside) * (0.55 + 0.45 * noise(px * 0.3));
    float fleck = step(0.982, hash12(floor(px / 2.0))) * frost * smoothstep(0.2, 0.6, snow);
    vec3 fc = vec3(0.86, 0.92, 1.0);
    col = over(vec4(fc, 1.0) * frost * 0.3, col);
    col.rgb += fc * fleck * 0.5;
  }

  if (fog > 0.01) {
    float m = fbm(vec2(px.x * 0.01 + u_time * 0.02, px.y * 0.03));
    float a = fog * 0.13 * smoothstep(0.38, 0.0, uv.y) * (0.45 + 0.55 * m);
    col = over(vec4(vec3(0.8, 0.81, 0.84), 1.0) * a, col);
  }

  if (flash > 0.001) {
    float f = flash * (rim * 0.9 + 0.04 + 0.05 * uv.y);
    col.rgb += vec3(0.78, 0.84, 1.0) * f;
    col.a = max(col.a, flash * rim * 0.9);
  }
  return col;
}

void main() {
  vec2 uv = v_uv;
  vec2 px = uv * u_size;
  vec4 col = effect(uv, px);

  // Rounded card with a glass rim lit from above and by the pointer.
  vec2 half_ = u_size * 0.5;
  float d = sdRoundBox(px - half_, half_ - 0.5, u_radius);
  float aa = 1.0 / u_dpr;
  float mask = 1.0 - smoothstep(-aa, aa, d);
  float edge = 1.0 - smoothstep(0.0, 1.2, abs(d + 0.6));
  vec2 pp = u_pointer * u_size;
  float spec = exp(-length(px - pp) / 140.0) * u_hover;
  float top = smoothstep(0.0, 1.0, uv.y) * 0.5 + 0.15;
  vec3 rimCol = mix(vec3(1.0, 0.92, 0.8), u_accent, 0.35);
  col.rgb += rimCol * edge * u_rim * (top * 0.35 + spec * 1.4);
  col.a = max(col.a, edge * u_rim * (top * 0.35 + spec * 1.4));
  // Soft pointer glow inside the card.
  col = over(vec4(u_accent * spec * 0.06, spec * 0.06) * u_rim, col);
  col = weatherGlass(col, uv, px, d);

  // Particle dissolve (enter / leave).
  if (u_reveal < 0.999) {
    float n = fbm(uv * vec2(u_size.x / u_size.y, 1.0) * 3.2 + 3.1) * 0.85 + (1.0 - uv.y) * 0.25;
    float t = u_reveal * 1.25 - 0.12;
    // Signed distance to the edge in pixels (< 0 already shown), so the edge keeps the same
    // thin width wherever the noise is flat instead of swelling into blobs.
    float dpx = (n - t) / max(fwidth(n), 1e-4);
    float shown = smoothstep(0.8, -0.8, dpx);
    // A thin, barely lightened core; embers in the accent colour cooling on the side just
    // revealed; a short halo ahead of the edge.
    float core = exp(-abs(dpx) / 1.1);
    // Embers use the noise distance: pixel distance is only reliable right at the edge.
    float dn = n - t;
    float embers = dn < 0.0 ? exp(dn / 0.035) : exp(-dpx / 2.5);
    vec3 coreCol = mix(u_accent, vec3(1.0, 0.92, 0.8), 0.3);
    vec3 emberCol = u_accent * mix(0.55, 1.0, exp(min(dn, 0.0) / 0.012));
    // Round sparks drifting up off the edge.
    vec2 sp = (px - vec2(0.0, u_time * 14.0)) / 7.0;
    vec2 cell = floor(sp);
    float hh = hash12(cell + 7.3);
    float d = length((fract(sp) - 0.5 - (hash22(cell) - 0.5) * 0.6) * 7.0);
    float flicker = 0.55 + 0.45 * sin(u_time * 22.0 + hh * 40.0);
    float spark = smoothstep(1.3, 0.3, d) * step(0.84, hh) * exp(-abs(dpx - 4.0) / 7.0) * flicker;
    col *= shown;
    col.rgb += emberCol * embers * 0.32 + coreCol * core * 0.8 + coreCol * spark * 0.75;
    col.a = max(col.a, clamp(embers * 0.25 + core * 0.8 + spark * 0.7, 0.0, 1.0) * mask);
  }
  fragColor = col * mask;
}
`;

export function fragment(effect: string): string {
	return `${PRELUDE}\n${effect}\n${POSTLUDE}`;
}
