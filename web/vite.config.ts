import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: { chunkSizeWarningLimit: 700 },
  // Cognito's allowed callback is http://localhost:5173/auth/callback, so never drift to another port.
  server: { port: 5173, strictPort: true },
});
