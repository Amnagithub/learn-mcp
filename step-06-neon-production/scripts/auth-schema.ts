/**
 * The only config file the Better Auth CLI reads.
 *
 * It cannot use `src/auth.ts`: that file needs the D1 binding, which exists
 * only inside a Worker. So this file gives Better Auth the same plugin list
 * (imported from `src/auth-options.ts`) with a throwaway in-memory SQLite
 * database, and the CLI writes the SQL that D1 then applies.
 *
 * D1 is SQLite, so the generated SQL runs on D1 unchanged. Every plugin comes
 * from the shared builder, so the schema cannot drift from what the Worker
 * runs. Never point the Worker at SQLite; this file is tooling only.
 *
 * Usage:
 *   npx auth@1.7.30 generate --config scripts/auth-schema.ts \
 *     --output migrations/0001_auth.sql --yes
 */
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { buildAuthOptions } from "../src/auth-options";

export const auth = betterAuth({
  ...buildAuthOptions("http://localhost:8787", {
    // Never called while generating a schema: the CLI reads the plugin list,
    // not the hooks.
    async organizationIdForUser() {
      return null;
    },
  }),

  database: new DatabaseSync(":memory:"),

  // Not a credential and never used at runtime: the CLI only needs a value so
  // it does not warn about a missing secret. The real one lives in .dev.vars.
  secret: "schema-generation-placeholder-not-a-real-secret",
});
