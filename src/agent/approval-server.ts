import { LocalMcpServer } from "../mcp/local-server.js";
import { APPROVAL_SERVER, APPROVAL_TOOL } from "./claude-cli.js";

export type ApprovalDecision = { behavior: "allow"; updatedInput: unknown } | { behavior: "deny"; message: string };

/** Decides whether Claude Code may run `toolName` with `input`. Never rejects. */
export type ApprovalHandler = (toolName: string, input: unknown) => Promise<ApprovalDecision>;

/**
 * A local MCP server with one tool that Claude Code calls through `--permission-prompt-tool`
 * whenever a tool is neither allowed nor denied up front. That is how "confirm" tools get a spoken
 * yes/no in the middle of a `claude -p` run.
 */
export function createApprovalServer(handler: ApprovalHandler): LocalMcpServer {
	return new LocalMcpServer(
		APPROVAL_SERVER,
		[
			{
				name: APPROVAL_TOOL,
				description: "Asks the user whether a tool call may run.",
				inputSchema: {
					type: "object",
					properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } },
					required: ["tool_name", "input"],
				},
				run: async (args) => ({ text: JSON.stringify(await handler(String(args.tool_name ?? ""), args.input ?? {})) }),
			},
		],
	);
}
