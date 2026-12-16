/**
 * The generative-UI map: which approved parts a user's intent turns into.
 *
 * The model does not write a screen. It picks one intent from the list below,
 * the server asks Neon (and, where the intent needs them, the user's Durable
 * Object and the queue's import records) for the numbers, and the dashboard
 * widget draws the parts in the order this table gives. That is what keeps a
 * generated screen safe and predictable: the library is fixed and described,
 * and the intent chooses from it.
 *
 * Everything here that is not a query is pure, so `test/dashboard.test.ts` can
 * check the map without a database.
 */
import { z } from "zod";

export const DASHBOARD_INTENTS = [
  "sales_overview",
  "month_review",
  "top_products",
  "best_customers",
  "recent_orders",
  "category_breakdown",
  "order_entry",
  "pending_imports",
  "draft_and_imports",
  "report_status",
] as const;

export type DashboardIntent = (typeof DASHBOARD_INTENTS)[number];

/** The parts the widget library can draw. Nothing else may appear. */
export const DASHBOARD_PART_TYPES = [
  "kpis",
  "chart",
  "table",
  "report",
  "form",
] as const;

export type DashboardPartType = (typeof DASHBOARD_PART_TYPES)[number];

export interface IntentSpec {
  title: string;
  /** One line for the tool's enum description, written for the model. */
  description: string;
  /** The parts this intent puts on screen, in order. */
  parts: DashboardPartType[];
}

export const INTENT_SPECS: Record<DashboardIntent, IntentSpec> = {
  sales_overview: {
    title: "Sales overview",
    description:
      "the big picture: revenue, orders and average order value, revenue by month, and the newest orders",
    parts: ["kpis", "chart", "table"],
  },
  month_review: {
    title: "Month review",
    description:
      "one month in detail: its totals, its products and that month's orders",
    parts: ["kpis", "chart", "table"],
  },
  top_products: {
    title: "Top products",
    description: "the products that earned the most, ranked",
    parts: ["kpis", "chart", "table"],
  },
  best_customers: {
    title: "Best customers",
    description: "the customers who spent the most, ranked",
    parts: ["chart", "table"],
  },
  recent_orders: {
    title: "Recent orders",
    description: "the newest orders, with a few totals beside them",
    parts: ["kpis", "table"],
  },
  category_breakdown: {
    title: "Revenue by category",
    description: "how revenue splits across product categories",
    parts: ["chart", "table"],
  },
  order_entry: {
    title: "Order entry",
    description:
      "an order form a person fills in themselves; submitting it calls create_order",
    parts: ["form"],
  },
  pending_imports: {
    title: "Pending imports",
    description: "recent bulk order imports and how they are going",
    parts: ["kpis", "table"],
  },
  draft_and_imports: {
    title: "My draft and imports",
    description:
      "the signed-in user's draft order beside the company's recent imports",
    parts: ["kpis", "table"],
  },
  report_status: {
    title: "Sales reports",
    description: "recent sales-report runs and the newest run's progress",
    parts: ["report", "table"],
  },
};

/** The enum description the tool gives the model, one line per intent. */
export const INTENT_CHOICES = DASHBOARD_INTENTS.map(
  (intent) => `${intent} (${INTENT_SPECS[intent].description})`,
).join("; ");

/* -------------------------------------------------------------------------- */
/* The shape of a composed screen                                             */
/* -------------------------------------------------------------------------- */

export const kpiSchema = z.object({
  label: z.string(),
  value: z.string(),
  hint: z.string().optional(),
});

export const chartRowSchema = z.object({
  label: z.string(),
  value: z.number(),
  secondary: z.string().optional(),
});

export const tableColumnSchema = z.object({
  key: z.string(),
  header: z.string(),
  numeric: z.boolean().optional(),
});

const cellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const tableRowSchema = z.record(z.string(), cellSchema);

