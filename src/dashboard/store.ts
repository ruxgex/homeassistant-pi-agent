import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createLogger } from "../util/log.js";
import { type Dashboard, emptyDashboard, MAX_WIDGETS, type Widget, type WidgetSize } from "./schema.js";

const log = createLogger("dashboard");

/** Where the dashboard is kept between restarts: $XDG_STATE_HOME/casa/dashboard.json. */
export function defaultDashboardFile(): string {
	const base = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return join(base, "casa", "dashboard.json");
}

/**
 * The one dashboard the agent builds and every open browser shows. Changes are saved to disk
 * (debounced) and announced with `change`, which the web panel turns into AG-UI state deltas.
 */
export class DashboardStore extends EventEmitter<{ change: [Dashboard] }> {
	private current: Dashboard = emptyDashboard();
	private saveTimer?: NodeJS.Timeout;

	constructor(private readonly file?: string) {
		super();
		if (file) this.load(file);
	}

	get value(): Dashboard {
		return this.current;
	}

	private load(file: string): void {
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as Dashboard;
			if (parsed && Array.isArray(parsed.widgets)) this.current = { ...emptyDashboard(), ...parsed };
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") log.warn(`Could not read ${file}: ${(err as Error).message}`);
		}
	}

	private commit(next: Omit<Dashboard, "updatedAt">): Dashboard {
		this.current = { ...next, widgets: next.widgets.slice(0, MAX_WIDGETS), updatedAt: Date.now() };
		this.emit("change", this.current);
		this.scheduleSave();
		return this.current;
	}

	private scheduleSave(): void {
		const file = this.file;
		if (!file) return;
		clearTimeout(this.saveTimer);
		this.saveTimer = setTimeout(() => this.saveNow(), 300);
		this.saveTimer.unref();
	}

	/** Write pending changes now (on shutdown). */
	saveNow(): void {
		clearTimeout(this.saveTimer);
		this.saveTimer = undefined;
		const file = this.file;
		if (!file) return;
		try {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(`${file}.tmp`, JSON.stringify(this.current, null, 2));
			renameSync(`${file}.tmp`, file);
		} catch (err) {
			log.warn(`Could not save the dashboard to ${file}: ${(err as Error).message}`);
		}
	}

	/** Replace the whole dashboard. */
	replace(title: string, widgets: Widget[], subtitle?: string): Dashboard {
		return this.commit({ title, ...(subtitle ? { subtitle } : {}), widgets });
	}

	/** Add widgets, or update the ones whose id exists (in place). New ones go to the end, or before `before`. */
	upsert(widgets: Widget[], before?: string): Dashboard {
		const list = [...this.current.widgets];
		const fresh: Widget[] = [];
		for (const w of widgets) {
			const i = list.findIndex((x) => x.id === w.id);
			if (i >= 0) list[i] = w;
			else fresh.push(w);
		}
		const at = before ? list.findIndex((x) => x.id === before) : -1;
		if (at >= 0) list.splice(at, 0, ...fresh);
		else list.push(...fresh);
		return this.commit({ ...this.current, widgets: list });
	}

	remove(ids: string[]): Dashboard {
		const drop = new Set(ids);
		return this.commit({ ...this.current, widgets: this.current.widgets.filter((w) => !drop.has(w.id)) });
	}

	/** Move a widget to a new position (0-based). */
	move(id: string, index: number): Dashboard {
		const list = [...this.current.widgets];
		const i = list.findIndex((w) => w.id === id);
		if (i < 0) return this.current;
		const [w] = list.splice(i, 1);
		list.splice(Math.max(0, Math.min(index, list.length)), 0, w);
		return this.commit({ ...this.current, widgets: list });
	}

	/** Give a widget another grid size. */
	resize(id: string, size: WidgetSize): Dashboard {
		const i = this.current.widgets.findIndex((w) => w.id === id);
		if (i < 0 || this.current.widgets[i].size === size) return this.current;
		const list = [...this.current.widgets];
		list[i] = { ...list[i], size };
		return this.commit({ ...this.current, widgets: list });
	}

	clear(): Dashboard {
		return this.commit({ title: "", widgets: [] });
	}

	/** Every entity some widget shows. */
	entityIds(): string[] {
		return [...new Set(this.current.widgets.flatMap((w) => w.entities))];
	}
}
