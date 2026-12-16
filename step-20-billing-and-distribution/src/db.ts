import { Client, type QueryResultRow } from "pg";
import type { TenantContext, TenantTier } from "./tenant";
import { hyperdriveFor } from "./tenant-routing.ts";
import { redactSecrets } from "./secrets.ts";
import { withSpan } from "./spans.ts";

/**
 * The Worker's one way to reach Neon.
 *
 * Every connection in this step goes through `openClient`, so two things can
 * never be forgotten in one place and remembered in another: the `error`
 * listener below, and closing the client.
 *
 * The Worker itself never holds a connection string. It connects through the
 * `HYPERDRIVE` binding, which the runtime fills in: Cloudflare keeps a pool of
 * connections to the branch and lends this request one of them, so a burst of
 * requests does not open a burst of connections. Only the migration and seed
 * scripts connect directly, with the owner's string from `.dev.vars`.
 */

/**
 * Opens a client and attaches the listener that keeps a dead connection from
 * taking the request with it.
 *
 * A connection that is idle can be closed by the pooler, by a network blip,
 * or by the database restarting. Node's `pg` reports that as an `error` event
 * on the client. An event with no listener is re-thrown as an unhandled error,
 * which on Workers aborts the request and hides the real cause. Logging the
 * message turns it into a warning in `cf observability tail`.
 *
 * The connection string is never logged: it carries a password, and log lines
 * are the easiest place for a credential to end up.
 */
export function openClient(
  connectionString: string,
  options: { connectionTimeoutMillis?: number } = {},
): Client {
  const client = new Client({ connectionString, ...options });

  client.on("error", (error: Error) => {
    console.error(`[db] connection error: ${redactSecrets(error.message)}`);
  });

  return client;
}

/**
 * The queries one tool call may run: already inside the company's transaction.
 *
 * Tools receive this instead of a client, so there is no path by which a tool
 * could open its own connection or choose its own company. The SQL is written
 * by us; values travel as `$1`, `$2`, … and can never be read as SQL.
 */
export type TenantQuery = <Row extends QueryResultRow = QueryResultRow>(
  sql: string,
  params?: readonly unknown[],
) => Promise<Row[]>;

/**
 * Runs `work` inside one transaction, with the caller's company set for it.
 *
 * This is the helper every data tool uses. It does four things, in this order,
 * because the order is the safety:
 *
 *   0. ask the tenant router which database this company uses (shared
 *      Hyperdrive, or the dedicated enterprise one). The tool never sees the
 *      answer, so a shared and a dedicated company run the same code.
 *   1. `begin` — the setting below lasts only for this transaction.
 *   2. `set_config('app.tenant_id', $1, true)` — the company comes from the
 *      verified token, is passed as a parameter, and dies with the commit. A
 *      pooled connection therefore never carries one request's company into
 *      the next one (book lesson 19.9).
 *   3. run the tool's queries.
 *   4. `commit`, or `rollback` on any error, so a write tool either lands whole
 *      or not at all.
 *
 * Row-level security reads that same setting, so this is also what makes the
 * policies apply. A tool that used `openClient` directly would run with no
 * company set and see nothing: that is the guard failing closed.
 */
export async function forTenant<T>(
  tenant: TenantContext,
  work: (query: TenantQuery) => Promise<T>,
): Promise<T> {
  // One span per transaction: the trace shows the connection, the tenant
  // setting and every query of the call under this name.
  return withSpan(
    "neon.forTenant",
    { "tenant.tier": tenant.tier, "db.binding": tenant.databaseBinding },
    () => runInTenantTransaction(tenant, work),
  );
}

async function runInTenantTransaction<T>(
  tenant: TenantContext,
  work: (query: TenantQuery) => Promise<T>,
): Promise<T> {
  // Imported here rather than at the top of the file: the migration and seed
  // scripts import `openClient` from this module under Node, where
  // `cloudflare:workers` does not exist. A type-only import of the tenant keeps
  // the same promise for that module.
  const { env } = await import("cloudflare:workers");

  const hyperdrive = hyperdriveFor(
    tenant,
    env as unknown as Record<string, unknown>,
  );

  const client = openClient(hyperdrive.connectionString);
  await client.connect();

  try {
    await client.query("begin");

    try {
      await client.query("select set_config('app.tenant_id', $1, true)", [
        tenant.organizationId,
      ]);

      const query: TenantQuery = async (sql, params = []) => {
        const result = await client.query(sql, [...params]);
        return result.rows;
      };

      const result = await work(query);
      await client.query("commit");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        // The connection itself may be gone; the original error is the one
        // worth reporting.
      }
      throw error;
    }
  } finally {
    await client.end();
  }
}

