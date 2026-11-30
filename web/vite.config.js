import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    // Component tests live under src/; e2e/ is Playwright's own suite (test:e2e).
    include: ["src/**/*.test.{js,jsx}"],
  },
  server: {
    port: 5173,
    // Forward /api to the mock server (SPOOL-2) so the browser doesn't
    // need CORS. Override the target with API_PROXY_TARGET if needed.
    proxy: {
      "/api": {
        target: process.env.API_PROXY_TARGET || "http://localhost:4000",
        configure: (proxy) => {
          // If the API server dies mid-stream, end the browser's side too.
          // Otherwise the proxy keeps /api/stream open forever and the page
          // never notices it should reconnect or fall back to polling.
          proxy.on("proxyRes", (proxyRes, req, res) => {
            proxyRes.on("close", () => {
              if (!res.writableEnded) res.end();
            });
          });
        },
      },
    },
  },
});
