/**
 * The intent-driven dashboard: `open_dashboard` and `get_kpi_cards`.
 *
 * The model picks an intent, never a layout. This file asks Neon for the rows
 * that intent needs (and, for one intent, the user's draft from their Durable
 * Object), then composes the screen from the approved parts in `dashboard.ts`.
 * The widget in `widgets/dashboard.tsx` only draws what it is handed.
 *
 * Two rules hold every intent together:
 *
 *   - the company always comes from the verified tenant, as `$1`, never from an
 *     argument the model wrote (book lesson 20.4);
 *   - the parts and their order come from `INTENT_SPECS`, not from the model,
 *     so a screen can only be built from the library (book lesson 20.10).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type TenantQuery } from "./db";
import { LIST_ORDERS_SQL, listOrdersParams, type OrderRow } from "./orders";
import { QUESTION_SPECS, questionParams } from "./sales";
import { safeErrorMessage } from "./secrets";
import { requireTenant, type TenantContext } from "./tenant";
import { getUserStateStub, type DraftOrder } from "./user-state";
import { FORM_CUSTOMERS_SQL, FORM_PRODUCTS_SQL } from "./widget-tools";
import { WIDGET_URIS } from "./widgets";
import {
  DASHBOARD_INTENTS,
  INTENT_CHOICES,
  INTENT_SPECS,
  REPORT_STAGES,
  averageOrderValue,
  chartSection,
  dashboardDataSchema,
  dashboardText,
  kpiCardsSchema,
  kpiSection,
  monthBounds,
  monthLabel,
  reportStageIndex,
  salesKpis,
  tableSection,
  type ChartRow,
  type DashboardData,
  type DashboardIntent,
  type DashboardSection,
  type Kpi,
  type TableRow,
  type Totals,
} from "./dashboard";

/** A row value after `pg` has parsed it. */
type Value = string | number | boolean | null;

/** Company totals, with no period filter. */
const TOTAL_SQL = `
  select
    count(distinct o.order_id)::int as orders,
    coalesce(sum(i.quantity), 0)::int as units,
    coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::text as revenue
  from public.orders o
  join public.order_items i
    on i.org_id = o.org_id and i.order_id = o.order_id
  where o.org_id = $1
`;

/** Company totals for one calendar month. `$2` is any date in that month. */
const MONTH_TOTAL_SQL = `
  select
    count(distinct o.order_id)::int as orders,
    coalesce(sum(i.quantity), 0)::int as units,
    coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::text as revenue
  from public.orders o
  join public.order_items i
    on i.org_id = o.org_id and i.order_id = o.order_id
  where o.org_id = $1
    and date_trunc('month', o.order_date) = date_trunc('month', $2::date)
`;

/** Company totals for the calendar year of `$2`. */
const YEAR_TOTAL_SQL = `
  select
    count(distinct o.order_id)::int as orders,
    coalesce(sum(i.quantity), 0)::int as units,
    coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::text as revenue
  from public.orders o
  join public.order_items i
    on i.org_id = o.org_id and i.order_id = o.order_id
  where o.org_id = $1
    and date_trunc('year', o.order_date) = date_trunc('year', $2::date)
`;

/** Top products for one month, for the month-review chart. */
const MONTH_PRODUCTS_SQL = `
  select
    p.name as product,
    sum(i.quantity)::int as units,
    round(sum(i.quantity * i.unit_price), 2)::text as revenue
  from public.order_items i
  join public.orders o
    on o.org_id = i.org_id and o.order_id = i.order_id
  join public.products p
    on p.org_id = i.org_id and p.product_id = i.product_id
  where i.org_id = $1
    and date_trunc('month', o.order_date) = date_trunc('month', $2::date)
  group by p.name
  order by sum(i.quantity * i.unit_price) desc, p.name
  limit $3
`;

/** The latest bulk imports, finished or not. */
const IMPORTS_SQL = `
  select
    import_id,
    status,
    total_rows::int as total_rows,
    done_rows::int as done_rows,
    failed_rows::int as failed_rows,
    created_at::text as created_at
  from public.order_imports
  where org_id = $1
  order by created_at desc
  limit $2
`;

