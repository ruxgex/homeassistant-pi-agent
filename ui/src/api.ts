/** Small helpers for Casa's JSON API. POSTs carry the server's CSRF header. */
import type { SavedSummary, WidgetSize } from "../../src/dashboard/types";
import type { CalendarResult, HistoryPoint, TodoItem } from "../../src/homeassistant/types";
import { CSRF_HEADER, type Status } from "../../src/protocol";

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
		headers: { "Content-Type": "application/json", [CSRF_HEADER.name]: CSRF_HEADER.value },
		body: JSON.stringify(body),
	}).then((r) => parse<T>(r));

export const api = {
	status: () => getJson<Status>("/api/status"),
	login: (token: string) => postJson("/api/login", { token }),
	service: (entity_id: string, service: string, data: Record<string, unknown> = {}) => postJson("/api/ha/service", { entity_id, service, data }),
	history: (entities: string[], hours: number) =>
		getJson<{ hours: number; series: Record<string, HistoryPoint[]> }>(`/api/ha/history?entities=${encodeURIComponent(entities.join(","))}&hours=${hours}`),
	calendar: (entities: string[], days: number) => getJson<CalendarResult>(`/api/ha/calendar?entities=${encodeURIComponent(entities.join(","))}&days=${days}`),
	todo: (entity: string) => getJson<{ items: TodoItem[] }>(`/api/ha/todo?entity=${encodeURIComponent(entity)}`).then((r) => r.items),
	removeWidget: (id?: string) => postJson("/api/dashboard/remove", id ? { id } : {}),
	/** Move a widget to a position (0-based) and/or give it another size. */
	layoutWidget: (id: string, change: { index?: number; size?: WidgetSize }) => postJson("/api/dashboard/layout", { id, ...change }),
	confirm: (id: string, approve: boolean) => postJson(`/api/confirm/${id}`, { approve }),
	talk: () => postJson("/api/voice/trigger"),
	cancel: () => postJson("/api/voice/cancel"),
	mute: (muted: boolean) => postJson("/api/voice/mute", { muted }),
	saves: () => getJson<{ saves: SavedSummary[] }>("/api/saves").then((r) => r.saves),
	save: (name: string, messages: readonly unknown[]) => postJson("/api/saves", { name, messages }),
	loadSave: (id: string) => postJson<{ name: string; messages: unknown[] }>("/api/saves/load", { id }),
	deleteSave: (id: string) => postJson("/api/saves/delete", { id }),
	/** Stop what's running, forget the conversation and clear the dashboard. */
	newConversation: () => postJson("/api/conversation/new"),
};
