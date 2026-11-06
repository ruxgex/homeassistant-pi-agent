import { MOOD } from "./atmosphere";

/**
 * The backdrop as a live game skybox: a window onto a landscape under the real sky outside.
 *
 * The sun and moon sit where they really are for the house's location (see gl/sky.ts), so dawn,
 * golden hour, sunset and the blue hour happen at the right minute; the camera turns to follow
 * the sun by day and the moon (or the equator's stars) by night. The sky's colours come from the
 * sun's elevation; clouds are a lit, drifting layer whose edges glow when the sun is behind
 * them. The land changes with the season: blossom in spring, deep green and heat shimmer in
 * summer, red and gold leaves in autumn, bare trees and snow in winter. The weather (u_wx,
 * u_wx2, u_wx3: see gl/weather.ts) brings rain, snow, mist, wind in the trees and lightning that
 * strikes from the clouds at the same instant every card on the screen flashes.
 *
 * Projection: x is a slice of the horizon u_fov wide centred on heading u_yaw (cylindrical);
 * y above u_hz maps to elevation non-linearly, so the band near the horizon, where sunsets
 * happen, gets the most room.
 */
export const SKYBOX = /* glsl */ `
${MOOD}
uniform float u_yaw;      // heading of the screen's centre, radians from north
uniform float u_fov;      // horizontal field of view, radians
uniform float u_hz;       // screen height of the horizon, 0..1
uniform vec2 u_sun;       // azimuth, elevation (radians)
uniform vec4 u_moon;      // azimuth, elevation, phase (0 new, 0.5 full), lit fraction
uniform vec3 u_zenith;
uniform vec3 u_horizon;
uniform vec3 u_glow;      // light scattered around the sun
uniform vec3 u_light;     // light on the land and the clouds
uniform vec3 u_sunCol;
uniform float u_night;    // 1 when the stars are fully out
uniform vec4 u_season;    // spring, summer, autumn, winter (sum 1)
uniform vec4 u_env;       // heat, cold (snow lying), humid haze, aurora
uniform float u_sidereal; // the stars' turn, radians
uniform vec2 u_windVec;   // where the wind blows to, on the ground plane (east, north)
uniform float u_windX;    // ...and across the screen, -1..1
uniform float u_south;    // 1 south of the equator: the moon's lit side flips

const float EXPO = 1.25;
float wrapPi(float a) { return a - TAU * floor((a + PI) / TAU); }
vec3 dir3(float az, float el) { return vec3(cos(el) * sin(az), sin(el), cos(el) * cos(az)); }
float elevOf(float y) { float v = (y - u_hz) / (1.0 - u_hz); return v >= 0.0 ? pow(v, EXPO) * PI * 0.5 : v * PI * 0.5; }
vec2 screenOf(float az, float el) {
  float v = el >= 0.0 ? pow(el / (PI * 0.5), 1.0 / EXPO) : el / (PI * 0.5);
  return vec2(0.5 + wrapPi(az - u_yaw) / u_fov, u_hz + v * (1.0 - u_hz));
}
float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
float fbm4(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 r = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 4; i++) { v += a * noise(p); p = r * p * 2.03 + 11.7; a *= 0.5; }
  return v / 0.9375;
}
// Noise sampled on a circle round the viewer, so the land closes up all the way round.
float ring(float az, float freq, float seed) { return noise(vec2(cos(az), sin(az)) * freq + seed); }
float ridge(float az, float freq, float seed) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * (1.0 - abs(ring(az, freq, seed + float(i) * 17.0) * 2.0 - 1.0));
    freq *= 2.1;
    a *= 0.47;
  }
  return v;
}

vec3 skyAt(vec3 d, float el, float overcast, float low, float twi) {
  float h = clamp(el / (PI * 0.5), 0.0, 1.0);
  vec3 col = mix(u_horizon, u_zenith, pow(h, 0.45));
  float mu = max(dot(d, dir3(u_sun.x, u_sun.y)), 0.0);
  float open = 1.0 - overcast * 0.7;
  // Light scattered around the sun, and along the horizon towards it at sunrise and sunset.
  col += u_glow * (pow(mu, 6.0) * 0.22 + pow(mu, 40.0) * 0.45) * twi * open;
  col += u_glow * exp(-max(el, 0.0) * 8.0) * (0.2 + 0.8 * pow(mu, 3.0)) * low * twi * 0.6 * open;
  return col;
}

vec3 foliage(float h, vec4 S) {
  vec3 spring = mix(vec3(0.32, 0.52, 0.2), vec3(0.86, 0.6, 0.72), step(0.72, h));   // fresh leaves, some trees in blossom
  vec3 summer = mix(vec3(0.12, 0.3, 0.1), vec3(0.18, 0.36, 0.12), h);
  vec3 autumn = h < 0.33 ? vec3(0.8, 0.3, 0.06) : h < 0.66 ? vec3(0.88, 0.6, 0.12) : vec3(0.56, 0.14, 0.06);
  vec3 winter = vec3(0.2, 0.16, 0.13);                                                  // bare branches
  return spring * S.x + summer * S.y + autumn * S.z + winter * S.w;
}

vec4 effect(vec2 uv, vec2 px) {
  float t = u_time;
  float clouds = u_wx.x, rain = u_wx.y, snow = u_wx.z, fog = u_wx.w;
  float storm = u_wx2.x, wind = u_wx2.y, flash = u_wx2.w;
  float heat = u_env.x, cold = u_env.y, haze = u_env.z;
  vec4 S = u_season;
  float overcast = clamp(clouds * 0.72 + storm * 0.3 + rain * 0.15 + fog * 0.3, 0.0, 0.96);
  float clear = 1.0 - overcast;
  float aspect = u_size.x / u_size.y;
  float pxPerRad = u_size.x / u_fov;
  float low = 1.0 - smoothstep(0.0, 0.4, u_sun.y);     // sun near (or under) the horizon
  float twi = smoothstep(-0.32, -0.02, u_sun.y);        // ...but not so far under it that the glow is gone

  // Heat shimmer just above the land on a hot, clear day.
  float shimmer = heat * clear * exp(-abs(uv.y - u_hz - 0.03) * 28.0);
  float sx = uv.x + (sin(px.y * 0.9 + t * 7.0) * 0.6 + sin(px.y * 0.37 - t * 4.3) * 0.4) * shimmer * 1.6 / u_size.x;
  float az = u_yaw + (sx - 0.5) * u_fov;
  float el = elevOf(uv.y);
  vec3 d = dir3(az, max(el, 0.0));
  vec3 sunDir = dir3(u_sun.x, u_sun.y);
  float mu = max(dot(d, sunDir), 0.0);

  vec3 col = skyAt(d, el, overcast, low, twi);
  vec3 skyHz = skyAt(dir3(az, 0.01), 0.01, overcast, low, twi);
  float dim = 1.0 - storm * 0.4 - rain * 0.12;
  col = mix(col, vec3(lum(col)) * vec3(0.92, 0.96, 1.03) * 0.9, overcast) * dim;
  skyHz = mix(skyHz, vec3(lum(skyHz)) * vec3(0.92, 0.96, 1.03), overcast) * dim;

  // ── night sky: stars that turn with the hour, the Milky Way, shooting stars, aurora ──
  float dark = u_night * clear * smoothstep(0.0, 0.05, el);
  if (dark > 0.01) {
    float N = floor(TAU * pxPerRad / 2.6);
    vec2 g = vec2(fract((az + u_sidereal) / TAU) * N, el * pxPerRad / 2.6);
    vec2 cell = floor(g);
    float hs = hash12(cell);
    vec2 o = hash22(cell + 7.1) * 0.6 + 0.2;
    float st = step(0.986, hs) * smoothstep(0.6, 0.0, length(fract(g) - o)) * (0.3 + 0.7 * fract(hs * 91.7));
    st *= (0.65 + 0.35 * sin(t * (1.5 + fract(hs * 13.0) * 3.0) + hs * 40.0)) * (1.0 + step(0.997, hs));
    float band = exp(-pow((el - 0.6 - 0.35 * sin(az + u_sidereal + 1.2)) * 2.4, 2.0));
    float wash = 1.0 - u_moon.w * smoothstep(0.0, 0.25, u_moon.y) * 0.6;
    float mw = band * (0.3 + 0.7 * fbm4(g * 0.03)) * 0.16 * wash;
    col += (vec3(0.92, 0.94, 1.0) * st + vec3(0.55, 0.58, 0.78) * mw) * dark;

    float slot = floor(t / 8.0);
    float hsl = hash12(vec2(slot, 3.3));
    float age = t - slot * 8.0;
    if (hsl > 0.6 && age < 0.8) {
      vec2 dir = normalize(vec2(hsl > 0.8 ? -1.0 : 1.0, -0.42));
      vec2 head = vec2(0.2 + 0.6 * hash12(vec2(slot, 1.0)), 0.68 + 0.26 * hash12(vec2(slot, 2.0))) * u_size + dir * age * 440.0;
      vec2 q = px - head;
      float along = dot(q, -dir);
      float trail = step(0.0, along) * exp(-along / 60.0) * smoothstep(1.4, 0.0, abs(dot(q, vec2(-dir.y, dir.x))));
      col += vec3(0.95, 0.96, 1.0) * trail * (1.0 - age / 0.8) * dark;
    }

    if (u_env.w > 0.01) {
      float sway = noise(vec2(az * 2.5 + t * 0.02, t * 0.04));
      float base = 0.16 + 0.1 * sin(az * 4.0 + sway * 4.0 + t * 0.07);
      float rise = el - base;
      float curtain = smoothstep(-0.015, 0.03, rise) * exp(-max(rise, 0.0) * 3.5);
      float rays = 0.4 + 0.6 * noise(vec2(az * 70.0 + sway * 6.0, t * 0.15));
      vec3 ac = mix(vec3(0.12, 0.95, 0.5), vec3(0.6, 0.28, 0.9), smoothstep(0.02, 0.45, rise));
      col += ac * curtain * rays * u_env.w * dark * 0.22;
    }
  }

  // ── the sun ──
  vec2 sp = screenOf(u_sun.x, u_sun.y) * u_size;
  float R = clamp(u_size.y * 0.028, 11.0, 32.0);
  vec2 dq = px - sp;
  dq.y *= mix(1.0, 1.18, low);                           // flattened by the thick air at the horizon
  float sr = length(dq);
  float sunVis = smoothstep(-0.03, 0.01, u_sun.y) * (1.0 - overcast * 0.94);
  col += u_sunCol * (smoothstep(R, R * 0.9, sr) * 1.5 + exp(-sr / (R * 1.1)) * 0.45 + exp(-sr / (R * 6.0)) * 0.16) * sunVis;

  // ── the moon, in its real phase ──
  vec2 mp = screenOf(u_moon.x, u_moon.y) * u_size;
  float MR = R * 0.78;
  vec2 mq = (px - mp) / MR;
  float mr = length(mq);
  float moonVis = smoothstep(-0.02, 0.03, u_moon.y) * (1.0 - overcast * 0.9);
  if (mr < 8.0 && moonVis > 0.0) {
    float disc = smoothstep(1.0, 0.92, mr);
    vec3 n = vec3(mq, sqrt(max(1.0 - mr * mr, 0.0)));
    float ph = u_moon.z * TAU;
    vec3 L = vec3(sin(ph) * (u_south > 0.5 ? -1.0 : 1.0), 0.0, -cos(ph));
    float lit = smoothstep(-0.05, 0.1, dot(n, L));
    float maria = 0.76 + 0.24 * noise(mq * 2.6 + 5.0) - 0.08 * smoothstep(0.55, 0.75, noise(mq * 6.0 + 2.0));
    vec3 mc = vec3(0.94, 0.93, 0.87) * maria * (lit + 0.03);
    float nightK = mix(0.38, 1.0, u_night);
    col = mix(col, col * (1.0 - u_night * 0.9) + mc * nightK, disc * moonVis);
    col += vec3(0.62, 0.68, 0.88) * exp(-max(mr - 1.0, 0.0) * 1.3) * (1.0 - disc) * u_moon.w * u_night * moonVis * 0.14;
  }

  // ── clouds: a lit layer drifting with the wind ──
  if (el > 0.0) {
    float k = cos(el) / (sin(el) + 0.05);
    vec2 drift = u_windVec * t * (0.004 + 0.03 * wind);
    vec2 q = vec2(sin(az), cos(az)) * k * 0.55 + drift;
    float n1 = fbm4(q * 1.1);
    float n2 = fbm4(q * 2.7 + vec2(3.1, 7.7) + drift * 0.6);
    float dens = n1 * 0.62 + n2 * 0.38;
    float thr = mix(0.7, 0.16, clouds);
    float c = smoothstep(thr, thr + 0.16 + 0.22 * clouds, dens);
    float fade = smoothstep(0.0, 0.09, el);
    float ns = fbm4((q + vec2(sin(u_sun.x), cos(u_sun.x)) * 0.09) * 1.1);
    float shade = clamp(0.5 + (n1 - ns) * 3.5, 0.0, 1.0);
    vec3 cLit = u_light * (0.55 + 0.6 * shade) + u_glow * pow(mu, 4.0) * 0.55 * low * twi;
    vec3 cDark = mix(u_horizon, u_zenith, 0.6) * 0.5 + u_light * 0.12;
    vec3 cc = mix(cDark, cLit, shade * (1.0 - storm * 0.6));
    cc = mix(cc, vec3(lum(cc)) * vec3(0.85, 0.88, 0.95) * 0.75, clamp(storm * 0.8 + rain * 0.35 + snow * 0.5 + overcast * 0.3, 0.0, 1.0));
    // Silver linings: thin edges glow when the sun is behind them.
    cc += u_glow * pow(mu, 10.0) * (1.0 - c) * 1.3 * twi * (1.0 - overcast * 0.5);
    cc += vec3(0.5, 0.55, 0.72) * u_moon.w * smoothstep(0.0, 0.2, u_moon.y) * u_night * 0.16 * shade;
    // Lightning lights the clouds from inside.
    cc += vec3(0.75, 0.8, 1.0) * flash * (0.5 + 0.7 * shade);
    col = mix(col, cc * dim, c * mix(0.62, 0.96, clouds) * fade);
    // High cirrus on fair days.
    float ci = smoothstep(0.55, 0.88, noise(vec2(q.x * 0.6 - q.y * 0.3, q.y * 3.2) + drift * 0.4)) * clear * 0.22 * fade;
    col = mix(col, cLit * 1.05, ci);
  }

  // ── lightning: a bolt from the clouds to the hills, as every card flashes ──
  if (flash > 0.02) {
    float bx = (0.12 + 0.76 * u_wx3.x) * u_size.x;
    float top = u_size.y * 0.95;
    float bottom = (u_hz + 0.02) * u_size.y;
    if (px.y < top && px.y > bottom) {
      float yy = (top - px.y) / u_size.y;
      float off = (noise(vec2(yy * 8.0, u_wx3.x * 50.0)) - 0.5) * 140.0 * yy + (noise(vec2(yy * 38.0, u_wx3.x * 20.0)) - 0.5) * 26.0;
      float dx = abs(px.x - bx - off);
      float bolt = exp(-dx / 1.4) + exp(-dx / 12.0) * 0.35;
      // A side branch that forks off and fades.
      float yb = yy - 0.18 - 0.2 * fract(u_wx3.x * 7.0);
      if (yb > 0.0 && yb < 0.25) {
        float dxb = abs(px.x - bx - off - yb * u_size.y * (fract(u_wx3.x * 3.0) > 0.5 ? 0.6 : -0.6) - (noise(vec2(yb * 30.0, 9.0)) - 0.5) * 18.0);
        bolt += (exp(-dxb / 1.2) + exp(-dxb / 8.0) * 0.2) * (1.0 - yb / 0.25) * 0.7;
      }
      col += vec3(0.86, 0.89, 1.0) * bolt * flash * 1.6;
    }
    col += vec3(0.75, 0.8, 1.0) * flash * 0.22 * smoothstep(u_hz, 1.0, uv.y);
  }

  // ── the land: far mountains, wooded hills and the near treeline, fading into the haze ──
  float y = uv.y;
  float towardSun = pow(max(cos(az - u_sun.x), 0.0), 6.0);
  float rimK = towardSun * (0.3 + 0.7 * low) * twi * clear;
  vec3 amb = (mix(u_horizon, u_zenith, 0.5) * 0.55 + u_light * 0.42) * (1.0 - overcast * 0.3) * dim + vec3(0.6, 0.66, 0.88) * flash * 0.35;
  // Moonlight: a full moon silvers the land, and snow most of all.
  amb += vec3(0.5, 0.56, 0.75) * u_moon.w * smoothstep(0.0, 0.3, u_moon.y) * u_night * (1.0 - overcast * 0.7) * 0.22;
  float snowCover = clamp(max(snow * 1.3, cold), 0.0, 1.0);
  vec3 snowCol = vec3(0.86, 0.9, 1.0);
  vec3 grass = S.x * vec3(0.3, 0.48, 0.18) + S.y * vec3(0.24, 0.36, 0.12) + S.z * vec3(0.42, 0.32, 0.14) + S.w * vec3(0.3, 0.28, 0.24);
  float haze3 = fog * 0.3 + haze * 0.12;

  float hFar = u_hz + 0.01 + 0.15 * pow(ridge(az, 2.2, 3.0), 1.7);
  float hMid = u_hz + 0.004 + 0.075 * pow(ridge(az + 1.3, 4.2, 11.0), 1.3);
  float hNear = u_hz - 0.03 + 0.035 * ring(az, 5.0, 23.0) + 0.012 * ring(az, 17.0, 5.0);

  // Edges are blended over a pixel or so: the backdrop renders at reduced resolution.
  float aa = 1.4 / u_size.y;
  if (y < hFar + aa) {
    float alt = (y - u_hz) / 0.15;
    float line = mix(0.62, 0.22, max(S.w, cold)) - snow * 0.15 + (noise(vec2(az * 60.0, y * 90.0)) - 0.5) * 0.18;
    vec3 alb = mix(vec3(0.3, 0.32, 0.38), snowCol, smoothstep(line, line + 0.06, alt));
    vec3 lc = alb * amb;
    lc = mix(lc, skyHz, clamp(0.6 + haze3, 0.0, 0.97));
    lc += u_glow * exp(-max(hFar - y, 0.0) * u_size.y / 5.0) * rimK * 0.4;
    col = mix(col, lc, smoothstep(hFar + aa, hFar - aa, y));
  }
  if (y < hMid + aa) {
    float tex = noise(vec2(az * 140.0, y * 220.0));
    vec3 alb = mix(grass * 0.55, foliage(fract(tex * 3.0), S) * 0.6, 0.55) * (0.8 + 0.3 * tex);
    alb = mix(alb, snowCol * 0.9, snowCover * 0.8 * smoothstep(0.3, 0.7, tex + 0.3));
    vec3 lc = alb * amb;
    lc = mix(lc, skyHz, clamp(0.36 + haze3, 0.0, 0.95));
    lc += u_glow * exp(-max(hMid - y, 0.0) * u_size.y / 4.0) * rimK * 0.3;
    col = mix(col, lc, smoothstep(hMid + aa, hMid - aa, y));
  }

  // The near treeline: conifers and broadleaf trees in their season's colours, swaying in the wind.
  float tx = az * pxPerRad;
  float cw = 11.0;
  float wood = smoothstep(0.3, 0.6, ring(az, 6.0, 31.0));
  float treeMask = 0.0;
  vec3 treeCol = vec3(0.0);
  float yPx = (y - hNear) * u_size.y;
  if (yPx < 40.0 && yPx > -2.0) {
    for (int i = -1; i <= 1; i++) {
      float ci = floor(tx / cw) + float(i);
      float th = hash12(vec2(ci, 4.2));
      if (fract(th * 7.3) > 0.12 + wood * 0.85) continue;
      float H = 9.0 + 24.0 * fract(th * 3.1) * (0.5 + 0.5 * wood);
      float conifer = step(0.6, fract(th * 5.7));
      float cx = (ci + 0.5 + (fract(th * 11.3) - 0.5) * 0.5) * cw;
      float dy = yPx;
      float dx = tx - cx - sin(t * (1.0 + wind) + ci) * wind * 2.4 * clamp(dy / H, 0.0, 1.0);
      float m;
      if (conifer > 0.5) m = step(0.0, dy) * step(abs(dx), (H - dy) * 0.3 + 0.6);
      else {
        float crown = step(length(vec2(dx * 1.05, dy - H * 0.62)), H * 0.4);
        // In winter the broadleaf crowns are bare: only a lace of branches.
        crown *= 1.0 - S.w * step(0.42, noise(vec2(dx, dy) * 0.7 + ci));
        m = max(crown, step(0.0, dy) * step(dy, H * 0.5) * step(abs(dx), 1.0));
      }
      if (m > 0.5 && treeMask < 0.5) {
        vec3 tc = conifer > 0.5 ? vec3(0.07, 0.17, 0.1) : foliage(fract(th * 17.0), S);
        float top = smoothstep(H * 0.45, H, dy) * snowCover * step(0.4, noise(vec2(dx, dy) * 0.5 + ci));
        treeCol = mix(tc, snowCol, top * 0.85);
        treeMask = 1.0;
      }
    }
  }
  if (y < hNear + aa || treeMask > 0.5) {
    float tex = noise(px * vec2(0.08, 0.3));
    vec3 alb = treeMask > 0.5 ? treeCol : mix(grass, snowCol, snowCover * smoothstep(0.2, 0.6, tex + snowCover * 0.4)) * (0.85 + 0.25 * tex);
    vec3 lc = alb * amb * 0.85;
    lc = mix(lc, skyHz, clamp(0.12 + haze3 * 0.8, 0.0, 0.9));
    lc *= mix(0.5, 1.0, smoothstep(0.0, u_hz, y));
    // The edge of the treeline catches the low sun.
    lc += u_glow * exp(-max(yPx, 0.0) / 1.5) * step(0.5, treeMask) * rimK * 0.25;
    col = mix(col, lc, max(treeMask, smoothstep(hNear + aa, hNear - aa, y)));
  }

  // Mist in the valleys (thicker in autumn and on humid days), and the fog bank itself.
  float valley = exp(-abs(y - u_hz - 0.01) * 38.0) * (0.12 + S.z * 0.18 + haze * 0.18 + fog * 0.5);
  col = mix(col, skyHz * 1.04, clamp(valley, 0.0, 0.85));
  if (fog > 0.01) {
    float m = fbm(vec2(uv.x * aspect * 1.6 + t * 0.02, uv.y * 5.0 - t * 0.006));
    float a = fog * smoothstep(0.9, 0.0, y) * (0.4 + 0.6 * m) * 0.8;
    col = mix(col, mix(skyHz, vec3(lum(skyHz)), 0.5) * 1.05, clamp(a, 0.0, 0.92));
  }

  // ── what falls: rain, snow, autumn leaves, spring petals; fireflies on summer nights ──
  vec3 airLight = amb * 1.4 + vec3(0.08);
  if (rain > 0.01) {
    float r = 0.0;
    for (int L = 0; L < 2; L++) {
      float fl = float(L);
      vec2 rp = px * (1.0 + fl * 0.6);
      rp.x += rp.y * (0.1 + 0.5 * wind) * u_windX;
      float hh = hash12(vec2(floor(rp.x / 3.0), fl));
      float yy = fract(rp.y * 0.005 + t * (1.5 + hh) * (1.0 + fl * 0.4) + hh * 10.0);
      r += step(1.0 - 0.18 * min(rain * 1.5, 1.0), hh) * smoothstep(0.88, 1.0, yy) * smoothstep(1.0, 0.98, yy) * (0.4 - fl * 0.14);
    }
    col += airLight * r * rain;
    col = mix(col, col * 0.85 + skyHz * 0.08, rain * 0.4);
  }
  if (snow > 0.01) {
    float s = 0.0;
    for (int L = 0; L < 3; L++) {
      float fl = float(L);
      vec2 g = px / (40.0 - fl * 10.0);
      g.y += t * (0.35 + fl * 0.22);
      g.x += t * wind * u_windX * (0.4 + fl * 0.2) + sin(t * 0.5 + g.y * 0.7 + fl * 2.0) * 0.25;
      vec2 cell = floor(g);
      vec2 o = (hash22(cell + fl * 31.0) - 0.5) * 0.6;
      float rr = 0.05 + 0.035 * (2.0 - fl);
      s += smoothstep(rr + 0.05, rr * 0.3, length(fract(g) - 0.5 - o)) * step(1.0 - snow * 0.45, hash12(cell + fl * 5.0)) * (0.5 + fl * 0.25);
    }
    col += mix(airLight, vec3(0.92), 0.5) * s * snow * 0.75;
  }
  float leaves = S.z * (0.25 + 0.75 * wind) * (1.0 - rain) * (1.0 - snow);
  float petals = S.x * (0.12 + 0.5 * wind) * (1.0 - rain) * (1.0 - snow) * u_wx2.z;
  if (leaves + petals > 0.02) {
    for (int L = 0; L < 2; L++) {
      float fl = float(L);
      float sc = 90.0 - fl * 35.0;
      vec2 g = px / sc;
      g.y += t * (0.12 + fl * 0.08);
      g.x -= t * u_windX * (0.08 + 0.35 * wind) * (1.0 + fl * 0.5);
      vec2 cell = floor(g);
      vec2 h = hash22(cell + fl * 17.0);
      if (h.x > (leaves + petals) * 0.5) continue;
      vec2 c = 0.5 + 0.32 * vec2(sin(t * 0.9 + h.y * 30.0), cos(t * 0.7 + h.x * 20.0));
      vec2 f = fract(g) - c;
      float a = t * (1.5 + h.y * 2.0) + h.x * 30.0;
      f = mat2(cos(a), sin(a), -sin(a), cos(a)) * f;
      float flip = abs(sin(t * 2.3 + h.y * 9.0)) * 0.7 + 0.3;
      float sz = (0.06 + fl * 0.02) * (60.0 / sc) * 1.5;
      float m = smoothstep(1.0, 0.7, length(f / vec2(sz, sz * 0.45 * flip)));
      bool isPetal = hash12(cell + 3.0) * (leaves + petals) < petals;
      vec3 lc = isPetal ? vec3(0.98, 0.78, 0.86) : foliage(h.y, vec4(0.0, 0.0, 1.0, 0.0));
      col = mix(col, lc * (amb * 1.2 + 0.05), m * 0.9);
    }
  }
  float flies = S.y * smoothstep(0.35, 0.85, u_night) * (1.0 - rain) * (1.0 - snow) * (1.0 - wind * 0.8) * (1.0 - fog);
  if (flies > 0.02 && y < u_hz + 0.06) {
    vec2 g = px / 46.0;
    vec2 cell = floor(g);
    vec2 h = hash22(cell + 51.0);
    if (h.x < flies * 0.6) {
      vec2 c = 0.5 + 0.35 * vec2(sin(t * 0.45 + h.y * 20.0), cos(t * 0.38 + h.x * 13.0));
      float blink = pow(max(sin(t * (0.9 + h.y) + h.x * 30.0), 0.0), 5.0);
      float dd = length((fract(g) - c) * 46.0);
      col += vec3(0.85, 1.0, 0.35) * (exp(-dd / 1.4) + exp(-dd / 6.0) * 0.3) * blink * flies;
    }
  }

  // The assistant's mood: a soft pool of light under the composer.
  vec2 p = (px - u_size * 0.5) / u_size.y;
  col += moodColor(0.8) * exp(-length((p - vec2(0.0, -0.66)) * vec2(0.8, 2.2)) * 2.6) * (0.06 + 0.04 * u_energy + u_level * 0.3);

  // Legibility: a little dimmer overall, darker behind the title and the composer, vignetted.
  col *= 0.8;
  col *= 1.0 - 0.38 * smoothstep(0.6, 1.0, uv.y) * smoothstep(0.75, 0.0, uv.x);
  col *= 1.0 - 0.5 * smoothstep(0.3, 0.0, uv.y);
  col *= mix(0.7, 1.0, smoothstep(1.35, 0.35, length((uv - 0.5) * vec2(aspect * 0.7, 1.0))));
  col += (hash12(px * 0.73) - 0.5) * 0.02;
  return vec4(max(col, 0.0), 1.0);
}
`;
