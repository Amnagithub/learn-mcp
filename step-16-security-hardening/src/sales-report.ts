/**
 * The year-end sales report, as data and pure functions.
 *
 * The Workflow in `sales-report-workflow.ts` reads a year of orders in pages,
 * then calls `summarizeSales` here. Keeping the arithmetic and the SQL in this
 * file means the Workflow steps stay short, and every rule that matters can be
 * tested without a database or a Workflow runtime.
 *
 * Every query takes the company from the tenant as `$1`. Nothing in this file
 * takes a company or a user id from a tool argument.
 */
import { forTenant } from "./db";
import type { TenantContext, TenantEnvelope } from "./tenant";
import { formatAmount, formatRows } from "./sales";

/** How many orders one page of the background read holds. */
export const REPORT_PAGE_SIZE = 200;

/**
 * The id of one run. It is also the Workflow instance id, so its shape has to
 * satisfy Workflows' instance-id rule: letters, digits, `-` and `_`.
 */
export function newReportRunId(): string {
  return `RPT-${crypto.randomUUID().toUpperCase()}`;
}

/** How many products and customers the finished report lists. */
export const REPORT_TOP_N = 5;

/** The step result stays small: twelve months and two top-five lists. */
export interface MonthlyTotal {
  month: string;
  orders: number;
  units: number;
  revenue: string;
}

export interface NamedTotal {
  name: string;
  units: number;
  revenue: string;
}

export interface ReportSummary {
  year: number;
  /** The last year in the range; equal to `year` for a one-year report. */
  throughYear: number;
  months: MonthlyTotal[];
  topProducts: NamedTotal[];
  topCustomers: NamedTotal[];
  totals: { orders: number; units: number; revenue: string };
}

/** The params a run carries. The envelope names the company and the starter. */
export interface ReportParams extends TenantEnvelope {
  year: number;
  /** The last year of the range. Absent means a one-year report. */
  throughYear?: number;
}

/** The event type `approve_report` sends. Letters, digits, `-` and `_` only. */
export const APPROVAL_EVENT = "report-approval";

/** Long enough for a report that waits over a weekend. */
export const APPROVAL_TIMEOUT = "7 days";

/**
 * The event type a `tasks/update` answer sends for a report covering more
 * than one year, after the user confirms or declines it.
 */
export const SCOPE_EVENT = "report-scope";

/** How long a task waits for that answer before it is cancelled. */
export const SCOPE_TIMEOUT = "1 hour";

export type ReportStatus =
  | "queued"
  | "reading"
  | "awaiting_scope"
  | "awaiting_approval"
  | "approved"
  | "published"
  | "refused"
  | "expired"
  | "cancelled"
  | "failed";

/** One page of orders, keyset-paged on `(order_date, order_id)`. */
export interface OrderPageRow {
  order_id: string;
  order_date: string;
}

/** One sold line, joined to its product and customer names. */
export interface LineRow {
  order_id: string;
  quantity: number;
  unit_price: string;
  product: string;
  customer: string;
}

/**
 * The page of orders to read next.
 *
 * A cursor of `null` starts at the beginning. The comparison is on the pair
 * `(order_date, order_id)`, so an order is never read twice and never skipped,
 * even when several orders share a date.
 */
export const ORDER_PAGE_SQL = `
  select o.order_id, o.order_date::text as order_date
    from public.orders o
   where o.org_id = $1
     and o.order_date >= $2::date
     and o.order_date < $3::date
     and ($4::date is null or (o.order_date, o.order_id) > ($4::date, $5))
   order by o.order_date, o.order_id
   limit $6
`;

/** Every line of the orders on one page, in one query (no N+1). */
export const PAGE_LINES_SQL = `
  select i.order_id,
         i.quantity,
         i.unit_price::text as unit_price,
         p.name as product,
         cu.name as customer
    from public.order_items i
    join public.orders o
      on o.org_id = i.org_id and o.order_id = i.order_id
    join public.products p
      on p.org_id = i.org_id and p.product_id = i.product_id
    join public.customers cu
      on cu.org_id = o.org_id and cu.customer_id = o.customer_id
   where i.org_id = $1
     and i.order_id = any($2::text[])
   order by i.order_id, i.line_no
`;

/**
 * Turns one run's orders and lines into the report.
 *
 * A report step saves only its return value, so the summary has to stay small.
 * The raw rows stay in the step's memory and are discarded when it finishes.
 *
 * A range of several years still gives one entry per calendar month, so a
 * client that reads `2026-01` always gets January of that year.
 */
