/** The levels a user can choose. */
export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number] | "silent";

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

let current: LogLevel = (process.env.CASA_LOG_LEVEL as LogLevel) ?? "info";

export function setLogLevel(level: LogLevel): void {
	current = level;
}

export function getLogLevel(): LogLevel {
	return current;
}

export interface LogEntry {
	time: number;
	level: Exclude<LogLevel, "silent">;
	scope: string;
	message: string;
}

const sinks = new Set<(entry: LogEntry) => void>();

/** Receive every log line that passes the current level (used by the web panel). Returns an unsubscribe function. */
export function addLogSink(sink: (entry: LogEntry) => void): () => void {
	sinks.add(sink);
	return () => sinks.delete(sink);
}

export interface Logger {
	debug(...args: unknown[]): void;
	info(...args: unknown[]): void;
	warn(...args: unknown[]): void;
	error(...args: unknown[]): void;
}

/**
 * Minimal scoped logger. Writes to stderr so stdout stays free for agent replies
 * (useful when piping `casa ask` output into other tools).
 */
export function createLogger(scope: string): Logger {
	const write = (level: LogEntry["level"], args: unknown[]) => {
		if (ORDER[level] < ORDER[current]) return;
		const now = Date.now();
		const time = new Date(now).toISOString().slice(11, 23);
		const parts = args.map((a) => (a instanceof Error ? (a.stack ?? a.message) : typeof a === "string" ? a : JSON.stringify(a)));
		const message = parts.join(" ");
		process.stderr.write(`${time} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}\n`);
		for (const sink of sinks) {
			try {
				sink({ time: now, level, scope, message });
			} catch {
				// A broken sink must never break logging.
			}
		}
	};
	return {
		debug: (...a) => write("debug", a),
		info: (...a) => write("info", a),
		warn: (...a) => write("warn", a),
		error: (...a) => write("error", a),
	};
}
