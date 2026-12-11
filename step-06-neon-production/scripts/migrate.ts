/**
 * Applies the numbered SQL files in `db/migrations/` to the Neon branch named
 * by `DATABASE_URL`, in order, once each.
 *
 * Usage: `npm run migrate`
 *
 * Node 24 runs this TypeScript file directly, so the runner needs no build
 * step and no extra tool. It is the same file whether a person runs it by hand
 * or a deploy runs it, which is why the connection comes from `src/db.ts` —
 * one place attaches the error listener and closes the client.
 *
 * The connection string is read from `DATABASE_URL` in the environment if it is
 * there, otherwise from `.dev.vars`. It is never printed, and neither is any
 * part of it.
 */
import { readdir, readFile } from "node:fs/promises";
import * as nodePath from "node:path";
import { openClient } from "../src/db.ts";
import { orphanedVersions, planMigrations } from "../src/migrations.ts";
import { PROJECT_ROOT, prepareNodeConnections, readDatabaseUrl } from "./env.ts";

const MIGRATIONS_DIR = nodePath.join(PROJECT_ROOT, "db", "migrations");

/**
 * An arbitrary constant that marks "a migration run for this bootcamp".
 *
 * Only its stability matters, not its value: every run takes the same Postgres
 * advisory lock, so two runs started at once (a deploy and a person, say) wait
 * for each other instead of applying the same file twice.
 */
const ADVISORY_LOCK_KEY = 727_400_001;

async function main(): Promise<void> {
  // Before any connection is attempted: the default is what breaks the first
  // connect on a slow link. See scripts/env.ts.
  prepareNodeConnections();

  const { url, source } = await readDatabaseUrl();

  console.log(`DATABASE_URL read from ${source}`);

  const fileNames = (await readdir(MIGRATIONS_DIR))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  console.log(`${fileNames.length} migration file(s) in db/migrations`);

  const client = openClient(url);

  // `raise notice` in a migration is how the file reports what it checked and
  // what changed. node-postgres delivers those as events and prints nothing by
  // default, so without this listener the guards would run silently.
  client.on("notice", (notice) => {
    console.log(`  ${notice.message}`);
  });

  await client.connect();

  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [ADVISORY_LOCK_KEY]);

    // The record of what has run. It is a normal table, created here rather
    // than in a migration, because it has to exist before the first migration.
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const { rows } = await client.query<{ version: string }>(
      "SELECT version FROM schema_migrations",
    );

    const applied = rows.map((row) => row.version);

    for (const version of orphanedVersions(fileNames, applied)) {
      console.warn(
        `warning: ${version} is recorded as applied, but no file has that name any more`,
      );
    }

    const pending = planMigrations(fileNames, applied);

    if (pending.length === 0) {
      console.log("nothing to apply");
      return;
    }

    for (const version of pending) {
      const sql = await readFile(nodePath.join(MIGRATIONS_DIR, version), "utf8");

      // One transaction per file: either the whole migration lands and is
      // recorded, or none of it does and the run stops here. A half-applied
      // migration is the state nobody can reason about later.
      //
      // A statement that cannot run inside a transaction (CREATE INDEX
      // CONCURRENTLY, for one) needs its own file and its own handling; nothing
      // in this step does, and the failure would say so plainly.
      await client.query("BEGIN");

      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [
          version,
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(
          `migration ${version} failed and was rolled back: ${messageOf(error)}`,
        );
      }

      console.log(`applied ${version}`);
    }

    console.log(`applied ${pending.length} migration(s)`);
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1::bigint)", [ADVISORY_LOCK_KEY]);
    } catch {
      // The connection is about to close, which releases the lock anyway.
    }

    await client.end();
  }
}

/**
 * A readable reason, even when the error's `message` is empty.
 *
 * A failed connection attempt on a multi-address host arrives as an
 * `AggregateError` with no message; the detail lives on `code` and in
 * `errors`. Reporting only `message` is how this runner first printed
 * "failed: " with no cause at all. Addresses are safe to print — they come
 * from the socket, never from the connection string.
 */
function messageOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const code = (error as NodeJS.ErrnoException).code;
  const nested = (error as { errors?: unknown }).errors;
  const details: string[] = [];

  if (Array.isArray(nested)) {
    for (const inner of nested) {
      if (inner instanceof Error) {
        const innerCode = (inner as NodeJS.ErrnoException).code ?? "(no code)";
        const address = (inner as { address?: string }).address;
        details.push(address ? `${innerCode} ${address}` : innerCode);
      }
    }
  }

  return [code, error.message || "(no message)", details.join(", ")]
    .filter((part) => Boolean(part))
    .join(" | ");
}

main().catch((error: unknown) => {
  console.error(`migration run failed: ${messageOf(error)}`);
  process.exitCode = 1;
});
