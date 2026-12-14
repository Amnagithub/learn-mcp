/**
 * The data matrix: proof that one company cannot reach another company's rows,
 * through every table and every route the server has (book lesson 19.12).
 *
 *   npm run matrix
 *   npm run matrix -- --database enterprise
 *   npm run matrix -- --plant with-check
 *   npm run matrix -- --plant outside-tenant
 *   npm run matrix -- --plant no-org-filter
 *
 * How it works. It connects as the owner to reach the database at all, then
 * drops to `app_connector` — the role the Worker uses — and acts as a probe
 * company that has a row in every table. Everything happens inside one
 * transaction that is rolled back, so the branch is unchanged when it finishes.
 *
 * The `--plant` modes deliberately break one guard, to show which check catches
 * which bug:
 *
 *   with-check        An order policy with `WITH CHECK (true)`. The matrix
 *                     catches it: the probe can insert an order for another
 *                     company.
 *   outside-tenant    A query that escaped `forTenant`. On Neon the owner
 *                     connection bypasses row-level security, so the matrix
 *                     catches the other company's rows.
 *   no-org-filter     A tool query with no `org_id` in its `where`. The matrix
 *                     cannot catch this one: row-level security still hides the
 *                     other company's rows, so the answer simply looks empty.
 *                     `npm test` catches it by reading the SQL itself.
 */
import { openClient } from "../src/db.ts";
import {
  prepareNodeConnections,
  readDatabaseUrl,
  readOptionalDatabaseUrl,
} from "./env.ts";
import {
  BUSINESS_QUESTION_IDS,
  COMPARISON_FACTS_SQL,
  QUESTION_SPECS,
  SCHEMA_COUNTS_SQL,
  questionParams,
} from "../src/sales.ts";
import {
  CUSTOMER_LOOKUP_SQL,
  LIST_ORDERS_SQL,
  PRODUCT_LOOKUP_SQL,
  listOrdersParams,
} from "../src/orders.ts";
import { GET_SETTINGS_SQL } from "../src/company-settings.ts";

/** A company the migrations populated, so a leak would have rows to show. */
const OTHER = "demo-stockroom";
/** The company this run acts as. It exists only inside the transaction. */
const PROBE = "matrix-probe";
/**
 * A company that does not exist, used for the write attempts.
 *
 * If these inserts used `OTHER`, the `tenants` attempt would hit its existing
 * primary key first and fail with a unique violation instead of the row-level
 * security refusal the matrix is looking for. A nonexistent company id reaches
 * the policy, which is the guard under test.
 */
const LEAK = "matrix-leak";
/** The business tables. Literals in this file, never a value from outside. */
const TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "tenants",
  "company_settings",
  "policy_documents",
  "policy_passages",
] as const;

/**
 * One insert per business table, in foreign-key order.
 *
 * The same rows are written twice: once for the probe's own company, which
 * must succeed, and once for another company, which must be refused. Keeping
 * them together means a table cannot be checked for reads and then forgotten
 * for writes, which is exactly how a broken `WITH CHECK` used to slip past.
 */
