import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, host: "127.0.0.1", watch: { ignored: ["**/target/**", "**/src-tauri/**", "**/crates/**"] } },
  worker: { format: "es" },
  build: { target: "chrome120", chunkSizeWarningLimit: 1500 },
  test: { include: ["tests/**/*.test.ts"] },
});
