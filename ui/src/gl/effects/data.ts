import { BASE } from "./devices";

/** Sample series `s` (64 points, 0..1) at x in 0..1 with smooth interpolation. */
const SERIES = /* glsl */ `
uniform vec4 u_data[64]; // 4 series × 64 samples, normalised 0..1, packed 4 per vec4
uniform float u_n;       // samples per series
uniform float u_series;  // number of series
float sample_(int k) { return u_data[k >> 2][k & 3]; }
float seriesAt(int s, float x) {
  float f = clamp(x, 0.0, 1.0) * (u_n - 1.0);
  int i = int(floor(f));
  int j = min(i + 1, int(u_n) - 1);
  float a = sample_(s * 64 + i);
  float b = sample_(s * 64 + j);
  return mix(a, b, smoothstep(0.0, 1.0, fract(f)));
}
/** Distance in px from px to series s drawn in the box (x0,y0)-(x1,y1) uv. */
float seriesDist(int s, vec2 uv, vec4 box, out float y) {
  float gx = (uv.x - box.x) / (box.z - box.x);
  float v = seriesAt(s, gx);
  y = mix(box.y, box.w, v);
  // Slope over ±half a sample: the smoothstep interpolation is flat at every knot, so a tiny
  // step there under-estimates the slope and draws vertical streaks of glow.
  float e = 0.5 / max(u_n - 1.0, 1.0);
  float slope = (seriesAt(s, gx + e) - seriesAt(s, gx - e)) / (2.0 * e) * (box.w - box.y) * u_size.y / ((box.z - box.x) * u_size.x);
  return (uv.y - y) * u_size.y / min(sqrt(1.0 + slope * slope), 4.0);
}
`;

/** A big number over a sparkline that draws itself in and glows softly at the latest value. */
export const NEON = /* glsl */ `
${BASE}
${SERIES}
uniform float u_draw; // 0..1 line draw-in
vec4 effect(vec2 uv, vec2 px) {
  vec4 col = glassBase(uv, 0.5);
  // The line keeps below the figure: its top stays ~128px under the card's top edge.
  vec4 box = vec4(0.0, 0.07, 0.965, clamp((u_size.y - 128.0) / u_size.y, 0.2, 0.55));
  float gx = (uv.x - box.x) / (box.z - box.x);
  vec3 c0 = u_accent * 0.85;
  vec3 c1 = mix(u_accent, vec3(1.0, 0.95, 0.86), 0.4);
  if (u_n > 1.5) {
    float y;
    float d = seriesDist(0, uv, box, y);
    float drawn = smoothstep(u_draw + 0.002, u_draw - 0.002, gx) * step(gx, 1.0);
    vec3 lc = mix(c0, c1, gx);
    float sweep = exp(-abs(gx - fract(u_time * 0.06)) * 24.0) * 0.35;
    float core = exp(-abs(d) * 0.8);
    float glow = exp(-abs(d) * 0.14) * 0.25;
    col.rgb += lc * (core * (1.0 + sweep) + glow) * drawn;
    col.a = max(col.a, (core + glow * 0.5) * drawn);
    if (uv.y < y && uv.y > box.y - 0.06) {
      float fill = smoothstep(box.y - 0.06, y, uv.y) * 0.24 * drawn;
      col.rgb += lc * fill * col.a;
    }
    vec2 endUv = vec2(box.z, mix(box.y, box.w, seriesAt(0, 1.0)));
    float er = length((uv - endUv) * u_size) ;
    float pulse = 0.5 + 0.5 * sin(u_time * 1.6);
    col.rgb += c1 * (smoothstep(4.0, 2.5, er) + exp(-er * 0.15) * (0.3 + 0.4 * pulse)) * step(0.99, u_draw);
  }
  // The figure stays crisp; a faint colour split only shows under the pointer.
  float o = 0.0008 * u_hover;
  vec4 h = content(uv);
  if (o > 0.00005) {
    h.r = content(uv + vec2(o, 0.0)).r;
    h.b = content(uv - vec2(o, 0.0)).b;
  }
  h.rgb += c1 * h.a * 0.03;
  return over(h, col);
}
`;

