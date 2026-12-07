import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    // All test files share one Postgres database, so run them one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    // The first run downloads the embedding model (~23 MB).
    hookTimeout: 180_000,
    env: {
      NODE_ENV: "test",
      DATABASE_URL: "postgres://postgres:postgres@localhost:5433/support_test",
      LATENCY_PROFILE: "off",
      ANTHROPIC_API_KEY: "",
      OPENAI_API_KEY: "",
    },
  },
});
