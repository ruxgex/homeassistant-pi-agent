import { describe, expect, it } from "vitest";
import { angleDiff, bodies, environment, heading, seasons, skyColors } from "../ui/src/themes/webgl/gl/sky";

const AMSTERDAM = { latitude: 52.37, longitude: 4.89 };

/** The minute (UTC) the sun's upper limb crosses the horizon, scanning [from, to). */
function crossing(from: string, to: string, rising: boolean): Date {
	for (let t = Date.parse(from); t < Date.parse(to); t += 60_000) {
		const a = bodies(new Date(t), AMSTERDAM).sunElevation;
		const b = bodies(new Date(t + 60_000), AMSTERDAM).sunElevation;
		if (rising ? a < -0.833 && b >= -0.833 : a > -0.833 && b <= -0.833) return new Date(t);
	}
	throw new Error("no crossing");
}

const minutesApart = (a: Date, b: string) => Math.abs(a.getTime() - Date.parse(b)) / 60_000;

describe("the skybox's sky", () => {
	it("puts the sun where it is: midsummer noon, sunrise and sunset in Amsterdam", () => {
		const noon = bodies(new Date("2026-06-21T11:42:00Z"), AMSTERDAM);
		expect(noon.sunElevation).toBeCloseTo(90 - 52.37 + 23.44, 0);
		expect(Math.abs(angleDiff(noon.sunAzimuth, 180))).toBeLessThan(2);
		// Published times: sunrise 05:18 CEST, sunset 22:06 CEST.
		expect(minutesApart(crossing("2026-06-21T02:00:00Z", "2026-06-21T05:00:00Z", true), "2026-06-21T03:18:00Z")).toBeLessThan(4);
		expect(minutesApart(crossing("2026-06-21T18:00:00Z", "2026-06-21T22:00:00Z", false), "2026-06-21T20:06:00Z")).toBeLessThan(4);
		// Midwinter: low and short.
		const winter = bodies(new Date("2026-12-21T11:40:00Z"), AMSTERDAM);
		expect(winter.sunElevation).toBeCloseTo(90 - 52.37 - 23.44, 0);
	});

	it("follows the moon's phases", () => {
		// Full moon 3 Jan 2026 10:03 UTC, new moon 18 Jan 2026 19:52 UTC.
		const full = bodies(new Date("2026-01-03T10:03:00Z"), AMSTERDAM);
		expect(full.moonPhase).toBeCloseTo(0.5, 1);
		expect(full.moonLight).toBeGreaterThan(0.97);
		expect(bodies(new Date("2026-01-18T19:52:00Z"), AMSTERDAM).moonLight).toBeLessThan(0.03);
		// A full moon rises as the sun sets: at midnight it is high in the south.
		const midnight = bodies(new Date("2026-01-03T00:00:00Z"), AMSTERDAM);
		expect(midnight.moonElevation).toBeGreaterThan(40);
		expect(Math.abs(angleDiff(midnight.moonAzimuth, 180))).toBeLessThan(25);
	});

	it("knows the season, flipped south of the equator and always summer at it", () => {
		const july = new Date("2026-07-15T12:00:00Z");
		expect(seasons(july, 52).summer).toBeCloseTo(1, 5);
		expect(seasons(july, -34).winter).toBeCloseTo(1, 5);
		expect(seasons(july, 1).summer).toBeCloseTo(1, 5);
		expect(seasons(new Date("2026-10-20T12:00:00Z"), 45).autumn).toBeCloseTo(1, 5);
		// Around a change the two seasons blend, and the weights always sum to 1.
		const edge = seasons(new Date("2026-03-01T00:00:00Z"), 45);
		expect(edge.winter).toBeGreaterThan(0.2);
		expect(edge.spring).toBeGreaterThan(0.2);
		for (let m = 0; m < 12; m++) {
			const s = seasons(new Date(Date.UTC(2026, m, 7)), 45);
			expect(s.spring + s.summer + s.autumn + s.winter).toBeCloseTo(1, 5);
		}
	});

	it("colours the sky by the sun: night, sunset, noon", () => {
		expect(skyColors(-25).night).toBe(1);
		expect(skyColors(40).night).toBe(0);
		const sunset = skyColors(0);
		expect(sunset.horizon[0]).toBeGreaterThan(sunset.horizon[2]); // warm horizon
		const noon = skyColors(50);
		expect(noon.zenith[2]).toBeGreaterThan(noon.zenith[0]); // blue overhead
	});

	it("turns the view to keep the sun right of centre by day", () => {
		const env = environment({ date: new Date("2026-06-21T18:30:00Z"), place: AMSTERDAM, temperature: 22 });
		expect(env.located).toBe(true);
		expect(angleDiff(env.sunAzimuth, heading(env, 100))).toBeCloseTo(22, 3);
		expect(env.heat).toBe(0);
		expect(environment({ date: new Date("2026-01-15T12:00:00Z"), place: AMSTERDAM, temperature: -4 }).cold).toBeGreaterThan(0.9);
	});
});