/** Up to four series with grid, gradient fill under the first and a crosshair under the pointer. */
export const CHART = /* glsl */ `
${BASE}
${SERIES}
uniform vec4 u_colors[4];
uniform float u_draw;
uniform float u_top; // CSS px taken by the title and legend
vec4 effect(vec2 uv, vec2 px) {
  vec4 col = glassBase(uv, 0.5);
  // x matches the pointer mapping in ChartWidget (0.04 + x * 0.92).
  vec4 box = vec4(0.04, 20.0 / u_size.y, 0.96, max(1.0 - (u_top + 16.0) / u_size.y, 0.3));
  // Grid.
  float gy = (uv.y - box.y) / (box.w - box.y);
  float grid = (1.0 - smoothstep(0.0, 1.2, abs(fract(gy * 4.0 + 0.5) - 0.5) * (box.w - box.y) * u_size.y / 4.0)) * step(0.0, gy) * step(gy, 1.0);
  col.rgb += vec3(1.0, 0.88, 0.72) * grid * 0.045;
  float gx = (uv.x - box.x) / (box.z - box.x);
  float inX = step(0.0, gx) * step(gx, 1.0);
  float drawn = smoothstep(u_draw + 0.002, u_draw - 0.002, gx) * inX;
  for (int s = 0; s < 4; s++) {
    if (float(s) >= u_series || u_n < 1.5) break;
    float y;
    float d = seriesDist(s, uv, box, y);
    vec3 c = u_colors[s].rgb;
    float core = exp(-abs(d) * 0.75);
    float glow = exp(-abs(d) * 0.18) * 0.18;
    col.rgb += c * (core + glow) * drawn;
    col.a = max(col.a, (core + glow * 0.4) * drawn);
    if (s == 0 && uv.y < y && uv.y > box.y) col.rgb += c * smoothstep(box.y, y, uv.y) * 0.18 * drawn * col.a;
  }
  // Crosshair.
  float cx = exp(-abs(px.x - u_pointer.x * u_size.x) * 1.2) * u_hover * step(box.y, uv.y) * step(uv.y, box.w);
  col.rgb += vec3(1.0, 0.9, 0.76) * cx * 0.3;
  vec4 html = content(uv);
  return over(html, col);
}
`;

/** Thermostat ring from cold to hot, set-point marker, heat haze or frost on the HTML. */
export const THERMAL = /* glsl */ `
${BASE}
uniform float u_current; // 0..1 along the ring
uniform float u_target;  // 0..1
uniform float u_heat;    // 1 heating, -1 cooling, 0 idle
vec4 effect(vec2 uv, vec2 px) {
  float t = u_time;
  // Same geometry as .w-dial in styles.css: R = min(38cqh, 27cqw), centre R + 16cqh from the right.
  float R = min(u_size.y * 0.38, u_size.x * 0.27);
  vec2 cen = vec2(u_size.x - R - u_size.y * 0.16, u_size.y * 0.5);
  vec2 p = px - cen;
  float r = length(p);
  float ang = atan(p.y, p.x);
  float a = mod(radians(225.0) - ang, TAU);
  float f = a / radians(270.0);
  float onArc = step(f, 1.0);
  float ringD = abs(r - R);
  vec3 grad = mix(vec3(0.46, 0.68, 0.86), vec3(0.95, 0.42, 0.2), smoothstep(0.1, 0.9, f));
  grad += vec3(0.45, 0.32, 0.05) * exp(-abs(f - 0.55) * 8.0) * 0.6;
  float track = (1.0 - smoothstep(2.0, 4.0, ringD)) * onArc;
  float lit = smoothstep(u_current + 0.004, u_current - 0.004, f) * onArc;
  vec3 ring = grad * track * (0.12 + 0.88 * lit);
  float glow = exp(-ringD * 0.22) * lit * 0.6;
  float ta = radians(225.0) - u_target * radians(270.0);
  vec2 tp = cen + vec2(cos(ta), sin(ta)) * R;
  float td = length(px - tp);
  vec3 tc = mix(vec3(0.46, 0.68, 0.86), vec3(0.95, 0.42, 0.2), u_target);
  float knob = smoothstep(7.5, 6.0, td);
  ring += grad * glow + vec3(1.0, 0.95, 0.88) * knob + tc * exp(-td * 0.12) * 0.7;
  // Heat haze rises, cold mist sinks.
  float heat = max(u_heat, 0.0);
  float cool = max(-u_heat, 0.0);
  vec3 amb = vec3(1.0, 0.45, 0.18) * heat * fbm(uv * vec2(3.0, 2.0) + vec2(0.0, -t * 0.35)) * 0.22;
  amb += vec3(0.42, 0.64, 0.85) * cool * fbm(uv * vec2(3.0, 2.0) + vec2(0.0, t * 0.25)) * 0.22;
  float edge = 1.0 - smoothstep(0.0, 0.18, min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y)));
  float frost = smoothstep(0.55, 0.75, fbm(px * 0.06)) * edge * cool;
  vec4 col = glassBase(uv, 0.5);
  col.rgb += (amb + vec3(0.75, 0.88, 1.0) * frost * 0.35) * col.a;
  col = over(vec4(ring, clamp(track * 0.6 + glow + knob, 0.0, 1.0)), col);
  // A hint of shimmer only: stronger haze warps the text into italics.
  vec2 haze = vec2(fbm(vec2(uv.x * 7.0, uv.y * 5.0 - t * 1.0)) - 0.5, 0.0) * 0.0015 * heat;
  vec4 html = content(uv + haze + clickRipple(uv, 0.005));
  return over(html, col);
}
`;

