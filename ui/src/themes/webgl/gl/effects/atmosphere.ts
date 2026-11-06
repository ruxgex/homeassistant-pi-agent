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
 * The agent: a single thin ring of light with a soft glow and one bright point travelling round
 * it, in the manner of the React Bits Orb. Minimal on purpose; the mood shows in the colour, in
 * how fast the light travels and how long its tail is, and in how the ring swells with the voice.
 *
 * Every motion rides one clock (u_phase, shared by every orb on screen), so the ring, the light
 * and the colour move as one body.
 */
export const ORB = /* glsl */ `
${MOOD}
vec4 effect(vec2 uv, vec2 px) {
  float T = u_phase;
  float W = 1.2;                      // one breath: ~5 s when idle
  float breath = sin(T * W);
  vec2 p = (px - u_size * 0.5) / (min(u_size.x, u_size.y) * 0.5);
  float len = length(p);
  float ang = atan(p.y, p.x);
  vec2 dir = len > 0.0001 ? p / len : vec2(1.0, 0.0);

  // The ring breathes and warps a little; the voice swells it.
  float voice = u_level * (u_mood.y * 0.5 + u_mood.w * 0.9);
  float warp = (noise(dir * 1.3 + vec2(T * W * 0.3, 3.7)) - 0.5) * (0.035 + 0.05 * (u_mood.z + u_mood.w));
  float r0 = 0.5 * (1.0 + 0.05 * u_press) + warp + 0.012 * breath + 0.06 * voice;
  float d = abs(len - r0);

  // Two colours swirl round the ring.
  float swirl = ang + T * W * 0.5;
  vec3 col = mix(moodColor(0.7), moodColor(1.0), 0.5 + 0.5 * cos(swirl));

  // The ring itself, its glow, and a faint bleed into the inside.
  float line = 1.0 / (1.0 + d * d * 2000.0);
  float glow = exp(-d * 9.0) * (0.16 + 0.1 * u_energy + 0.4 * voice);
  float inner = smoothstep(r0 * 0.4, r0, len) * step(len, r0) * 0.05;

  // One light travelling round the ring with a fading tail behind it.
  float head = -T * W * 0.6;
  float lag = atan(sin(ang - head), cos(ang - head));
  float tail = smoothstep(0.0, 0.3, lag) * exp(-max(lag, 0.0) * (2.4 / (0.8 + u_mood.z * 0.8)));
  float spot = 1.0 / (1.0 + lag * lag * 60.0);
  float ride = exp(-d * 28.0);
  float light = (spot * 1.1 + tail * 0.55) * ride;

  vec3 rgb = col * (line * (0.55 + 0.15 * u_energy) + glow + inner) + mix(col, vec3(1.0), 0.55) * light;
  // The glow must die before the canvas edge, or its square boundary shows.
  float edge = smoothstep(0.0, 0.14, min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y)));
  rgb = clamp(rgb * edge, 0.0, 1.0);
  return vec4(rgb, max(max(rgb.r, rgb.g), rgb.b));
}
`;
