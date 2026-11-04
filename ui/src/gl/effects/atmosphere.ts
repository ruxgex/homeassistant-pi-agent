/** Mood weights (idle, listening, thinking, speaking) shared by the aurora and the orb. */
const MOOD = /* glsl */ `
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
 */
export const AURORA = /* glsl */ `
${MOOD}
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
  // Static grain keeps the gradients from banding without flickering.
  col += (hash12(px * 0.73) - 0.5) * 0.022;
  return vec4(max(col, 0.0), 1.0);
}
`;

/** The agent: a warm, breathing sphere that swirls when thinking and pulses when speaking. */
export const ORB = /* glsl */ `
${MOOD}
vec4 effect(vec2 uv, vec2 px) {
  vec2 c = u_size * 0.5;
  float R = min(u_size.x, u_size.y) * 0.33 * (1.0 + 0.04 * u_press);
  vec2 p = (px - c) / R;
  float t = u_time;
  float ang = atan(p.y, p.x);
  float wob = (noise(vec2(ang * 2.0 + t * 0.8, t * 0.5)) - 0.5) * 0.14 * (0.35 + u_mood.y * (0.6 + 4.0 * u_level) + u_mood.z * 0.7 + u_mood.w * 0.9);
  wob += sin(ang * 3.0 + t * 2.5) * 0.035 * u_mood.w * (0.5 + 0.5 * sin(t * 7.0));
  wob += 0.025 * sin(t * 1.3);
  float rr = length(p) - wob;
  float body = smoothstep(1.0, 0.96, rr);
  vec2 sp = p / max(1.0 + wob, 0.5);
  vec3 n = normalize(vec3(sp, sqrt(max(1.0 - dot(sp, sp), 0.0))));
  float swirl = fbm(sp * 1.7 + n.xy * 0.9 + vec2(u_phase * 0.22, -u_phase * 0.13));
  // A lamp-glass glow: brighter towards the middle, with only a soft swirl through it.
  vec3 base = mix(moodColor(0.68), moodColor(1.0), smoothstep(0.25, 0.75, swirl)) * (0.85 + 0.25 * n.z);
  float fres = pow(1.0 - n.z, 2.2);
  vec3 iri = palette(fres * 0.8 + swirl * 0.6 + t * 0.03, vec3(0.62, 0.52, 0.46), vec3(0.38, 0.32, 0.30), vec3(1.0), vec3(0.0, 0.12, 0.26));
  vec3 col = base * (0.42 + 0.72 * n.z) + iri * fres * 0.45;
  col += pow(max(dot(n, normalize(vec3(-0.45, 0.55, 0.75))), 0.0), 28.0) * vec3(1.0, 0.95, 0.86) * 0.9;
  col += u_mood.z * vec3(0.95, 0.66, 0.78) * pow(0.5 + 0.5 * sin(ang * 2.0 - t * 3.0 + length(sp) * 7.0), 10.0) * 0.4;
  float outside = max(rr - 1.0, 0.0);
  // The halo fades out before the canvas edge, or its square boundary shows as seams.
  float edge = smoothstep(0.0, 0.16, min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y)));
  float halo = exp(-outside * 4.0) * (0.22 + 0.4 * u_energy + u_level * 1.4) * (1.0 - body) * edge;
  vec4 o = vec4(col * body, body);
  o.rgb += moodColor(0.85) * halo;
  o.a = max(o.a, halo * 0.85);
  return o;
}
`;
