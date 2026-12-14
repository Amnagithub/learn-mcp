/**
 * Applies the numbered SQL files in `db/migrations/` to the Neon branch named
 * by `DATABASE_URL`, in order, once each.
 *
 * Usage: `npm run migrate`
 *
 * The connection string is read from `DATABASE_URL` in the environment if it is
 * there, otherwise from `.dev.vars`. It is never printed, and neither is any
 * part of it.
 */
import { prepareNodeConnections, readDatabaseUrl } from "./env.ts";
import { applyMigrations, messageOf } from "./migration-runner.ts";

async function main(): Promise<void> {
  // Before any connection is attempted: the default is what breaks the first
  // connect on a slow link. See scripts/env.ts.
  prepareNodeConnections();

  const { url, source } = await readDatabaseUrl();

  console.log(`DATABASE_URL read from ${source}`);

  await applyMigrations(url, "shared");
}

main().catch((error: unknown) => {
  console.error(`migration run failed: ${messageOf(error)}`);
  process.exitCode = 1;
});
