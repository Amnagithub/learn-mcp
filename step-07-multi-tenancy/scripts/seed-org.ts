/**
 * Copies the demo company's data into a real company, so the account you sign
 * in with sees a year of sales.
 *
 * Usage:
 *   npm run seed -- --org <org id>
 *   npm run seed -- --org <org id> --database enterprise
 *
 * The org id is the company id in the auth database (D1). The demo data is
 * loaded by the migrations under the fixed company `demo-stockroom`, which is
 * not a real company, so nothing is visible to anyone until this copies it.
 *
 * `--database enterprise` reads `DATABASE_URL_ENTERPRISE` (.dev.vars or the
 * environment) instead of `DATABASE_URL`, so a dedicated company's data is
 * copied into its own database without pasting a connection string on the
 * command line.
 *
 * The copy runs in two transactions, and the order is the point: row-level
 * security compares every row with `app.tenant_id`, and one transaction can
 * hold only one company. So the script first reads the demo rows with the demo
 * company set, then writes them with the target company set. A single
 * transaction could not see both at once without the owner bypassing the
 * policies, which is exactly the habit this step removes.
 *
 * The copy is idempotent: running it twice changes nothing, and it can safely
 * follow a partial run. Nothing is created in D1 — the company must already
 * exist, because D1 owns companies and Neon only ever stores their id.
 *
 * The connection string is never printed.
 */
import { openClient } from "../src/db.ts";
import {
  prepareNodeConnections,
  readDatabaseUrl,
  readOptionalDatabaseUrl,
} from "./env.ts";

const DEMO_ORG = "demo-stockroom";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const target = argument("org")?.trim();
const source = (argument("from") ?? DEMO_ORG).trim();
const database = (argument("database") ?? "shared").trim();

if (!target) {
  console.error(
    "usage: npm run seed -- --org <org id> [--from demo-stockroom] [--database shared|enterprise]",
  );
  process.exitCode = 2;
} else if (database !== "shared" && database !== "enterprise") {
  console.error("--database must be shared or enterprise");
  process.exitCode = 2;
} else if (target === source) {
  console.error("refusing to copy a company onto itself");
  process.exitCode = 2;
} else if (target.length > 100) {
  console.error("that does not look like an organization id (too long)");
  process.exitCode = 2;
} else {
  await run(target, source, database === "enterprise" ? "enterprise" : "shared");
}

interface CustomerRow {
  customer_id: string;
  name: string;
  email: string;
  city: string;
  phone: string;
}

interface CategoryRow {
  category_id: string;
  name: string;
}

interface ProductRow {
  product_id: string;
  category_id: string;
  name: string;
  unit_price: string;
}

interface OrderRow {
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
}

interface ItemRow {
  order_id: string;
  line_no: number;
  product_id: string;
  quantity: number;
  unit_price: string;
}

interface Snapshot {
  customers: CustomerRow[];
  categories: CategoryRow[];
  products: ProductRow[];
  orders: OrderRow[];
  items: ItemRow[];
}

