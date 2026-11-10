import { useEffect, useState } from "react";

/** Whether it is daytime by the local clock, for when Home Assistant has no sun entity. */
export function clockDay(date = new Date()): boolean {
	const h = date.getHours();
	return h >= 7 && h < 20;
}

/** Day or night by the local clock, rechecked every minute. */
export function useClockDay(): boolean {
	const [day, setDay] = useState(() => clockDay());
	useEffect(() => {
		const timer = window.setInterval(() => setDay(clockDay()), 60_000);
		return () => clearInterval(timer);
	}, []);
	return day;
}
