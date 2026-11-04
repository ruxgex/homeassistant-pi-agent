import { dirname, join } from "node:path";
import type { HomeAgent } from "../agent/home-agent.js";
import type { Config } from "../config/schema.js";
import { HaLive } from "../homeassistant/live.js";
import { LocalMcpServer } from "../mcp/local-server.js";
import { SavedSessions } from "./saves.js";
import { DashboardStore, defaultDashboardFile } from "./store.js";
import { DASHBOARD_INSTRUCTIONS, DASHBOARD_SERVER, dashboardTools } from "./tools.js";

/**
 * Everything behind the generative dashboard: the stored dashboard, the live view of Home
 * Assistant and the casa_ui MCP server through which Claude builds it.
 */
export class DashboardService {
	readonly store: DashboardStore;
	/** Named snapshots of dashboard + chat; absent when nothing is persisted. */
	readonly saves?: SavedSessions;
	readonly live?: HaLive;
	readonly server: LocalMcpServer;

	constructor(config: Config, opts: { file?: string | false } = {}) {
		const file = opts.file === false ? undefined : (opts.file ?? config.web.dashboardFile ?? defaultDashboardFile());
		this.store = new DashboardStore(file);
		if (file) this.saves = new SavedSessions(join(dirname(file), "saves"));
		const ha = config.homeassistant;
		if (ha) this.live = new HaLive(ha.url, ha.token, config.web.entities);
		this.server = new LocalMcpServer(DASHBOARD_SERVER, dashboardTools(this.store, this.live));
	}

	/** Give the agent the dashboard tools. Call before `agent.warmUp()`. */
	attach(agent: HomeAgent): void {
		agent.addLocalServer(this.server, { instructions: DASHBOARD_INSTRUCTIONS, label: "Dashboard" });
	}

	/** Connect to Home Assistant in the background (retries on its own). */
	start(): void {
		this.live?.start().catch(() => {});
	}

	async close(): Promise<void> {
		this.store.saveNow();
		this.live?.close();
		await this.server.close();
	}
}
