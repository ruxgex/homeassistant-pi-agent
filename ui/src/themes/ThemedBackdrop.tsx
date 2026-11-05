import { readPref } from "../prefs";
import { usePack } from "./store";
import type { Mood } from "./types";

/** The active theme's backdrop, with its menu options as they are now. */
export function ThemedBackdrop({ mood = "idle", level = 0 }: { mood?: Mood; level?: number }) {
	const { Backdrop, options } = usePack();
	const values = Object.fromEntries((options ?? []).map((o) => [o.key, readPref(o.key, o.default)]));
	return <Backdrop className="backdrop" mood={mood} level={level} options={values} />;
}