export function summarizeSales(
  year: number,
  orders: readonly OrderPageRow[],
  lines: readonly LineRow[],
  throughYear: number = year,
): ReportSummary {
  const months = new Map<string, MonthlyTotal>();
  const products = new Map<string, NamedTotal>();
  const customers = new Map<string, NamedTotal>();

  for (let y = year; y <= throughYear; y += 1) {
    for (let index = 1; index <= 12; index += 1) {
      const month = `${y}-${String(index).padStart(2, "0")}`;
      months.set(month, { month, orders: 0, units: 0, revenue: "0.00" });
    }
  }

  // A line is attached to its order's month. An order with no lines still
  // counts as an order, because the page of orders is the unit of counting.
  const monthByOrder = new Map<string, string>();

  for (const order of orders) {
    const month = order.order_date.slice(0, 7);
    monthByOrder.set(order.order_id, month);
    const total = months.get(month);
    if (total) {
      total.orders += 1;
    }
  }

  for (const line of lines) {
    const month = monthByOrder.get(line.order_id);
    if (!month) {
      continue;
    }

    const revenue = Number(line.unit_price) * line.quantity;

    const monthly = months.get(month);
    if (monthly) {
      monthly.units += line.quantity;
      monthly.revenue = (Number(monthly.revenue) + revenue).toFixed(2);
    }

    addNamed(products, line.product, line.quantity, revenue);
    addNamed(customers, line.customer, line.quantity, revenue);
  }

  const totals = {
    orders: orders.length,
    units: [...months.values()].reduce((sum, month) => sum + month.units, 0),
    revenue: [...months.values()]
      .reduce((sum, month) => sum + Number(month.revenue), 0)
      .toFixed(2),
  };

  return {
    year,
    throughYear,
    months: [...months.values()],
    topProducts: rank(products),
    topCustomers: rank(customers),
    totals,
  };
}

function addNamed(
  into: Map<string, NamedTotal>,
  name: string,
  units: number,
  revenue: number,
): void {
  const current = into.get(name);
  if (current) {
    current.units += units;
    current.revenue = (Number(current.revenue) + revenue).toFixed(2);
    return;
  }
  into.set(name, { name, units, revenue: revenue.toFixed(2) });
}

function rank(values: Map<string, NamedTotal>): NamedTotal[] {
  return [...values.values()]
    .sort((a, b) => Number(b.revenue) - Number(a.revenue) || a.name.localeCompare(b.name))
    .slice(0, REPORT_TOP_N);
}

/**
 * Reads a range of sales, one page of orders at a time, and returns the summary.
 *
 * Each page runs in its own tenant transaction, so a long read never holds one
 * connection open and the company is set on every page.
 */
export async function collectSalesRange(
  tenant: TenantContext,
  year: number,
  throughYear: number = year,
): Promise<ReportSummary> {
  const from = `${year}-01-01`;
  const to = `${throughYear + 1}-01-01`;

  const orders: OrderPageRow[] = [];
  const lines: LineRow[] = [];

  let lastDate: string | null = null;
  let lastId = "";

  for (;;) {
    const cursorDate: string | null = lastDate;
    const cursorId: string = lastId;

    const page: { rows: OrderPageRow[]; lines: LineRow[] } = await forTenant(
      tenant,
      async (query): Promise<{ rows: OrderPageRow[]; lines: LineRow[] }> => {
        const rows = await query<OrderPageRow>(ORDER_PAGE_SQL, [
          tenant.organizationId,
          from,
          to,
          cursorDate,
          cursorId,
          REPORT_PAGE_SIZE,
        ]);

        if (rows.length === 0) {
          return { rows, lines: [] as LineRow[] };
        }

        const pageLines = await query<LineRow>(PAGE_LINES_SQL, [
          tenant.organizationId,
          rows.map((row: OrderPageRow) => row.order_id),
        ]);

        return { rows, lines: pageLines };
      },
    );

    if (page.rows.length === 0) {
      break;
    }

    orders.push(...page.rows);
    lines.push(...page.lines);

    const last = page.rows[page.rows.length - 1];
    if (!last) {
      break;
    }
    lastDate = last.order_date;
    lastId = last.order_id;

    if (page.rows.length < REPORT_PAGE_SIZE) {
      break;
    }
  }

  return summarizeSales(year, orders, lines, throughYear);
}

/**
 * How many orders a range covers, without reading them.
 *
 * The Workflow asks this before a multi-year report runs, so the confirmation
 * form can state the size instead of guessing it.
 */
export async function countRangeOrders(
  tenant: TenantContext,
  year: number,
  throughYear: number,
): Promise<number> {
  return forTenant(tenant, async (query) => {
    const rows = await query<{ orders: number }>(
      `select count(*)::int as orders
         from public.orders
        where org_id = $1
          and order_date >= $2::date
          and order_date < $3::date`,
      [tenant.organizationId, `${year}-01-01`, `${throughYear + 1}-01-01`],
    );
    return rows[0]?.orders ?? 0;
  });
}

