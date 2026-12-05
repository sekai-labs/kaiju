import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// The repo root holds the shared `.env`; load it server-side so the dev proxy
// can read non-public variables without ever exposing them to the browser.
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, repoRoot, "");
  const apiTarget = env.KAIJU_API_URL || "http://localhost:4000";

  const proxy = {
    target: apiTarget,
    changeOrigin: true,
    ws: false,
  };

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      proxy: {
        "/api": proxy,
        "^/mcp$": proxy,
        "^/healthz$": proxy,
      },
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      sourcemap: true,
      chunkSizeWarningLimit: 900,
    },
  };
});
