import { Client, type QueryResultRow } from "pg";
import type { TenantContext } from "./tenant";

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
export function openClient(connectionString: string): Client {
  const client = new Client({ connectionString });

  client.on("error", (error: Error) => {
    console.error(`[db] connection error: ${error.message}`);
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
  // Imported here rather than at the top of the file: the migration and seed
  // scripts import `openClient` from this module under Node, where
  // `cloudflare:workers` does not exist. A type-only import of the tenant keeps
  // the same promise for that module.
  const { env } = await import("cloudflare:workers");

  const client = openClient(env.HYPERDRIVE.connectionString);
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