// ---------------------------------------------------------------------------
// The stored report.
// ---------------------------------------------------------------------------

export interface ReportRow {
  run_id: string;
  year: number;
  through_year: number | null;
  status: ReportStatus;
  current_step: string;
  requested_by: string;
  approved_by: string | null;
  scope_orders: number | null;
  summary: ReportSummary | null;
  total_orders: number;
  total_units: number;
  total_revenue: string;
  error: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

/** Records a new run as soon as the tool starts it, so a status call finds it. */
export async function insertQueuedReport(
  tenant: TenantContext,
  runId: string,
  year: number,
  throughYear: number = year,
): Promise<void> {
  await forTenant(tenant, async (query) => {
    await query(
      `insert into public.sales_reports
         (org_id, run_id, year, through_year, status, current_step, requested_by)
       values ($1, $2, $3, $4, 'queued', 'queued', $5)
       on conflict (org_id, run_id) do nothing`,
      [tenant.organizationId, runId, year, throughYear, tenant.userId],
    );
  });
}

/**
 * Saves the computed report. This is an upsert keyed by the run, so a step that
 * is retried writes the same row instead of a second partial report.
 */
export async function saveReport(
  tenant: TenantContext,
  runId: string,
  summary: ReportSummary,
  requestedBy: string,
): Promise<void> {
  await forTenant(tenant, async (query) => {
    await query(
      `insert into public.sales_reports
         (org_id, run_id, year, through_year, status, current_step, requested_by,
          summary, total_orders, total_units, total_revenue)
       values ($1, $2, $3, $4, 'awaiting_approval', 'awaiting_approval', $5,
               $6::jsonb, $7, $8, $9)
       on conflict (org_id, run_id) do update
         set status = 'awaiting_approval',
             current_step = 'awaiting_approval',
             requested_by = excluded.requested_by,
             through_year = excluded.through_year,
             summary = excluded.summary,
             total_orders = excluded.total_orders,
             total_units = excluded.total_units,
             total_revenue = excluded.total_revenue,
             error = null,
             updated_at = now()`,
      [
        tenant.organizationId,
        runId,
        summary.year,
        summary.throughYear,
        requestedBy,
        JSON.stringify(summary),
        summary.totals.orders,
        summary.totals.units,
        summary.totals.revenue,
      ],
    );
  });
}

/**
 * Moves a run to terminal (or waiting) state with a reason when it is refused.
 *
 * `scope_orders` is written beside the status so the `tasks/get` answer can
 * state the size in its confirmation form without counting again.
 */
export async function setReportState(
  tenant: TenantContext,
  runId: string,
  status: ReportStatus,
  currentStep: string,
  reason: string | null = null,
  scopeOrders: number | null = null,
): Promise<void> {
  await forTenant(tenant, async (query) => {
    await query(
      `update public.sales_reports
          set status = $3,
              current_step = $4,
              error = $5,
              scope_orders = coalesce($6, scope_orders),
              published_at = case when $3 = 'published' then now() else published_at end,
              updated_at = now()
        where org_id = $1 and run_id = $2`,
      [tenant.organizationId, runId, status, currentStep, reason, scopeOrders],
    );
  });
}

export async function readReport(
  tenant: TenantContext,
  runId: string,
): Promise<ReportRow | null> {
  return forTenant(tenant, async (query) => {
    const rows = await query<ReportRow>(
      `select run_id, year, through_year, status, current_step, requested_by, approved_by,
              scope_orders, summary, total_orders, total_units, total_revenue::text as total_revenue,
              error, created_at::text as created_at, updated_at::text as updated_at,
              published_at::text as published_at
         from public.sales_reports
        where org_id = $1 and run_id = $2
        limit 1`,
      [tenant.organizationId, runId],
    );
    return rows[0] ?? null;
  });
}

/** Records who approved, only while the run is still waiting. */
export async function recordApproval(
  tenant: TenantContext,
  runId: string,
  approverId: string,
): Promise<boolean> {
  return forTenant(tenant, async (query) => {
    const rows = await query<{ run_id: string }>(
      `update public.sales_reports
          set approved_by = $3, current_step = 'approved', updated_at = now()
        where org_id = $1 and run_id = $2
          and status = 'awaiting_approval' and approved_by is null
      returning run_id`,
      [tenant.organizationId, runId, approverId],
    );
    return rows.length > 0;
  });
}

/**
 * Undoes a recorded approval whose event could not be delivered.
 *
 * Without this, a failed `sendEvent` would leave the run marked approved but
 * still waiting, and no other admin could approve it.
 */
export async function releaseApproval(
  tenant: TenantContext,
  runId: string,
): Promise<void> {
  await forTenant(tenant, async (query) => {
    await query(
      `update public.sales_reports
          set approved_by = null, current_step = 'awaiting_approval', updated_at = now()
        where org_id = $1 and run_id = $2
          and status = 'awaiting_approval' and approved_by is not null`,
      [tenant.organizationId, runId],
    );
  });
}

// ---------------------------------------------------------------------------
// Authority at publish time.
// ---------------------------------------------------------------------------

/**
 * Why publishing must stop, or null when it may go ahead.
 *
 * A run can wait days for approval, so the rights are checked again at the
 * moment of the consequential action: the approver must still be an admin and
 * the person who started the report must still be a member. This is a pure
 * function so the rule can be tested without a database.
 */
export function publishRefusal(input: {
  approver: "admin" | "member" | null;
  starter: "admin" | "member" | null;
}): string | null {
  if (!input.starter) {
    return "The user who started this report is no longer a member of the company, so nothing was published.";
  }
  if (!input.approver) {
    return "The approver is no longer a member of the company, so nothing was published.";
  }
  if (input.approver !== "admin") {
    return "The approver is no longer an admin of the company, so nothing was published.";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Text the model reads.
// ---------------------------------------------------------------------------

const STATUS_LABELS: Record<ReportStatus, string> = {
  queued: "queued (waiting to start)",
  reading: "reading the orders",
  awaiting_scope: "waiting for you to confirm the report's size",
  awaiting_approval: "waiting for an admin's approval",
  approved: "approved, publishing",
  published: "published",
  refused: "refused (nothing was published)",
  expired: "expired (no approval in time, nothing was published)",
  cancelled: "cancelled (nothing was published)",
  failed: "failed (nothing was published)",
};

export function statusLabel(status: ReportStatus | string): string {
  return STATUS_LABELS[status as ReportStatus] ?? status;
}

export function isFinished(status: ReportStatus | string): boolean {
  return (
    status === "published" ||
    status === "refused" ||
    status === "expired" ||
    status === "cancelled" ||
    status === "failed"
  );
}

/** The plain-text half of `get_report_status`. */
export function reportStatusText(
  report: ReportRow,
  workflow: { status: string; error?: { name: string; message: string } } | null,
): string {
  const lines = [
    `Report ${report.run_id} for ${reportRange(report)}: ${statusLabel(report.status)}.`,
    `Rows: ${report.total_orders} order(s), ${report.total_units} unit(s), ${formatAmount(report.total_revenue)} PKR so far.`,
  ];

  if (report.current_step !== report.status) {
    lines.push(`Current step: ${report.current_step}.`);
  }

  if (report.approved_by) {
    lines.push(`Approved by user ${report.approved_by}.`);
  }

  if (report.error) {
    lines.push(`Reason: ${report.error}`);
  }

  if (workflow?.error) {
    lines.push(`The run stopped with: ${workflow.error.message}`);
  }

  if (report.summary) {
    lines.push("", reportSummaryText(report.summary));
  }

  if (report.status === "awaiting_scope") {
    lines.push(
      "",
      "This report covers more than one year. Confirm or decline it in the app; nothing is read until you do.",
    );
  }

  if (report.status === "awaiting_approval") {
    lines.push("", "An admin can publish it with approve_report.");
  }

  if (isFinished(report.status)) {
    lines.push("", "This run has finished; start a new report to try again.");
  }

  return lines.join("\n");
}

/** `2026` for one year, `2026-2027` for a range. */
export function reportRange(report: { year: number; through_year?: number | null }): string {
  const through = report.through_year ?? report.year;
  return through === report.year ? `${report.year}` : `${report.year}-${through}`;
}

/** jsonb arrives parsed from `pg`, but a string is accepted too. */
export function parseReportSummary(
  value: ReportSummary | string | null,
): ReportSummary | null {
  if (!value) {
    return null;
  }
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as ReportSummary;
    } catch {
      return null;
    }
  }
  return value;
}

/** The report itself, small enough for one tool answer. */
export function reportSummaryText(summary: ReportSummary): string {
  const range =
    summary.throughYear === summary.year
      ? `${summary.year}`
      : `${summary.year}-${summary.throughYear}`;

  return [
    `Sales report for ${range}: ${summary.totals.orders} order(s), ${summary.totals.units} unit(s), ${formatAmount(summary.totals.revenue)} PKR.`,
    "",
    "By month:",
    formatRows(summary.months),
    "",
    "Top products:",
    formatRows(summary.topProducts),
    "",
    "Top customers:",
    formatRows(summary.topCustomers),
  ].join("\n");
}

/** A row value after `pg` has parsed it. */
export type { TenantQuery } from "./db";
