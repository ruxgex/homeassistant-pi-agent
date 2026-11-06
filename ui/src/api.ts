/** Small helpers for Casa's JSON API. POSTs carry X-Casa: 1 (the server's CSRF guard). */

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

async function parse<T>(res: Response): Promise<T> {
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new ApiError(res.status, (body as { error?: string }).error ?? res.statusText);
	return body as T;
}

export const getJson = <T,>(path: string) => fetch(path, { credentials: "same-origin" }).then((r) => parse<T>(r));

export const postJson = <T,>(path: string, body: unknown = {}) =>
	fetch(path, {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json", "X-Casa": "1" },
		body: JSON.stringify(body),
	}).then((r) => parse<T>(r));

export interface Status {
	name: string;
	version: string;
	model: string;
	models: string[];
	auth: boolean;
	stt: string | null;
	tts: string;
	micActive: boolean;
}

export interface SavedSummary {
	id: string;
	name: string;
	savedAt: number;
	widgets: number;
	messages: number;
}

export interface CalendarEvent {
	calendar: string;
	summary: string;
	/** A date for an all-day event, else a date-time. */
	start: string;
	end: string;
	location?: string;
}

export interface CalendarResult {
	events: CalendarEvent[];
	/** Later events were left out: there were too many. */
	truncated: boolean;
}

export interface TodoItem {
	uid?: string;
	summary: string;
	status: string;
	due?: string;
}

export const api = {
	status: () => getJson<Status>("/api/status"),
	login: (token: string) => postJson("/api/login", { token }),
	service: (entity_id: string, service: string, data: Record<string, unknown> = {}) => postJson("/api/ha/service", { entity_id, service, data }),
	history: (entities: string[], hours: number) =>
		getJson<{ hours: number; series: Record<string, { t: number; v: number }[]> }>(`/api/ha/history?entities=${encodeURIComponent(entities.join(","))}&hours=${hours}`),
	calendar: (entities: string[], days: number) => getJson<CalendarResult>(`/api/ha/calendar?entities=${encodeURIComponent(entities.join(","))}&days=${days}`),
	todo: (entity: string) => getJson<{ items: TodoItem[] }>(`/api/ha/todo?entity=${encodeURIComponent(entity)}`).then((r) => r.items),
	removeWidget: (id?: string) => postJson("/api/dashboard/remove", id ? { id } : {}),
	/** Move a widget to a position (0-based) and/or give it another size. */
	layoutWidget: (id: string, change: { index?: number; size?: "s" | "m" | "l" | "xl" }) => postJson("/api/dashboard/layout", { id, ...change }),
	confirm: (id: string, approve: boolean) => postJson(`/api/confirm/${id}`, { approve }),
	talk: () => postJson("/api/voice/trigger"),
	cancel: () => postJson("/api/voice/cancel"),
	mute: (muted: boolean) => postJson("/api/voice/mute", { muted }),
	saves: () => getJson<{ saves: SavedSummary[] }>("/api/saves").then((r) => r.saves),
	save: (name: string, messages: readonly unknown[]) => postJson("/api/saves", { name, messages }),
	loadSave: (id: string) => postJson<{ name: string; messages: unknown[] }>("/api/saves/load", { id }),
	deleteSave: (id: string) => postJson("/api/saves/delete", { id }),
	reset: () => postJson("/api/agent/reset"),
};
