import { describe, expect, it } from "vitest";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  isFinished,
  newReportRunId,
  publishRefusal,
  reportStatusText,
  summarizeSales,
  type LineRow,
  type OrderPageRow,
  type ReportRow,
} from "../src/sales-report";

const ORDERS: OrderPageRow[] = [
  { order_id: "SO-1", order_date: "2026-01-10" },
  { order_id: "SO-2", order_date: "2026-01-11" },
  { order_id: "SO-3", order_date: "2026-02-05" },
];

const LINES: LineRow[] = [
  { order_id: "SO-1", quantity: 2, unit_price: "100.00", product: "Lamp", customer: "Acme" },
  { order_id: "SO-1", quantity: 1, unit_price: "50.00", product: "Shade", customer: "Acme" },
  { order_id: "SO-2", quantity: 1, unit_price: "100.00", product: "Lamp", customer: "Beta" },
  { order_id: "SO-3", quantity: 5, unit_price: "20.00", product: "Bulb", customer: "Acme" },
];

describe("the report's arithmetic", () => {
  it("always has twelve months, even when a month sold nothing", () => {
    const summary = summarizeSales(2026, [], []);

    expect(summary.months).toHaveLength(12);
    expect(summary.months[0]?.month).toBe("2026-01");
    expect(summary.months[11]?.month).toBe("2026-12");
    expect(summary.totals).toEqual({ orders: 0, units: 0, revenue: "0.00" });
  });

  it("totals orders, units and revenue by month", () => {
    const summary = summarizeSales(2026, ORDERS, LINES);

    const january = summary.months.find((month) => month.month === "2026-01");
    const february = summary.months.find((month) => month.month === "2026-02");

    expect(january).toEqual({ month: "2026-01", orders: 2, units: 4, revenue: "350.00" });
    expect(february).toEqual({ month: "2026-02", orders: 1, units: 5, revenue: "100.00" });
    expect(summary.totals).toEqual({ orders: 3, units: 9, revenue: "450.00" });
  });

  it("ranks the top products and customers by revenue", () => {
    const summary = summarizeSales(2026, ORDERS, LINES);

    expect(summary.topProducts).toEqual([
      { name: "Lamp", units: 3, revenue: "300.00" },
      { name: "Bulb", units: 5, revenue: "100.00" },
      { name: "Shade", units: 1, revenue: "50.00" },
    ]);
    expect(summary.topCustomers).toEqual([
      { name: "Acme", units: 8, revenue: "350.00" },
      { name: "Beta", units: 1, revenue: "100.00" },
    ]);
  });

  it("counts an order with no lines as an order, and no revenue", () => {
    const summary = summarizeSales(
      2026,
      [{ order_id: "SO-9", order_date: "2026-03-01" }],
      [],
    );

    const march = summary.months.find((month) => month.month === "2026-03");
    expect(march).toEqual({ month: "2026-03", orders: 1, units: 0, revenue: "0.00" });
  });
});

describe("authority at publish time", () => {
  it("publishes when the approver is still an admin and the starter still a member", () => {
    expect(publishRefusal({ approver: "admin", starter: "member" })).toBeNull();
  });

  it("refuses when the starter has left the company", () => {
    expect(publishRefusal({ approver: "admin", starter: null })).toMatch(/no longer a member/);
  });

  it("refuses when the approver has left the company", () => {
    expect(publishRefusal({ approver: null, starter: "admin" })).toMatch(/approver is no longer/);
  });

  it("refuses when the approver was demoted to member", () => {
    expect(publishRefusal({ approver: "member", starter: "admin" })).toMatch(/no longer an admin/);
  });
});

describe("run ids and the approval event", () => {
  it("makes an id that Workflows accepts as an instance id", () => {
    const id = newReportRunId();
    expect(id).toMatch(/^RPT-[0-9A-F-]{36}$/);
  });

  it("uses an event type made of allowed characters", () => {
    expect(APPROVAL_EVENT).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(APPROVAL_TIMEOUT).toBe("7 days");
  });
});

describe("the status text", () => {
  const base: ReportRow = {
    run_id: "RPT-1",
    year: 2026,
    through_year: null,
    status: "awaiting_approval",
    current_step: "awaiting_approval",
    requested_by: "user-1",
    approved_by: null,
    scope_orders: null,
    summary: null,
    total_orders: 3,
    total_units: 9,
    total_revenue: "450.00",
    error: null,
    created_at: "2026-12-15T00:00:00Z",
    updated_at: "2026-12-15T00:00:00Z",
    published_at: null,
  };

  it("tells the model who can finish a waiting run", () => {
    const text = reportStatusText(base, { status: "waiting" });
    expect(text).toContain("waiting for an admin's approval");
    expect(text).toContain("approve_report");
    expect(text).toContain("450.00");
  });

  it("reports a failed run's error and that it has finished", () => {
    const text = reportStatusText(
      { ...base, status: "failed", current_step: "reading", error: "Neon timeout" },
      { status: "errored", error: { name: "Error", message: "Neon timeout" } },
    );

    expect(text).toContain("Neon timeout");
    expect(text).toContain("finished");
  });

  it("knows which statuses are terminal", () => {
    expect(isFinished("published")).toBe(true);
    expect(isFinished("expired")).toBe(true);
    expect(isFinished("awaiting_approval")).toBe(false);
  });
});
