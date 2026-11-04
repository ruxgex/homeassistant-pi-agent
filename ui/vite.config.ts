import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));

// The web app is served by Casa's own HTTP server from dist/web/app. `npm run dev:ui` runs Vite
// with hot reload and forwards the API to a running `casa web` (CASA_URL, default localhost:8765).
export default defineConfig({
	root,
	base: "/",
	plugins: [react()],
	build: {
		outDir: fileURLToPath(new URL("../dist/web/app", import.meta.url)),
		emptyOutDir: true,
		target: "es2022",
		chunkSizeWarningLimit: 900,
	},
	server: {
		proxy: { "/api": { target: process.env.CASA_URL ?? "http://localhost:8765", changeOrigin: true } },
	},
});
