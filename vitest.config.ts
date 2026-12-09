import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // `server-only` throws outside a React Server environment; tests run in plain Node.
      "server-only": fileURLToPath(
        new URL("./tests/stubs/server-only.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "node",
    // Keep the root logger quiet; tests that assert on logs inject their own.
    env: { LOG_LEVEL: "error" },
    include: [
      "src/**/*.test.ts",
      "tests/unit/**/*.test.ts",
      "evals/**/*.test.ts",
    ],
    restoreMocks: true,
    unstubEnvs: true,
  },
});
