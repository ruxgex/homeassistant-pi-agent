/** Glob matching with `*` (any run of characters) and `?` (one character). Case-insensitive. */
export function globToRegExp(glob: string): RegExp {
	const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`, "i");
}

export function matchesAny(name: string, patterns: readonly string[]): boolean {
	return patterns.some((p) => globToRegExp(p).test(name));
}

export interface ToolPolicy {
	allow: readonly string[];
	deny: readonly string[];
	confirm: readonly string[];
}

export type ToolDecision = "deny" | "allow" | "confirm";

/** `deny` wins over `allow`; a tool that is allowed and matches `confirm` needs user approval. */
export function decideTool(toolName: string, policy: ToolPolicy): ToolDecision {
	if (matchesAny(toolName, policy.deny)) return "deny";
	if (!matchesAny(toolName, policy.allow)) return "deny";
	return matchesAny(toolName, policy.confirm) ? "confirm" : "allow";
}

/** Claude Code replaces anything outside `[a-zA-Z0-9_-]` in MCP server and tool names with `_`. */
export function sanitizeName(name: string): string {
	return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** The name Claude Code gives an MCP tool, also used in `--allowedTools` / `--disallowedTools`. */
export function claudeToolName(server: string, tool: string): string {
	return `mcp__${sanitizeName(server)}__${sanitizeName(tool)}`;
}
