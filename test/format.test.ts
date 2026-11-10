import { describe, expect, it } from "vitest";
import { LoadGate } from "../ui/src/widgets/load-gate";
import { agenda, dayLabel, fmtCountdown, parseDuration, parseHaDate, timerProgress, visibleDone } from "../ui/src/widgets/format";
import type { EntityState } from "../src/homeassistant/types";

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

describe("to-do lists", () => {
	const task = (summary: string, status = "completed") => ({ summary, status });

	it("keeps the latest completed tasks, wherever the list keeps them", () => {
		const items = [task("old 1"), task("old 2"), task("old 3"), task("open", "needs_action"), task("new")];
		expect(visibleDone(items, new Set(), 2).map((t) => t.summary)).toEqual(["old 3", "new"]);
	});

	it("keeps a task ticked here in view, so it can be unticked", () => {
		const items = [task("just ticked"), task("a"), task("b")];
		expect(visibleDone(items, new Set(["just ticked"]), 2).map((t) => t.summary)).toEqual(["just ticked", "a", "b"]);
	});

	it("prefers the uid to tell tasks with the same name apart", () => {
		const items = [{ uid: "1", ...task("milk") }, { uid: "2", ...task("milk") }, { uid: "3", ...task("eggs") }];
		expect(visibleDone(items, new Set(["1"]), 1).map((t) => t.uid)).toEqual(["1", "3"]);
	});
});

describe("LoadGate", () => {
	it("drops an older load's answer", () => {
		const gate = new LoadGate();
		const first = gate.startLoad();
		const second = gate.startLoad();
		expect(gate.isCurrent(first)).toBe(false);
		expect(gate.isCurrent(second)).toBe(true);
	});

	it("drops a load started before a change, or during one", () => {
		const gate = new LoadGate();
		const before = gate.startLoad();
		gate.startChange();
		expect(gate.isCurrent(before)).toBe(false);
		const during = gate.startLoad();
		expect(gate.isCurrent(during)).toBe(false);
		expect(gate.endChange()).toBe(true);
		expect(gate.isCurrent(during)).toBe(true);
		const after = gate.startLoad();
		expect(gate.isCurrent(after)).toBe(true);
	});

	it("reads again only after the last of several changes", () => {
		const gate = new LoadGate();
		gate.startChange();
		gate.startChange();
		expect(gate.endChange()).toBe(false);
		expect(gate.endChange()).toBe(true);
	});
});
