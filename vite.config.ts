import { defineConfig } from "vite";

// Relative base so the build works from any GitHub Pages path (the repo may be renamed).
export default defineConfig({
  base: "./",
  worker: { format: "es" },
});
