/**
 * Sets one company's isolation tier in the shared registry.
 *
 * Usage:
 *   npm run tenant-tier -- --org <org id> --tier dedicated --binding HYPERDRIVE_ENTERPRISE
 *   npm run tenant-tier -- --org <org id> --tier shared
 *
 * The row lives in `public.tenants` in the shared database, under the same
 * forced row-level security as every business table. This script sets the
 * company for its transaction before writing, which is what lets the owner
 * write the row at all: a connection with no company set sees and writes
 * nothing.
 *
 * The Worker reads a five-minute cache of this row, so a change can take up to
 * five minutes to reach requests. The registry row is the source of truth.
 *
 * The connection string is read from `DATABASE_URL` (.dev.vars or the
 * environment) and is never printed.
 */
import { openClient } from "../src/db.ts";
import { prepareNodeConnections, readDatabaseUrl } from "./env.ts";

const SHARED_BINDING = "HYPERDRIVE";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const org = argument("org")?.trim();
const tier = (argument("tier") ?? "").trim();
const binding = (argument("binding") ?? SHARED_BINDING).trim();

if (!org || org.length > 100) {
  console.error("usage: npm run tenant-tier -- --org <org id> --tier shared|dedicated [--binding HYPERDRIVE_ENTERPRISE]");
  process.exitCode = 2;
} else if (tier !== "shared" && tier !== "dedicated") {
  console.error("--tier must be shared or dedicated");
  process.exitCode = 2;
} else if (!/^HYPERDRIVE(_[A-Z0-9_]+)?$/.test(binding)) {
  console.error("--binding must be HYPERDRIVE or another HYPERDRIVE_* binding name");
  process.exitCode = 2;
} else if (tier === "shared" && binding !== SHARED_BINDING) {
  console.error("a shared company uses HYPERDRIVE; omit --binding or pass HYPERDRIVE");
  process.exitCode = 2;
} else {
  await run(org, tier, binding);
}

async function run(
  orgId: string,
  tierValue: "shared" | "dedicated",
  bindingName: string,
): Promise<void> {
  prepareNodeConnections();

  const { url, source } = await readDatabaseUrl();
  console.log(`DATABASE_URL read from ${source}`);

  const client = openClient(url);
  await client.connect();

  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);

    await client.query(
      `insert into public.tenants (org_id, tier, database_binding)
       values ($1, $2, $3)
       on conflict (org_id) do update set
         tier = excluded.tier,
         database_binding = excluded.database_binding`,
      [orgId, tierValue, bindingName],
    );

    await client.query("commit");

    console.log(`company ${orgId}: tier=${tierValue} binding=${bindingName}`);
    console.log("the Worker's cache can take up to five minutes to see this change");
  } catch (error) {
    try {
      await client.query("rollback");
    } catch {
      // The connection itself may be gone; the original error is the useful one.
    }
    throw error;
  } finally {
    await client.end();
  }
}