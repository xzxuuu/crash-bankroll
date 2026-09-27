import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  oxc: {
    jsx: { runtime: "automatic" }
  },
  resolve: {
    alias: {
      "@crash/shared": path.resolve(import.meta.dirname, "../../packages/shared/src/index.ts"),
      "@": path.resolve(import.meta.dirname, "./src")
    }
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"]
  }
});
