import { describe, expect, it } from "vitest";
import { initialTheme, withBase } from "../ui/src/themes/resolve";
import type { ThemePack } from "../ui/src/themes/types";

const Base = () => null;
const Custom = () => null;
const base = {
	panels: { CardPanel: Base, SwitchPanel: Base },
	Backdrop: Base,
	Presence: Base,
	seriesColors: ["base"],
} as unknown as ThemePack;

describe("withBase", () => {
	it("takes what a theme names and fills the rest from base", () => {
		const pack = withBase(base, { panels: { CardPanel: Custom }, Presence: Custom, note: "hello" });
		expect(pack.panels.CardPanel).toBe(Custom);
		expect(pack.panels.SwitchPanel).toBe(Base);
		expect(pack.Presence).toBe(Custom);
		expect(pack.Backdrop).toBe(Base);
		expect(pack.note).toBe("hello");
	});

	it("gives an empty theme all of base", () => {
		expect(withBase(base, {})).toEqual(base);
	});
});

describe("initialTheme", () => {
	const known = ["webgl", "mono"] as const;

	it("keeps a stored choice", () => {
		expect(initialTheme("mono", known, "webgl")).toEqual({ id: "mono", chosen: true });
	});

	it("asks when nothing was chosen, starting from the recommendation", () => {
		expect(initialTheme(null, known, "webgl")).toEqual({ id: "webgl", chosen: false });
	});

	it("asks again when the stored theme no longer exists", () => {
		expect(initialTheme("retired", known, "mono")).toEqual({ id: "mono", chosen: false });
	});
});
