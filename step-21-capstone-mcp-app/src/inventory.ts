import { forTenant, type TenantQuery } from "./db";
import { writeOutbox } from "./event-store";
import { stockLowEvent } from "./events";
import type { TenantContext } from "./tenant";

/**
 * The SQL behind Stockroom Inventory: products and stock, suppliers, purchase
 * orders and the numbers on the dashboard.
 *
 * Every function takes the tenant and passes its company as `$1`. Row-level
 * security is the second guard; the first is writing the filter. A product that
 * belongs to another company is not "forbidden" here - it is simply not found,
 * which is the same answer as a typo and leaks nothing.
 *
 * A stock level changes only inside a transaction that locks the product row,
 * writes the movement and updates the level together. Two clerks scanning the
 * same item therefore apply in order, and the level can never drift from the
 * movements that explain it.
 */

export interface ProductRow {
  product_id: string;
  sku: string;
  name: string;
  category: string | null;
  unit: string;
  unit_cost: string;
  sale_price: string;
  stock_qty: number;
  reorder_point: number;
  reorder_qty: number;
  supplier_name: string | null;
  low: boolean;
}

export interface SupplierRow {
  supplier_id: string;
  name: string;
  email: string | null;
  phone: string | null;
  lead_days: number;
  terms: string;
}

export interface PurchaseOrderRow {
  po_id: string;
  supplier_name: string;
  status: string;
  total: string;
  requested_by: string;
  approved_by: string | null;
  note: string | null;
  created_at: string;
  delivered_at: string | null;
  lines: number;
}

export interface PurchaseOrderLine {
  line_no: number;
  sku: string;
  name: string;
  quantity: number;
  unit_cost: string;
  line_total: string;
}

export interface PurchaseOrderDetail extends PurchaseOrderRow {
  supplier_email: string | null;
  items: PurchaseOrderLine[];
}

export interface InventoryKpis {
  products: number;
  lowStock: number;
  stockUnits: number;
  stockValue: string;
  openPurchaseOrders: number;
  pendingApproval: number;
}

/** A product with its supplier's name, the shape every read uses. */
const PRODUCT_COLUMNS = `
  p.product_id::text as product_id,
  p.sku,
  p.name,
  p.category,
  p.unit,
  p.unit_cost::text as unit_cost,
  p.sale_price::text as sale_price,
  p.stock_qty,
  p.reorder_point,
  p.reorder_qty,
  s.name as supplier_name,
  (p.stock_qty <= p.reorder_point) as low
`;

export const LIST_PRODUCTS_SQL = `
  select ${PRODUCT_COLUMNS}
    from public.inventory_products p
    left join public.suppliers s
      on s.org_id = p.org_id and s.supplier_id = p.supplier_id
   where p.org_id = $1
     and ($2::text is null or p.name ilike $2 or p.sku ilike $2 or coalesce(p.category, '') ilike $2)
     and ($3::boolean is false or p.stock_qty <= p.reorder_point)
   order by (p.stock_qty <= p.reorder_point) desc, p.name
   limit $4
`;

export async function listProducts(
  tenant: TenantContext,
  input: { search?: string; lowOnly?: boolean; limit?: number } = {},
): Promise<ProductRow[]> {
  const search = input.search?.trim() ? `%${input.search.trim()}%` : null;
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);

  return forTenant(tenant, (query) =>
    query<ProductRow>(LIST_PRODUCTS_SQL, [
      tenant.organizationId,
      search,
      input.lowOnly ?? false,
      limit,
    ]),
  );
}

/** The product row for a SKU in this company, locked for an update. */
export const PRODUCT_FOR_UPDATE_SQL = `
  select product_id::text as product_id, name, stock_qty, reorder_point, unit_cost::text as unit_cost
    from public.inventory_products
   where org_id = $1 and sku = $2
   for update
`;

export type MovementReason =
  | "received"
  | "sold"
  | "count"
  | "damaged"
  | "returned"
  | "adjustment";

