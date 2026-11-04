/** Mood weights (idle, listening, thinking, speaking) shared by the aurora and the orb. */
const MOOD = /* glsl */ `
uniform vec4 u_mood;   // weights: idle, listening, thinking, speaking
uniform float u_level; // microphone level 0..1
uniform float u_energy;
vec3 moodColor(float f) {
  vec3 idle = mix(vec3(0.06, 0.09, 0.26), vec3(0.36, 0.30, 0.86), f);
  vec3 listen = mix(vec3(0.0, 0.22, 0.42), vec3(0.25, 0.85, 1.0), f);
  vec3 think = mix(vec3(0.26, 0.05, 0.42), vec3(0.95, 0.35, 1.0), f);
  vec3 speak = mix(vec3(0.38, 0.10, 0.06), vec3(1.0, 0.62, 0.38), f);
  return (idle * u_mood.x + listen * u_mood.y + think * u_mood.z + speak * u_mood.w) / max(dot(u_mood, vec4(1.0)), 0.001);
}
`;

/** Full-screen domain-warped aurora that breathes with the assistant's state. */
export const AURORA = /* glsl */ `
${MOOD}
vec4 effect(vec2 uv, vec2 px) {
  vec2 p = (px - u_size * 0.5) / u_size.y;
  float t = u_time * (0.035 + 0.07 * u_energy);
  vec2 q = vec2(fbm(p * 1.3 + vec2(0.0, t)), fbm(p * 1.3 + vec2(5.2, -t)));
  vec2 r = vec2(fbm(p * 1.6 + 4.0 * q + vec2(1.7, 9.2) + t * 0.7), fbm(p * 1.6 + 4.0 * q + vec2(8.3, 2.8) - t * 0.5));
  float f = fbm(p * 1.2 + 3.5 * r);
  float bands = pow(f, 2.3) * 1.7;
  vec3 c = moodColor(f);
  vec3 col = c * bands * (0.32 + 0.6 * u_energy + u_level * 0.8);
  float vig = smoothstep(1.35, 0.15, length(p * vec2(0.85, 1.25)));
  col = col * vig * 0.8 + vec3(0.010, 0.012, 0.022);
  // A pool of light under the composer.
  col += moodColor(0.8) * exp(-length((p - vec2(0.0, -0.66)) * vec2(0.8, 2.2)) * 2.6) * (0.10 + 0.25 * u_energy + u_level * 1.2);
  // Film grain keeps the gradients from banding.
  col += (hash12(px * 0.73 + fract(u_time * 7.0) * 113.0) - 0.5) * 0.03;
  return vec4(max(col, 0.0), 1.0);
}
`;

/** The agent: an iridescent, breathing sphere that swirls when thinking and pulses when speaking. */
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
  float swirl = fbm(sp * 1.7 + n.xy * 0.9 + vec2(t * 0.22 * (1.0 + u_mood.z * 2.5), -t * 0.13));
  vec3 base = mix(moodColor(0.25), moodColor(1.0), swirl);
  float fres = pow(1.0 - n.z, 2.2);
  vec3 iri = palette(fres * 0.8 + swirl * 0.6 + t * 0.04, vec3(0.5), vec3(0.5), vec3(1.0), vec3(0.0, 0.33, 0.67));
  vec3 col = base * (0.3 + 0.8 * n.z) + iri * fres * 0.55;
  col += pow(max(dot(n, normalize(vec3(-0.45, 0.55, 0.75))), 0.0), 28.0) * 0.95;
  col += u_mood.z * vec3(0.95, 0.55, 1.0) * pow(0.5 + 0.5 * sin(ang * 2.0 - t * 4.5 + length(sp) * 7.0), 10.0) * 0.45;
  float outside = max(rr - 1.0, 0.0);
  float halo = exp(-outside * 4.0) * (0.22 + 0.45 * u_energy + u_level * 1.6) * (1.0 - body);
  vec4 o = vec4(col * body, body);
  o.rgb += moodColor(0.85) * halo;
  o.a = max(o.a, halo * 0.85);
  return o;
}
`;
