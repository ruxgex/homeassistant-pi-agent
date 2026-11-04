import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SavedSessions } from "../src/dashboard/saves.js";
import { emptyDashboard } from "../src/dashboard/schema.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

it("saves, lists, loads and deletes sessions", () => {
	const dir = mkdtempSync(join(tmpdir(), "casa-saves-"));
	dirs.push(dir);
	const saves = new SavedSessions(join(dir, "saves"));
	expect(saves.list()).toEqual([]);
	const s = saves.save("Living room!", { ...emptyDashboard(), title: "Living" }, [{ id: "1" }]);
	expect(saves.list()).toMatchObject([{ id: s.id, name: "Living room!", widgets: 0, messages: 1 }]);
	expect(saves.get(s.id)?.dashboard.title).toBe("Living");
	expect(() => saves.get("../etc/passwd")).not.toThrow();
	saves.remove(s.id);
	expect(saves.list()).toEqual([]);
});
