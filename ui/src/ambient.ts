/**
 * The weather outside as the atmosphere of the whole app: Home Assistant's weather and sun
 * (the `ambient` part of the live state) → the sky every surface shows.
 */
import { useEffect, useMemo, useState } from "react";
import { clockDay, type SkyParams, skyFor } from "./components";
import { type Ambient, useLive } from "./live";

/** Day or night by the local clock, rechecked every minute. */
export function useClockDay(): boolean {
	const [day, setDay] = useState(clockDay);
	useEffect(() => {
		const timer = window.setInterval(() => setDay(clockDay()), 60_000);
		return () => clearInterval(timer);
	}, []);
	return day;
}

/** Whether the sun is up: from Home Assistant when it knows, else from the clock. */
export function isDaytime(ambient: Ambient | null | undefined, clock: boolean): boolean {
	return ambient?.day ?? clock;
}

/** The sky for the whole app, or undefined before Home Assistant reports any weather. */
export function useAmbientSky(): { ambient?: Ambient; sky?: SkyParams } {
	const ambient = useLive((s) => s.snapshot?.ambient ?? undefined);
	const clock = useClockDay();
	const day = isDaytime(ambient, clock);
	const condition = ambient?.condition;
	const known = !!ambient;
	const sky = useMemo(() => {
		if (!known) return undefined;
		// "sunny" after dark is a clear night; "clear-night" by day is just clear.
		const c = condition === "sunny" && !day ? "clear-night" : condition === "clear-night" && day ? "sunny" : condition;
		return skyFor(c, day);
	}, [known, condition, day]);
	return { ambient, sky };
}
