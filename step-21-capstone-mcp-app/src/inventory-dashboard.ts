import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  inventoryKpis,
  listProducts,
  listPurchaseOrders,
  listSuppliers,
} from "./inventory";
import { requireTenant } from "./tenant";
import { WIDGET_URIS } from "./widgets";

/**
 * The intent map: the only screens the model may ask for.
 *
 * The model chooses an intent, the server decides which parts go on the screen
 * and fills them with the signed-in company's data. It never chooses a query,
 * a layout or a part name, so a clever prompt cannot turn into an interface.
 *
 * Each intent is a list of sections, and each section is one approved part
 * (`kpis`, `chart`, `table`). The widget draws them; an unknown type falls back
 * to text.
 */

export const INTENTS = [
  "stock_overview",
  "low_stock",
  "suppliers",
  "po_status",
  "kpis",
] as const;

export type Intent = (typeof INTENTS)[number];

export interface KpiItem {
  label: string;
  value: string;
  hint?: string;
}

export interface ChartRow {
  label: string;
  value: number;
  secondary?: string;
}

export interface TableColumn {
  key: string;
  header: string;
  numeric?: boolean;
}

export type TableRow = Record<string, string | number>;

export interface DashboardSection {
  type: "kpis" | "chart" | "table";
  title: string;
  subtitle?: string;
  note?: string;
  items?: KpiItem[];
  rows?: ChartRow[];
  columns?: TableColumn[];
  table?: TableRow[];
}

export interface Dashboard {
  intent: Intent;
  title: string;
  subtitle: string;
  note: string;
  sections: DashboardSection[];
}

function kpiItems(k: Awaited<ReturnType<typeof inventoryKpis>>): KpiItem[] {
  return [
    { label: "Products", value: String(k.products) },
    { label: "Low stock", value: String(k.lowStock), hint: "at or below reorder point" },
    { label: "Units in stock", value: String(k.stockUnits) },
    { label: "Stock value", value: k.stockValue, hint: "at cost" },
    { label: "Open orders", value: String(k.openPurchaseOrders) },
    { label: "Waiting approval", value: String(k.pendingApproval) },
  ];
}

const PRODUCT_COLUMNS: TableColumn[] = [
  { key: "sku", header: "SKU" },
  { key: "name", header: "Product" },
  { key: "stock", header: "Stock", numeric: true },
  { key: "reorderAt", header: "Reorder at", numeric: true },
  { key: "cost", header: "Unit cost", numeric: true },
  { key: "supplier", header: "Supplier" },
];

const PO_COLUMNS: TableColumn[] = [
  { key: "poId", header: "Order" },
  { key: "supplier", header: "Supplier" },
  { key: "status", header: "Status" },
  { key: "total", header: "Total", numeric: true },
  { key: "lines", header: "Lines", numeric: true },
];

