/**
 * Applies every pending migration to every tenant database, in one run.
 *
 * Usage: `npm run migrate-tenants`
 *
 * Two connection strings are read, never printed:
 *
 *   DATABASE_URL              the shared database (the owner's string)
 *   DATABASE_URL_ENTERPRISE   the dedicated enterprise database, if this
 *                             deployment has one (also the owner's string)
 *
 * A missing `DATABASE_URL_ENTERPRISE` is not an error: a deployment with only
 * shared-tier companies has no dedicated database yet. It is reported and
 * skipped, so nobody has to remember to add a flag.
 *
 * Running one script over every database is the answer to the failure the step
 * warns about: a dedicated database that is two migrations behind because
 * someone ran the files by hand and forgot it.
 */
import {
  prepareNodeConnections,
  readDatabaseUrl,
  readOptionalDatabaseUrl,
} from "./env.ts";
import { applyMigrations, messageOf } from "./migration-runner.ts";

interface Target {
  label: string;
  url: string;
}

async function main(): Promise<void> {
  prepareNodeConnections();

  const targets: Target[] = [];

  const shared = await readDatabaseUrl();
  targets.push({ label: "shared", url: shared.url });
  console.log(`shared DATABASE_URL read from ${shared.source}`);

  const enterprise = await readOptionalDatabaseUrl("DATABASE_URL_ENTERPRISE");

  if (enterprise) {
    targets.push({ label: "enterprise", url: enterprise.url });
    console.log(
      `enterprise DATABASE_URL_ENTERPRISE read from ${enterprise.source}`,
    );
  } else {
    console.log(
      "no DATABASE_URL_ENTERPRISE: this deployment has no dedicated database yet, so only the shared one is migrated",
    );
  }

  for (const target of targets) {
    await applyMigrations(target.url, target.label);
  }

  console.log(`migrated ${targets.length} tenant database(s)`);
}

main().catch((error: unknown) => {
  console.error(`migration run failed: ${messageOf(error)}`);
  process.exitCode = 1;
});
