import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 20_000,
    // Integration runs against one shared Postgres/Redis; keep files serial there.
    fileParallelism: !process.env.TEST_DATABASE_URL,
    coverage: { provider: "v8", include: ["src/**"], exclude: ["src/main.ts", "src/worker.ts", "src/db/migrate-cli.ts"] },
  },
});
