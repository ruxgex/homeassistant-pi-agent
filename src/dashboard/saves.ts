import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Dashboard } from "./schema.js";

/** A named snapshot of a session: the dashboard the agent built and the chat that led to it. */
export interface SavedSession {
	id: string;
	name: string;
	savedAt: number;
	dashboard: Dashboard;
	/** The chat as the browser shows it (opaque to the server). */
	messages: unknown[];
}

export type SavedSummary = Pick<SavedSession, "id" | "name" | "savedAt"> & { widgets: number; messages: number };

const MAX_SAVES = 200;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Saved sessions as one JSON file each in `dir` (next to dashboard.json). */
export class SavedSessions {
	constructor(private readonly dir: string) {}

	private path(id: string): string {
		if (!ID.test(id)) throw new Error("Invalid id");
		return join(this.dir, `${id}.json`);
	}

	list(): SavedSummary[] {
		let files: string[];
		try {
			files = readdirSync(this.dir).filter((f) => f.endsWith(".json"));
		} catch {
			return [];
		}
		const out: SavedSummary[] = [];
		for (const f of files) {
			const s = this.get(f.slice(0, -5));
			if (s) out.push({ id: s.id, name: s.name, savedAt: s.savedAt, widgets: s.dashboard.widgets.length, messages: s.messages.length });
		}
		return out.sort((a, b) => b.savedAt - a.savedAt);
	}

	get(id: string): SavedSession | undefined {
		try {
			const s = JSON.parse(readFileSync(this.path(id), "utf8")) as SavedSession;
			return s && Array.isArray(s.dashboard?.widgets) && Array.isArray(s.messages) ? s : undefined;
		} catch {
			return undefined;
		}
	}

	save(name: string, dashboard: Dashboard, messages: unknown[]): SavedSession {
		if (this.list().length >= MAX_SAVES) throw new Error(`At most ${MAX_SAVES} saved sessions; delete some first`);
		const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "session";
		const id = `${slug}-${Date.now().toString(36)}`;
		const saved: SavedSession = { id, name, savedAt: Date.now(), dashboard, messages };
		mkdirSync(this.dir, { recursive: true });
		const file = this.path(id);
		writeFileSync(`${file}.tmp`, JSON.stringify(saved));
		renameSync(`${file}.tmp`, file);
		return saved;
	}

	remove(id: string): void {
		rmSync(this.path(id), { force: true });
	}
}
