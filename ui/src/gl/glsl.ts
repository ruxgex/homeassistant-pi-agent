/**
 * GLSL shared by every surface. An effect defines `vec4 effect(vec2 uv, vec2 px)` returning a
 * premultiplied colour; `content(uv)` is the live HTML (transparent when html-in-canvas is off).
 * The finishing pass adds the glass rim, the pointer specular and the particle dissolve that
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
