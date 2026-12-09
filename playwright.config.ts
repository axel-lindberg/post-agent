import { defineConfig, devices } from "@playwright/test";

const PORT = 3100;

// e2e never calls real services (the LLM is mocked), so it boots with fixed
// placeholder values instead of depending on a developer's .env.local.
const E2E_ENV = {
  OPENAI_API_KEY: "sk-e2e-placeholder",
  OPENAI_MODEL: "e2e-mock-model",
  UPSTASH_REDIS_REST_URL: "https://e2e.invalid",
  UPSTASH_REDIS_REST_TOKEN: "e2e-placeholder",
  DATABASE_URL: "postgresql://e2e:e2e@localhost:5432/e2e",
  SESSION_SECRET: "e2e-session-secret-at-least-32-characters",
};

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // Run against a production build so e2e exercises what ships.
    command: `pnpm build && pnpm start --port ${PORT}`,
    url: `http://localhost:${PORT}/api/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    env: E2E_ENV,
  },
});
