/**
 * The shared state every screen sees, synced over AG-UI: `GET /api/live` sends a STATE_SNAPSHOT,
 * then STATE_DELTA JSON patches (dashboard, entity states, voice state, confirmations) and CUSTOM
 * events (microphone level, voice turns). Components read it with `useLive(selector)`.
 */
import { useMemo, useSyncExternalStore } from "react";
import { applyPatch, type PatchOp } from "../../src/util/json-patch";

export interface EntityState {
	entity_id: string;
	state: string;
	name: string;
	area?: string;
	unit?: string;
	device_class?: string;
	attributes: Record<string, any>;
	last_changed: string;
}

export interface Widget {
	id: string;
	kind: "light" | "toggle" | "scene" | "gauge" | "stat" | "chart" | "climate" | "weather" | "media" | "cover" | "entities" | "note" | "plot" | "bar" | "calendar" | "tasks" | "timer";
	title?: string;
	entities: string[];
	size: "s" | "m" | "l" | "xl";
	accent?: string;
	props: Record<string, any>;
}

export interface Confirmation {
	id: string;
	toolName: string;
	label: string;
	args: unknown;
	expiresAt: number;
}

/** The weather outside (see src/web/agui.ts): it sets the atmosphere of the whole app. */
export interface Ambient {
	condition?: string;
	/** Whether the sun is up; absent when Home Assistant has no sun entity. */
	day?: boolean;
	temperature?: number;
	temperatureUnit?: string;
	humidity?: number;
	windSpeed?: number;
	windSpeedUnit?: string;
	/** Degrees the wind blows from. */
	windBearing?: number;
	/** Cloud cover, percent, when the weather integration reports it. */
	cloudCoverage?: number;
	/** The home's location (Home Assistant's config, to 0.1°): the sky computes sun and moon from it. */
	latitude?: number;
	longitude?: number;
	/** The sun's position from `sun.sun`, sent only when the location is unknown. */
	sunElevation?: number;
	sunAzimuth?: number;
}

export interface LiveSnapshot {
	dashboard: { title: string; subtitle?: string; widgets: Widget[]; updatedAt: number };
	entities: Record<string, EntityState>;
	ambient?: Ambient | null;
	voice: { state: "idle" | "listening" | "thinking" | "speaking"; muted: boolean };
	confirmations: Confirmation[];
	ha: { configured: boolean; connected: boolean; error?: string };
}

export interface LiveStore {
	connected: boolean;
	snapshot?: LiveSnapshot;
	/** Microphone level, 0..1-ish. */
	level: number;
	/** Bumped when optimistic overrides change. */
	guess: number;
	/** The snapshot is the made-up home of the gallery or the theme picker. */
	demo: boolean;
}

type CustomListener = (name: string, value: any) => void;

let store: LiveStore = { connected: false, level: 0, guess: 0, demo: false };
const listeners = new Set<() => void>();
const customListeners = new Set<CustomListener>();
let source: EventSource | undefined;
let levelDecay: number | undefined;

function set(next: Partial<LiveStore>) {
	store = { ...store, ...next };
	for (const l of listeners) l();
}

export function connectLive(): void {
	if (source) return;
	source = new EventSource("/api/live");
	source.onopen = () => set({ connected: true });
	source.onerror = () => set({ connected: false });
	source.onmessage = (e) => {
		let event: any;
		try {
			event = JSON.parse(e.data);
		} catch {
			return;
		}
		switch (event.type) {
			case "STATE_SNAPSHOT":
				set({ snapshot: event.snapshot, connected: true });
				break;
			case "STATE_DELTA":
				if (store.snapshot) {
					try {
						set({ snapshot: applyPatch(store.snapshot, event.delta as PatchOp[]) });
					} catch (err) {
						console.warn("Bad state delta, waiting for a snapshot", err);
					}
				}
				break;
			case "CUSTOM":
				if (event.name === "casa.level") {
					set({ level: Math.min(1, Number(event.value?.level ?? 0) * 6) });
					clearTimeout(levelDecay);
					levelDecay = window.setTimeout(() => set({ level: 0 }), 400);
				}
				for (const l of customListeners) l(event.name, event.value);
				break;
		}
	};
}

export function disconnectLive(): void {
	source?.close();
	source = undefined;
}

export function onCustom(listener: CustomListener): () => void {
	customListeners.add(listener);
	return () => customListeners.delete(listener);
}

export function useLive<T>(select: (s: LiveStore) => T): T {
	return useSyncExternalStore(
		(cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		() => select(store),
	);
}

/** Optimistic overrides for entity states while a tap's service call is in flight. */
const optimistic = new Map<string, { state?: string; attributes?: Record<string, any>; at: number; until: number }>();

export function setOptimistic(entityId: string, patch: { state?: string; attributes?: Record<string, any> }, ms = 5000): void {
	const at = Date.now();
	optimistic.set(entityId, { ...patch, at, until: at + ms });
	set({ guess: store.guess + 1 });
	window.setTimeout(() => set({ guess: store.guess + 1 }), ms + 50);
}

function overlay(real: EntityState | undefined): EntityState | undefined {
	const o = real ? optimistic.get(real.entity_id) : undefined;
	// The guess holds until it expires or Home Assistant reports a newer state.
	if (!real || !o || o.until < Date.now() || Date.parse(real.last_changed) >= o.at) return real;
	return { ...real, state: o.state ?? real.state, attributes: { ...real.attributes, ...(o.attributes ?? {}) } };
}

export function useEntities(ids: string[]): (EntityState | undefined)[] {
	const entities = useLive((s) => s.snapshot?.entities);
	const guess = useLive((s) => s.guess);
	const key = ids.join(",");
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed by the id list
	return useMemo(() => ids.map((id) => overlay(entities?.[id])), [entities, guess, key]);
}

export function useEntity(entityId: string | undefined): EntityState | undefined {
	return useEntities(entityId ? [entityId] : [])[0];
}

/** For the component gallery: show a fake state without a server. */
export function setDemoSnapshot(snapshot: LiveSnapshot): void {
	// Real deltas must not land on the demo state, and the demo must not outlive the gallery.
	disconnectLive();
	set({ snapshot, connected: true, demo: true });
}

/** Leaving the gallery: drop the demo state; the next connectLive() brings a fresh real snapshot. */
export function endDemo(): void {
	set({ snapshot: undefined, connected: false, demo: false });
}

export function getLiveEntity(id: string): EntityState | undefined {
	return store.snapshot?.entities[id];
}

/** For the gallery: change one entity locally. */
export function setDemoEntity(id: string, patch: Partial<EntityState>): void {
	const snap = store.snapshot;
	if (!snap?.entities[id]) return;
	set({ snapshot: { ...snap, entities: { ...snap.entities, [id]: { ...snap.entities[id], ...patch, last_changed: new Date().toISOString() } } } });
}