/** The latest sales-report runs, newest first. */
const REPORTS_SQL = `
  select
    run_id,
    year,
    through_year,
    status,
    current_step,
    total_orders::int as total_orders,
    total_units::int as total_units,
    total_revenue::text as total_revenue,
    error,
    created_at::text as created_at,
    summary
  from public.sales_reports
  where org_id = $1
  order by created_at desc
  limit $2
`;

interface ImportRow {
  import_id: string;
  status: string;
  total_rows: number;
  done_rows: number;
  failed_rows: number;
  created_at: string;
}

interface ReportRow {
  run_id: string;
  year: number;
  through_year: number;
  status: string;
  current_step: string;
  total_orders: number;
  total_units: number;
  total_revenue: string;
  error: string | null;
  created_at: string;
  summary: unknown;
}

/** Today's month as `YYYY-MM`. */
function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

async function readTotals(
  query: TenantQuery,
  sql: string,
  params: unknown[],
): Promise<Totals> {
  const [row] = await query<Totals>(sql, params);
  return row ?? { orders: 0, units: 0, revenue: "0.00" };
}

/** Rows from a named sales question, so the dashboard and the tools agree. */
async function readQuestion(
  query: TenantQuery,
  tenant: TenantContext,
  question: keyof typeof QUESTION_SPECS,
  limit = 5,
): Promise<Record<string, Value>[]> {
  return query<Record<string, Value>>(
    QUESTION_SPECS[question].sql,
    questionParams(question, tenant.organizationId, { limit }),
  );
}

/** The newest orders as table rows, using the same SQL as `list_orders`. */
async function readOrders(
  query: TenantQuery,
  tenant: TenantContext,
  limit: number,
  range?: { from: string; to: string },
): Promise<OrderRow[]> {
  return query<OrderRow>(
    LIST_ORDERS_SQL,
    listOrdersParams(tenant.organizationId, range ?? {}, null, limit),
  );
}

function orderTable(orders: OrderRow[], title: string, note: string) {
  return tableSection({
    title,
    subtitle: `${orders.length} order(s), newest first. Amounts in PKR.`,
    note,
    columns: [
      { key: "order", header: "Order" },
      { key: "date", header: "Date" },
      { key: "customer", header: "Customer" },
      { key: "status", header: "Status" },
      { key: "lines", header: "Lines", numeric: true },
      { key: "units", header: "Units", numeric: true },
      { key: "total", header: "Total (PKR)", numeric: true },
    ],
    rows: orders.map<TableRow>((order) => ({
      order: order.order_id,
      date: order.order_date,
      customer: order.customer,
      status: order.status,
      lines: order.lines,
      units: order.units,
      total: order.total,
    })),
  });
}

function importTable(imports: ImportRow[], title: string) {
  return tableSection({
    title,
    subtitle: `${imports.length} recent import(s), newest first.`,
    note: "An import is finished when its done and failed rows add up to its total. Failed rows carry their reason in get_import_status.",
    columns: [
      { key: "import", header: "Import" },
      { key: "status", header: "Status" },
      { key: "total", header: "Rows", numeric: true },
      { key: "done", header: "Done", numeric: true },
      { key: "failed", header: "Failed", numeric: true },
      { key: "created", header: "Started" },
    ],
    rows: imports.map<TableRow>((row) => ({
      import: row.import_id,
      status: row.status,
      total: row.total_rows,
      done: row.done_rows,
      failed: row.failed_rows,
      created: row.created_at.slice(0, 16).replace("T", " "),
    })),
  });
}