const reportSectionSchema = z.object({
  status: z.string(),
  stages: z.array(z.string()),
  reached: z.number(),
  totals: z.object({
    orders: z.number(),
    units: z.number(),
    revenue: z.string(),
  }),
  months: z
    .array(
      z.object({
        month: z.string(),
        orders: z.number(),
        units: z.number(),
        revenue: z.string(),
      }),
    )
    .optional(),
  topProducts: z
    .array(z.object({ name: z.string(), units: z.number(), revenue: z.string() }))
    .optional(),
  topCustomers: z
    .array(z.object({ name: z.string(), units: z.number(), revenue: z.string() }))
    .optional(),
  error: z.string().nullable().optional(),
});

const formSectionSchema = z.object({
  customers: z.array(z.string()),
  products: z.array(z.object({ name: z.string(), unitPrice: z.string() })),
  note: z.string(),
});

/**
 * A section is a discriminated union on `type`, so the server can only send a
 * part the library draws. The widget's default branch still falls back to text,
 * which is the belt to this schema's braces.
 */
export const dashboardSectionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("kpis"),
    title: z.string(),
    subtitle: z.string().optional(),
    note: z.string().optional(),
    items: z.array(kpiSchema),
  }),
  z.object({
    type: z.literal("chart"),
    title: z.string(),
    subtitle: z.string().optional(),
    note: z.string().optional(),
    rows: z.array(chartRowSchema),
  }),
  z.object({
    type: z.literal("table"),
    title: z.string(),
    subtitle: z.string().optional(),
    note: z.string().optional(),
    columns: z.array(tableColumnSchema),
    table: z.array(tableRowSchema),
  }),
  z.object({
    type: z.literal("report"),
    title: z.string(),
    subtitle: z.string().optional(),
    note: z.string().optional(),
    report: reportSectionSchema,
  }),
  z.object({
    type: z.literal("form"),
    title: z.string(),
    subtitle: z.string().optional(),
    note: z.string().optional(),
    form: formSectionSchema,
  }),
]);

export const dashboardDataSchema = z.object({
  intent: z.enum(DASHBOARD_INTENTS),
  title: z.string(),
  subtitle: z.string(),
  note: z.string(),
  sections: z.array(dashboardSectionSchema),
});

export const kpiCardsSchema = z.object({
  title: z.string(),
  subtitle: z.string(),
  items: z.array(kpiSchema),
  note: z.string(),
});

export type DashboardSection = z.infer<typeof dashboardSectionSchema>;
export type DashboardData = z.infer<typeof dashboardDataSchema>;
export type Kpi = z.infer<typeof kpiSchema>;
export type ChartRow = z.infer<typeof chartRowSchema>;
export type TableColumn = z.infer<typeof tableColumnSchema>;
export type TableRow = z.infer<typeof tableRowSchema>;
export type ReportSection = z.infer<typeof reportSectionSchema>;
export type FormSection = z.infer<typeof formSectionSchema>;

/* -------------------------------------------------------------------------- */
/* The report part                                                            */
/* -------------------------------------------------------------------------- */

/** The stages a sales-report run passes, in order. */
export const REPORT_STAGES = [
  "Queued",
  "Reading",
  "Awaiting approval",
  "Publishing",
  "Finished",
] as const;

/** The raw statuses that mean each stage, so a run can be placed on the list. */
const REPORT_STAGE_MATCHES: string[][] = [
  ["queued"],
  ["reading", "awaiting_scope"],
  ["awaiting_approval", "approved"],
  ["approved"],
  ["published", "refused", "expired", "cancelled", "failed"],
];

/** Which stage (0-based) a report status has reached. */
export function reportStageIndex(status: string): number {
  let reached = 0;
  REPORT_STAGE_MATCHES.forEach((matches, index) => {
    if (matches.includes(status)) reached = Math.max(reached, index);
  });
  return reached;
}

/** `2026-12` as `December 2026`, for a card's label. */
export function monthLabel(month: string): string {
  const [year, monthNumber] = month.split("-").map(Number);
  if (!year || !monthNumber) return month;
  const name = new Date(Date.UTC(year, monthNumber - 1, 1)).toLocaleString(
    "en",
    { month: "long", timeZone: "UTC" },
  );
  return `${name} ${year}`;
}