/** Now playing: flowing light ribbons that move with the music, blurred colour blobs, progress line. */
export const WAVE = /* glsl */ `
${BASE}
uniform float u_playing;
uniform float u_volume;
uniform float u_progress;
vec4 effect(vec2 uv, vec2 px) {
  float t = u_time;
  vec4 col = glassBase(uv, 0.52);
  vec2 b1 = vec2(0.25 + 0.15 * sin(t * 0.3), 0.6 + 0.2 * cos(t * 0.27));
  vec2 b2 = vec2(0.75 + 0.15 * cos(t * 0.23), 0.4 + 0.2 * sin(t * 0.31));
  float aspect = u_size.x / u_size.y;
  vec3 warm = vec3(0.98, 0.7, 0.42);
  vec3 blobs = u_accent * exp(-length((uv - b1) * vec2(aspect, 1.0)) * 3.0) * 0.3
             + warm * exp(-length((uv - b2) * vec2(aspect, 1.0)) * 3.0) * 0.22;
  col.rgb += blobs * (0.4 + 0.6 * u_playing) * col.a;
  // Ribbons run in the band between the title and the track, never through the text.
  float amp = (0.025 + 0.085 * u_playing * (0.35 + 0.65 * u_volume));
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float y = 0.53 + sin(uv.x * (6.0 + fi * 3.0) + t * (1.4 + fi * 0.5) * (0.3 + u_playing)) * amp * (0.6 + 0.4 * noise(vec2(uv.x * 4.0, t * 0.8 + fi)))
            * sin(uv.x * PI);
    float d = abs(uv.y - y) * u_size.y;
    vec3 c = mix(u_accent, mix(warm, vec3(1.0, 0.95, 0.86), 0.3), fi / 2.0);
    float core = exp(-d * 0.9) * (0.45 + 0.4 * u_playing);
    col.rgb += c * (core + exp(-d * 0.14) * 0.14);
    col.a = max(col.a, core);
  }
  // Progress line, inset to the card's 20px padding, under the track info.
  float py = 11.0;
  float pad = 20.0;
  float onBar = (1.0 - smoothstep(0.5, 1.6, abs(px.y - py))) * step(pad, px.x) * step(px.x, u_size.x - pad);
  float x = (px.x - pad) / (u_size.x - 2.0 * pad);
  float done = step(x, u_progress);
  col.rgb += mix(vec3(0.22, 0.19, 0.17), mix(u_accent, vec3(1.0, 0.95, 0.86), 0.4), done) * onBar;
  col.a = max(col.a, onBar);
  float head = exp(-length(px - vec2(pad + u_progress * (u_size.x - 2.0 * pad), py)) * 0.3) * u_playing;
  col.rgb += mix(u_accent, vec3(1.0, 0.95, 0.86), 0.5) * head;
  vec4 html = content(uv + clickRipple(uv, 0.006));
  return over(html, col);
}
`;
