/**
 * Decides whether a load's answer may still be shown. An older answer must not overwrite a newer
 * one, and nothing read before a change has reached the server may overwrite that change.
 */
export class LoadGate {
	private latest = 0;
	private changing = 0;

	/** A load is starting; pass what this returns to `isCurrent` when it answers. */
	startLoad(): number {
		return ++this.latest;
	}

	isCurrent(load: number): boolean {
		return load === this.latest && this.changing === 0;
	}

	startChange(): void {
		this.latest++;
		this.changing++;
	}

	/** True when this was the last change running, so it is time to read the real state again. */
	endChange(): boolean {
		return --this.changing === 0;
	}
}
