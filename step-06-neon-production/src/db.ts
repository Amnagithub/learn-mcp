import { Client, type QueryResultRow } from "pg";

/**
 * The Worker's one way to reach Neon.
 *
 * Every connection in this step goes through `openClient`, so two things can
 * never be forgotten in one place and remembered in another: the `error`
 * listener below, and closing the client.
 */

/** The bindings a query needs. `DATABASE_URL` is a Wrangler secret. */
export interface DatabaseEnv {
  DATABASE_URL: string;
}

/**
 * Opens a client and attaches the listener that keeps a dead connection from
 * taking the request with it.
 *
 * A connection that is idle can be closed by Neon's pooler, by a network blip,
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
 * Runs `work` with a connected client, then closes it.
 *
 * The close is in `finally` because a thrown error is exactly when a leaked
 * connection is easiest to miss: the pooler keeps it open until it times out,
 * and enough of those exhaust the branch's connection limit.
 */
export async function withDatabase<T>(
  env: DatabaseEnv,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = openClient(env.DATABASE_URL);
  await client.connect();

  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/**
 * One statement, its parameters passed separately.
 *
 * The SQL is written by us and never by the model, which is the rule this step
 * ends on. Values travel as `$1`, `$2`, … so a value can never be read as SQL.
 */
export async function query<Row extends QueryResultRow = QueryResultRow>(
  env: DatabaseEnv,
  sql: string,
  params: readonly unknown[] = [],
): Promise<Row[]> {
  return withDatabase(env, async (client) => {
    const result = await client.query<Row>(sql, [...params]);
    return result.rows;
  });
}
