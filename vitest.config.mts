import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const DATABASE_TESTS = "tests/**/*.db.test.ts";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // Next.js handles this import itself. Outside Next it throws by design.
      "server-only": fileURLToPath(
        new URL("./tests/support/server-only.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "node",
    setupFiles: ["./tests/support/setup.ts"],
    restoreMocks: true,
    unstubEnvs: true,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/**/*.test.ts"],
          exclude: [DATABASE_TESTS],
        },
      },
      {
        // Real Postgres, one database per file. See dev/postgres.ts.
        extends: true,
        test: {
          name: "database",
          include: [DATABASE_TESTS],
          globalSetup: ["./tests/support/postgres-setup.ts"],
        },
      },
    ],
  },
});
