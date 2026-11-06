import { BASE } from "./devices";

/**
 * A live sky for the weather. Every parameter eases, so going from sunny to rain is a transition.
 * Rain also beads on the glass, and each drop refracts the HTML behind it.
 */
export const SKY = /* glsl */ `
uniform float u_day;    // 1 day, 0 night
uniform float u_clouds; // coverage 0..1
uniform float u_rain;
uniform float u_snow;
uniform float u_fog;
uniform float u_storm;
uniform float u_wind;
vec4 effect(vec2 uv, vec2 px) {
  float t = u_time;
  float aspect = u_size.x / u_size.y;
  vec3 sky = mix(mix(vec3(0.08, 0.075, 0.15), vec3(0.02, 0.02, 0.045), uv.y), mix(vec3(0.55, 0.74, 1.0), vec3(0.16, 0.38, 0.82), uv.y), u_day);
  sky = mix(sky, vec3(dot(sky, vec3(0.333))) * 0.8, clamp(u_clouds * 0.55 + u_storm * 0.35, 0.0, 1.0));
  float clear = 1.0 - u_clouds * 0.85;

  vec2 d = (uv - vec2(0.8, 0.76)) * vec2(aspect, 1.0);
  float sr = length(d);
  float rays = pow(max(0.0, sin(atan(d.y, d.x) * 12.0 + t * 0.25)), 8.0) * exp(-sr * 3.0) * 0.35;
  sky += vec3(1.0, 0.86, 0.58) * (smoothstep(0.075, 0.065, sr) + exp(-sr * 6.0) * 0.6 + rays) * u_day * clear;
  float moon = smoothstep(0.055, 0.05, sr) * smoothstep(0.05, 0.056, length(d - vec2(0.024, 0.014)));
  sky += vec3(0.86, 0.89, 1.0) * (moon + exp(-sr * 9.0) * 0.22) * (1.0 - u_day) * clear;
  float h = hash12(floor(px / 3.0));
  sky += vec3(step(0.993, h) * (0.5 + 0.5 * sin(t * 2.0 + h * 80.0))) * (1.0 - u_day) * clear * smoothstep(0.2, 0.8, uv.y);

  vec2 cuv = uv * vec2(aspect, 1.0) * 1.6;
  float c1 = fbm(cuv + vec2(t * 0.02 * (1.0 + u_wind), 0.0));
  float c2 = fbm(cuv * 1.8 + vec2(t * 0.035 * (1.0 + u_wind), 3.0));
  float cov = mix(0.78, 0.3, u_clouds);
  float cl = smoothstep(cov, cov + 0.22, c1 * 0.6 + c2 * 0.4);
  vec3 cloudC = mix(vec3(0.15, 0.14, 0.17), vec3(0.95, 0.94, 0.92), u_day);
  cloudC = mix(cloudC, vec3(0.24, 0.26, 0.31), clamp(u_storm * 0.7 + u_rain * 0.4, 0.0, 1.0));
  cloudC *= 0.72 + 0.38 * smoothstep(0.3, 0.9, c2);
  sky = mix(sky, cloudC, cl * 0.92);

  // The same lightning as the rest of the screen (gl/weather.ts), so the sky and the room flash together.
  float flash = u_wx2.w * smoothstep(0.0, 0.5, u_storm);
  sky += vec3(0.8, 0.85, 1.0) * flash * 0.9;

  float fogN = fbm(vec2(uv.x * 2.0 + t * 0.03, uv.y * 6.0));
  sky = mix(sky, vec3(0.62, 0.66, 0.73) * mix(0.3, 1.0, u_day), u_fog * smoothstep(1.0, 0.0, uv.y) * (0.45 + 0.55 * fogN));

  float rain = 0.0;
  for (int L = 0; L < 2; L++) {
    float fl = float(L);
    vec2 rp = px * (1.0 + fl * 0.6);
    rp.x += rp.y * 0.22 * (1.0 + u_wind);
    float column = floor(rp.x / 3.0);
    float hh = hash12(vec2(column, fl));
    float y = fract(rp.y * 0.006 + t * (1.4 + hh) * (1.0 + fl * 0.4) + hh * 10.0);
    rain += step(0.82, hh) * smoothstep(0.9, 1.0, y) * smoothstep(1.0, 0.98, y) * 0.35 * (1.0 - fl * 0.4);
  }
  sky += vec3(0.7, 0.8, 1.0) * rain * u_rain;

  float snow = 0.0;
  for (int L = 0; L < 3; L++) {
    float fl = float(L);
    vec2 sp = px / (22.0 - fl * 6.0);
    sp.y += t * (0.6 + fl * 0.35);
    sp.x += sin(t * 0.6 + sp.y * 0.5 + fl) * 0.4;
    vec2 cell = floor(sp);
    vec2 f = fract(sp) - 0.5;
    vec2 o = hash22(cell + fl * 13.0) - 0.5;
    snow += smoothstep(0.13 - fl * 0.025, 0.0, length(f - o * 0.6)) * step(0.4, hash12(cell + fl));
  }
  sky += vec3(snow) * u_snow * 0.9;

  vec2 dropOff = vec2(0.0);
  if (u_rain > 0.01) {
    vec2 dp = px / 24.0;
    vec2 cell = floor(dp);
    vec2 f = fract(dp) - 0.5;
    vec2 h2 = hash22(cell);
    float life = fract(t * 0.12 + h2.x);
    vec2 c = (h2 - 0.5) * 0.5;
    c.y -= life * life * 0.35 * step(0.7, h2.y);
    float rad = 0.12 + 0.17 * h2.y;
    float dd = length(f - c);
    float m = smoothstep(rad, rad * 0.65, dd) * step(0.35, h2.x) * u_rain;
    vec2 nrm = (f - c) / rad;
    // Drops refract the HTML only away from the text, so the figures stay legible.
    float text = max(smoothstep(0.62, 0.74, uv.y) * smoothstep(0.62, 0.42, uv.x), smoothstep(0.48, 0.32, uv.y));
    dropOff = -nrm * m * 0.012 * (1.0 - text);
    sky = mix(sky, sky * 0.7 + 0.08, m * 0.5);
    sky += vec3(m * smoothstep(0.55, 0.0, length(nrm - vec2(-0.35, 0.4))) * 0.6);
  }
  sky *= mix(1.0, 0.72, u_day);
  vec4 base = vec4(sky * 0.9, 0.9);
  float scrim = 0.42 * smoothstep(0.75, 0.0, uv.y) + 0.45 * smoothstep(0.5, 1.0, uv.y) * smoothstep(0.75, 0.0, uv.x);
  base = over(vec4(0.0, 0.0, 0.0, scrim), base);
  vec4 html = content(uv + dropOff);
  return over(html, base);
}
`;