const WRITES: Array<{
  table: (typeof TABLES)[number];
  sql: string;
  params: (org: string, name: string) => unknown[];
}> = [
  {
    table: "customers",
    sql: `insert into public.customers (org_id, customer_id, name, email, city, phone)
          values ($1, $2, 'Probe Customer', 'probe@example.com', 'Lahore', '0300')`,
    params: (org, name) => [org, `c-${name}`],
  },
  {
    table: "categories",
    sql: `insert into public.categories (org_id, category_id, name)
          values ($1, $2, 'Probe Category')`,
    params: (org, name) => [org, `cat-${name}`],
  },
  {
    table: "products",
    sql: `insert into public.products (org_id, product_id, category_id, name, unit_price)
          values ($1, $2, $3, 'Probe Product', 100.00)`,
    params: (org, name) => [org, `p-${name}`, `cat-${name}`],
  },
  {
    table: "orders",
    sql: `insert into public.orders (org_id, order_id, customer_id, order_date, status)
          values ($1, $2, $3, current_date, 'placed')`,
    params: (org, name) => [org, `SO-${name}`, `c-${name}`],
  },
  {
    table: "order_items",
    sql: `insert into public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
          values ($1, $2, 1, $3, 2, 100.00)`,
    params: (org, name) => [org, `SO-${name}`, `p-${name}`],
  },
  {
    table: "tenants",
    sql: `insert into public.tenants (org_id, tier, database_binding)
          values ($1, 'shared', 'HYPERDRIVE')`,
    params: (org) => [org],
  },
  {
    table: "company_settings",
    sql: `insert into public.company_settings
            (org_id, currency, fiscal_year_start_month, sales_threshold)
          values ($1, 'PKR', 7, 0)`,
    params: (org) => [org],
  },
  {
    table: "policy_documents",
    sql: `insert into public.policy_documents (org_id, title)
          values ($1, $2)`,
    params: (org, name) => [org, `doc-${name}`],
  },
  {
    table: "policy_passages",
    sql: `insert into public.policy_passages (org_id, document_id, line_start, line_end, content, embedding)
          values (
            $1,
            (select id from public.policy_documents where org_id = $1 and title = $2 limit 1),
            1, 1, 'Probe rule',
            ('[' || array_to_string(array_fill(0::real, ARRAY[1024]), ',') || ']')::vector
          )`,
    params: (org, name) => [org, `doc-${name}`],
  },
];

const plant = argument("plant");
const database = (argument("database") ?? "shared").trim();
const results: Array<{ name: string; ok: boolean; detail: string }> = [];
const notes: string[] = [];

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function check(name: string, ok: boolean, detail: string): void {
  results.push({ name, ok, detail });
}

function note(text: string): void {
  notes.push(text);
}

await main();