export async function composeDashboard(
  intent: Intent,
  tenant: ReturnType<typeof requireTenant>,
): Promise<Dashboard> {
  const kpis = await inventoryKpis(tenant);

  if (intent === "kpis") {
    return {
      intent,
      title: "Inventory at a glance",
      subtitle: "This company's stock and purchase orders",
      note: "Every number is read inside this company's transaction.",
      sections: [{ type: "kpis", title: "Key numbers", items: kpiItems(kpis) }],
    };
  }

  if (intent === "suppliers") {
    const suppliers = await listSuppliers(tenant);
    return {
      intent,
      title: "Suppliers",
      subtitle: `${suppliers.length} supplier(s) for this company`,
      note: "Lead time is how long a delivery usually takes.",
      sections: [
        {
          type: "table",
          title: "Supplier list",
          columns: [
            { key: "name", header: "Supplier" },
            { key: "email", header: "Email" },
            { key: "leadDays", header: "Lead days", numeric: true },
            { key: "terms", header: "Terms" },
          ],
          table: suppliers.map((supplier) => ({
            name: supplier.name,
            email: supplier.email ?? "",
            leadDays: supplier.lead_days,
            terms: supplier.terms,
          })),
        },
      ],
    };
  }

  if (intent === "po_status") {
    const orders = await listPurchaseOrders(tenant, { limit: 20 });
    return {
      intent,
      title: "Purchase orders",
      subtitle: "Newest first, all statuses",
      note: "A large order waits for a manager's approval before it is sent.",
      sections: [
        { type: "kpis", title: "Key numbers", items: kpiItems(kpis) },
        {
          type: "table",
          title: "Recent orders",
          columns: PO_COLUMNS,
          table: orders.map((order) => ({
            poId: order.po_id,
            supplier: order.supplier_name,
            status: order.status,
            total: order.total,
            lines: order.lines,
          })),
        },
      ],
    };
  }

  const lowOnly = intent === "low_stock";
  const products = await listProducts(tenant, { lowOnly, limit: 25 });

  const chartRows: ChartRow[] = products
    .slice(0, 8)
    .map((product) => ({
      label: product.name,
      value: product.stock_qty,
      secondary: product.sku,
    }));

  return {
    intent,
    title: lowOnly ? "What is low" : "Stock overview",
    subtitle: lowOnly
      ? "Products at or below their reorder point"
      : "The products this company tracks",
    note: "A product is low when its stock is at or below its reorder point.",
    sections: [
      { type: "kpis", title: "Key numbers", items: kpiItems(kpis) },
      {
        type: "chart",
        title: "Units in stock",
        subtitle: "The first few products, by units left",
        rows: chartRows,
      },
      {
        type: "table",
        title: lowOnly ? "Low stock" : "Products",
        columns: PRODUCT_COLUMNS,
        table: products.map((product) => ({
          sku: product.sku,
          name: product.name,
          stock: product.stock_qty,
          reorderAt: product.reorder_point,
          cost: product.unit_cost,
          supplier: product.supplier_name ?? "",
        })),
      },
    ],
  };
}

export function registerInventoryDashboardTools(server: McpServer): void {
  server.registerTool(
    "open_inventory_dashboard",
    {
      title: "Open the inventory dashboard",
      description:
        "Open a composed inventory screen for one intent: stock_overview (stock levels and key numbers), low_stock (what needs reordering), suppliers (the supplier list), po_status (recent purchase orders) or kpis (just the key numbers). " +
        "Use it when the question needs more than one view at once, such as 'how is the stockroom doing' or 'what is low and what is on order'. Do not use it for one product's detail: use list_products or get_purchase_order.",
      inputSchema: z.object({
        intent: z
          .enum(INTENTS)
          .describe("The approved screen to show. Pick the closest one to the user's question."),
      }),
      outputSchema: z.object({
        intent: z.string(),
        title: z.string(),
        subtitle: z.string(),
        note: z.string(),
        sections: z.array(z.looseObject({ type: z.string(), title: z.string() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.dashboard } },
    },
    async ({ intent }) => {
      const tenant = requireTenant();
      const dashboard = await composeDashboard(intent, tenant);

      return {
        content: [
          {
            type: "text" as const,
            text: `${dashboard.title}: ${dashboard.subtitle}. ${dashboard.sections.length} section(s) shown.`,
          },
        ],
        structuredContent: dashboard as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "get_inventory_kpis",
    {
      title: "Get inventory key numbers",
      description:
        "The short 'how are we doing' answer for the signed-in company: products tracked, how many are low, units and value in stock, open and pending purchase orders. Use it when one number or two would answer, and open_inventory_dashboard when a screen would.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        title: z.string(),
        subtitle: z.string(),
        items: z.array(z.object({ label: z.string(), value: z.string(), hint: z.string().optional() })),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.kpiCards } },
    },
    async () => {
      const tenant = requireTenant();
      const kpis = await inventoryKpis(tenant);
      const items = kpiItems(kpis);

      return {
        content: [
          {
            type: "text" as const,
            text: items.map((item) => `${item.label}: ${item.value}`).join("\n"),
          },
        ],
        structuredContent: {
          title: "Inventory at a glance",
          subtitle: "This company's stock and purchase orders",
          items,
          note: "Every number is read inside this company's transaction.",
        },
      };
    },
  );
}
