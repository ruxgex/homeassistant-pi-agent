export interface PanelEvent {
	id: number;
	time: number;
	type: string;
	[key: string]: unknown;
}

/** High-frequency events that are streamed live but not kept in the history sent to new clients. */
const EPHEMERAL = new Set(["level", "scores", "delta"]);

/**
 * Fan-out of panel events to connected browsers, with a bounded history for clients that join later.
 * Log lines have their own buffer so chatty debug logging can't push conversation events out.
 */
export class EventHub {
	private seq = 0;
	private readonly history: PanelEvent[] = [];
	private readonly logs: PanelEvent[] = [];
	private readonly clients = new Set<(event: PanelEvent) => void>();

	constructor(
		private readonly limit = 300,
		private readonly logLimit = 500,
	) {}

	publish(type: string, data: Record<string, unknown> = {}): PanelEvent {
		const event: PanelEvent = { ...data, id: ++this.seq, time: Date.now(), type };
		if (!EPHEMERAL.has(type)) {
			const [buffer, limit] = type === "log" ? [this.logs, this.logLimit] : [this.history, this.limit];
			buffer.push(event);
			if (buffer.length > limit) buffer.splice(0, buffer.length - limit);
		}
		for (const client of this.clients) client(event);
		return event;
	}

	subscribe(client: (event: PanelEvent) => void): () => void {
		this.clients.add(client);
		return () => this.clients.delete(client);
	}

	/** Buffered events (conversation and logs), oldest first. */
	recent(): PanelEvent[] {
		return [...this.history, ...this.logs].sort((a, b) => a.id - b.id);
	}

	get clientCount(): number {
		return this.clients.size;
	}
}
