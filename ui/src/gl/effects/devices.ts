/** Dark glass base most cards sit on (premultiplied). */
export const BASE = /* glsl */ `
vec4 glassBase(vec2 uv, float alpha) {
  vec3 c = mix(vec3(0.030, 0.034, 0.052), vec3(0.050, 0.055, 0.085), uv.y);
  return vec4(c * alpha, alpha);
}
`;

/**
 * Lights as volumetric glows in their real colour; the HTML is lit by them.
 * u_lp[i] = (x, y, on, brightness) in uv, u_lc[i] = colour.
 */
export const GLOW = /* glsl */ `
${BASE}
uniform float u_count;
uniform vec4 u_lp[8];
uniform vec4 u_lc[8];
vec4 effect(vec2 uv, vec2 px) {
  float aspect = u_size.x / max(u_size.y, 1.0);
  vec3 light = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    if (float(i) >= u_count) break;
    vec4 L = u_lp[i];
    vec2 d = (uv - L.xy) * vec2(aspect, 1.0);
    float r = length(d);
    float a = atan(d.y, d.x);
    float rays = 0.55 + 0.45 * noise(vec2(a * 5.0 + float(i) * 3.1, u_time * 0.35 + float(i)));
    float k = L.z * (0.2 + 0.8 * L.w);
    float breathe = 1.0 + 0.04 * sin(u_time * 1.3 + float(i) * 2.0);
    light += u_lc[i].rgb * k * (exp(-r * 9.0) * 1.2 + exp(-r * 2.2) * 0.5 * rays * breathe + exp(-r * 0.8) * 0.12);
  }
  // Light falls on a soft haze that drifts slowly through the card.
  float haze = 0.75 + 0.5 * fbm(px * 0.012 + vec2(u_time * 0.03, -u_time * 0.05));
  vec3 bg = vec3(0.018, 0.020, 0.032) + light * 0.55 * haze;
  float lum = clamp(dot(light, vec3(0.333)), 0.0, 1.5);
  vec4 base = glassBase(uv, 0.5 + 0.35 * clamp(lum, 0.0, 1.0));
  base.rgb += bg * base.a;
  vec2 q = uv + clickRipple(uv, 0.006);
  vec4 html = content(q);
  html.rgb *= 0.72 + 0.65 * lum;
  html.rgb += light * html.a * 0.22;
  return over(html, base);
}
`;

/** A switch as a liquid that floods the card when on; taps send ripples through the HTML. */
export const FILL = /* glsl */ `
${BASE}
uniform float u_on;
vec4 effect(vec2 uv, vec2 px) {
  vec2 q = uv + clickRipple(uv, 0.012);
  float level = mix(-0.12, 1.12, u_on);
  float wave = sin(q.x * 8.0 + u_time * 2.1) * 0.022 + sin(q.x * 15.0 - u_time * 2.9) * 0.011;
  float s = q.y - (level + wave);
  float inside = smoothstep(0.008, -0.008, s);
  vec3 deep = u_accent * 0.32 + vec3(0.02, 0.0, 0.06);
  vec3 bright = mix(u_accent, vec3(1.0), 0.18);
  vec3 fill = mix(deep, bright, smoothstep(-0.9, 0.1, q.y - level)) * (0.7 + 0.45 * fbm(q * 3.0 + vec2(0.0, u_time * 0.15)));
  vec4 col = glassBase(uv, 0.5);
  col = over(vec4(fill * inside * 0.8, inside * 0.8), col);
  float meniscus = exp(-abs(s) * 90.0) * step(0.0, level) * step(level, 1.0);
  col.rgb += bright * meniscus * 0.9;
  col.a = max(col.a, meniscus * 0.6);
  vec4 html = content(q);
  html.rgb = mix(html.rgb, html.rgb * 1.08 + bright * 0.05 * html.a, inside);
  return over(html, col);
}
`;

