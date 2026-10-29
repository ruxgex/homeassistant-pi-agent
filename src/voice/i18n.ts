import { primaryLanguage } from "./stt.js";

interface Phrases {
	error: string;
	declined: string;
	confirm: (action: string) => string;
	yes: string[];
	no: string[];
}

const PHRASES: Record<string, Phrases> = {
	en: {
		error: "Sorry, something went wrong.",
		declined: "Okay, I won't do that.",
		confirm: (a) => `Should I ${a}?`,
		yes: ["yes", "yeah", "yep", "sure", "ok", "okay", "do it", "go ahead", "confirm", "please"],
		no: ["no", "nope", "don't", "do not", "cancel", "stop", "never mind"],
	},
	it: {
		error: "Scusa, qualcosa è andato storto.",
		declined: "Va bene, non lo faccio.",
		confirm: (a) => `Confermi: ${a}?`,
		yes: ["sì", "si", "certo", "va bene", "ok", "okay", "conferma", "confermo", "procedi", "fallo", "vai"],
		no: ["no", "non", "annulla", "lascia stare", "stop", "fermo"],
	},
	de: {
		error: "Entschuldigung, da ist etwas schiefgelaufen.",
		declined: "Okay, das mache ich nicht.",
		confirm: (a) => `Soll ich ${a}?`,
		yes: ["ja", "klar", "ok", "okay", "mach", "bestätige", "gerne"],
		no: ["nein", "nicht", "abbrechen", "stopp"],
	},
	fr: {
		error: "Désolé, un problème est survenu.",
		declined: "D'accord, je ne le fais pas.",
		confirm: (a) => `Je confirme : ${a} ?`,
		yes: ["oui", "d'accord", "ok", "okay", "vas-y", "confirme", "bien sûr"],
		no: ["non", "annule", "arrête", "pas"],
	},
	es: {
		error: "Lo siento, algo salió mal.",
		declined: "Vale, no lo haré.",
		confirm: (a) => `¿Confirmas: ${a}?`,
		yes: ["sí", "si", "claro", "vale", "ok", "okay", "confirmo", "hazlo", "adelante"],
		no: ["no", "cancela", "para", "nunca"],
	},
};

export function phrases(language: string): Phrases {
	return PHRASES[primaryLanguage(language)] ?? PHRASES.en;
}

function normalize(text: string): string {
	return ` ${text
		.toLowerCase()
		.normalize("NFC")
		.replace(/[.,!?;:¿¡"]/g, " ")
		.replace(/\s+/g, " ")
		.trim()} `;
}

/** Interpret a spoken yes/no answer. Negations win, so "no, don't do it" is a no. */
export function isAffirmative(answer: string, language: string): boolean {
	const p = phrases(language);
	const text = normalize(answer);
	const has = (w: string) => text.includes(` ${w} `);
	if (p.no.some(has) || PHRASES.en.no.some(has)) return false;
	return p.yes.some(has) || PHRASES.en.yes.some(has);
}

/** "HassTurnOff" + {name: "front door"} → "turn off front door". */
export function describeAction(label: string, args: unknown): string {
	const verb = label
		.replace(/^Hass/, "")
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.toLowerCase()
		.trim();
	const values =
		args && typeof args === "object"
			? Object.values(args as Record<string, unknown>)
					.flatMap((v) => (Array.isArray(v) ? v : [v]))
					.filter((v) => typeof v === "string" || typeof v === "number")
					.map(String)
			: [];
	return [verb, ...values].join(" ").trim();
}