export interface MovementResult {
  sku: string;
  name: string;
  previous: number;
  stockQty: number;
  reorderPoint: number;
  low: boolean;
  movementId: string;
  /** The outbox event written in the same transaction, when stock went low. */
  eventId?: string;
}

export type MovementOutcome =
  | { ok: true; result: MovementResult }
  | { ok: false; reason: "not_found" | "negative" };

/**
 * Applies one stock movement and returns the new level.
 *
 * For a `count`, the caller sends the counted number (`counted`) instead of a
 * difference, and the difference is computed here, after the row is locked:
 * computing it outside would race another scan and apply the wrong delta.
 */
export async function recordMovement(
  tenant: TenantContext,
  input: {
    sku: string;
    delta?: number;
    counted?: number;
    reason: MovementReason;
    note?: string;
  },
): Promise<MovementOutcome> {
  return forTenant(tenant, async (query): Promise<MovementOutcome> => {
    const [product] = await query<{
      product_id: string;
      name: string;
      stock_qty: number;
      reorder_point: number;
    }>(PRODUCT_FOR_UPDATE_SQL, [tenant.organizationId, input.sku.trim()]);

    if (!product) return { ok: false, reason: "not_found" };

    if (input.reason === "count" && input.counted === undefined) {
      return { ok: false, reason: "negative" };
    }

    const delta =
      input.reason === "count" && input.counted !== undefined
        ? input.counted - product.stock_qty
        : Math.trunc(input.delta ?? 0);

    if (delta === 0) {
      // A count that matches changes nothing; the answer is still useful.
      return {
        ok: true,
        result: {
          sku: input.sku.trim(),
          name: product.name,
          previous: product.stock_qty,
          stockQty: product.stock_qty,
          reorderPoint: product.reorder_point,
          low: product.stock_qty <= product.reorder_point,
          movementId: "",
        },
      };
    }

    const next = product.stock_qty + delta;
    if (next < 0) return { ok: false, reason: "negative" };

    await query(
      `update public.inventory_products
          set stock_qty = $3, updated_at = now()
        where org_id = $1 and product_id = $2`,
      [tenant.organizationId, product.product_id, next],
    );

    const [movement] = await query<{ movement_id: string }>(
      `insert into public.stock_movements
         (org_id, product_id, delta, reason, note, created_by)
       values ($1, $2, $3, $4, $5, $6)
       returning movement_id::text as movement_id`,
      [
        tenant.organizationId,
        product.product_id,
        delta,
        input.reason,
        input.note ?? null,
        tenant.userId,
      ],
    );

    // The event is written in the same transaction as the movement, so a
    // rolled-back change never announces low stock. The queue message is sent
    // after the commit by the tool.
    let eventId: string | undefined;
    if (next <= product.reorder_point) {
      const event = stockLowEvent({
        orgId: tenant.organizationId,
        sku: input.sku.trim(),
        name: product.name,
        stockQty: next,
        reorderPoint: product.reorder_point,
      });
      await writeOutbox(query, tenant, event);
      eventId = event.eventId;
    }

    return {
      ok: true,
      result: {
        sku: input.sku.trim(),
        name: product.name,
        previous: product.stock_qty,
        stockQty: next,
        reorderPoint: product.reorder_point,
        low: next <= product.reorder_point,
        movementId: movement?.movement_id ?? "",
        eventId,
      },
    };
  });
}

/** The recent movements of one SKU, newest first. */
export async function listMovements(
  tenant: TenantContext,
  input: { sku?: string; limit?: number } = {},
): Promise<
  Array<{
    sku: string;
    delta: number;
    reason: string;
    note: string | null;
    created_by: string;
    created_at: string;
  }>
