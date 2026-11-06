import { useEffect, useSyncExternalStore } from "react";

const COARSE = "(pointer: coarse)";

function subscribeCoarse(listener: () => void): () => void {
	const query = window.matchMedia(COARSE);
	query.addEventListener("change", listener);
	return () => query.removeEventListener("change", listener);
}

/** A finger rather than a mouse: the same query the touch layout in styles.css uses. */
export function useCoarsePointer(): boolean {
	return useSyncExternalStore(subscribeCoarse, () => window.matchMedia(COARSE).matches);
}

/** Below this the visual viewport shrank for browser toolbars, not for a keyboard. */
const MIN_KEYBOARD_PX = 80;

/**
 * Keeps `--kb` at the height of the on-screen keyboard, so what sits at the bottom of the screen can
 * stay above it. The layout viewport deliberately doesn't resize: that would redraw the whole sky
 * and every widget each time the keyboard opens.
 */
export function useKeyboardInset(): void {
	useEffect(() => {
		const viewport = window.visualViewport;
		if (!viewport) return;
		const update = () => {
			const covered = window.innerHeight - viewport.height - viewport.offsetTop;
			// Pinch zoom shrinks the visual viewport too.
			const inset = viewport.scale > 1.01 || covered < MIN_KEYBOARD_PX ? 0 : Math.round(covered);
			document.documentElement.style.setProperty("--kb", `${inset}px`);
		};
		update();
		viewport.addEventListener("resize", update);
		viewport.addEventListener("scroll", update);
		return () => {
			viewport.removeEventListener("resize", update);
			viewport.removeEventListener("scroll", update);
			document.documentElement.style.removeProperty("--kb");
		};
	}, []);
}
