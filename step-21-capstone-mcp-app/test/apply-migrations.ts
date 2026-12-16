import { applyD1Migrations, env } from "cloudflare:test";
import type { D1Migration } from "@cloudflare/vitest-plugin";

// `TEST_MIGRATIONS` is created by vitest.config.ts and exists only while tests
// run, so it is added to the binding type here rather than in the Worker's Env.
const bindings = env as Env & { TEST_MIGRATIONS: D1Migration[] };

// A test run starts with an empty database, so the auth tables are created once
// per test file from the same migration the local and remote D1 receive.
await applyD1Migrations(bindings.AUTH_DB, bindings.TEST_MIGRATIONS);
