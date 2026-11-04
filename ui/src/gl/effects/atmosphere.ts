/** Mood weights (idle, listening, thinking, speaking) shared by the aurora and the orb. */
export const MOOD = /* glsl */ `
uniform vec4 u_mood;   // weights: idle, listening, thinking, speaking
uniform float u_level; // microphone level 0..1
uniform float u_energy;
uniform float u_phase; // integrated animation clock: its pace changes with the mood without jumps
vec3 moodColor(float f) {
  vec3 idle = mix(vec3(0.11, 0.055, 0.04), vec3(0.96, 0.58, 0.30), f);   // embers → lamp light
  vec3 listen = mix(vec3(0.035, 0.09, 0.08), vec3(0.55, 0.86, 0.72), f); // moss → sage
  vec3 think = mix(vec3(0.11, 0.05, 0.09), vec3(0.93, 0.60, 0.70), f);   // plum → dusty rose
  vec3 speak = mix(vec3(0.12, 0.07, 0.025), vec3(1.0, 0.78, 0.42), f);   // honey
  return (idle * u_mood.x + listen * u_mood.y + think * u_mood.z + speak * u_mood.w) / max(dot(u_mood, vec4(1.0)), 0.001);
}
`;

/**
 * Full-screen backdrop: slow, soft folds of warm light, like a lamp-lit room at dusk. The mood
 * only tints it and barely changes its brightness, so a conversation never makes it lurch.
 *
 * The weather outside (u_wx, u_wx2: see gl/weather.ts) sets the light of the room, as if the
 * screen were a window: daylight cools and lifts it, sun falls in from the upper right, clouds
 * grey it, rain beads and runs on the glass, snow drifts past with frost in the corners, mist
 * rises from below and lightning lights everything for an instant.
 */
