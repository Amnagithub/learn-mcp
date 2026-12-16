import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  // The tests use the real auth tables, so the test database is built from the
  // very migration D1 is given. A hand-written test schema would be a second
  // source of truth and could drift from the real one.
  const migrations = await readD1Migrations("./migrations");

  return {
    plugins: [
      cloudflareTest({
        // The plugin reads the Worker from `cloudflare.config.ts`.
        config: true,
        // Tests use the deterministic embedder and never call real Workers AI.
        remoteBindings: false,
        // `TEST_MIGRATIONS` exists only here: it hands the SQL to the setup file.
        // The secret is a throwaway for the tests, so a run needs no `.dev.vars`.
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET: "test-only-secret-never-used-outside-tests",
            EMBEDDINGS_MODE: "test",
            // Stripe is declared but unset: the billing code treats an empty
            // value as "not configured" and the routes answer 503.
            STRIPE_SECRET_KEY: "",
            STRIPE_WEBHOOK_SECRET: "",
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
