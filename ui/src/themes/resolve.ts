import type { ThemeDefinition, ThemePack } from "./types";

/** A theme's definition on top of the base theme: whatever it doesn't name, base provides. */
export function withBase(base: ThemePack, theme: ThemeDefinition): ThemePack {
	return { ...base, ...theme, panels: { ...base.panels, ...theme.panels } };
}

/** The theme a device starts on: the stored choice if it still exists, else what suits the device. */
export function initialTheme<T extends string>(stored: string | null, known: readonly T[], recommended: T): { id: T; chosen: boolean } {
	const hit = known.find((id) => id === stored);
	return hit ? { id: hit, chosen: true } : { id: recommended, chosen: false };
}