function reportTable(reports: ReportRow[]) {
  return tableSection({
    title: "Recent report runs",
    subtitle: `${reports.length} run(s), newest first.`,
    note: "Open one run with get_report_status for its progress and its report.",
    columns: [
      { key: "run", header: "Run" },
      { key: "years", header: "Years" },
      { key: "status", header: "Status" },
      { key: "orders", header: "Orders", numeric: true },
      { key: "revenue", header: "Revenue (PKR)", numeric: true },
      { key: "started", header: "Started" },
    ],
    rows: reports.map<TableRow>((row) => ({
      run: row.run_id,
      years:
        row.through_year === row.year
          ? String(row.year)
          : `${row.year}-${row.through_year}`,
      status: row.status,
      orders: row.total_orders,
      revenue: row.total_revenue,
      started: row.created_at.slice(0, 16).replace("T", " "),
    })),
  });
}

/** The report part for the newest run. */
function reportSection(report: ReportRow): DashboardSection {
  const summary = report.summary as
    | {
        months?: Array<{
          month: string;
          orders: number;
          units: number;
          revenue: string;
        }>;
        topProducts?: Array<{ name: string; units: number; revenue: string }>;
        topCustomers?: Array<{ name: string; units: number; revenue: string }>;
      }
    | null;

  const range =
    report.through_year === report.year
      ? String(report.year)
      : `${report.year}-${report.through_year}`;

  return {
    type: "report",
    title: `Sales report ${range}`,
    subtitle: `Run ${report.run_id} started ${report.created_at.slice(0, 16).replace("T", " ")}.`,
    note: "A report is published only after an admin approves it.",
    report: {
      status: report.status,
      stages: [...REPORT_STAGES],
      reached: reportStageIndex(report.status),
      totals: {
        orders: report.total_orders,
        units: report.total_units,
        revenue: report.total_revenue,
      },
      ...(summary?.months ? { months: summary.months } : {}),
      ...(summary?.topProducts ? { topProducts: summary.topProducts } : {}),
      ...(summary?.topCustomers ? { topCustomers: summary.topCustomers } : {}),
      error: report.error,
    },
  };
}

function chartFromQuestion(
  rows: Record<string, Value>[],
  labelKey: string,
  title: string,
  subtitle: string,
  secondaryKey?: string,
): DashboardSection {
  const chartRows: ChartRow[] = rows.map((row) => ({
    label: String(row[labelKey] ?? "—"),
    value: Number(row.revenue ?? 0),
    ...(secondaryKey && row[secondaryKey] !== null && row[secondaryKey] !== undefined
      ? { secondary: String(row[secondaryKey]) }
      : {}),
  }));

  return chartSection({ title, subtitle, rows: chartRows });
}

/**
 * Builds the screen for one intent.
 *
 * The queries run in one transaction with the company set, so every part of the
 * screen belongs to the signed-in company even when it draws from three tables.
 */
