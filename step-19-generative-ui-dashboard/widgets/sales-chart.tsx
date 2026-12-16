/**
 * Sales chart widget, linked to `get_sales_summary`.
 *
 * The chart is one part (`BarChart` in parts.tsx): a horizontal bar per row,
 * scaled to the largest revenue in the result, with every label and value also
 * present as text.
 */
import { createRoot } from "react-dom/client";
import { errorText, readData, startWidget, useToolResult } from "./shared";
import { installStyles } from "./styles";
import { BarChart, Section, type ChartRow } from "./parts";

installStyles();

startWidget("StockroomSalesChart");

type Value = string | number | boolean | null;

interface ChartData {
  groupBy: "month" | "product" | "customer";
  question: string;
  rows: Array<Record<string, Value>>;
  rowCount: number;
  note: string;
}

const LABEL_KEY: Record<ChartData["groupBy"], string> = {
  month: "month",
  product: "product",
  customer: "customer",
};

const TITLES: Record<ChartData["groupBy"], string> = {
  month: "Revenue by month",
  product: "Top products by revenue",
  customer: "Best customers by revenue",
};

function secondary(row: Record<string, Value>): string | undefined {
  if (typeof row.orders === "number") {
    return `${row.orders} order${row.orders === 1 ? "" : "s"}`;
  }
  if (typeof row.units === "number") {
    return `${row.units} unit${row.units === 1 ? "" : "s"}`;
  }
  return undefined;
}

function SalesChart(): React.ReactElement {
  const result = useToolResult();

  if (result?.isError) {
    return (
      <Section title="Sales">
        <p className="sm-error" role="alert">
          {errorText(result)}
        </p>
      </Section>
    );
  }

  const data = readData<ChartData>(result);

  if (!data) {
    return (
      <Section title="Sales">
        <p className="sm-note">Loading the sales summary…</p>
      </Section>
    );
  }

  const labelKey = LABEL_KEY[data.groupBy];
  const rows: ChartRow[] = data.rows.map((row) => ({
    label: String(row[labelKey] ?? "—"),
    value: Number(row.revenue ?? 0),
    secondary: secondary(row),
  }));

  return (
    <BarChart
      title={TITLES[data.groupBy]}
      subtitle={`${data.rowCount} row${data.rowCount === 1 ? "" : "s"}. Revenue in PKR.`}
      rows={rows}
      note={data.note}
      empty="No sales rows for your company yet."
    />
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<SalesChart />);