async function main(): Promise<void> {
  prepareNodeConnections();

  // The same proof runs against the shared database and against a dedicated
  // company's database: every tenant database carries the same migrations, so
  // the guard must hold in both.
  if (database !== "shared" && database !== "enterprise") {
    console.error("--database must be shared or enterprise");
    process.exitCode = 2;
    return;
  }

  const found =
    database === "enterprise"
      ? await readOptionalDatabaseUrl("DATABASE_URL_ENTERPRISE")
      : await readDatabaseUrl();

  if (!found) {
    console.error(
      "DATABASE_URL_ENTERPRISE is not set. Add it to .dev.vars or export it.",
    );
    process.exitCode = 2;
    return;
  }

  const url = found.url;
  console.log(
    `${database === "enterprise" ? "DATABASE_URL_ENTERPRISE" : "DATABASE_URL"} read from ${found.source}`,
  );
  console.log(`acting as ${PROBE}; the other company is ${OTHER}\n`);

  const client = openClient(url);
  await client.connect();

  try {
    await client.query("begin");

    // Planting a policy needs the owner, so it happens before the role change.
    if (plant === "with-check") {
      for (const table of TABLES) {
        await client.query(
          `alter policy tenant_isolation on public.${table} with check (true)`,
        );
      }
      console.log("planted: every policy now has WITH CHECK (true)\n");
    }

    // A query that escaped `forTenant` still runs as the owner on this
    // connection, and Neon's owner bypasses row-level security.
    if (plant === "outside-tenant") {
      const leaked = await client.query(
        "select count(*)::int as n from public.orders where org_id = $1",
        [OTHER],
      );
      check(
        "a query outside forTenant sees the other company",
        leaked.rows[0].n === 0,
        `${leaked.rows[0].n} row(s) visible`,
      );
    }

    // Drop to the role the Worker really uses.
    const me = (
      await client.query<{ u: string }>("select current_user as u")
    ).rows[0]?.u;

    if (!me) {
      throw new Error("could not read the current role");
    }

    await client.query(`grant app_connector to "${me.replace(/"/g, '""')}"`);
    await client.query("set local role app_connector");

    // 1. With no company set, every table is empty. Forced row-level security
    //    plus a null setting is what makes the guard fail closed.
    for (const table of TABLES) {
      const row = await client.query(
        `select count(*)::int as n from public.${table}`,
      );
      check(
        `no company set: ${table} is empty`,
        row.rows[0].n === 0,
        `${row.rows[0].n} row(s)`,
      );
    }

    // 2. The probe writes one row of its own to every table. WITH CHECK is
    //    what allows this, and it proves the write half is not simply broken.
    await client.query("select set_config('app.tenant_id', $1, true)", [PROBE]);

    for (const write of WRITES) {
      await client.query(write.sql, write.params(PROBE, "probe"));
    }

    for (const table of TABLES) {
      const row = await client.query(
        `select count(*)::int as n from public.${table}`,
      );
      check(
        `own rows visible: ${table}`,
        row.rows[0].n === 1,
        `${row.rows[0].n} row(s)`,
      );
    }

    // 3. The other company's rows are invisible, table by table.
    for (const table of TABLES) {
      const row = await client.query(
        `select count(*)::int as n from public.${table} where org_id = $1`,
        [OTHER],
      );
      check(
        `other company hidden: ${table}`,
        row.rows[0].n === 0,
        `${row.rows[0].n} row(s) visible`,
      );
    }

    // 4. Every tool route, run with the other company's id on purpose. A tool
    //    that passed the wrong company would still return nothing.
    for (const id of BUSINESS_QUESTION_IDS) {
      const rows = await client.query(
        QUESTION_SPECS[id].sql,
        questionParams(id, OTHER, { customer: "Sunrise Stationers", limit: 5 }),
      );
      check(
        `route ${id} with another company's id`,
        rows.rows.length === 0,
        `${rows.rows.length} row(s)`,
      );
    }

    const listed = await client.query(
      LIST_ORDERS_SQL,
      listOrdersParams(OTHER, {}, null, 20),
    );
    check(
      "route list_orders with another company's id",
      listed.rows.length === 0,
      `${listed.rows.length} row(s)`,
    );

    const customers = await client.query(CUSTOMER_LOOKUP_SQL, [
      OTHER,
      "Sunrise Stationers",
    ]);
    check(
      "route create_order customer lookup with another company's id",
      customers.rows.length === 0,
      `${customers.rows.length} row(s)`,
    );

    const products = await client.query(PRODUCT_LOOKUP_SQL, [
      OTHER,
      ["A5 Notebook (5-pack)"],
    ]);
    check(
      "route create_order product lookup with another company's id",
      products.rows.length === 0,
      `${products.rows.length} row(s)`,
    );

    const settings = await client.query(GET_SETTINGS_SQL, [OTHER]);
    check(
      "route get_company_settings with another company's id",
      settings.rows.length === 0,
      `${settings.rows.length} row(s)`,
    );

    // 5. The summary tools' totals for the other company are zero.
    const facts = await client.query(COMPARISON_FACTS_SQL, [OTHER]);
    const fact = facts.rows[0];
    check(
      "comparison totals for another company are zero",
      Number(fact?.normalized_money ?? -1) === 0 &&
        Number(fact?.normalized_orders ?? -1) === 0,
      `${fact?.normalized_money} PKR, ${fact?.normalized_orders} order(s)`,
    );

    const counts = await client.query(SCHEMA_COUNTS_SQL, [OTHER]);
    check(
      "describe_schema counts for another company are zero",
      Object.values(counts.rows[0] ?? {}).every((value) => value === 0),
      JSON.stringify(counts.rows[0]),
    );

    // 6. Writes for another company are refused, table by table. Each attempt
    //    gets a savepoint, because a refused statement aborts the transaction
    //    it runs in.
    for (const write of WRITES) {
      await client.query("savepoint refused");

      try {
        await client.query(write.sql, write.params(LEAK, "leak"));
        check(
          `insert for another company is refused: ${write.table}`,
          false,
          "the insert succeeded",
        );
      } catch (error) {
        check(
          `insert for another company is refused: ${write.table}`,
          errorCode(error) === "42501",
          `refused (${errorCode(error)})`,
        );
      } finally {
        await client.query("rollback to savepoint refused");
      }
    }

    const updated = await client.query(
      "update public.orders set status = 'cancelled' where org_id = $1 returning order_id",
      [OTHER],
    );
    check(
      "update of another company's rows changes nothing",
      (updated.rowCount ?? 0) === 0,
      `${updated.rowCount ?? 0} row(s)`,
    );

    const deleted = await client.query(
      "delete from public.order_items where org_id = $1 returning line_no",
      [OTHER],
    );
    check(
      "delete of another company's rows removes nothing",
      (deleted.rowCount ?? 0) === 0,
      `${deleted.rowCount ?? 0} row(s)`,
    );

    const settingsUpdated = await client.query(
      "update public.company_settings set currency = 'USD' where org_id = $1 returning org_id",
      [OTHER],
    );
    check(
      "update of another company's settings changes nothing",
      (settingsUpdated.rowCount ?? 0) === 0,
      `${settingsUpdated.rowCount ?? 0} row(s)`,
    );

    const settingsDeleted = await client.query(
      "delete from public.company_settings where org_id = $1 returning org_id",
      [OTHER],
    );
    check(
      "delete of another company's settings removes nothing",
      (settingsDeleted.rowCount ?? 0) === 0,
      `${settingsDeleted.rowCount ?? 0} row(s)`,
    );

    const tenantsUpdated = await client.query(
      "update public.tenants set tier = 'dedicated' where org_id = $1 returning org_id",
      [OTHER],
    );
    check(
      "update of another company's registry row changes nothing",
      (tenantsUpdated.rowCount ?? 0) === 0,
      `${tenantsUpdated.rowCount ?? 0} row(s)`,
    );

    // 7. The third planted bug, shown rather than simulated: a query with no
    //    company filter at all still looks empty under row-level security.
    if (plant === "no-org-filter") {
      const unscoped = await client.query(
        "select count(*)::int as n from public.orders",
      );
      note(
        `an unscoped query still sees only ${unscoped.rows[0].n} order(s) (the probe's own), so this matrix cannot see the missing filter; npm test catches it`,
      );
    }
  } finally {
    // Nothing here is meant to persist: the probe company exists only inside
    // this transaction, and a rollback leaves the branch exactly as it was.
    try {
      await client.query("rollback");
    } catch {
      // The connection may already be gone; the results below still print.
    }
    await client.end();
  }

  report();
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : "unknown";
}

