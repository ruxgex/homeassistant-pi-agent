/**
 * The shared state every screen sees, synced over AG-UI: `GET /api/live` sends a STATE_SNAPSHOT,
 * then STATE_DELTA JSON patches (dashboard, entity states, voice state, confirmations) and CUSTOM
 * events (microphone level, voice turns). Components read it with `useLive(selector)`.
 */
import { useSyncExternalStore } from "react";
import type { CustomEvents, LiveSnapshot } from "../../src/protocol";
import { applyPatch, type PatchOp } from "../../src/util/json-patch";

export interface LiveStore {
	connected: boolean;
	snapshot?: LiveSnapshot;
	/** Microphone loudness, 0..1. */
	level: number;
}

type CustomListener = (name: string, value: unknown) => void;

let store: LiveStore = { connected: false, level: 0 };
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

/** Call `listener` with each `name` event. Returns the unsubscribe function. */
export function onCustom<K extends keyof CustomEvents>(name: K, listener: (value: CustomEvents[K]) => void): () => void {
	const filtered: CustomListener = (n, value) => {
		if (n === name) listener(value as CustomEvents[K]);
	};
	customListeners.add(filtered);
	return () => void customListeners.delete(filtered);
}

/** A spoken turn (wake word, push-to-talk, recorded audio): its request, then what was heard and the reply. */
export function onVoiceTurn(listener: { heard?: (text: string) => void; reply?: (text: string) => void }): () => void {
	const offs = [
		onCustom("casa.request", (r) => r.source !== "text" && listener.heard?.(r.text)),
		onCustom("casa.transcript", (t) => listener.heard?.(t.text)),
		onCustom("casa.reply", (t) => listener.reply?.(t.text)),
	];
	return () => {
		for (const off of offs) off();
	};
}

export function subscribeLive(cb: () => void): () => void {
	listeners.add(cb);
	return () => listeners.delete(cb);
}

export function liveStore(): LiveStore {
	return store;
}

export function useLive<T>(select: (s: LiveStore) => T): T {
	return useSyncExternalStore(subscribeLive, () => select(store));
}
