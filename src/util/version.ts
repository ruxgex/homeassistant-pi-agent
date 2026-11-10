import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Casa's version, from package.json (the same path from src/ and dist/). */
export const VERSION: string = (() => {
	try {
		return JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")).version ?? "dev";
	} catch {
		return "dev";
	}
})();