async function compose(
  tenant: TenantContext,
  input: { intent: DashboardIntent; month: string; limit: number },
): Promise<DashboardData> {
  const { intent, month, limit } = input;
  const label = monthLabel(month);

  // The draft is per user and lives in a Durable Object, not in Neon, so it is
  // read outside the transaction and only by the intent that shows it.
  const draft: DraftOrder | null =
    intent === "draft_and_imports"
      ? ((await getUserStateStub(tenant).getDraft()) as DraftOrder)
      : null;

  const sections = await forTenant(tenant, async (query) => {
    const parts: DashboardSection[] = [];

    switch (intent) {
      case "sales_overview": {
        const allTime = await readTotals(query, TOTAL_SQL, [tenant.organizationId]);
        const thisMonth = await readTotals(query, MONTH_TOTAL_SQL, [
          tenant.organizationId,
          `${month}-01`,
        ]);
        const months = await readQuestion(query, tenant, "monthly_revenue");
        const orders = await readOrders(query, tenant, limit);

        parts.push(
          kpiSection({
            title: "At a glance",
            subtitle: "This company only. Amounts in PKR.",
            items: [
              ...salesKpis(allTime, "all time"),
              {
                label: `Revenue (${label})`,
                value: thisMonth.revenue,
                hint: `${thisMonth.orders} order(s)`,
              },
            ],
          }),
          chartSection({
            title: "Revenue by month",
            subtitle: `${months.length} month(s) with sales.`,
            rows: months.map((row) => ({
              label: String(row.month ?? "—"),
              value: Number(row.revenue ?? 0),
              secondary:
                typeof row.orders === "number"
                  ? `${row.orders} order${row.orders === 1 ? "" : "s"}`
                  : undefined,
            })),
          }),
          orderTable(orders, "Newest orders", "Scoped to your company only."),
        );
        break;
      }

      case "month_review": {
        const totals = await readTotals(query, MONTH_TOTAL_SQL, [
          tenant.organizationId,
          `${month}-01`,
        ]);
        const products = await query<{
          product: string;
          units: number;
          revenue: string;
        }>(MONTH_PRODUCTS_SQL, [tenant.organizationId, `${month}-01`, limit]);
        const bounds = monthBounds(month);
        const orders = await readOrders(query, tenant, limit, bounds);

        parts.push(
          kpiSection({
            title: label,
            subtitle: "The month's totals for this company.",
            items: salesKpis(totals, label),
          }),
          chartSection({
            title: `Top products in ${label}`,
            subtitle: "Revenue in PKR for the month.",
            rows: products.map((row) => ({
              label: row.product,
              value: Number(row.revenue),
              secondary: `${row.units} unit${row.units === 1 ? "" : "s"}`,
            })),
          }),
          orderTable(
            orders,
            `${label} orders`,
            `From ${bounds.from} to ${bounds.to}.`,
          ),
        );
        break;
      }

      case "top_products": {
        const allTime = await readTotals(query, TOTAL_SQL, [tenant.organizationId]);
        const rows = await readQuestion(query, tenant, "top_products", limit);

        parts.push(
          kpiSection({
            title: "All time",
            subtitle: "This company only. Amounts in PKR.",
            items: salesKpis(allTime, "all time"),
          }),
          chartFromQuestion(
            rows,
            "product",
            "Top products by revenue",
            `The ${rows.length} products that earned the most.`,
            "units",
          ),
          tableSection({
            title: "Top products",
            columns: [
              { key: "product", header: "Product" },
              { key: "category", header: "Category" },
              { key: "units", header: "Units", numeric: true },
              { key: "revenue", header: "Revenue (PKR)", numeric: true },
            ],
            rows: rows.map<TableRow>((row) => ({
              product: String(row.product ?? ""),
              category: String(row.category ?? ""),
              units: Number(row.units ?? 0),
              revenue: String(row.revenue ?? "0.00"),
            })),
          }),
        );
        break;
      }

      case "best_customers": {
        const rows = await readQuestion(query, tenant, "best_customers", limit);

        parts.push(
          chartFromQuestion(
            rows,
            "customer",
            "Best customers by revenue",
            `The ${rows.length} customers who spent the most.`,
            "orders",
          ),
          tableSection({
            title: "Best customers",
            columns: [
              { key: "customer", header: "Customer" },
              { key: "city", header: "City" },
              { key: "orders", header: "Orders", numeric: true },
              { key: "revenue", header: "Revenue (PKR)", numeric: true },
            ],
            rows: rows.map<TableRow>((row) => ({
              customer: String(row.customer ?? ""),
              city: String(row.city ?? ""),
              orders: Number(row.orders ?? 0),
              revenue: String(row.revenue ?? "0.00"),
            })),
          }),
        );
        break;
      }

      case "recent_orders": {
        const thisMonth = await readTotals(query, MONTH_TOTAL_SQL, [
          tenant.organizationId,
          `${month}-01`,
        ]);
        const orders = await readOrders(query, tenant, Math.max(limit, 10));

        parts.push(
          kpiSection({
            title: `At a glance`,
            subtitle: `${label}, this company only. Amounts in PKR.`,
            items: salesKpis(thisMonth, label),
          }),
          orderTable(orders, "Newest orders", "Scoped to your company only."),
        );
        break;
      }

      case "category_breakdown": {
        const rows = await readQuestion(query, tenant, "revenue_by_category");

        parts.push(
          chartFromQuestion(
            rows,
            "category",
            "Revenue by category",
            "Revenue in PKR, with each category's share.",
            "share_percent",
          ),
          tableSection({
            title: "Revenue by category",
            columns: [
              { key: "category", header: "Category" },
              { key: "units", header: "Units", numeric: true },
              { key: "revenue", header: "Revenue (PKR)", numeric: true },
              { key: "share", header: "Share (%)", numeric: true },
            ],
            rows: rows.map<TableRow>((row) => ({
              category: String(row.category ?? ""),
              units: Number(row.units ?? 0),
              revenue: String(row.revenue ?? "0.00"),
              share: String(row.share_percent ?? ""),
            })),
          }),
        );
        break;
      }

      case "order_entry": {
        const customers = await query<{ name: string }>(FORM_CUSTOMERS_SQL, [
          tenant.organizationId,
        ]);
        const products = await query<{ name: string; unit_price: string }>(
          FORM_PRODUCTS_SQL,
          [tenant.organizationId],
        );

        parts.push({
          type: "form",
          title: "New order",
          subtitle:
            "Choose a customer and products; the order is priced from the catalog and written for your company only.",
          note: "Submitting this form calls create_order, which runs as you and checks your company again.",
          form: {
            customers: customers.map((row) => row.name),
            products: products.map((row) => ({
              name: row.name,
              unitPrice: row.unit_price,
            })),
            note: "Only your company's customers and products are listed.",
          },
        });
        break;
      }

      case "pending_imports": {
        const imports = await query<ImportRow>(IMPORTS_SQL, [
          tenant.organizationId,
          limit,
        ]);
        const running = imports.filter(
          (row) => row.status === "queued" || row.status === "processing",
        ).length;
        const failed = imports.reduce((sum, row) => sum + row.failed_rows, 0);

        parts.push(
          kpiSection({
            title: "Imports",
            items: [
              { label: "Recent imports", value: String(imports.length) },
              { label: "In progress", value: String(running) },
              { label: "Failed rows", value: String(failed) },
            ],
          }),
          importTable(imports, "Recent imports"),
        );
        break;
      }

      case "draft_and_imports": {
        const imports = await query<ImportRow>(IMPORTS_SQL, [
          tenant.organizationId,
          limit,
        ]);
        const running = imports.filter(
          (row) => row.status === "queued" || row.status === "processing",
        ).length;

        const draftLines = draft?.lines ?? [];
        const kpis: Kpi[] = [
          {
            label: "Draft lines",
            value: String(draftLines.length),
            hint: "Your draft, saved per user",
          },
          {
            label: "Draft customer",
            value: draft?.customer ?? "—",
            hint: draft?.status ?? "placed",
          },
          { label: "Imports in progress", value: String(running) },
        ];

        parts.push(
          kpiSection({
            title: "Your workspace",
            subtitle: "The draft is yours; the imports are your company's.",
            items: kpis,
          }),
          tableSection({
            title: "Draft order",
            subtitle:
              draftLines.length === 0
                ? "No draft for this user yet."
                : "Saved in your own Durable Object, not in the database.",
            note: "Use add_to_draft to change it, or submit_draft to place the order.",
            columns: [
              { key: "line", header: "Line", numeric: true },
              { key: "product", header: "Product" },
              { key: "quantity", header: "Units", numeric: true },
            ],
            rows: draftLines.map<TableRow>((line, index) => ({
              line: index + 1,
              product: line.product,
              quantity: line.quantity,
            })),
          }),
          importTable(imports, "Company imports"),
        );
        break;
      }

      case "report_status": {
        const reports = await query<ReportRow>(REPORTS_SQL, [
          tenant.organizationId,
          limit,
        ]);
        const latest = reports[0];

        if (latest) {
          parts.push(reportSection(latest));
        } else {
          parts.push(
            kpiSection({
              title: "Sales reports",
              items: [{ label: "Report runs", value: "0", hint: "Start one with start_sales_report" }],
            }),
          );
        }

        parts.push(reportTable(reports));
        break;
      }
    }

    return parts;
  });

  return {
    intent,
    title: INTENT_SPECS[intent].title,
    subtitle: `Generated from your request, for the signed-in company only. ${monthLabel(month)} is the current month.`,
    note: "Every number comes from the server's own tools; the model chose the screen, not its data.",
    sections,
  };
}

