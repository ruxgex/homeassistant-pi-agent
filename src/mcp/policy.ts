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

/** A tool's name without the domain Home Assistant may prefix it with: `intent__HassTurnOn` → `HassTurnOn`. */
export function bareToolName(toolName: string): string {
	return toolName.split("__").at(-1) as string;
}

/**
 * `deny` wins over `allow`; a tool that is allowed and matches `confirm` needs user approval.
 * A pattern may name the tool in full or without its prefix, so `HassTurnOn` also covers `intent__HassTurnOn`.
 */
export function decideTool(toolName: string, policy: ToolPolicy): ToolDecision {
	const matches = (patterns: readonly string[]) => matchesAny(toolName, patterns) || matchesAny(bareToolName(toolName), patterns);
	if (matches(policy.deny)) return "deny";
	if (!matches(policy.allow)) return "deny";
	return matches(policy.confirm) ? "confirm" : "allow";
}

/** Claude Code replaces anything outside `[a-zA-Z0-9_-]` in MCP server and tool names with `_`. */
export function sanitizeName(name: string): string {
	return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** The name Claude Code gives an MCP tool, also used in `--allowedTools` / `--disallowedTools`. */
export function claudeToolName(server: string, tool: string): string {
	return `mcp__${sanitizeName(server)}__${sanitizeName(tool)}`;
}

/** The transport a server's config asks for: explicit, else stdio for a command, else "auto" (try http, then sse). */
export function configuredTransport(cfg: { transport?: "auto" | "http" | "sse" | "stdio"; command?: string }): "auto" | "http" | "sse" | "stdio" {
	if (cfg.transport && cfg.transport !== "auto") return cfg.transport;
	return cfg.command ? "stdio" : "auto";
}
