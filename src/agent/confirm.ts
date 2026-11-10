import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Confirmation, ConfirmRequest } from "../protocol.js";

/** How long a confirmation waits for an answer before it counts as a no. */
const CONFIRM_TIMEOUT_MS = 60_000;

export interface ConfirmationResolved {
	id: string;
	approved: boolean;
	/** Who answered: the panel, the spoken reply, or nobody (timeout / cancelled). */
	by: "panel" | "voice" | "timeout" | "cancelled";
}

export interface ConfirmationTicket {
	id: string;
	/** Resolves with the answer, or `undefined` when the ticket timed out or was settled elsewhere. */
	result: Promise<boolean | undefined>;
	/** Close the ticket with an answer obtained another way (e.g. by voice). */
	settle(approved: boolean, by: ConfirmationResolved["by"]): void;
}

/**
 * Collects tool confirmations that can be answered from outside the agent loop (the web panel).
 * Each request becomes a ticket; whoever answers first (panel button, spoken yes/no, timeout) wins.
 */
export class ConfirmBroker extends EventEmitter<{ request: [Confirmation]; resolved: [ConfirmationResolved] }> {
	private readonly open = new Map<string, { info: Confirmation; resolve: (v: boolean | undefined) => void; timer: NodeJS.Timeout }>();

	request(req: ConfirmRequest): ConfirmationTicket {
		const timeoutMs = CONFIRM_TIMEOUT_MS;
		const id = randomUUID();
		const now = Date.now();
		const info: Confirmation = { ...req, id, createdAt: now, expiresAt: now + timeoutMs };
		let resolveFn!: (v: boolean | undefined) => void;
		const result = new Promise<boolean | undefined>((resolve) => (resolveFn = resolve));
		const timer = setTimeout(() => this.close(id, undefined, "timeout"), timeoutMs);
		timer.unref?.();
		this.open.set(id, { info, resolve: resolveFn, timer });
		this.emit("request", info);
		return { id, result, settle: (approved, by) => this.close(id, approved, by) };
	}

	/** Answer a pending confirmation from the panel. Returns false if it no longer exists. */
	answer(id: string, approved: boolean): boolean {
		return this.close(id, approved, "panel");
	}

	/** Decline everything still pending (e.g. when the user presses stop). */
	cancelAll(): void {
		for (const id of [...this.open.keys()]) this.close(id, undefined, "cancelled");
	}

	get pending(): Confirmation[] {
		return [...this.open.values()].map((p) => p.info);
	}

	private close(id: string, approved: boolean | undefined, by: ConfirmationResolved["by"]): boolean {
		const entry = this.open.get(id);
		if (!entry) return false;
		this.open.delete(id);
		clearTimeout(entry.timer);
		entry.resolve(approved);
		this.emit("resolved", { id, approved: approved === true, by });
		return true;
	}
}
