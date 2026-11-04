import { createRoot } from "react-dom/client";
import { App } from "./App";
import { Cursor } from "./Cursor";
// Bundled, so the panel looks the same on a Pi with no internet.
import "@fontsource-variable/figtree";
import "@fontsource-variable/literata/opsz.css";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
	<>
		<App />
		<Cursor />
	</>,
);
