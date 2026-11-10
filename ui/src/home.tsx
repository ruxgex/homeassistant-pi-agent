/**
 * The home the widgets show and act on. Normally the real one: Casa's live state and its API.
 * The component library and the theme picker provide a made-up one (see demo.tsx) instead, so
 * nothing below them needs to know which it is.
 */
import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import type { WidgetSize } from "../../src/dashboard/types";
import type { CalendarResult, EntityState, HistoryPoint, TodoItem } from "../../src/homeassistant/types";
import type { LiveSnapshot } from "../../src/protocol";
import { api } from "./api";
import { liveStore, subscribeLive } from "./live";
import { toastError } from "./toast";

export interface Home {
	subscribe(cb: () => void): () => void;
	snapshot(): LiveSnapshot | undefined;
	/** Actions report their failures to the user and resolve to whether they worked; they never reject. */
	service(entity: string, service: string, data?: Record<string, unknown>): Promise<boolean>;
	history(entities: string[], hours: number): Promise<Record<string, HistoryPoint[]>>;
	calendar(entities: string[], days: number): Promise<CalendarResult>;
	todo(entity: string): Promise<TodoItem[]>;
	/** Remove one widget, or all of them. */
	removeWidget(id?: string): Promise<boolean>;
	/** Move a widget to a position (0-based, among all widgets) and/or give it another size. */
	layoutWidget(id: string, change: { index?: number; size?: WidgetSize }): Promise<boolean>;
}

function reported(action: Promise<unknown>): Promise<boolean> {
	return action.then(
		() => true,
		(err) => {
			toastError(err);
			return false;
		},
	);
}

const realHome: Home = {
	subscribe: subscribeLive,
	snapshot: () => liveStore().snapshot,
	service: (entity, service, data = {}) => reported(api.service(entity, service, data)),
	history: (entities, hours) => api.history(entities, hours).then((r) => r.series),
	calendar: api.calendar,
	todo: api.todo,
	removeWidget: (id) => reported(api.removeWidget(id)),
	layoutWidget: (id, change) => reported(api.layoutWidget(id, change)),
};

const HomeContext = createContext<Home>(realHome);
export const HomeProvider = HomeContext.Provider;

export function useHome(): Home {
	return useContext(HomeContext);
}

export function useHomeState<T>(select: (s: LiveSnapshot | undefined) => T): T {
	const home = useHome();
	return useSyncExternalStore(home.subscribe, () => select(home.snapshot()));
}

// ── optimistic taps ───────────────────────────────────────────────────────

/** Overrides for entity states while a tap's service call is in flight. */
const optimistic = new Map<string, { state?: string; attributes?: Record<string, any>; at: number; until: number }>();
const guessListeners = new Set<() => void>();
let guess = 0;

function bumpGuess() {
	guess++;
	for (const l of guessListeners) l();
}

function subscribeGuess(cb: () => void) {
	guessListeners.add(cb);
	return () => void guessListeners.delete(cb);
}

/** How long a guess shows when Home Assistant reports nothing newer. */
const GUESS_MS = 5000;

/** Show a tap's result before Home Assistant confirms it. */
export function setOptimistic(entityId: string, patch: { state?: string; attributes?: Record<string, any> }): void {
	const at = Date.now();
	optimistic.set(entityId, { ...patch, at, until: at + GUESS_MS });
	bumpGuess();
	// Just after it expires, so the re-render drops it.
	window.setTimeout(bumpGuess, GUESS_MS + 50);
}

function overlay(real: EntityState | undefined): EntityState | undefined {
	const o = real ? optimistic.get(real.entity_id) : undefined;
	// The guess holds until it expires or Home Assistant reports a newer state.
	if (!real || !o || o.until < Date.now() || Date.parse(real.last_changed) >= o.at) return real;
	return { ...real, state: o.state ?? real.state, attributes: { ...real.attributes, ...(o.attributes ?? {}) } };
}

export function useEntities(ids: string[]): (EntityState | undefined)[] {
	const entities = useHomeState((s) => s?.entities);
	const guessed = useSyncExternalStore(subscribeGuess, () => guess);
	const key = ids.join(",");
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the id list
	return useMemo(() => ids.map((id) => overlay(entities?.[id])), [entities, guessed, key]);
}

export function useEntity(entityId: string | undefined): EntityState | undefined {
	return useEntities(entityId ? [entityId] : [])[0];
}
