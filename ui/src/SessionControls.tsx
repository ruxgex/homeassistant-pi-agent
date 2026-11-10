import { type ButtonHTMLAttributes, type FormEvent, type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { SAVE_NAME_MAX } from "../../src/protocol";
import { useCoarsePointer } from "./touch";

const ARMED_MS = 4000;

/**
 * A button for what can't be undone: the first press arms it, the second does it, and it disarms by
 * itself. A stray tap costs nothing and there's no dialog to dismiss.
 */
export function ArmedButton({
	armedLabel,
	onConfirm,
	className,
	children,
	...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> & { armedLabel: ReactNode; onConfirm: () => void }) {
	const [armed, setArmed] = useState(false);
	useEffect(() => {
		if (!armed) return;
		const timer = window.setTimeout(() => setArmed(false), ARMED_MS);
		return () => clearTimeout(timer);
	}, [armed]);
	return (
		<button
			{...rest}
			type="button"
			className={`${className ?? ""}${armed ? " armed" : ""}`}
			onClick={() => {
				if (armed) {
					setArmed(false);
					onConfirm();
				} else setArmed(true);
			}}
		>
			{armed ? armedLabel : children}
		</button>
	);
}

/**
 * Names a session. Suggestions fill the field with a tap, and on a touch screen the field isn't
 * focused until it is tapped, so saving under a good name never brings up the keyboard.
 */
export function NameSheet({ suggestions, onSave, onClose }: { suggestions: string[]; onSave: (name: string) => Promise<unknown>; onClose: () => void }) {
	const touch = useCoarsePointer();
	const dialog = useRef<HTMLDialogElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const [name, setName] = useState(suggestions[0] ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: opened once, for this pointer
	useEffect(() => {
		const d = dialog.current;
		if (!d) return;
		d.showModal();
		if (!touch) input.current?.select();
		return () => d.close();
	}, []);
	const submit = (e: FormEvent) => {
		e.preventDefault();
		const trimmed = name.trim();
		if (!trimmed || busy) return;
		setBusy(true);
		setError(undefined);
		onSave(trimmed).catch((err) => {
			setError((err as Error).message);
			setBusy(false);
		});
	};
	// The dialog's own box is all padding-free form, so a click landing on it is on the backdrop.
	const onBackdrop = (e: MouseEvent) => {
		if (e.target === dialog.current) onClose();
	};
	return (
		<dialog
			ref={dialog}
			className="name-sheet"
			aria-labelledby="name-sheet-title"
			onClick={onBackdrop}
			onCancel={(e) => {
				e.preventDefault();
				onClose();
			}}
		>
			<form onSubmit={submit}>
				{/* Takes the dialog's first focus, which would otherwise open the keyboard on the field. */}
				<h2 id="name-sheet-title" tabIndex={-1}>
					Name this session
				</h2>
				<input
					ref={input}
					value={name}
					maxLength={SAVE_NAME_MAX}
					onChange={(e) => setName(e.target.value)}
					onFocus={(e) => e.currentTarget.select()}
					aria-label="Session name"
					aria-invalid={!!error}
					autoComplete="off"
					enterKeyHint="done"
				/>
				{suggestions.length > 1 ? (
					<div className="name-suggest">
						{suggestions.map((s) => (
							<button key={s} type="button" aria-pressed={s === name} onClick={() => setName(s)}>
								{s}
							</button>
						))}
					</div>
				) : null}
				{error ? <p className="error">{error}</p> : null}
				<div className="name-actions">
					<button type="button" onClick={onClose}>
						Cancel
					</button>
					<button type="submit" className="primary" disabled={busy || !name.trim()}>
						{busy ? "Saving…" : "Save"}
					</button>
				</div>
			</form>
		</dialog>
	);
}
