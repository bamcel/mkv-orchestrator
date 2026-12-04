import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig(({ mode }) => ({
  cacheDir: "node_modules/.vite",
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: loadEnv(mode, ".", "MKVO_").MKVO_API_PROXY_TARGET || "http://localhost:8080",
        ws: true
      }
    }
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/src/generated/contracts.ts")) {
            return "contracts";
          }
          if (id.includes("/node_modules/")) {
            return "vendor";
          }
        }
      }
    }
  }
}));
