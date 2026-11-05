export function readPref(key: string, fallback: boolean): boolean {
	try {
		const v = localStorage.getItem(`casa.${key}`);
		return v === null ? fallback : v === "1";
	} catch {
		return fallback;
	}
}

export function writePref(key: string, value: boolean) {
	try {
		localStorage.setItem(`casa.${key}`, value ? "1" : "0");
	} catch {
		// private mode
	}
}