export interface TenantRecord {
  tier: TenantTier;
  databaseBinding: string;
}

/**
 * The two settings a billing webhook may set instead of a company.
 *
 * They are the narrow exception to rule 2: a Stripe webhook has no signed-in
 * user, so it cannot set `app.tenant_id` first. Each value is a Stripe
 * identifier the caller already received (`cs_…`, `sub_…`), and the matching
 * policy in `0015_billing.sql` reveals one row only when it matches.
 */
export type BillingProbeSetting =
  | "app.billing_session_id"
  | "app.billing_subscription_id";

/**
 * Runs one read as a billing probe: no company, one unguessable identifier.
 *
 * This is deliberately not `forTenant`. It sets one of the two probe settings
 * for a single transaction on the shared database, runs the caller's query and
 * rolls back, because a probe never changes anything. Whatever the query
 * returns is only a company id: the caller then sets the tenant with
 * `forTenant` before it reads or writes that company's rows.
 */
export async function forBillingProbe<T>(
  setting: BillingProbeSetting,
  value: string,
  work: (query: TenantQuery) => Promise<T>,
): Promise<T> {
  const { env } = await import("cloudflare:workers");

  const hyperdrive = hyperdriveFor(
    { tier: "shared", databaseBinding: "HYPERDRIVE" },
    env as unknown as Record<string, unknown>,
  );

  const client = openClient(hyperdrive.connectionString);
  await client.connect();

  try {
    await client.query("begin");
    try {
      await client.query("select set_config($1, $2, true)", [setting, value]);

      const query: TenantQuery = async (sql, params = []) => {
        const result = await client.query(sql, [...params]);
        return result.rows;
      };

      const result = await work(query);
      await client.query("rollback");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        // The connection itself may be gone; the original error is the one
        // worth reporting.
      }
      throw error;
    }
  } finally {
    await client.end();
  }
}

/**
 * The registry row for one company, read from the shared database.
 *
 * This is only called when the KV cache has no entry. The read sets the
 * company for its transaction, because the `tenants` table has the same forced
 * row-level security as the business tables; it never opens a connection
 * without a company.
 *
 * Any failure returns null, and the caller treats null as "shared". That is the
 * fail-closed direction: a dedicated company's rows are not in the shared
 * database, so a wrong answer is an empty result, never another company's data.
 */
export async function readTenantRecord(
  organizationId: string,
): Promise<TenantRecord | null> {
  const { env } = await import("cloudflare:workers");

  const hyperdrive = hyperdriveFor(
    { tier: "shared", databaseBinding: "HYPERDRIVE" },
    env as unknown as Record<string, unknown>,
  );

  // The registry probe sits on the request path, so it must not wait as long
  // as a business query would. If the shared database cannot answer in 1.5 s,
  // the request continues on the safe shared tier; a dedicated company then
  // sees an empty result, never another company's data.
  const client = openClient(hyperdrive.connectionString, {
    connectionTimeoutMillis: 1_500,
  });

  try {
    await client.connect();
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [
      organizationId,
    ]);

    const result = await client.query<{ tier: string; database_binding: string }>(
      "select tier, database_binding from public.tenants where org_id = $1 limit 1",
      [organizationId],
    );

    await client.query("commit");

    const row = result.rows[0];

    if (!row) {
      return null;
    }

    if (row.tier !== "dedicated" || !/^HYPERDRIVE(_[A-Z0-9_]+)?$/.test(row.database_binding)) {
      return { tier: "shared", databaseBinding: "HYPERDRIVE" };
    }

    return { tier: "dedicated", databaseBinding: row.database_binding };
  } catch {
    try {
      await client.query("rollback");
    } catch {
      // The connection itself may be gone.
    }
    return null;
  } finally {
    try {
      await client.end();
    } catch {
      // A client that never connected has nothing to close.
    }
  }
}
