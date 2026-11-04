import { LocalMcpServer } from "../mcp/local-server.js";
import { createLogger } from "../util/log.js";
import { APPROVAL_TOOL } from "./claude-cli.js";

const log = createLogger("approval");

export type ApprovalDecision = { behavior: "allow"; updatedInput: unknown } | { behavior: "deny"; message: string };

/** Decides whether Claude Code may run `toolName` with `input`. */
export type ApprovalHandler = (toolName: string, input: unknown) => Promise<ApprovalDecision>;

/**
 * A loopback-only MCP server with one tool that Claude Code calls through `--permission-prompt-tool`
 * whenever a tool is neither allowed nor denied up front. That is how "confirm" tools get a spoken
 * yes/no in the middle of a `claude -p` run. Requests need a random per-process bearer token.
 */
export class ApprovalServer {
	private readonly server: LocalMcpServer;

	constructor(handler: ApprovalHandler) {
		this.server = new LocalMcpServer(
			"casa-approval",
			[
				{
					name: APPROVAL_TOOL,
					description: "Asks the user whether a tool call may run.",
					inputSchema: {
						type: "object",
						properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } },
						required: ["tool_name", "input"],
					},
					run: async (args) => {
						let decision: ApprovalDecision;
						try {
							decision = await handler(String(args.tool_name ?? ""), args.input ?? {});
						} catch (err) {
							log.warn("Approval failed", err);
							decision = { behavior: "deny", message: "The approval check failed, so the action was not performed." };
						}
						return { text: JSON.stringify(decision) };
					},
				},
			],
			"0.2.0",
		);
	}

	get token(): string {
		return this.server.token;
	}

	get url(): string | undefined {
		return this.server.url;
	}

	start(): Promise<string> {
		return this.server.start();
	}

	close(): Promise<void> {
		return this.server.close();
	}
}
