/**
 * Seeds a real company with demo inventory, so the account you sign in with
 * has something to ask about.
 *
 * Usage:
 *   npm run seed -- --org <org id>
 *
 * The org id is the company id in the auth database (D1). Nothing is created
 * there: the company must already exist, because D1 owns companies and Neon
 * only stores their id.
 *
 * The seed is idempotent: suppliers are matched by name and products by SKU,
 * so running it twice changes nothing and a partial run can be repeated.
 * The connection string is never printed.
 */
import { openClient } from "../src/db.ts";
import { prepareNodeConnections, readDatabaseUrl } from "./env.ts";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const target = argument("org")?.trim();

const SUPPLIERS = [
  { name: "Karachi Wholesale Co", email: "orders@karachiwholesale.example", leadDays: 5, terms: "Net 30" },
  { name: "Lahore Paper House", email: "sales@lahorepaper.example", leadDays: 7, terms: "Net 15" },
  { name: "Faisalabad Mills", email: "dispatch@fsdmills.example", leadDays: 10, terms: "Prepaid" },
];

// SKU, name, category, unit, cost, sale price, stock, reorder point, reorder qty,
// supplier. The low ones are deliberate: they make "what is low?" a real answer.
const PRODUCTS = [
  { sku: "STA-001", name: "Stapler", category: "Stationery", unit: "piece", cost: 450, price: 700, stock: 4, reorderAt: 10, reorderQty: 24, supplier: "Karachi Wholesale Co" },
  { sku: "STA-002", name: "Staples box (1000)", category: "Stationery", unit: "box", cost: 120, price: 200, stock: 30, reorderAt: 15, reorderQty: 50, supplier: "Karachi Wholesale Co" },
  { sku: "PAP-A4", name: "A4 paper ream", category: "Paper", unit: "ream", cost: 950, price: 1_250, stock: 12, reorderAt: 20, reorderQty: 100, supplier: "Lahore Paper House" },
  { sku: "PAP-A3", name: "A3 paper ream", category: "Paper", unit: "ream", cost: 1_400, price: 1_800, stock: 18, reorderAt: 10, reorderQty: 40, supplier: "Lahore Paper House" },
  { sku: "INK-BLK", name: "Printer ink, black", category: "Printing", unit: "cartridge", cost: 2_200, price: 2_900, stock: 3, reorderAt: 6, reorderQty: 12, supplier: "Faisalabad Mills" },
  { sku: "INK-CYN", name: "Printer ink, cyan", category: "Printing", unit: "cartridge", cost: 2_300, price: 3_000, stock: 8, reorderAt: 6, reorderQty: 12, supplier: "Faisalabad Mills" },
  { sku: "FLD-MAN", name: "Box file, large", category: "Filing", unit: "piece", cost: 350, price: 550, stock: 40, reorderAt: 20, reorderQty: 60, supplier: "Karachi Wholesale Co" },
  { sku: "BOX-CTG", name: "Carton box, medium", category: "Packing", unit: "piece", cost: 90, price: 150, stock: 150, reorderAt: 50, reorderQty: 200, supplier: "Lahore Paper House" },
  { sku: "TAP-CLR", name: "Clear tape", category: "Packing", unit: "roll", cost: 60, price: 110, stock: 9, reorderAt: 30, reorderQty: 100, supplier: "Lahore Paper House" },
  { sku: "PEN-BLU", name: "Ball pen, blue", category: "Stationery", unit: "piece", cost: 25, price: 50, stock: 300, reorderAt: 100, reorderQty: 500, supplier: "Karachi Wholesale Co" },
  { sku: "CLP-MET", name: "Metal clip (50)", category: "Stationery", unit: "pack", cost: 40, price: 80, stock: 60, reorderAt: 25, reorderQty: 100, supplier: "Karachi Wholesale Co" },
  { sku: "ENV-A5", name: "Envelope, A5", category: "Paper", unit: "pack", cost: 180, price: 300, stock: 25, reorderAt: 15, reorderQty: 50, supplier: "Lahore Paper House" },
];

async function run(orgId: string): Promise<void> {
  prepareNodeConnections();

  const database = await readDatabaseUrl();
  console.log(`DATABASE_URL read from ${database.source}`);

  const client = openClient(database.url);
  await client.connect();

  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);

    const supplierIds = new Map<string, string>();

    for (const supplier of SUPPLIERS) {
      const inserted = await client.query<{ supplier_id: string }>(
        `insert into public.suppliers (org_id, name, email, lead_days, terms)
         values ($1, $2, $3, $4, $5)
         on conflict (org_id, name) do nothing
         returning supplier_id::text as supplier_id`,
        [orgId, supplier.name, supplier.email, supplier.leadDays, supplier.terms],
      );

      const found = inserted.rows[0]
        ? inserted.rows[0]
        : (
            await client.query<{ supplier_id: string }>(
              "select supplier_id::text as supplier_id from public.suppliers where org_id = $1 and name = $2",
              [orgId, supplier.name],
            )
          ).rows[0];

      if (found) supplierIds.set(supplier.name, found.supplier_id);
    }

    let products = 0;

    for (const product of PRODUCTS) {
      const result = await client.query(
        `insert into public.inventory_products
           (org_id, sku, name, category, unit, unit_cost, sale_price, stock_qty,
            reorder_point, reorder_qty, supplier_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (org_id, sku) do nothing`,
        [
          orgId,
          product.sku,
          product.name,
          product.category,
          product.unit,
          product.cost,
          product.price,
          product.stock,
          product.reorderAt,
          product.reorderQty,
          supplierIds.get(product.supplier) ?? null,
        ],
      );
      products += result.rowCount ?? 0;
    }

    await client.query("commit");

    console.log(`seeded ${orgId}:`);
    console.log(`  suppliers ${SUPPLIERS.length}`);
    console.log(`  products  ${products} new (${PRODUCTS.length} in the seed)`);
    console.log(`  low stock ${PRODUCTS.filter((p) => p.stock <= p.reorderAt).length} by design`);
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    await client.end();
  }
}

// Run last: the seed data above must be initialized before `run` reads it.
if (!target) {
  console.error("usage: npm run seed -- --org <org id>");
  process.exitCode = 2;
} else if (target.length > 100) {
  console.error("that does not look like an organization id (too long)");
  process.exitCode = 2;
} else {
  await run(target);
}
