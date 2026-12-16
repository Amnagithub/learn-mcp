import { describe, expect, it } from "vitest";
import {
  DASHBOARD_INTENTS,
  DASHBOARD_PART_TYPES,
  INTENT_CHOICES,
  INTENT_SPECS,
  REPORT_STAGES,
  averageOrderValue,
  chartSection,
  dashboardDataSchema,
  dashboardSectionSchema,
  dashboardText,
  kpiSection,
  monthBounds,
  monthLabel,
  reportStageIndex,
  salesKpis,
  tableSection,
  type DashboardData,
  type DashboardIntent,
} from "../src/dashboard";

/**
 * The dashboard's rules without a database: the intent map is complete, the
 * layout can only contain approved parts, and the pure helpers do the
 * arithmetic the screen shows.
 */

describe("the intent map", () => {
  it("has a specification for every intent and no extras", () => {
    for (const intent of DASHBOARD_INTENTS) {
      expect(INTENT_SPECS[intent].title.length).toBeGreaterThan(0);
      expect(INTENT_SPECS[intent].description.length).toBeGreaterThan(0);
    }

    expect(Object.keys(INTENT_SPECS).sort()).toEqual(
      [...DASHBOARD_INTENTS].sort(),
    );
  });

  it("maps ten intents, each to at least one approved part", () => {
    expect(DASHBOARD_INTENTS.length).toBe(10);

    for (const intent of DASHBOARD_INTENTS) {
      const parts = INTENT_SPECS[intent].parts;
      expect(parts.length).toBeGreaterThan(0);

      for (const part of parts) {
        expect(DASHBOARD_PART_TYPES).toContain(part);
      }
    }
  });

  it("gives the model one line per intent", () => {
    for (const intent of DASHBOARD_INTENTS) {
      expect(INTENT_CHOICES).toContain(intent);
    }
  });

  it("names the widget library in every part it can emit", () => {
    const emitted = new Set(
      DASHBOARD_INTENTS.flatMap((intent) => INTENT_SPECS[intent].parts),
    );
    for (const part of emitted) {
      expect(DASHBOARD_PART_TYPES).toContain(part);
    }
  });
});

describe("the KPI arithmetic", () => {
  it("divides revenue by orders for the average", () => {
    expect(
      averageOrderValue({ orders: 4, units: 10, revenue: "1000.00" }),
    ).toBe("250.00");
  });

  it("returns null rather than dividing by zero", () => {
    expect(averageOrderValue({ orders: 0, units: 0, revenue: "0.00" })).toBeNull();
  });

  it("puts the period in the labels, so two cards cannot be confused", () => {
    const cards = salesKpis(
      { orders: 2, units: 5, revenue: "500.00" },
      "March 2026",
    );
    expect(cards[0]?.label).toContain("March 2026");
    expect(cards[1]?.label).toContain("March 2026");
    expect(cards[2]?.label).toBe("Average order value");
  });
});

describe("the report stage", () => {
  it("places every status on the five-stage list", () => {
    expect(REPORT_STAGES.length).toBe(5);
    expect(reportStageIndex("queued")).toBe(0);
    expect(reportStageIndex("reading")).toBe(1);
    expect(reportStageIndex("awaiting_approval")).toBe(2);
    expect(reportStageIndex("approved")).toBe(3);
    expect(reportStageIndex("published")).toBe(4);
    expect(reportStageIndex("failed")).toBe(4);
  });
});

describe("the month helpers", () => {
  it("labels a month in words", () => {
    expect(monthLabel("2026-03")).toBe("March 2026");
    expect(monthLabel("2026-12")).toBe("December 2026");
  });

  it("knows the last day of a month, including February in a leap year", () => {
    expect(monthBounds("2026-02")).toEqual({
      from: "2026-02-01",
      to: "2026-02-28",
    });
    expect(monthBounds("2028-02").to).toBe("2028-02-29");
    expect(monthBounds("2026-12").to).toBe("2026-12-31");
  });
});

describe("the layout schema", () => {
  const kpis = kpiSection({
    title: "At a glance",
    items: [{ label: "Revenue", value: "100.00" }],
  });

  const chart = chartSection({
    title: "Revenue by month",
    rows: [{ label: "2026-01", value: 100 }],
  });

  const table = tableSection({
    title: "Orders",
    columns: [{ key: "order", header: "Order" }],
    rows: [{ order: "PO-1" }],
  });

  it("accepts the three parts the tests build", () => {
    for (const section of [kpis, chart, table]) {
      expect(dashboardSectionSchema.safeParse(section).success).toBe(true);
    }
  });

  it("refuses a part the library does not draw", () => {
    const raw = { type: "html", title: "Anything", html: "<b>hi</b>" };
    expect(dashboardSectionSchema.safeParse(raw).success).toBe(false);
  });

  it("refuses a screen whose intent is not on the list", () => {
    const data = {
      intent: "make_it_look_nice",
      title: "x",
      subtitle: "x",
      note: "x",
      sections: [kpis],
    };
    expect(dashboardDataSchema.safeParse(data).success).toBe(false);
  });

  it("accepts a whole composed screen", () => {
    const data: DashboardData = {
      intent: "sales_overview",
      title: "Sales overview",
      subtitle: "This company only.",
      note: "Every number came from a tool.",
      sections: [kpis, chart, table],
    };

    const parsed = dashboardDataSchema.safeParse(data);
    expect(parsed.success).toBe(true);
  });
});

describe("the plain-text fallback", () => {
  it("names each part and its headline number", () => {
    const data: DashboardData = {
      intent: "sales_overview",
      title: "Sales overview",
      subtitle: "This company only.",
      note: "Every number came from a tool.",
      sections: [
        kpiSection({
          title: "At a glance",
          items: [{ label: "Revenue (all time)", value: "1000.00" }],
        }),
        chartSection({
          title: "Revenue by month",
          rows: [
            { label: "2026-01", value: 600 },
            { label: "2026-02", value: 400 },
          ],
        }),
        tableSection({
          title: "Newest orders",
          columns: [{ key: "order", header: "Order" }],
          rows: [{ order: "PO-1" }, { order: "PO-2" }],
        }),
      ],
    };

    const text = dashboardText(data);
    expect(text).toContain("Sales overview");
    expect(text).toContain("Revenue (all time) 1000.00");
    expect(text).toContain("2026-01 600");
    expect(text).toContain("Newest orders: 2 row(s)");
    expect(text).toContain(data.note);
  });
});

describe("the intents that draw from more than Neon", () => {
  it("keeps the form intent to the form part", () => {
    expect(INTENT_SPECS.order_entry.parts).toEqual(["form"]);
  });

  it("documents the draft and the imports together", () => {
    const intent: DashboardIntent = "draft_and_imports";
    expect(INTENT_SPECS[intent].parts).toContain("table");
    expect(INTENT_SPECS[intent].description).toContain("draft");
  });
});