function failure(error: unknown) {
  console.error(`[dashboard] query failed: ${safeErrorMessage(error)}`);

  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: "The dashboard could not be built. Check that the HYPERDRIVE binding is set for this Worker and that the migrations have run on its branch, then try again.",
      },
    ],
  };
}

export function registerDashboardTools(server: McpServer): void {
  server.registerTool(
    "open_dashboard",
    {
      title: "Open a dashboard",
      description:
        "Build a whole screen for this company from the user's intent, with the approved widget parts already filled in: KPI cards, a chart, tables, a report and the order form. Use it when the question wants more than one view at once (an overview, a month in review, a ranking with its totals), and pick the one intent that fits. The intent decides the layout, so never describe a layout of your own. For a single number use get_kpi_cards; for one table use list_orders.",
      inputSchema: z.object({
        intent: z
          .enum(DASHBOARD_INTENTS)
          .describe(`The screen to build. One of: ${INTENT_CHOICES}.`),
        month: z
          .string()
          .regex(/^\d{4}-\d{2}$/)
          .optional()
          .describe(
            "The month to review, as YYYY-MM, for month_review and recent_orders. Leave it out for the current month.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe(
            "How many rows for the chart and table parts. From 1 to 20; defaults to 5 (10 for recent_orders).",
          ),
      }),
      outputSchema: dashboardDataSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.dashboard } },
    },
    async ({ intent, month, limit }) => {
      const tenant = requireTenant();

      try {
        const data = await compose(tenant, {
          intent,
          month: month ?? currentMonth(),
          limit: limit ?? (intent === "recent_orders" ? 10 : 5),
        });

        return {
          content: [{ type: "text" as const, text: dashboardText(data) }],
          structuredContent: data,
        };
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "get_kpi_cards",
    {
      title: "Key numbers (KPI cards)",
      description:
        "Show this company's key numbers as a row of KPI cards: revenue, orders, units and average order value for a period. Use it for a short 'how are we doing?' answer, or when the user asks for one headline number. Use open_dashboard when the answer also needs a chart or a table.",
      inputSchema: z.object({
        period: z
          .enum(["this_month", "this_year", "all_time"])
          .optional()
          .describe("Which period the cards cover. Defaults to this_month."),
      }),
      outputSchema: kpiCardsSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.kpiCards } },
    },
    async ({ period }) => {
      const tenant = requireTenant();
      const chosen = period ?? "this_month";

      try {
        const totals = await forTenant(tenant, (query) => {
          if (chosen === "all_time") {
            return readTotals(query, TOTAL_SQL, [tenant.organizationId]);
          }
          if (chosen === "this_year") {
            return readTotals(query, YEAR_TOTAL_SQL, [
              tenant.organizationId,
              `${currentMonth()}-01`,
            ]);
          }
          return readTotals(query, MONTH_TOTAL_SQL, [
            tenant.organizationId,
            `${currentMonth()}-01`,
          ]);
        });

        const label =
          chosen === "all_time"
            ? "all time"
            : chosen === "this_year"
              ? String(Number(currentMonth().slice(0, 4)))
              : monthLabel(currentMonth());

        const items: Kpi[] = [
          ...salesKpis(totals, label),
          {
            label: "Units",
            value: String(totals.units),
            hint: `Average ${averageOrderValue(totals) ?? "—"} PKR per order`,
          },
        ];

        const data = {
          title: "At a glance",
          subtitle: `${label.charAt(0).toUpperCase()}${label.slice(1)}, this company only. Amounts in PKR.`,
          items,
          note: "Every number is a query result for the signed-in company. The average order value is revenue divided by orders.",
        };

        return {
          content: [
            {
              type: "text" as const,
              text: [
                `${data.title} (${label}).`,
                ...items.map((item) => `- ${item.label}: ${item.value}`),
                data.note,
              ].join("\n"),
            },
          ],
          structuredContent: data,
        };
      } catch (error) {
        return failure(error);
      }
    },
  );
}
