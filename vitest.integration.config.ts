import { defineConfig } from "vitest/config";
import path from "node:path";

/**
 * Integration tests: the real job manager, database, ffmpeg and file storage,
 * with only YouTube replaced (by tests/integration/support/fake-ytdlp.mjs).
 * Kept apart from the unit suite because they start processes and take seconds.
 */
export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    environment: "node",
    include: ["tests/integration/**/*.test.ts"],
    globalSetup: "tests/integration/support/global-setup.ts",
    setupFiles: ["tests/integration/support/setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Each file runs ffmpeg; don't let every core start one.
    poolOptions: { forks: { minForks: 1, maxForks: 4 } },
    pool: "forks",
  },
});
