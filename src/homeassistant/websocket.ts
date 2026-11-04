/**
 * Minimal Home Assistant WebSocket API client: authenticates once, keeps the socket open,
 * reconnects lazily and matches replies to requests by id. Subscriptions deliver `event`
 * messages until the socket closes; `onClose` tells the owner to subscribe again.
 */
export class HaWebSocket {
	private socket?: WebSocket;
	private ready?: Promise<WebSocket>;
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
	private readonly subscriptions = new Map<number, (event: any) => void>();
	private readonly closeListeners = new Set<(err: Error) => void>();

	constructor(
		private readonly url: string,
		private readonly token: string,
		private readonly timeoutMs = 5000,
	) {}

	get connected(): boolean {
		return this.socket?.readyState === WebSocket.OPEN;
	}

	/** Called whenever an authenticated connection is lost (subscriptions are gone then). */
	onClose(listener: (err: Error) => void): () => void {
		this.closeListeners.add(listener);
		return () => this.closeListeners.delete(listener);
	}

	private connect(): Promise<WebSocket> {
		if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket);
		this.ready ??= new Promise<WebSocket>((resolve, reject) => {
			const ws = new WebSocket(`${this.url.replace(/^http/, "ws")}/api/websocket`);
			let authenticated = false;
			const fail = (err: Error) => {
				const wasOpen = authenticated && this.socket === ws;
				this.ready = undefined;
				if (this.socket === ws || !this.socket) this.socket = undefined;
				for (const p of this.pending.values()) p.reject(err);
				this.pending.clear();
				if (wasOpen) {
					this.subscriptions.clear();
					for (const l of this.closeListeners) l(err);
				}
				reject(err);
			};
			const timer = setTimeout(() => {
				fail(new Error("Home Assistant WebSocket connection timed out"));
				ws.close();
			}, this.timeoutMs);
			ws.onmessage = (ev) => {
				let msg: any;
				try {
					msg = JSON.parse(String(ev.data));
				} catch {
					return;
				}
				if (msg.type === "event" && this.subscriptions.has(msg.id)) {
					this.subscriptions.get(msg.id)!(msg.event);
				} else if (msg.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: this.token }));
				else if (msg.type === "auth_ok") {
					clearTimeout(timer);
					authenticated = true;
					this.socket = ws;
					this.ready = undefined;
					resolve(ws);
				} else if (msg.type === "auth_invalid") {
					clearTimeout(timer);
					fail(new Error(`Home Assistant rejected the token: ${msg.message ?? "auth_invalid"}`));
					ws.close();
				} else if (msg.type === "result" && this.pending.has(msg.id)) {
					const p = this.pending.get(msg.id)!;
					this.pending.delete(msg.id);
					if (msg.success) p.resolve(msg.result);
					else p.reject(new Error(msg.error?.message ?? "Home Assistant command failed"));
				}
			};
			ws.onerror = () => {
				clearTimeout(timer);
				fail(new Error("Home Assistant WebSocket error"));
			};
			ws.onclose = () => {
				clearTimeout(timer);
				if (this.socket === ws || this.ready) fail(new Error("Home Assistant WebSocket closed"));
			};
		});
		return this.ready;
	}

	private send<T>(msg: Record<string, unknown>, onEvent?: (event: any) => void): Promise<{ id: number; result: T }> {
		return this.connect().then(
			(ws) =>
				new Promise<{ id: number; result: T }>((resolve, reject) => {
					const id = this.nextId++;
					const timer = setTimeout(() => {
						this.pending.delete(id);
						this.subscriptions.delete(id);
						reject(new Error(`Home Assistant command ${String(msg.type)} timed out`));
					}, this.timeoutMs);
					if (onEvent) this.subscriptions.set(id, onEvent);
					this.pending.set(id, {
						resolve: (v) => {
							clearTimeout(timer);
							resolve({ id, result: v });
						},
						reject: (e) => {
							clearTimeout(timer);
							this.subscriptions.delete(id);
							reject(e);
						},
					});
					ws.send(JSON.stringify({ ...msg, id }));
				}),
		);
	}

	async command<T = unknown>(msg: Record<string, unknown>): Promise<T> {
		return (await this.send<T>(msg)).result;
	}

	/** Start a subscription (e.g. `subscribe_events`); `onEvent` gets each event until the socket closes. */
	async subscribe(msg: Record<string, unknown>, onEvent: (event: any) => void): Promise<void> {
		await this.send(msg, onEvent);
	}

	close(): void {
		const ws = this.socket;
		this.socket = undefined;
		this.subscriptions.clear();
		ws?.close();
	}
}
