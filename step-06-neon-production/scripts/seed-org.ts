/**
 * Copies the demo company's data into a real company, so the account you sign
 * in with sees a year of sales.
 *
 * Usage:
 *   npm run seed -- --org <org id>
 *
 * The org id is the company id in the auth database (D1). The demo data is
 * loaded by the migrations under the fixed company `demo-stockroom`, which is
 * not a real company, so nothing is visible to anyone until this copies it.
 *
 * The copy is idempotent: running it twice changes nothing, and it can safely
 * follow a partial run. Nothing is created in D1 — the company must already
 * exist, because D1 owns companies and Neon only ever stores their id.
 *
 * The connection string is never printed.
 */
import { openClient } from "../src/db.ts";
import { prepareNodeConnections, readDatabaseUrl } from "./env.ts";

const DEMO_ORG = "demo-stockroom";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const target = argument("org")?.trim();
const source = (argument("from") ?? DEMO_ORG).trim();

if (!target) {
  console.error("usage: npm run seed -- --org <org id> [--from demo-stockroom]");
  process.exitCode = 2;
} else if (target === source) {
  console.error("refusing to copy a company onto itself");
  process.exitCode = 2;
} else if (target.length > 100) {
  console.error("that does not look like an organization id (too long)");
  process.exitCode = 2;
} else {
  await run(target, source);
}

async function run(orgId: string, fromOrgId: string): Promise<void> {
  prepareNodeConnections();

  const { url, source: where } = await readDatabaseUrl();
  console.log(`DATABASE_URL read from ${where}`);

  const client = openClient(url);
  await client.connect();

  try {
    const demo = await client.query(
      "select count(*)::int as n from public.customers where org_id = $1",
      [fromOrgId],
    );

    if (demo.rows[0].n === 0) {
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

    // One transaction: the target company either gets all five tables or none
    // of them, never orders without their lines.
    await client.query("begin");

    try {
      // Order matters: each table's rows point at the ones inserted before it.
      const customers = await copy(client, `
        insert into public.customers (org_id, customer_id, name, email, city, phone)
        select $1, customer_id, name, email, city, phone
          from public.customers
         where org_id = $2
        on conflict do nothing
      `, orgId, fromOrgId);

      const categories = await copy(client, `
        insert into public.categories (org_id, category_id, name)
        select $1, category_id, name
          from public.categories
         where org_id = $2
        on conflict do nothing
      `, orgId, fromOrgId);

      const products = await copy(client, `
        insert into public.products (org_id, product_id, category_id, name, unit_price)
        select $1, product_id, category_id, name, unit_price
          from public.products
         where org_id = $2
        on conflict do nothing
      `, orgId, fromOrgId);

      const orders = await copy(client, `
        insert into public.orders (org_id, order_id, customer_id, order_date, status)
        select $1, order_id, customer_id, order_date, status
          from public.orders
         where org_id = $2
        on conflict do nothing
      `, orgId, fromOrgId);

      const items = await copy(client, `
        insert into public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
        select $1, order_id, line_no, product_id, quantity, unit_price
          from public.order_items
         where org_id = $2
        on conflict do nothing
      `, orgId, fromOrgId);

      // The copy is a copy only if the money matches. A row silently skipped
      // (because of a unique constraint) would show up here.
      const money = await client.query(
        `select
           (select coalesce(sum(quantity * unit_price), 0) from public.order_items where org_id = $1)::text as source_money,
           (select coalesce(sum(quantity * unit_price), 0) from public.order_items where org_id = $2)::text as target_money`,
        [fromOrgId, orgId],
      );

      if (money.rows[0].source_money !== money.rows[0].target_money) {
        throw new Error(
          `the copy does not match: ${money.rows[0].source_money} in ${fromOrgId}, ${money.rows[0].target_money} in ${orgId}`,
        );
      }

      await client.query("commit");

      console.log(`copied into ${orgId}:`);
      console.log(`  customers   ${customers}`);
      console.log(`  categories  ${categories}`);
      console.log(`  products    ${products}`);
      console.log(`  orders      ${orders}`);
      console.log(`  order items ${items}`);
      console.log(`  total       ${money.rows[0].target_money} PKR`);
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  } finally {
    await client.end();
  }
}

/** Runs one copy and returns how many rows it added. */
async function copy(
  client: { query: (sql: string, values: unknown[]) => Promise<{ rowCount: number | null }> },
  sql: string,
  orgId: string,
  fromOrgId: string,
): Promise<number> {
  const result = await client.query(sql, [orgId, fromOrgId]);
  return result.rowCount ?? 0;
}