> {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);

  return forTenant(tenant, (query) =>
    query(
      `select p.sku, m.delta, m.reason, m.note, m.created_by, m.created_at::text as created_at
         from public.stock_movements m
         join public.inventory_products p
           on p.org_id = m.org_id and p.product_id = m.product_id
        where m.org_id = $1 and ($2::text is null or p.sku = $2)
        order by m.created_at desc
        limit $3`,
      [tenant.organizationId, input.sku?.trim() ?? null, limit],
    ),
  );
}

export async function listSuppliers(tenant: TenantContext): Promise<SupplierRow[]> {
  return forTenant(tenant, (query) =>
    query<SupplierRow>(
      `select supplier_id::text as supplier_id, name, email, phone, lead_days, terms
         from public.suppliers
        where org_id = $1
        order by name`,
      [tenant.organizationId],
    ),
  );
}

/** A supplier of this company by name, or null. Never another company's. */
export async function findSupplier(
  tenant: TenantContext,
  name: string,
): Promise<SupplierRow | null> {
  const rows = await forTenant(tenant, (query) =>
    query<SupplierRow>(
      `select supplier_id::text as supplier_id, name, email, phone, lead_days, terms
         from public.suppliers
        where org_id = $1 and lower(name) = lower($2)
        limit 1`,
      [tenant.organizationId, name.trim()],
    ),
  );
  return rows[0] ?? null;
}

export interface NewPurchaseLine {
  sku: string;
  quantity: number;
}

export type CreatePurchaseOrderResult =
  | {
      ok: true;
      poId: string;
      total: string;
      status: string;
      supplierName: string;
      lines: number;
    }
  | { ok: false; reason: "supplier_not_found" | "empty" | "product_not_found"; detail?: string };

/** Orders above this total need a manager's approval before they are sent. */
export const APPROVAL_THRESHOLD = 25_000;

/**
 * Creates a purchase order in one transaction: the header, the lines priced at
 * the product's current cost, and the total computed from the lines.
 *
 * The status is decided here, not by the client: a small order is approved at
 * once, a large one waits for a manager. The Workflow is started by the tool
 * after the commit, because a Workflow cannot join this database transaction.
 */