export const AURORA = /* glsl */ `
${MOOD}
vec3 weatherRoom(vec3 col, vec2 uv, vec2 px, vec2 p) {
  float clouds = u_wx.x, rain = u_wx.y, snow = u_wx.z, fog = u_wx.w;
  float storm = u_wx2.x, wind = u_wx2.y, day = u_wx2.z, flash = u_wx2.w;
  float t = u_time;
  float aspect = u_size.x / u_size.y;
  float lum = dot(col, vec3(0.3, 0.59, 0.11));

  // Daylight through the window lifts and cools the room a little; at night only the lamps remain.
  col = mix(col, col * vec3(1.06, 1.14, 1.26) + vec3(0.024, 0.032, 0.046), day * 0.75);
  // Overcast: greyer, cooler, a touch darker. The lamps keep some warmth.
  float grey = clamp(clouds * 0.38 + rain * 0.14 + storm * 0.22, 0.0, 0.6);
  col = mix(col, vec3(lum) * vec3(0.9, 0.96, 1.07) + vec3(0.004, 0.006, 0.01), grey * mix(0.65, 1.0, day));
  col *= 1.0 - storm * 0.18;

  // The window is up to the right: sun shafts by day, a faint cold moon glow by night.
  vec2 dw = p - vec2(aspect * 0.5 + 0.12, 0.62);
  float open = clamp(1.0 - clouds * 1.15, 0.0, 1.0);
  float shafts = 0.5 + 0.5 * noise(vec2(atan(dw.y, dw.x) * 8.0, t * 0.05));
  col += vec3(1.0, 0.8, 0.52) * (exp(-length(dw) * 0.95) * shafts * 0.24 + exp(-length(dw) * 0.45) * 0.05) * day * open;
  col += vec3(0.55, 0.64, 0.9) * exp(-length(dw) * 1.8) * (1.0 - day) * open * 0.045;

  if (rain > 0.01) {
    // A soft sheet of rain falling beyond the glass, slanted by the wind.
    vec2 sp = vec2(px.x + px.y * (0.12 + 0.4 * wind), px.y);
    float sheet = smoothstep(0.6, 1.0, noise(vec2(sp.x * 0.1, sp.y * 0.005 + t * 1.5)));
    col += vec3(0.55, 0.62, 0.76) * sheet * rain * 0.035;
    // Out-of-focus drops on the glass: each grows, sits, then runs off.
    float wet = 0.0, light = 0.0;
    for (int L = 0; L < 2; L++) {
      float fl = float(L);
      vec2 g = px / (78.0 - fl * 30.0) + vec2(fl * 7.3, fl * 2.1);
      vec2 cell = floor(g);
      vec2 f = fract(g) - 0.5;
      vec2 h = hash22(cell + fl * 19.0);
      float alive = step(1.0 - rain * (0.5 - fl * 0.12), h.x);
      float life = fract(t * (0.02 + 0.025 * h.y) + h.y * 7.0);
      vec2 c = (h - 0.5) * 0.45;
      c.y -= smoothstep(0.7, 1.0, life) * 0.25;
      float r = (0.13 + 0.15 * fract(h.y * 5.17)) * smoothstep(0.0, 0.25, life);
      vec2 n = (f - c) / max(r, 1e-3);
      float m = smoothstep(1.0, 0.55, length(n * vec2(1.0, 1.1))) * alive * (1.0 - smoothstep(0.86, 1.0, life));
      wet = max(wet, m);
      light += m * (smoothstep(0.6, -0.6, n.y) * 0.6 + smoothstep(0.4, 0.0, length(n - vec2(-0.3, 0.35))));
    }
    col = mix(col, col * 0.72, wet * 0.6);
    col += mix(vec3(0.95, 0.72, 0.48), vec3(0.62, 0.7, 0.85), day) * light * 0.085;
  }

  if (snow > 0.01) {
    // Flakes at three depths, the nearest big and soft, drifting with the wind.
    float s = 0.0;
    for (int L = 0; L < 3; L++) {
      float fl = float(L);
      vec2 sp = px / (54.0 - fl * 14.0);
      sp.y += t * (0.3 + fl * 0.2);
      sp.x += t * wind * (0.25 + fl * 0.15) + sin(t * 0.45 + sp.y * 0.7 + fl * 2.0) * 0.22;
      vec2 cell = floor(sp);
      vec2 f = fract(sp) - 0.5;
      vec2 o = (hash22(cell + fl * 31.0) - 0.5) * 0.6;
      float r = 0.05 + 0.04 * (2.0 - fl);
      s += smoothstep(r + 0.06 + 0.06 * (2.0 - fl), r * 0.3, length(f - o)) * step(1.0 - snow * 0.5, hash12(cell + fl * 5.0)) * (0.45 + fl * 0.3);
    }
    col += vec3(0.9, 0.93, 1.0) * s * snow * mix(0.12, 0.2, day);
    // Frost growing in from the corners of the window.
    float e = min(min(uv.x, 1.0 - uv.x) * aspect, min(uv.y, 1.0 - uv.y));
    float corner = length(max(abs(uv - 0.5) * 2.0 - 0.6, 0.0));
    float fr = smoothstep(0.1 + 0.12 * fbm(px * 0.012), 0.0, e) * snow + smoothstep(0.1, 0.5, corner) * snow * 0.6;
    col = mix(col, vec3(0.42, 0.47, 0.55) * mix(0.55, 1.0, day), clamp(fr, 0.0, 1.0) * 0.35);
  }

  if (fog > 0.01) {
    float m = fbm(vec2(p.x * 1.5 + t * 0.022, p.y * 3.2 - t * 0.008));
    float a = fog * smoothstep(0.6, -0.5, p.y) * (0.35 + 0.65 * m) * 0.75;
    col = mix(col, mix(vec3(0.12, 0.12, 0.13), vec3(0.3, 0.31, 0.33), day), a);
  }

  // Lightning: the whole room, brightest from above.
  col += vec3(0.7, 0.76, 0.95) * flash * (0.05 + 0.11 * uv.y);
  return col;
}
vec4 effect(vec2 uv, vec2 px) {
  vec2 p = (px - u_size * 0.5) / u_size.y;
  float t = u_phase;
  vec2 q = vec2(fbm(p * 1.1 + vec2(0.0, t)), fbm(p * 1.1 + vec2(5.2, -t)));
  vec2 r = vec2(fbm(p * 1.3 + 2.4 * q + vec2(1.7, 9.2) + t * 0.6), fbm(p * 1.3 + 2.4 * q + vec2(8.3, 2.8) - t * 0.4));
  float f = fbm(p * 1.0 + 2.6 * r);
  // Low contrast: an even, lamp-lit glow with gentle folds rather than smoky blotches.
  float bands = 0.42 + pow(f, 1.8) * 0.85;
  vec3 col = moodColor(0.3 + 0.7 * f) * bands * (0.26 + 0.05 * u_energy + u_level * 0.1);
  float vig = smoothstep(1.5, 0.05, length(p * vec2(0.8, 1.2)));
  col = col * mix(0.45, 1.0, vig) * 0.8 + vec3(0.034, 0.025, 0.02);
  // A warm lamp somewhere above, and a soft pool of light under the composer.
  col += vec3(0.95, 0.6, 0.32) * exp(-length((p - vec2(-0.75, 0.62)) * vec2(0.9, 1.1)) * 1.7) * 0.06;
  col += moodColor(0.8) * exp(-length((p - vec2(0.0, -0.66)) * vec2(0.8, 2.2)) * 2.6) * (0.09 + 0.04 * u_energy + u_level * 0.3);
  col = weatherRoom(col, uv, px, p);
  // Static grain keeps the gradients from banding without flickering.
  col += (hash12(px * 0.73) - 0.5) * 0.022;
  return vec4(max(col, 0.0), 1.0);
}
`;