/** The first and last day of a month, as Postgres dates. */
export function monthBounds(month: string): { from: string; to: string } {
  const [year, monthNumber] = month.split("-").map(Number);
  if (!year || !monthNumber) {
    const today = new Date().toISOString().slice(0, 10);
    return { from: today, to: today };
  }
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const padded = String(monthNumber).padStart(2, "0");
  return {
    from: `${year}-${padded}-01`,
    to: `${year}-${padded}-${String(lastDay).padStart(2, "0")}`,
  };
}

/* -------------------------------------------------------------------------- */
/* Builders: pure helpers the tools use                                       */
/* -------------------------------------------------------------------------- */

/** Totals for one period, as the KPI queries return them. */
export interface Totals {
  orders: number;
  units: number;
  revenue: string;
}

/** The average order value, or null when there are no orders. */
export function averageOrderValue(totals: Totals): string | null {
  const orders = Number(totals.orders);
  if (!Number.isFinite(orders) || orders <= 0) return null;
  return (Number(totals.revenue) / orders).toFixed(2);
}

/** The KPI part: totals, with the average order value as its own card. */
export function salesKpis(
  totals: Totals,
  periodLabel: string,
): Kpi[] {
  const average = averageOrderValue(totals);

  return [
    {
      label: `Revenue (${periodLabel})`,
      value: totals.revenue,
      hint: "PKR",
    },
    {
      label: `Orders (${periodLabel})`,
      value: String(totals.orders),
      hint: `${totals.units} unit${totals.units === 1 ? "" : "s"}`,
    },
    {
      label: "Average order value",
      value: average ?? "—",
      hint: "PKR",
    },
  ];
}

/** The chart part: rows already ordered by the SQL. */
export function chartSection(input: {
  title: string;
  subtitle?: string;
  note?: string;
  rows: ChartRow[];
}): DashboardSection {
  return {
    type: "chart",
    title: input.title,
    ...(input.subtitle ? { subtitle: input.subtitle } : {}),
    ...(input.note ? { note: input.note } : {}),
    rows: input.rows,
  };
}

/** The KPI part as the layout expects it. */
export function kpiSection(input: {
  title: string;
  subtitle?: string;
  note?: string;
  items: Kpi[];
}): DashboardSection {
  return {
    type: "kpis",
    title: input.title,
    ...(input.subtitle ? { subtitle: input.subtitle } : {}),
    ...(input.note ? { note: input.note } : {}),
    items: input.items,
  };
}

/** The table part as the layout expects it. */
export function tableSection(input: {
  title: string;
  subtitle?: string;
  note?: string;
  columns: TableColumn[];
  rows: TableRow[];
}): DashboardSection {
  return {
    type: "table",
    title: input.title,
    ...(input.subtitle ? { subtitle: input.subtitle } : {}),
    ...(input.note ? { note: input.note } : {}),
    columns: input.columns,
    table: input.rows,
  };
}

/**
 * The text a client without widgets shows. It names each part and its headline
 * number, so the answer is still useful as plain text.
 */
export function dashboardText(data: DashboardData): string {
  const lines = [`${data.title}. ${data.subtitle}`];

  for (const section of data.sections) {
    if (section.type === "kpis") {
      lines.push(
        `${section.title}: ${section.items
          .map((item) => `${item.label} ${item.value}`)
          .join(", ")}.`,
      );
    } else if (section.type === "chart") {
      const top = section.rows
        .slice(0, 3)
        .map((row) => `${row.label} ${row.value}`)
        .join(", ");
      lines.push(
        section.rows.length === 0
          ? `${section.title}: no rows.`
          : `${section.title}: ${top}${section.rows.length > 3 ? ", …" : ""}.`,
      );
    } else if (section.type === "table") {
      lines.push(`${section.title}: ${section.table.length} row(s).`);
    } else if (section.type === "report") {
      lines.push(
        `${section.title}: ${section.report.status}, ${section.report.totals.orders} order(s), ${section.report.totals.revenue} PKR.`,
      );
    } else if (section.type === "form") {
      lines.push(
        `${section.title}: ${section.form.customers.length} customer(s) and ${section.form.products.length} product(s) ready to fill in.`,
      );
    }
  }

  lines.push(data.note);
  return lines.join("\n");
}
