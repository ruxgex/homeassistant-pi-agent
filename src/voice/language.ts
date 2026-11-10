/** `it-IT` → `it`; most Whisper-style engines want ISO 639-1. */
export const primaryLanguage = (lang: string) => lang.split(/[-_]/)[0].toLowerCase();

/** `it` → `it-IT`: Home Assistant Cloud only accepts regional codes. Codes that already name a region pass through. */
export function regionalLanguage(lang: string): string {
	if (!/^[a-z]{2,3}$/i.test(lang)) return lang;
	const { language, region } = new Intl.Locale(lang).maximize();
	return region ? `${language}-${region}` : lang;
}

/**
 * Sends a request in the language Home Assistant's engine accepts. Engines match the code exactly
 * and disagree on the form: Cloud wants `it-IT`, Wyoming's faster-whisper wants `it`. So this tries
 * the configured code, then the regional one if that is refused, and remembers what worked.
 */
export class HomeAssistantLanguage {
	constructor(private language: string) {}

	async send(request: (language: string) => Promise<Response>): Promise<Response> {
		const res = await request(this.language);
		const regional = regionalLanguage(this.language);
		if (![400, 415].includes(res.status) || regional === this.language) return res;
		await res.body?.cancel();
		const retry = await request(regional);
		if (retry.ok) this.language = regional;
		return retry;
	}
}