export async function createPurchaseOrder(
  tenant: TenantContext,
  input: { supplierName: string; lines: NewPurchaseLine[]; note?: string },
): Promise<CreatePurchaseOrderResult> {
  return forTenant(tenant, async (query): Promise<CreatePurchaseOrderResult> => {
    const [supplier] = await query<{ supplier_id: string; name: string }>(
      `select supplier_id::text as supplier_id, name
         from public.suppliers
        where org_id = $1 and lower(name) = lower($2)
        limit 1`,
      [tenant.organizationId, input.supplierName.trim()],
    );

    if (!supplier) return { ok: false, reason: "supplier_not_found" };

    const wanted = input.lines.filter((line) => line.quantity > 0);
    if (wanted.length === 0) return { ok: false, reason: "empty" };

    const priced: Array<{
      productId: string;
      quantity: number;
      unitCost: string;
    }> = [];

    for (const line of wanted) {
      const [product] = await query<{
        product_id: string;
        unit_cost: string;
      }>(
        `select product_id::text as product_id, unit_cost::text as unit_cost
           from public.inventory_products
          where org_id = $1 and sku = $2`,
        [tenant.organizationId, line.sku.trim()],
      );

      if (!product) {
        return { ok: false, reason: "product_not_found", detail: line.sku };
      }

      priced.push({
        productId: product.product_id,
        quantity: Math.trunc(line.quantity),
        unitCost: product.unit_cost,
      });
    }

    const total = priced
      .reduce((sum, line) => sum + Number(line.unitCost) * line.quantity, 0)
      .toFixed(2);

    const status = Number(total) >= APPROVAL_THRESHOLD ? "pending_approval" : "approved";
    const poId = `PO-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;

    await query(
      `insert into public.purchase_orders
         (org_id, po_id, supplier_id, status, total, requested_by, note)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        tenant.organizationId,
        poId,
        supplier.supplier_id,
        status,
        total,
        tenant.userId,
        input.note ?? null,
      ],
    );

    for (const [index, line] of priced.entries()) {
      await query(
        `insert into public.purchase_order_lines
           (org_id, po_id, line_no, product_id, quantity, unit_cost)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          tenant.organizationId,
          poId,
          index + 1,
          line.productId,
          line.quantity,
          line.unitCost,
        ],
      );
    }

    return {
      ok: true,
      poId,
      total,
      status,
      supplierName: supplier.name,
      lines: priced.length,
    };
  });
}

export async function listPurchaseOrders(
  tenant: TenantContext,
  input: { status?: string; limit?: number } = {},
): Promise<PurchaseOrderRow[]> {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);

  return forTenant(tenant, (query) =>
    query<PurchaseOrderRow>(
      `select po.po_id,
              s.name as supplier_name,
              po.status,
              po.total::text as total,
              po.requested_by,
              po.approved_by,
              po.note,
              po.created_at::text as created_at,
              po.delivered_at::text as delivered_at,
              (select count(*) from public.purchase_order_lines l
                where l.org_id = po.org_id and l.po_id = po.po_id)::int as lines
         from public.purchase_orders po
         join public.suppliers s
           on s.org_id = po.org_id and s.supplier_id = po.supplier_id
        where po.org_id = $1 and ($2::text is null or po.status = $2)
        order by po.created_at desc
        limit $3`,
      [tenant.organizationId, input.status ?? null, limit],
    ),
  );
}

export async function readPurchaseOrder(
  tenant: TenantContext,
  poId: string,
): Promise<PurchaseOrderDetail | null> {
  return forTenant(tenant, async (query) => {
    const [header] = await query<PurchaseOrderRow & { supplier_email: string | null }>(
      `select po.po_id,
              s.name as supplier_name,
              s.email as supplier_email,
              po.status,
              po.total::text as total,
              po.requested_by,
              po.approved_by,
              po.note,
              po.created_at::text as created_at,
              po.delivered_at::text as delivered_at,
              (select count(*) from public.purchase_order_lines l
                where l.org_id = po.org_id and l.po_id = po.po_id)::int as lines
         from public.purchase_orders po
         join public.suppliers s
           on s.org_id = po.org_id and s.supplier_id = po.supplier_id
        where po.org_id = $1 and po.po_id = $2`,
      [tenant.organizationId, poId],
    );

    if (!header) return null;

    const items = await query<PurchaseOrderLine>(
      `select l.line_no,
              p.sku,
              p.name,
              l.quantity,
              l.unit_cost::text as unit_cost,
              (l.quantity * l.unit_cost)::text as line_total
         from public.purchase_order_lines l
         join public.inventory_products p
           on p.org_id = l.org_id and p.product_id = l.product_id
        where l.org_id = $1 and l.po_id = $2
        order by l.line_no`,
      [tenant.organizationId, poId],
    );

    return { ...header, items };
  });
}

/**
 * Moves an order from one of `from` to `to`, if it is still there.
 *
 * The status is in the where clause, so two approvals of the same order cannot
 * both succeed: the second update finds nothing and returns false. That is the
 * same claim pattern the report approval used.
 */
export async function transitionPurchaseOrder(
  tenant: TenantContext,
  input: {
    poId: string;
    from: readonly string[];
    to: string;
    approvedBy?: string;
    delivered?: boolean;
  },
): Promise<boolean> {
  return forTenant(tenant, async (query) => {
    const rows = await query<{ po_id: string }>(
      `update public.purchase_orders
          set status = $3,
              approved_by = coalesce($4, approved_by),
              delivered_at = case when $5::boolean then now() else delivered_at end,
              updated_at = now()
        where org_id = $1 and po_id = $2 and status = any($6::text[])
        returning po_id`,
      [
        tenant.organizationId,
        input.poId,
        input.to,
        input.approvedBy ?? null,
        input.delivered ?? false,
        [...input.from],
      ],
    );
    return rows.length > 0;
  });
}

/**
 * Receives a delivered order: every line adds to its product's stock, with a
 * `received` movement that names the order.
 *
 * One transaction: either the whole delivery is applied or none of it is. The
 * status moves to delivered in the same transaction, so a retried delivery
 * finds the order already delivered and changes nothing.
 */
export async function receiveDelivery(
  tenant: TenantContext,
  poId: string,
): Promise<{ ok: true; lines: number } | { ok: false; reason: "not_sent" | "not_found" }> {
  return forTenant(tenant, async (query) => {
    const [order] = await query<{ status: string }>(
      `select status from public.purchase_orders
        where org_id = $1 and po_id = $2
        for update`,
      [tenant.organizationId, poId],
    );

    if (!order) return { ok: false as const, reason: "not_found" as const };
    if (order.status !== "sent") {
      return { ok: false as const, reason: "not_sent" as const };
    }

    const lines = await query<{
      product_id: string;
      quantity: number;
      unit_cost: string;
    }>(
      `select product_id::text as product_id, quantity, unit_cost::text as unit_cost
         from public.purchase_order_lines
        where org_id = $1 and po_id = $2
        order by line_no`,
      [tenant.organizationId, poId],
    );

    for (const line of lines) {
      await query(
        `update public.inventory_products
            set stock_qty = stock_qty + $3,
                unit_cost = $4,
                updated_at = now()
          where org_id = $1 and product_id = $2`,
        [tenant.organizationId, line.product_id, line.quantity, line.unit_cost],
      );

      await query(
        `insert into public.stock_movements
           (org_id, product_id, delta, reason, reference, created_by)
         values ($1, $2, $3, 'received', $4, $5)`,
        [tenant.organizationId, line.product_id, line.quantity, poId, tenant.userId],
      );
    }

    await query(
      `update public.purchase_orders
          set status = 'delivered', delivered_at = now(), updated_at = now()
        where org_id = $1 and po_id = $2`,
      [tenant.organizationId, poId],
    );

    return { ok: true as const, lines: lines.length };
  });
}

/** Counts for the KPI screen and the dashboard. */
export async function inventoryKpis(tenant: TenantContext): Promise<InventoryKpis> {
  return forTenant(tenant, async (query) => {
    const [products] = await query<{
      products: number;
      low_stock: number;
      stock_units: number;
      stock_value: string;
    }>(
      `select count(*)::int as products,
              count(*) filter (where stock_qty <= reorder_point)::int as low_stock,
              coalesce(sum(stock_qty), 0)::int as stock_units,
              coalesce(sum(stock_qty * unit_cost), 0)::text as stock_value
         from public.inventory_products
        where org_id = $1`,
      [tenant.organizationId],
    );

    const [orders] = await query<{ open: number; pending: number }>(
      `select count(*) filter (where status in ('pending_approval', 'approved', 'sent'))::int as open,
              count(*) filter (where status = 'pending_approval')::int as pending
         from public.purchase_orders
        where org_id = $1`,
      [tenant.organizationId],
    );

    return {
      products: products?.products ?? 0,
      lowStock: products?.low_stock ?? 0,
      stockUnits: products?.stock_units ?? 0,
      stockValue: products?.stock_value ?? "0",
      openPurchaseOrders: orders?.open ?? 0,
      pendingApproval: orders?.pending ?? 0,
    };
  });
}

/** One product's row for a form or a message, without locking it. */
export async function productBySku(
  tenant: TenantContext,
  sku: string,
): Promise<ProductRow | null> {
  const rows = await listProducts(tenant, { search: sku, limit: 100 });
  return rows.find((row) => row.sku.toLowerCase() === sku.trim().toLowerCase()) ?? null;
}

/** Re-exported for modules that only need the query type. */
export type { TenantQuery };