/** A glass orb filled with liquid to the value, with caustics, bubbles and the number refracted. */
export const LIQUID = /* glsl */ `
${BASE}
uniform float u_value;
vec4 effect(vec2 uv, vec2 px) {
  vec2 c = vec2(u_size.x * 0.5, u_size.y * 0.44);
  float R = min(u_size.x, u_size.y) * 0.32;
  vec2 p = (px - c) / R;
  float r = length(p);
  float t = u_time;
  float level = mix(-1.0, 1.0, clamp(u_value, 0.0, 1.0));
  float tilt = (u_pointer.x - 0.5) * 0.5 * u_hover;
  float wave = sin(p.x * 3.0 + t * 1.7) * 0.055 + sin(p.x * 7.0 - t * 2.3) * 0.025 + p.x * tilt;
  float surface = level + wave;
  float inLiquid = smoothstep(surface + 0.015, surface - 0.015, p.y);
  float inOrb = smoothstep(1.0, 0.975, r);
  float depth = clamp((surface - p.y) * 0.55, 0.0, 1.0);
  vec3 shallow = u_accent * 0.85;
  vec3 deep = u_accent * 0.22 + vec3(0.01, 0.0, 0.05);
  vec3 lc = mix(shallow, deep, 0.35 + 0.65 * depth);
  lc += pow(fbm(p * 3.2 + vec2(t * 0.3, -t * 0.45)), 3.0) * 1.1 * u_accent;
  float bubbles = 0.0;
  for (int i = 0; i < 7; i++) {
    float fi = float(i);
    float x = (hash12(vec2(fi, 1.0)) - 0.5) * 1.3;
    float speed = 0.18 + hash12(vec2(fi, 2.0)) * 0.3;
    float y = mod(t * speed + hash12(vec2(fi, 3.0)) * 2.0, 2.0) - 1.0;
    float br = 0.025 + 0.03 * hash12(vec2(fi, 4.0));
    float d = length(p - vec2(x + sin(t * 2.0 + fi) * 0.04, y));
    bubbles += (smoothstep(br, br * 0.55, d) - smoothstep(br * 0.55, br * 0.2, d) * 0.6) * step(y, surface - 0.05);
  }
  float fres = pow(clamp(r, 0.0, 1.0), 7.0) * 0.55;
  float spec = smoothstep(0.32, 0.0, length(p - vec2(-0.4, 0.46))) * 0.55;
  vec3 col = (lc * inLiquid + vec3(0.9) * bubbles * 0.5) * inOrb;
  col += (vec3(0.75, 0.82, 1.0) * fres + spec) * inOrb;
  col += shallow * exp(-abs(p.y - surface) * 55.0) * inOrb * 0.9;
  float alpha = inOrb * max(0.08 + inLiquid * 0.78, fres + spec);
  float ring = exp(-abs(r - 1.0) * R * 0.3) * 0.55;
  vec4 orb = vec4(col + u_accent * ring, max(alpha, ring * 0.55));
  vec4 base = glassBase(uv, 0.48);
  base.rgb += u_accent * 0.06 * exp(-r * 1.2) * base.a;
  vec2 refr = inLiquid * inOrb * vec2(sin(p.y * 11.0 + t * 2.0) * 0.006, cos(p.x * 9.0 + t * 1.6) * 0.004);
  vec4 html = content(uv + refr);
  html.rgb = mix(html.rgb, html.rgb * 1.15, inLiquid * inOrb);
  return over(html, over(orb, base));
}
`;

/** Roller shutter: slats down to the closed fraction, warm daylight leaking through the gaps. */
export const SHUTTER = /* glsl */ `
${BASE}
uniform float u_pos; // 0 closed, 1 open
vec4 effect(vec2 uv, vec2 px) {
  float t = u_time;
  // Daylight behind the window.
  vec3 sky = mix(vec3(1.0, 0.78, 0.45), vec3(0.45, 0.65, 1.0), uv.y);
  float rays = pow(max(0.0, sin((uv.x + uv.y * 0.6) * 9.0 + t * 0.2)), 6.0) * 0.25;
  vec3 window = sky * (0.45 + rays) * (0.75 + 0.25 * fbm(uv * 3.0 + t * 0.05));
  float covered = step(u_pos, uv.y);
  float slats = max(6.0, floor(u_size.y / 22.0));
  float f = fract((uv.y - u_pos) * slats);
  float slat = smoothstep(0.0, 0.08, f) * smoothstep(1.0, 0.86, f);
  float shade = 0.35 + 0.65 * sin(f * PI);
  vec3 slatCol = mix(vec3(0.07, 0.08, 0.11), vec3(0.20, 0.21, 0.26), shade);
  float gap = (1.0 - slat) * covered;
  vec3 col = mix(window, slatCol, covered * slat) + sky * gap * 0.8;
  float edgeLight = exp(-abs(uv.y - u_pos) * u_size.y * 0.12) * (1.0 - step(0.999, u_pos));
  col += vec3(1.0, 0.85, 0.6) * edgeLight * 0.6;
  // Light spilling into the room below the opening.
  float spill = (1.0 - covered) * (0.25 + 0.75 * smoothstep(0.0, u_pos + 0.001, uv.y));
  vec4 base = vec4(col * 0.62, 0.62);
  vec4 html = content(uv + clickRipple(uv, 0.006));
  html.rgb *= 0.8 + 0.4 * spill;
  vec4 scrim = vec4(vec3(0.0), 0.4 * smoothstep(0.6, 0.0, uv.y) + 0.35 * smoothstep(0.55, 1.0, uv.y) * smoothstep(0.8, 0.0, uv.x));
  return over(html, over(scrim, base));
}
`;
