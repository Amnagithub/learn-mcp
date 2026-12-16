import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { audited } from "./audit";
import { checkWriteRateLimit } from "./rate-limit";
import {
  APPROVAL_THRESHOLD,
  createPurchaseOrder,
  inventoryKpis,
  listMovements,
  listProducts,
  listPurchaseOrders,
  listSuppliers,
  readPurchaseOrder,
  receiveDelivery,
  recordMovement,
  transitionPurchaseOrder,
  type MovementReason,
} from "./inventory";
import {
  APPROVAL_EVENT,
  DELIVERY_EVENT,
  type ApprovalPayload,
  type DeliveryPayload,
} from "./po-workflow";
import { deliveryReceivedEvent, poApprovedEvent } from "./events";
import { emitEvent, flushPending, publishOutbox } from "./outbox";
import {
  createStockImport,
  readStockImport,
  type ImportKind,
} from "./stock-import";
import { getUserStateStub, type PurchaseDraft } from "./user-state";
import { requireTenant, tenantEnvelope, type TenantContext } from "./tenant";
import { WIDGET_URIS } from "./widgets";

/**
 * Stockroom Inventory's tools: products and stock, suppliers, purchase orders,
 * the reorder draft, and bulk imports.
 *
 * Every tool reads the signed-in tenant with `requireTenant()` and never takes
 * a company or user id as an argument. A product or order that belongs to
 * another company is reported as not found, the same as a typo.
 */

function textResult(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true as const } : {}),
  };
}

const skuInput = z
  .string()
  .min(1)
  .max(64)
  .describe("The product's SKU, as shown by list_products.");

const limitInput = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe("How many rows to return. Defaults to 25.");

/* -------------------------------------------------------------------------- */
/* Products and stock                                                        */
/* -------------------------------------------------------------------------- */

const stockColumns = [
  { key: "sku", header: "SKU" },
  { key: "name", header: "Product" },
  { key: "stock", header: "Stock", numeric: true },
  { key: "reorderAt", header: "Reorder at", numeric: true },
  { key: "cost", header: "Unit cost", numeric: true },
  { key: "supplier", header: "Supplier" },
];

function stockTableRows(products: Awaited<ReturnType<typeof listProducts>>) {
  return products.map((product) => ({
    sku: product.sku,
    name: product.name,
    stock: product.stock_qty,
    reorderAt: product.reorder_point,
    cost: product.unit_cost,
    supplier: product.supplier_name ?? "",
  }));
}