async function run(
  orgId: string,
  fromOrgId: string,
  database: "shared" | "enterprise",
): Promise<void> {
  prepareNodeConnections();

  const target =
    database === "enterprise"
      ? await readOptionalDatabaseUrl("DATABASE_URL_ENTERPRISE")
      : await readDatabaseUrl();

  if (!target) {
    throw new Error(
      "DATABASE_URL_ENTERPRISE is not set. Add it to .dev.vars or export it before seeding a dedicated company.",
    );
  }

  console.log(
    `${database === "enterprise" ? "DATABASE_URL_ENTERPRISE" : "DATABASE_URL"} read from ${target.source}`,
  );

  const client = openClient(target.url);
  await client.connect();

  try {
    const snapshot = await readDemo(client, fromOrgId);

    if (snapshot.customers.length === 0) {
      throw new Error(
        `no demo data under "${fromOrgId}". Run the migrations first: npm run migrate`,
      );
    }

    const existing = await client.query(
      "select count(*)::int as n from public.customers where org_id = $1",
      [orgId],
    );

    if (existing.rows[0].n > 0) {
      console.log(`company ${orgId} already has data; copying only what is missing`);
    }

    // Phase 2: one transaction, the target company set for all of it.
    await client.query("begin");

    try {
      await setTenant(client, orgId);

      const counts = await writeCopy(client, snapshot, orgId);

      // The copy is a copy only if the money matches. A row silently skipped
      // (because of a unique constraint) would show up here.
      const money = await client.query(
        `select coalesce(sum(quantity * unit_price), 0)::text as total
           from public.order_items where org_id = $1`,
        [orgId],
      );

      const sourceMoney = snapshot.items
        .reduce((sum, item) => sum + Number(item.unit_price) * item.quantity, 0)
        .toFixed(2);

      if (money.rows[0].total !== sourceMoney) {
        throw new Error(
          `the copy does not match: ${sourceMoney} in ${fromOrgId}, ${money.rows[0].total} in ${orgId}`,
        );
      }

      await client.query("commit");

      console.log(`copied into ${orgId}:`);
      console.log(`  customers   ${counts.customers}`);
      console.log(`  categories  ${counts.categories}`);
      console.log(`  products    ${counts.products}`);
      console.log(`  orders      ${counts.orders}`);
      console.log(`  order items ${counts.items}`);
      console.log(`  total       ${money.rows[0].total} PKR`);
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  } finally {
    await client.end();
  }
}

/** Phase 1: read the demo rows with the demo company set. */
async function readDemo(
  client: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> },
  fromOrgId: string,
): Promise<Snapshot> {
  await client.query("begin");

  try {
    await setTenant(client, fromOrgId);

    const customers = await client.query(
      "select customer_id, name, email, city, phone from public.customers where org_id = $1",
      [fromOrgId],
    );
    const categories = await client.query(
      "select category_id, name from public.categories where org_id = $1",
      [fromOrgId],
    );
    const products = await client.query(
      "select product_id, category_id, name, unit_price::text from public.products where org_id = $1",
      [fromOrgId],
    );
    const orders = await client.query(
      "select order_id, customer_id, order_date::text, status from public.orders where org_id = $1",
      [fromOrgId],
    );
    const items = await client.query(
      "select order_id, line_no, product_id, quantity, unit_price::text from public.order_items where org_id = $1",
      [fromOrgId],
    );

    await client.query("commit");

    return {
      customers: customers.rows as CustomerRow[],
      categories: categories.rows as CategoryRow[],
      products: products.rows as ProductRow[],
      orders: orders.rows as OrderRow[],
      items: items.rows as ItemRow[],
    };
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}

/** Phase 2: write every row with the target company set. */
async function writeCopy(
  client: { query: (sql: string, values?: unknown[]) => Promise<{ rowCount: number | null }> },
  snapshot: Snapshot,
  orgId: string,
): Promise<Record<keyof Snapshot, number>> {
  let customers = 0;
  let categories = 0;
  let products = 0;
  let orders = 0;
  let items = 0;

  // Order matters: each table's rows point at the ones inserted before it.
  // `on conflict do nothing` is what makes a second run a no-op.
  for (const row of snapshot.customers) {
    const result = await client.query(
      `insert into public.customers (org_id, customer_id, name, email, city, phone)
       values ($1, $2, $3, $4, $5, $6)
       on conflict do nothing`,
      [orgId, row.customer_id, row.name, row.email, row.city, row.phone],
    );
    customers += result.rowCount ?? 0;
  }

  for (const row of snapshot.categories) {
    const result = await client.query(
      `insert into public.categories (org_id, category_id, name)
       values ($1, $2, $3)
       on conflict do nothing`,
      [orgId, row.category_id, row.name],
    );
    categories += result.rowCount ?? 0;
  }

  for (const row of snapshot.products) {
    const result = await client.query(
      `insert into public.products (org_id, product_id, category_id, name, unit_price)
       values ($1, $2, $3, $4, $5)
       on conflict do nothing`,
      [orgId, row.product_id, row.category_id, row.name, row.unit_price],
    );
    products += result.rowCount ?? 0;
  }

  for (const row of snapshot.orders) {
    const result = await client.query(
      `insert into public.orders (org_id, order_id, customer_id, order_date, status)
       values ($1, $2, $3, $4, $5)
       on conflict do nothing`,
      [orgId, row.order_id, row.customer_id, row.order_date, row.status],
    );
    orders += result.rowCount ?? 0;
  }

  for (const row of snapshot.items) {
    const result = await client.query(
      `insert into public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       values ($1, $2, $3, $4, $5, $6)
       on conflict do nothing`,
      [orgId, row.order_id, row.line_no, row.product_id, row.quantity, row.unit_price],
    );
    items += result.rowCount ?? 0;
  }

  return { customers, categories, products, orders, items };
}

/**
 * Sets the company for the current transaction only.
 *
 * The connection runs as the owner, which on Neon can bypass row-level
 * security. Setting the company anyway keeps this script correct on a branch
 * or a role where it cannot.
 */
async function setTenant(
  client: { query: (sql: string, values?: unknown[]) => Promise<unknown> },
  orgId: string,
): Promise<void> {
  await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
}
