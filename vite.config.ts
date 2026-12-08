import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { apiPort, stateDir } from "./src/shared/config.ts";

export default defineConfig({
  build: { assetsInlineLimit: 0 },
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    fs: {
      deny: [
        ".env",
        ".env.*",
        ".live-env",
        ".admin-credentials",
        "*.{crt,pem}",
        "**/.git/**",
        "**/.workspace-harness/**",
        "**/accounts.sqlite*",
        `${stateDir}/**`,
      ],
    },
    proxy: { "/api/": `http://127.0.0.1:${apiPort()}` },
  },
});
