export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

let current: LogLevel = (process.env.CASA_LOG_LEVEL as LogLevel) ?? "info";

export function setLogLevel(level: LogLevel): void {
	current = level;
}

export function getLogLevel(): LogLevel {
	return current;
}

export interface Logger {
	debug(...args: unknown[]): void;
	info(...args: unknown[]): void;
	warn(...args: unknown[]): void;
	error(...args: unknown[]): void;
	child(scope: string): Logger;
}

/**
 * Minimal scoped logger. Writes to stderr so stdout stays free for agent replies
 * (useful when piping `casa ask` output into other tools).
 */
export function createLogger(scope: string): Logger {
	const write = (level: LogLevel, args: unknown[]) => {
		if (ORDER[level] < ORDER[current]) return;
		const time = new Date().toISOString().slice(11, 23);
		const parts = args.map((a) => (a instanceof Error ? (a.stack ?? a.message) : typeof a === "string" ? a : JSON.stringify(a)));
		process.stderr.write(`${time} ${level.toUpperCase().padEnd(5)} [${scope}] ${parts.join(" ")}\n`);
	};
	return {
		debug: (...a) => write("debug", a),
		info: (...a) => write("info", a),
		warn: (...a) => write("warn", a),
		error: (...a) => write("error", a),
		child: (sub) => createLogger(`${scope}:${sub}`),
	};
}
