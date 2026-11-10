import { createRoot } from "react-dom/client";
import { App } from "./App";
import { bootTheme, usePack } from "./themes/store";
import { Toasts } from "./toast";
// Bundled, so the panel looks the same on a Pi with no internet.
import "@fontsource-variable/figtree";
import "@fontsource-variable/literata/opsz.css";
import "./styles.css";

function ThemeOverlay() {
	const { Overlay } = usePack();
	return Overlay ? <Overlay /> : null;
}

void bootTheme().then(() =>
	createRoot(document.getElementById("root")!).render(
		<>
			<App />
			<Toasts />
			<ThemeOverlay />
		</>,
	),
);
