import { defineConfig } from "vitest/config";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { pdfAssets } from "./pdf-assets";

const pdfJsRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../node_modules/pdfjs-dist",
);

export default defineConfig({
  plugins: [
    react(),
    pdfAssets(pdfJsRoot),
  ],
  resolve: {
    alias: [{
      find: /^decode-named-character-reference$/,
      replacement: createRequire(import.meta.url).resolve("decode-named-character-reference"),
    }],
  },
  clearScreen: false,
  build: {
    rolldownOptions: {
      input: { main: resolve(import.meta.dirname, "index.html"), documentLayout: resolve(import.meta.dirname, "document-layout.html") },
      output: {
        codeSplitting: {
          maxSize: 450_000,
          groups: [
            { name: "react", test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, priority: 20, includeDependenciesRecursively: false },
          ],
        },
      },
    },
  },
  worker: { format: "es" },
  server: {
    strictPort: true,
    host: "127.0.0.1",
    port: 1421,
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    setupFiles: ["src/test-setup.ts"],
    restoreMocks: true,
  },
});