export function registerStockTools(server: McpServer): void {
  server.registerTool(
    "list_products",
    {
      title: "List products and stock",
      description:
        "List this company's products with their stock level, reorder point, unit cost and supplier. " +
        "Search by name, SKU or category, or ask for only the products at or below their reorder point (lowOnly). " +
        "Use it for 'what is low', 'how many X do we have', or to find the SKU another tool needs. Only your company's products are ever listed.",
      inputSchema: z.object({
        search: z
          .string()
          .max(100)
          .optional()
          .describe("Match this text in the product name, SKU or category."),
        lowOnly: z
          .boolean()
          .optional()
          .describe("Only products at or below their reorder point."),
        limit: limitInput,
      }),
      outputSchema: z.object({
        title: z.string(),
        subtitle: z.string(),
        columns: z.array(z.object({ key: z.string(), header: z.string(), numeric: z.boolean().optional() })),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.stockTable } },
    },
    async ({ search, lowOnly, limit }) => {
      const tenant = requireTenant();
      const products = await listProducts(tenant, { search, lowOnly, limit });
      const low = products.filter((product) => product.low).length;

      // The text carries the SKUs, not just a count: the widget shows them to
      // the person, but the model only reads this text, and every later tool
      // call needs a SKU it has actually seen.
      const lines = products.map(
        (product) =>
          `${product.sku} · ${product.name} · ${product.stock_qty} ${product.unit}${product.low ? " (LOW)" : ""}`,
      );

      return {
        content: [
          {
            type: "text" as const,
            text: products.length
              ? [
                  `${products.length} product(s), ${low} at or below the reorder point.`,
                  ...lines,
                ].join("\n")
              : "No products matched. Check the SKU or clear the search.",
          },
        ],
        structuredContent: {
          title: lowOnly ? "Low stock" : "Products",
          subtitle: `${products.length} row(s), ${low} low`,
          columns: stockColumns,
          rows: stockTableRows(products),
          note: "A product is low when its stock is at or below its reorder point.",
        },
      };
    },
  );

  server.registerTool(
    "list_stock_movements",
    {
      title: "List stock movements",
      description:
        "The recent stock movements for this company, newest first: received, sold, count, damaged, returned or adjustment, with who did it. " +
        "Filter by SKU to explain one product's level. Only your company's movements are listed.",
      inputSchema: z.object({
        sku: skuInput.optional(),
        limit: limitInput,
      }),
      outputSchema: z.object({
        movements: z.array(
          z.object({
            sku: z.string(),
            delta: z.number(),
            reason: z.string(),
            note: z.string().nullable(),
            createdBy: z.string(),
            createdAt: z.string(),
          }),
        ),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ sku, limit }) => {
      const tenant = requireTenant();
      const rows = await listMovements(tenant, { sku, limit });

      return {
        content: [
          {
            type: "text" as const,
            text: rows.length
              ? rows
                  .map(
                    (row) =>
                      `${row.created_at.slice(0, 16)} ${row.sku}: ${row.delta > 0 ? "+" : ""}${row.delta} (${row.reason})`,
                  )
                  .join("\n")
              : "No movements for this company yet.",
          },
        ],
        structuredContent: {
          movements: rows.map((row) => ({
            sku: row.sku,
            delta: row.delta,
            reason: row.reason,
            note: row.note,
            createdBy: row.created_by,
            createdAt: row.created_at,
          })),
          note: "A movement is never edited: a correction is a new movement.",
        },
      };
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Change one product's stock level and record why: received (a delivery), sold, damaged, returned or adjustment give a delta (positive adds, negative removes). " +
        "A count instead gives the counted number, and the server computes the difference after locking the row, so two counts at once cannot both apply a stale difference. " +
        "Refuses a change that would leave a negative level. When the new level reaches the reorder point, a stock.low event is recorded.",
      inputSchema: z.object({
        sku: skuInput,
        reason: z.enum(["received", "sold", "count", "damaged", "returned", "adjustment"]),
        delta: z
          .number()
          .int()
          .min(-1_000_000)
          .max(1_000_000)
          .optional()
          .describe("The change to apply. Required unless reason is count."),
        counted: z
          .number()
          .int()
          .min(0)
          .max(1_000_000)
          .optional()
          .describe("The counted quantity. Required when reason is count."),
        note: z.string().max(300).optional().describe("A short reason or reference."),
      }),
      outputSchema: z.object({
        sku: z.string(),
        name: z.string(),
        previous: z.number(),
        stockQty: z.number(),
        reorderPoint: z.number(),
        low: z.boolean(),
        note: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    audited("record_stock_movement", async ({ sku, reason, delta, counted, note }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      if (reason === "count" && counted === undefined) {
        return textResult(
          "A count needs the counted quantity. Send counted, or use another reason with a delta.",
          true,
        );
      }

      if (reason !== "count" && delta === undefined) {
        return textResult(
          "This reason needs a delta: how many units to add (positive) or remove (negative).",
          true,
        );
      }

      const moved = await recordMovement(tenant, {
        sku,
        reason: reason as MovementReason,
        delta,
        counted,
        note,
      });

      if (!moved.ok) {
        return textResult(
          moved.reason === "not_found"
            ? `No product with SKU ${sku} in this company. Check the SKU with list_products.`
            : `That change would leave ${sku} below zero, so nothing was recorded. Check the current level with list_products.`,
          true,
        );
      }

      const result = moved.result;
      await publishOutbox(tenant, result.eventId ? [result.eventId] : []);
      await flushPending(tenant);

      return {
        content: [
          {
            type: "text" as const,
            text: `${result.name} (${result.sku}): ${result.previous} → ${result.stockQty}${result.low ? `, at or below the reorder point of ${result.reorderPoint}` : ""}.`,
          },
        ],
        structuredContent: {
          sku: result.sku,
          name: result.name,
          previous: result.previous,
          stockQty: result.stockQty,
          reorderPoint: result.reorderPoint,
          low: result.low,
          note: "The movement is recorded and the level updated in one transaction.",
        },
      };
    }),
  );
}

/* -------------------------------------------------------------------------- */
/* Suppliers                                                                 */
/* -------------------------------------------------------------------------- */

export function registerSupplierTools(server: McpServer): void {
  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description:
        "This company's suppliers: name, contact, lead time and payment terms. Use it to find the supplier name that create_purchase_order or the reorder form needs. Only your company's suppliers are listed.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        suppliers: z.array(
          z.object({
            name: z.string(),
            email: z.string().nullable(),
            leadDays: z.number(),
            terms: z.string(),
          }),
        ),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const tenant = requireTenant();
      const suppliers = await listSuppliers(tenant);

      return {
        content: [
          {
            type: "text" as const,
            text: suppliers.length
              ? suppliers
                  .map((supplier) => `${supplier.name} (${supplier.lead_days} day lead time, ${supplier.terms})`)
                  .join("\n")
              : "This company has no suppliers yet.",
          },
        ],
        structuredContent: {
          suppliers: suppliers.map((supplier) => ({
            name: supplier.name,
            email: supplier.email,
            leadDays: supplier.lead_days,
            terms: supplier.terms,
          })),
          note: "Lead time is how long a delivery usually takes.",
        },
      };
    },
  );
}

/* -------------------------------------------------------------------------- */
/* Purchase orders                                                           */
/* -------------------------------------------------------------------------- */

const poLineInput = z.object({
  sku: skuInput,
  quantity: z.number().int().min(1).max(100_000),
});

/**
 * Creates the order and starts its Workflow.
 *
 * The database commit comes first: the Workflow then reads the order it was
 * started for. If the Workflow cannot start, the order is still there and can
 * be approved or received with the tools, so the failure is reported, not hidden.
 */
async function placeOrder(
  tenant: TenantContext,
  input: { supplier: string; lines: Array<{ sku: string; quantity: number }>; note?: string },
) {
  const created = await createPurchaseOrder(tenant, {
    supplierName: input.supplier,
    lines: input.lines,
    note: input.note,
  });

  if (!created.ok) {
    if (created.reason === "supplier_not_found") {
      return textResult(
        `No supplier named "${input.supplier}" in this company. Check the name with list_suppliers.`,
        true,
      );
    }
    if (created.reason === "product_not_found") {
      return textResult(
        `No product with SKU ${created.detail} in this company. Check the SKU with list_products.`,
        true,
      );
    }
    return textResult("The order needs at least one line with a quantity above zero.", true);
  }

  let workflowNote = "";
  try {
    await env.PURCHASE_ORDER_WORKFLOW.create({
      id: created.poId,
      params: {
        ...tenantEnvelope(tenant, crypto.randomUUID()),
        poId: created.poId,
      },
    });
  } catch (error) {
    workflowNote =
      " The background approval job could not start, so use approve_purchase_order and receive_delivery for this order.";
    console.error(
      `[purchase-orders] could not start ${created.poId}: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
  }

  const next =
    created.status === "pending_approval"
      ? `It is over ${APPROVAL_THRESHOLD} in total, so a manager must approve it with approve_purchase_order.`
      : "It was approved at once and is being sent to the supplier; receive_delivery records the delivery.";

  return {
    content: [
      {
        type: "text" as const,
        text: `Purchase order ${created.poId} for ${created.supplierName}: ${created.lines} line(s), total ${created.total}. ${next}${workflowNote}`,
      },
    ],
    structuredContent: {
      poId: created.poId,
      supplierName: created.supplierName,
      status: created.status,
      total: created.total,
      lines: created.lines,
      note: next,
    },
  };
}

export function registerPurchaseOrderTools(server: McpServer): void {
  server.registerTool(
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Order stock from one of this company's suppliers. Give the supplier's exact name (from list_suppliers) and the lines to order (SKU and quantity); prices come from the catalog, never from the caller. " +
        `An order at or over ${APPROVAL_THRESHOLD} in total waits for a manager's approval; a smaller one is approved at once. Both are then sent and wait for the delivery.`,
      inputSchema: z.object({
        supplier: z.string().min(1).max(200).describe("The supplier's exact name."),
        lines: z.array(poLineInput).min(1).max(50),
        note: z.string().max(300).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    audited("create_purchase_order", async ({ supplier, lines, note }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      return placeOrder(tenant, { supplier, lines, note });
    }),
  );

  server.registerTool(
    "place_reorder",
    {
      title: "Place a reorder",
      description:
        "Create a purchase order from the reorder form: the supplier and the lines the person adjusted. Same rules as create_purchase_order. Use it when a screen (or a person) has already chosen what to reorder.",
      inputSchema: z.object({
        supplier: z.string().min(1).max(200),
        lines: z.array(poLineInput).min(1).max(50),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    audited("place_reorder", async ({ supplier, lines }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      return placeOrder(tenant, { supplier, lines });
    }),
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "This company's purchase orders, newest first: id, supplier, status, total and line count. Filter by status (draft, pending_approval, approved, sent, delivered, cancelled). Only your company's orders are listed.",
      inputSchema: z.object({
        status: z
          .enum(["draft", "pending_approval", "approved", "sent", "delivered", "cancelled"])
          .optional(),
        limit: limitInput,
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            poId: z.string(),
            supplier: z.string(),
            status: z.string(),
            total: z.string(),
            lines: z.number(),
            createdAt: z.string(),
          }),
        ),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async ({ status, limit }) => {
      const tenant = requireTenant();
      const orders = await listPurchaseOrders(tenant, { status, limit });

      return {
        content: [
          {
            type: "text" as const,
            text: orders.length
              ? orders
                  .map(
                    (order) =>
                      `${order.po_id} ${order.status} ${order.supplier_name} total ${order.total}`,
                  )
                  .join("\n")
              : "No purchase orders matched.",
          },
        ],
        structuredContent: {
          orders: orders.map((order) => ({
            poId: order.po_id,
            supplier: order.supplier_name,
            status: order.status,
            total: order.total,
            lines: order.lines,
            createdAt: order.created_at,
          })),
          note: "Open one with get_purchase_order to see its lines.",
        },
      };
    },
  );

  server.registerTool(
    "get_purchase_order",
    {
      title: "Get a purchase order",
      description:
        "One purchase order of this company with its lines, status, total and who requested and approved it. Another company's order is reported as not found.",
      inputSchema: z.object({
        poId: z.string().min(1).max(100).describe("The order id, e.g. PO-20261216-AB12CD."),
      }),
      outputSchema: z.object({
        poId: z.string(),
        supplierName: z.string(),
        status: z.string(),
        total: z.string(),
        requestedBy: z.string(),
        approvedBy: z.string().nullable(),
        note: z.string(),
        items: z.array(
          z.object({
            lineNo: z.number(),
            sku: z.string(),
            name: z.string(),
            quantity: z.number(),
            unitCost: z.string(),
            lineTotal: z.string(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
    },
    async ({ poId }) => {
      const tenant = requireTenant();
      const order = await readPurchaseOrder(tenant, poId);

      if (!order) {
        return textResult(
          `No purchase order ${poId} in this company. Check the id with list_purchase_orders.`,
          true,
        );
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `${order.po_id} (${order.status}) from ${order.supplier_name}: ${order.items.length} line(s), total ${order.total}.`,
          },
        ],
        structuredContent: {
          poId: order.po_id,
          supplierName: order.supplier_name,
          status: order.status,
          total: order.total,
          requestedBy: order.requested_by,
          approvedBy: order.approved_by,
          note: order.note ?? "",
          items: order.items.map((item) => ({
            lineNo: item.line_no,
            sku: item.sku,
            name: item.name,
            quantity: item.quantity,
            unitCost: item.unit_cost,
            lineTotal: item.line_total,
          })),
        },
      };
    },
  );

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve a purchase order",
      description:
        "A manager (admin) approves a purchase order that is waiting for approval, so it is sent to the supplier. The background job re-checks that the approver is still a manager before it sends anything. Refused to non-admins.",
      inputSchema: z.object({
        poId: z.string().min(1).max(100),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    audited("approve_purchase_order", async ({ poId }) => {
      const tenant = requireTenant();

      if (tenant.role !== "admin") {
        return textResult(
          "Only a manager (an admin of this company) can approve a purchase order. Ask one to approve it.",
          true,
        );
      }

      const order = await readPurchaseOrder(tenant, poId);
      if (!order) {
        return textResult(`No purchase order ${poId} in this company.`, true);
      }
      if (order.status !== "pending_approval") {
        return textResult(
          `${poId} is ${order.status}, so there is nothing to approve.`,
          true,
        );
      }

      try {
        const instance = await env.PURCHASE_ORDER_WORKFLOW.get(poId);
        const payload: ApprovalPayload = {
          ...tenantEnvelope(tenant, crypto.randomUUID()),
          approvedBy: tenant.userId,
        };
        await instance.sendEvent({ type: APPROVAL_EVENT, payload });
        return textResult(
          `Approval sent for ${poId}. The job re-checks your role and then sends it; check get_purchase_order for the status.`,
        );
      } catch {
        // The Workflow instance is gone (it ended or was never started), so
        // the approval is applied here, with the same guards.
        const moved = await transitionPurchaseOrder(tenant, {
          poId,
          from: ["pending_approval"],
          to: "sent",
          approvedBy: tenant.userId,
        });

        if (!moved) {
          return textResult(
            `${poId} changed while you approved it. Check get_purchase_order.`,
            true,
          );
        }

        await emitEvent(
          tenant,
          poApprovedEvent({
            orgId: tenant.organizationId,
            poId,
            total: order.total,
            approvedBy: tenant.userId,
          }),
        );

        return textResult(`Approved ${poId} and marked it sent.`);
      }
    }),
  );

  server.registerTool(
    "receive_delivery",
    {
      title: "Receive a delivery",
      description:
        "Record that a sent purchase order's delivery arrived: each line is added to stock with a received movement, and the order becomes delivered. The background job does the same when its delivery event arrives; this tool works without it. Only an order that is sent can be received.",
      inputSchema: z.object({
        poId: z.string().min(1).max(100),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    audited("receive_delivery", async ({ poId }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      try {
        const instance = await env.PURCHASE_ORDER_WORKFLOW.get(poId);
        const payload: DeliveryPayload = {
          ...tenantEnvelope(tenant, crypto.randomUUID()),
          receivedBy: tenant.userId,
        };
        await instance.sendEvent({ type: DELIVERY_EVENT, payload });
        return textResult(
          `Delivery sent to the job for ${poId}. It re-checks your membership, adds the lines to stock and marks it delivered; check get_purchase_order.`,
        );
      } catch {
        const received = await receiveDelivery(tenant, poId);

        if (!received.ok) {
          return textResult(
            received.reason === "not_found"
              ? `No purchase order ${poId} in this company.`
              : `${poId} is not sent yet, so there is no delivery to receive. Check get_purchase_order.`,
            true,
          );
        }

        await emitEvent(
          tenant,
          deliveryReceivedEvent({
            orgId: tenant.organizationId,
            poId,
            lines: received.lines,
          }),
        );

        return textResult(
          `Received ${poId}: ${received.lines} line(s) added to stock.`,
        );
      }
    }),
  );
}

/* -------------------------------------------------------------------------- */
/* Reorder draft (Durable Object)                                            */
/* -------------------------------------------------------------------------- */

function draftText(draft: PurchaseDraft): string {
  if (draft.lines.length === 0) {
    return "The reorder draft is empty. Add a line with add_to_reorder_draft or the reorder form.";
  }
  return [
    `Reorder draft${draft.supplier ? ` for ${draft.supplier}` : " (no supplier yet)"}:`,
    ...draft.lines.map((line) => `- ${line.sku}: ${line.quantity}`),
    draft.note ? `Note: ${draft.note}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function registerReorderDraftTools(server: McpServer): void {
  server.registerTool(
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Open an interactive form to reorder the products at or below their reorder point: it lists them with a suggested quantity and the suppliers, and the person submits the order themselves. " +
        "Never invent the product list; the form shows the real low-stock products. If the client cannot show the form, use list_products with lowOnly and then create_purchase_order.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        products: z.array(
          z.object({
            sku: z.string(),
            name: z.string(),
            stockQty: z.number(),
            reorderPoint: z.number(),
            suggestedQty: z.number(),
          }),
        ),
        suppliers: z.array(z.string()),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.reorderForm } },
    },
    async () => {
      const tenant = requireTenant();
      const products = await listProducts(tenant, { lowOnly: true, limit: 50 });
      const suppliers = await listSuppliers(tenant);

      return {
        content: [
          {
            type: "text" as const,
            text: [
              `${products.length} product(s) need reordering from ${suppliers.length} supplier(s).`,
              ...products.map(
                (product) =>
                  `${product.sku} · ${product.name} · ${product.stock_qty} left (reorder at ${product.reorder_point})`,
              ),
            ].join("\n"),
          },
        ],
        structuredContent: {
          products: products.map((product) => ({
            sku: product.sku,
            name: product.name,
            stockQty: product.stock_qty,
            reorderPoint: product.reorder_point,
            suggestedQty: Math.max(product.reorder_qty, product.reorder_point - product.stock_qty, 1),
          })),
          suppliers: suppliers.map((supplier) => supplier.name),
          note: "The suggested quantity is the product's reorder quantity, or enough to reach its reorder point. Submitting the form calls place_reorder.",
        },
      };
    },
  );

  server.registerTool(
    "add_to_reorder_draft",
    {
      title: "Add a line to the reorder draft",
      description:
        "Add or update one product in the user's saved reorder draft. The draft is per person and survives between messages (it lives in a Durable Object), so several lines can be collected before one order is placed. Repeating a SKU updates its quantity.",
      inputSchema: z.object({
        sku: skuInput,
        quantity: z.number().int().min(1).max(100_000),
      }),
      outputSchema: z.object({
        supplier: z.string().nullable(),
        lines: z.array(z.object({ sku: z.string(), quantity: z.number() })),
        note: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ sku, quantity }) => {
      const tenant = requireTenant();
      const product = await listProducts(tenant, { search: sku, limit: 100 });
      const known = product.some((row) => row.sku.toLowerCase() === sku.trim().toLowerCase());

      if (!known) {
        return textResult(
          `No product with SKU ${sku} in this company, so nothing was added. Check it with list_products.`,
          true,
        );
      }

      const draft = await getUserStateStub(tenant).addToDraft({ sku, quantity });
      const text = draftText(draft);

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: {
          supplier: draft.supplier ?? null,
          lines: draft.lines,
          note: "The draft is saved for this user in this company until it is placed, cleared, or a day passes.",
        },
      };
    },
  );

  server.registerTool(
    "view_reorder_draft",
    {
      title: "View the reorder draft",
      description:
        "Show the user's saved reorder draft: the supplier (if chosen), the note and every line. Use it before placing the order.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        supplier: z.string().nullable(),
        note: z.string().nullable(),
        lines: z.array(z.object({ sku: z.string(), quantity: z.number() })),
        submittedPoId: z.string().nullable(),
        text: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const tenant = requireTenant();
      const draft = await getUserStateStub(tenant).getDraft();

      return {
        content: [{ type: "text" as const, text: draftText(draft) }],
        structuredContent: {
          supplier: draft.supplier ?? null,
          note: draft.note ?? null,
          lines: draft.lines,
          submittedPoId: draft.submittedPoId ?? null,
          text: draftText(draft),
        },
      };
    },
  );

  server.registerTool(
    "clear_reorder_draft",
    {
      title: "Clear the reorder draft",
      description:
        "Delete the user's saved reorder draft. Use it when the person wants to start over.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    audited("clear_reorder_draft", async () => {
      const tenant = requireTenant();
      await getUserStateStub(tenant).clearDraft();
      return textResult("The reorder draft is cleared.");
    }),
  );

  server.registerTool(
    "place_reorder_draft",
    {
      title: "Place the reorder draft",
      description:
        "Create one purchase order from the saved draft. The supplier must be chosen first (set it with set_reorder_draft_supplier or add lines in the reorder form), and the draft must have lines. Clears the draft once the order is placed.",
      inputSchema: z.object({
        supplier: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("The supplier to order from, if it is not already in the draft."),
        note: z.string().max(300).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    audited("place_reorder_draft", async ({ supplier, note }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      const stub = getUserStateStub(tenant);
      let draft = await stub.getDraft();

      if (supplier || note) {
        draft = await stub.setDraftHeader({ supplier, note });
      }

      if (!draft.supplier) {
        return textResult(
          "The draft has no supplier yet. Send one with this call, or add lines in the reorder form.",
          true,
        );
      }

      if (draft.lines.length === 0) {
        return textResult("The draft is empty. Add a line first.", true);
      }

      const result = await placeOrder(tenant, {
        supplier: draft.supplier,
        lines: draft.lines,
        note: draft.note,
      });

      const failed = (result as { isError?: boolean }).isError === true;
      if (!failed) {
        const poId =
          ((result as { structuredContent?: { poId?: string } }).structuredContent
            ?.poId as string | undefined) ?? "";
        if (poId) {
          await stub.markSubmitted(poId);
        }
        await stub.clearDraft();
      }

      return result;
    }),
  );
}

/* -------------------------------------------------------------------------- */
/* Bulk imports                                                              */
/* -------------------------------------------------------------------------- */

export function registerStockImportTools(server: McpServer): void {
  server.registerTool(
    "bulk_import_stock",
    {
      title: "Bulk import a price list or stock count (CSV)",
      description:
        "Import many products at once from CSV text, in the background. kind is price_list (columns sku,cost: sets each product's unit cost) or stock_count (columns sku,quantity: records a counted stock level). " +
        "The header names the columns, bad rows are reported and skipped, and the tool returns an import id at once. Use get_import_status to follow it.",
      inputSchema: z.object({
        kind: z.enum(["price_list", "stock_count"]),
        csv: z
          .string()
          .min(1)
          .max(100_000)
          .describe('CSV with a header row, for example "sku,cost\\nABC-1,12.50".'),
      }),
      outputSchema: z.object({
        importId: z.string(),
        queuedRows: z.number(),
        invalidRows: z.number(),
        note: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    audited("bulk_import_stock", async ({ kind, csv }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      const created = await createStockImport(tenant, {
        kind: kind as ImportKind,
        csv,
      });

      if (!created.ok) {
        return textResult(created.message, true);
      }

      const note =
        created.invalid > 0
          ? `Queued ${created.queued} row(s). ${created.invalid} row(s) failed validation and were recorded. Check get_import_status.`
          : `Queued ${created.queued} row(s) for background import. Check get_import_status.`;

      return {
        content: [
          {
            type: "text" as const,
            text: `Import ${created.importId} started.\n${note}`,
          },
        ],
        structuredContent: {
          importId: created.importId,
          queuedRows: created.queued,
          invalidRows: created.invalid,
          note,
        },
      };
    }),
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get import status",
      description:
        "Show one bulk import's progress: rows done, rows failed with their reasons, and whether it is finished. Scoped to the signed-in company.",
      inputSchema: z.object({
        importId: z.string().min(1).max(100).describe("The id returned by bulk_import_stock."),
        limitFailures: z.number().int().min(1).max(50).optional(),
      }),
      outputSchema: z.object({
        importId: z.string(),
        kind: z.string(),
        status: z.string(),
        totalRows: z.number(),
        doneRows: z.number(),
        failedRows: z.number(),
        finished: z.boolean(),
        failures: z.array(
          z.object({
            rowNumber: z.number(),
            sku: z.string().nullable(),
            error: z.string(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ importId, limitFailures }) => {
      const tenant = requireTenant();
      const status = await readStockImport(tenant, importId, limitFailures);

      if (!status) {
        return textResult(
          `No import ${importId} in this company. Check the id from bulk_import_stock.`,
          true,
        );
      }

      return {
        content: [
          {
            type: "text" as const,
            text: [
              `${status.importId} (${status.kind}): ${status.status}, ${status.doneRows} done, ${status.failedRows} failed of ${status.totalRows}.`,
              ...status.failures.map(
                (failure) =>
                  `- row ${failure.rowNumber}${failure.sku ? ` (${failure.sku})` : ""}: ${failure.error}`,
              ),
            ].join("\n"),
          },
        ],
        structuredContent: status,
      };
    },
  );
}
