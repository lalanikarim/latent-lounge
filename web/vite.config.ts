import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/** API routes live at the server root; the dev server proxies them so cookies stay same-origin. */
const API_PREFIXES = [
  "/healthz",
  "/session",
  "/sessions",
  "/participants",
  // The admin conversation browser. Must be listed or the dev server answers it with index.html and the
  // inspector looks like it silently returns no conversations.
  "/admin",
  "/rooms",
  "/conversations",
  "/messages",
  "/dms",
  "/agents",
  "/stream",
];

const target = process.env.LATENT_LOUNGE_API ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: Object.fromEntries(API_PREFIXES.map((path) => [path, { target, changeOrigin: true }])),
  },
  build: { outDir: "dist", emptyOutDir: true },
});