/**
 * The agent: a warm, breathing sphere that swirls when thinking and pulses when speaking.
 *
 * Every motion rides one clock (u_phase, whose pace follows the mood and is shared by every orb
 * on screen) at whole-number multiples of one breath, and every turning thing turns by the same
 * spin, so the outline, the light inside, the colours and the halo move as one body instead of
 * drifting in and out of step with each other.
 */
export const ORB = /* glsl */ `
${MOOD}
// Counter-clockwise rotation by a (GLSL matrices are column-major).
mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }
vec4 effect(vec2 uv, vec2 px) {
  float T = u_phase;
  float W = 1.2;                    // one breath: ~5 s when idle
  float breath = sin(T * W);
  float spin = T * W * 0.2;         // the inner light turns once every five breaths
  float talk = 0.5 + 0.5 * sin(T * W * 4.0 - 1.5708); // four syllables per breath, starting at rest

  vec2 c = u_size * 0.5;
  float R = min(u_size.x, u_size.y) * 0.33 * (1.0 + 0.04 * u_press);
  vec2 p = (px - c) / R;
  float ang = atan(p.y, p.x);
  // The outline is sampled on a circle that turns with the light, so it has no seam where the
  // angle wraps and its bumps travel with the swirl rather than against it.
  vec2 dir = vec2(cos(ang - spin), sin(ang - spin));
  float lively = 0.35 + u_mood.y * (0.5 + 4.0 * u_level) + u_mood.z * 0.55 + u_mood.w * 0.7;
  float wob = (noise(dir * 1.4 + vec2(T * W * 0.3, 3.7)) - 0.5) * 0.14 * lively;
  wob += sin(3.0 * (ang - spin)) * 0.03 * u_mood.w * talk;
  wob += 0.022 * breath;
  float rr = length(p) - wob;
  float body = smoothstep(1.0, 0.96, rr);
  vec2 sp = p / max(1.0 + wob, 0.5);
  vec3 n = normalize(vec3(sp, sqrt(max(1.0 - dot(sp, sp), 0.0))));
  // The light inside turns with the spin and slowly folds over a closed loop, so it never slides off.
  mat2 turn = rot(-spin);
  vec2 fold = vec2(cos(T * W * 0.4), sin(T * W * 0.4)) * 0.35;
  float swirl = fbm(turn * (sp * 1.7 + n.xy * 0.9) + fold);
  // A lamp-glass glow: brighter towards the middle, with only a soft swirl through it.
  vec3 base = mix(moodColor(0.68), moodColor(1.0), smoothstep(0.25, 0.75, swirl)) * (0.85 + 0.25 * n.z);
  base *= 1.0 + 0.05 * breath;
  float fres = pow(1.0 - n.z, 2.2);
  vec3 iri = palette(fres * 0.8 + swirl * 0.6 + spin * 0.05, vec3(0.62, 0.52, 0.46), vec3(0.38, 0.32, 0.30), vec3(1.0), vec3(0.0, 0.12, 0.26));
  vec3 col = base * (0.42 + 0.72 * n.z) + iri * fres * 0.45;
  col += pow(max(dot(n, normalize(vec3(-0.45, 0.55, 0.75))), 0.0), 28.0) * vec3(1.0, 0.95, 0.86) * 0.9;
  // Thinking: two arms of light winding through, turning three times as fast as the swirl.
  col += u_mood.z * vec3(0.95, 0.66, 0.78) * pow(0.5 + 0.5 * sin(2.0 * (ang - spin * 3.0) + length(sp) * 7.0), 10.0) * 0.4;
  float outside = max(rr - 1.0, 0.0);
  // The halo fades out before the canvas edge, or its square boundary shows as seams.
  float edge = smoothstep(0.0, 0.16, min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y)));
  float glow = (0.22 + 0.4 * u_energy + u_level * 1.4) * (1.0 + 0.12 * breath + 0.15 * u_mood.w * talk);
  float halo = exp(-outside * 4.0) * glow * (1.0 - body) * edge;
  vec4 o = vec4(col * body, body);
  o.rgb += moodColor(0.85) * halo;
  o.a = max(o.a, halo * 0.85);
  return o;
}
`;