/** Frosted glass: soft, slow caustics behind, and a lens that follows the pointer and magnifies the HTML. */
export const GLASS = /* glsl */ `
${BASE}
uniform float u_lens;
vec4 effect(vec2 uv, vec2 px) {
  float t = u_time;
  vec2 q = px * 0.007;
  float c1 = fbm(q + vec2(t * 0.025, t * 0.015));
  float c2 = fbm(q * 1.5 - vec2(t * 0.02, -t * 0.01) + c1 * 1.2);
  float caust = pow(1.0 - abs(c2 * 2.0 - 1.0), 5.0);
  vec4 base = glassBase(uv, 0.52);
  base.rgb += (u_accent * caust * 0.08 + mix(u_accent, vec3(1.0, 0.72, 0.45), uv.x) * 0.06 * (1.0 - uv.y)) * base.a;
  vec2 pp = u_pointer * u_size;
  float R = min(90.0, min(u_size.x, u_size.y) * 0.45);
  vec2 dv = px - pp;
  float r = length(dv);
  float lens = smoothstep(R, R * 0.75, r) * u_hover * u_lens;
  float k = lens * (1.0 - (r / R) * (r / R)) * 0.42;
  vec2 dir = dv / u_size;
  vec2 rp = clickRipple(uv, 0.008);
  vec4 h = content(uv - dir * k + rp);
  h.r = content(uv - dir * k * 1.06 + rp).r;
  h.b = content(uv - dir * k * 0.94 + rp).b;
  float ring = exp(-abs(r - R) * 0.3) * u_hover * u_lens * 0.3;
  base.rgb += vec3(1.0, 0.92, 0.8) * ring + vec3(1.0, 0.95, 0.88) * lens * 0.04;
  base.a = max(base.a, ring);
  return over(h, base);
}
`;