function report(): void {
  const failures = results.filter((result) => !result.ok);

  for (const result of results) {
    const mark = result.ok ? "PASS" : "FAIL";
    console.log(`${mark}  ${result.name}${result.detail ? ` — ${result.detail}` : ""}`);
  }

  for (const text of notes) {
    console.log(`NOTE  ${text}`);
  }

  console.log("");

  if (plant) {
    // A plant is a success when the matrix fails, and the other way round for
    // the bug the matrix is known not to catch.
    const caught = failures.length > 0;

    if (plant === "no-org-filter") {
      console.log(
        caught
          ? "UNEXPECTED: the matrix failed, which this bug should not cause."
          : "The matrix passed, as expected: only the query check (npm test) can catch a missing org_id filter.",
      );
      process.exitCode = caught ? 1 : 0;
    } else {
      console.log(
        caught
          ? `CAUGHT: the matrix failed ${failures.length} of ${results.length} check(s), as it should.`
          : "NOT CAUGHT: the matrix passed with the bug in place. The matrix is too weak.",
      );
      process.exitCode = caught ? 0 : 1;
    }

    return;
  }

  console.log(
    `${results.length} check(s), ${failures.length} failure(s).`,
  );
  console.log(
    failures.length === 0
      ? "The probe company could not reach another company's data by any table or route."
      : "A check failed. Do not deploy this branch.",
  );

  process.exitCode = failures.length === 0 ? 0 : 1;
}
