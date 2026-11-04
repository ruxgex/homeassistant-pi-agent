/**
 * The small subset of JSON Patch (RFC 6902) that AG-UI `STATE_DELTA` events use here:
 * `add`, `replace` and `remove`. Shared by the server and the web app.
 */
export type PatchOp = { op: "add" | "replace"; path: string; value: unknown } | { op: "remove"; path: string };

/** Escape one key for a JSON Pointer (RFC 6901). */
export function pointer(...keys: (string | number)[]): string {
	return keys.map((k) => `/${String(k).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

function parse(path: string): string[] {
	if (path === "") return [];
	if (!path.startsWith("/")) throw new Error(`Invalid JSON Pointer: ${path}`);
	return path
		.slice(1)
		.split("/")
		.map((k) => k.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/** Apply `ops` to `doc` and return the new document. Containers along each path are copied, never mutated. */
export function applyPatch<T>(doc: T, ops: PatchOp[]): T {
	let root: unknown = doc;
	for (const op of ops) {
		const keys = parse(op.path);
		if (!keys.length) {
			if (op.op === "remove") throw new Error("Cannot remove the document root");
			root = op.value;
			continue;
		}
		const copy = (v: unknown): any => (Array.isArray(v) ? [...v] : v && typeof v === "object" ? { ...v } : {});
		const next = copy(root);
		let parent = next;
		for (const key of keys.slice(0, -1)) {
			parent[key] = copy(parent[key]);
			parent = parent[key];
		}
		const last = keys[keys.length - 1];
		if (Array.isArray(parent)) {
			const i = last === "-" ? parent.length : Number(last);
			if (op.op === "remove") parent.splice(i, 1);
			else if (op.op === "add") parent.splice(i, 0, op.value);
			else parent[i] = op.value;
		} else if (op.op === "remove") {
			delete parent[last];
		} else {
			parent[last] = op.value;
		}
		root = next;
	}
	return root as T;
}
