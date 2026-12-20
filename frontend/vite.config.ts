import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const api = process.env.NOTELY_API || "127.0.0.1:8010";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: `http://${api}`, changeOrigin: true },
      "/ws": { target: `ws://${api}`, ws: true },
    },
  },
});
