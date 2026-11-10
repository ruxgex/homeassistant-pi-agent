/** Home Assistant data as Casa's server sends it to the web app. No runtime imports: the web app shares this file. */

/** Name of Home Assistant's own MCP server among Casa's MCP servers. */
export const HA_MCP_SERVER = "homeassistant";
/** Home Assistant's MCP tool that reports the state of the home. */
export const LIVE_CONTEXT_TOOL = "GetLiveContext";

/** The part of a Home Assistant state object the web app needs. */
export interface EntityState {
	entity_id: string;
	state: string;
	name: string;
	area?: string;
	unit?: string;
	device_class?: string;
	attributes: Record<string, any>;
	last_changed: string;
}

/** States Home Assistant reports when it has no value for an entity. */
export const NO_VALUE_STATES: ReadonlySet<string> = new Set(["unavailable", "unknown"]);

/** Device classes of covers that open the home to the outside: never operated from a dashboard tap. */
export const PROTECTED_COVER_CLASSES: ReadonlySet<string> = new Set(["garage", "gate", "door"]);

export interface HistoryPoint {
	t: number;
	v: number;
}

/** A calendar event. `start` and `end` are Home Assistant's: a date for an all-day event, else a date-time. */
export interface CalendarEvent {
	calendar: string;
	summary: string;
	start: string;
	end: string;
	location?: string;
}

export interface CalendarResult {
	events: CalendarEvent[];
	/** Later events were left out: there were too many. */
	truncated: boolean;
}

export interface TodoItem {
	uid?: string;
	summary: string;
	status: string;
	due?: string;
}
