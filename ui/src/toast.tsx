import { useEffect, useState } from "react";

type Listener = (text: string) => void;
const listeners = new Set<Listener>();

/** A short message at the bottom of the screen, e.g. why a tap didn't work. */
export function toast(text: string): void {
	for (const l of listeners) l(text);
}

/** Report a failure to the user (and the console). */
export function toastError(err: unknown): void {
	console.warn(err);
	toast((err as Error).message);
}

export function Toasts() {
	const [toasts, setToasts] = useState<{ id: number; text: string }[]>([]);
	useEffect(() => {
		const on: Listener = (text) => {
			const id = Date.now() + Math.random();
			setToasts((t) => [...t.slice(-2), { id, text }]);
			window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
		};
		listeners.add(on);
		return () => void listeners.delete(on);
	}, []);
	return (
		<div className="toasts" aria-live="polite">
			{toasts.map((t) => (
				<div key={t.id} className="toast">
					{t.text}
				</div>
			))}
		</div>
	);
}
