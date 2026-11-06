import { describe, expect, it } from "vitest";
import { agenda, dayLabel, fmtCountdown, parseDuration, parseHaDate, timerProgress } from "../ui/src/widgets/format";
import type { EntityState } from "../ui/src/live";

const timer = (state: string, attributes: Record<string, unknown>) => ({ entity_id: "timer.t", state, name: "T", attributes, last_changed: "" }) as EntityState;

describe("timers", () => {
	it("reads Home Assistant durations", () => {
		expect(parseDuration("0:10:00")).toBe(600_000);
		expect(parseDuration("1:00:05")).toBe(3_605_000);
		expect(parseDuration("1 day, 0:00:01")).toBe(86_401_000);
		expect(parseDuration("2 days, 1:00:00")).toBe(176_400_000);
		expect(parseDuration(undefined)).toBe(0);
	});

	it("shows time left rounded up, reaching 0:00 only at the end", () => {
		expect(fmtCountdown(0)).toBe("0:00");
		expect(fmtCountdown(-5)).toBe("0:00");
		expect(fmtCountdown(1)).toBe("0:01");
		expect(fmtCountdown(65_000)).toBe("1:05");
		expect(fmtCountdown(3_905_000)).toBe("1:05:05");
	});

	it("counts down to finishes_at when active, and holds otherwise", () => {
		const now = Date.parse("2030-01-01T10:00:00Z");
		expect(timerProgress(timer("active", { duration: "0:10:00", finishes_at: "2030-01-01T10:04:00+00:00" }), now)).toEqual({ left: 240_000, total: 600_000, state: "active" });
		expect(timerProgress(timer("active", { duration: "0:10:00", finishes_at: "2030-01-01T09:00:00+00:00" }), now).left).toBe(0);
		expect(timerProgress(timer("active", { duration: "0:10:00", remaining: "0:02:00" }), now).left).toBe(120_000);
		expect(timerProgress(timer("paused", { duration: "0:10:00", remaining: "0:03:00" }), now).left).toBe(180_000);
		expect(timerProgress(timer("idle", { duration: "0:10:00" }), now).left).toBe(600_000);
		expect(timerProgress(undefined, now).state).toBe("unknown");
	});
});

describe("agenda", () => {
	const now = new Date(2030, 0, 15, 12, 0);
	const local = (d: number, h: number, m = 0) => new Date(2030, 0, d, h, m).toISOString();

	it("reads a bare date as local midnight", () => {
		expect(parseHaDate("2030-01-15")).toEqual(new Date(2030, 0, 15));
	});

	it("names near days", () => {
		expect(dayLabel(new Date(2030, 0, 15, 23), now)).toBe("Today");
		expect(dayLabel(new Date(2030, 0, 16, 0, 30), now)).toBe("Tomorrow");
		expect(dayLabel(new Date(2030, 0, 20), now)).not.toMatch(/Today|Tomorrow/);
	});

	it("drops what ended and groups the rest by day", () => {
		const groups = agenda(
			[
				{ summary: "Over", start: local(15, 9), end: local(15, 10) },
				{ summary: "Trip", start: "2030-01-14", end: "2030-01-17" },
				{ summary: "Shift", start: local(14, 22), end: local(15, 14) },
				{ summary: "Lunch", start: local(15, 13), end: local(15, 14) },
				{ summary: "Bins", start: "2030-01-16", end: "2030-01-17" },
				{ summary: "Ended today, all day", start: "2030-01-14", end: "2030-01-15" },
			],
			now,
		);
		expect(groups.map((g) => [g.day, g.entries.map((x) => x.event.summary)])).toEqual([
			["Today", ["Trip", "Shift", "Lunch"]],
			["Tomorrow", ["Bins"]],
		]);
		expect(groups[0].entries.map((x) => x.when).slice(0, 2)).toEqual(["All day", "On now"]);
		expect(groups[1].entries[0].when).toBe("All day");
	});
});
