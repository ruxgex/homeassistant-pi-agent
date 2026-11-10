/**
 * Which theme is on screen. Themes ship with the app as lazy chunks, so a device only downloads
 * the one it shows, and `<html data-theme>` selects its CSS. The choice is per device: a wall
 * tablet and a phone can differ. Previewing shows a theme without choosing it.
 */
import { useSyncExternalStore } from "react";
import { basePack } from "./base";
import { initialTheme, withBase } from "./resolve";
import type { ThemeDefinition, ThemePack } from "./types";

export type ThemeId = "webgl" | "mono" | "colorful";

export interface ThemeInfo {
	id: ThemeId;
	name: string;
	about: string;
	/** The browser's theme colour, and the picker's thumbnail. */
	colors: { page: string; tile: string; tile2: string; ink: string };
	load: () => Promise<{ default: ThemeDefinition }>;
}

export const THEMES: readonly ThemeInfo[] = [
	{
		id: "webgl",
		name: "Casa",
		about: "The real sky outside, behind panes of liquid glass. Best on a device with a good graphics chip.",
		colors: { page: "#16110e", tile: "#4a6a8c", tile2: "#d9a066", ink: "#f8eee0" },
		load: () => import("./webgl"),
	},
	{
		id: "mono",
		name: "Mono",
		about: "Black and white, flat and quiet. Runs on anything.",
		colors: { page: "#0f1012", tile: "#1b1c1f", tile2: "#f3f4f6", ink: "#f3f4f6" },
		load: () => import("./mono"),
	},
	{
		id: "colorful",
		name: "Colorful",
		about: "Bright tiles that light up when something is on. Made for a sunny room.",
		colors: { page: "#f4f5f8", tile: "#f7d858", tile2: "#b9a7f5", ink: "#1f2236" },
		load: () => import("./colorful"),
	},
];

const KEY = "casa.theme";

function stored(): string | null {
	try {
		return localStorage.getItem(KEY);
	} catch {
		return null;
	}
}

/** Casa needs WebGL2; without it, it would be a plain card with nothing behind it. */
function recommended(): ThemeId {
	try {
		const gl = document.createElement("canvas").getContext("webgl2");
		gl?.getExtension("WEBGL_lose_context")?.loseContext();
		return gl ? "webgl" : "mono";
	} catch {
		return "mono";
	}
}

export const RECOMMENDED: ThemeId = recommended();

/** The name people see; "Base" is what shows when a theme failed to load. */
export function themeName(id: ThemeId | "base"): string {
	return THEMES.find((t) => t.id === id)?.name ?? "Base";
}

interface ThemeState {
	/** On screen; "base" only when a theme failed to load. */
	id: ThemeId | "base";
	pack: ThemePack;
	/** What this device chose; undefined until the first-run picker has been answered. */
	chosen?: ThemeId;
}

const initial = initialTheme(stored(), THEMES.map((t) => t.id), RECOMMENDED);
let state: ThemeState = { id: "base", pack: basePack, chosen: initial.chosen ? initial.id : undefined };
const listeners = new Set<() => void>();
/** Only the latest request may land, however the chunks race. */
let latest = 0;

function apply(next: Partial<ThemeState>) {
	state = { ...state, ...next };
	const root = document.documentElement;
	root.dataset.theme = state.id;
	const page = THEMES.find((t) => t.id === state.id)?.colors.page;
	if (page) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", page);
	for (const l of listeners) l();
}

async function fetchPack(id: ThemeId): Promise<ThemePack> {
	const info = THEMES.find((t) => t.id === id);
	if (!info) throw new Error(`Unknown theme ${id}`);
	return withBase(basePack, (await info.load()).default);
}

/** Show a theme without choosing it. False when it couldn't load; the screen stays as it was. */
export async function showTheme(id: ThemeId): Promise<boolean> {
	const request = ++latest;
	try {
		const pack = await fetchPack(id);
		if (request === latest) apply({ id, pack });
		return true;
	} catch (err) {
		console.warn(err);
		return false;
	}
}

/** Choose a theme for this device. False when it couldn't load, and nothing changes. */
export async function chooseTheme(id: ThemeId): Promise<boolean> {
	if (!(await showTheme(id))) return false;
	try {
		localStorage.setItem(KEY, id);
	} catch {
		// private mode: it lasts until the page reloads
	}
	apply({ chosen: id });
	return true;
}

/** Back from a preview to what was chosen. */
export function endPreview(): void {
	void showTheme(state.chosen ?? RECOMMENDED);
}

/** Before the first paint, so nobody sees one theme flash into another. */
export async function bootTheme(): Promise<void> {
	if (!(await showTheme(state.chosen ?? RECOMMENDED))) apply({ id: "base", pack: basePack });
}

function subscribe(cb: () => void) {
	listeners.add(cb);
	return () => listeners.delete(cb);
}

export function useTheme(): ThemeState {
	return useSyncExternalStore(subscribe, () => state);
}

export function usePack(): ThemePack {
	return useSyncExternalStore(subscribe, () => state.pack);
}
