/**
 * Sales chart widget, linked to `get_sales_summary`.
 *
 * A horizontal bar per row, scaled to the largest revenue in the result. Every
 * bar also carries its label and value as text, so the chart still works
 * without colour and with a screen reader.
 */
import { createRoot } from "react-dom/client";
import {
  errorText,
  readData,
  startWidget,
  useToolResult,
  type ToolResult,
} from "./shared";
import { installStyles } from "./styles";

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

function money(value: Value): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? "");
  return number.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function secondary(row: Record<string, Value>): string {
  if (typeof row.orders === "number") {
    return `${row.orders} order${row.orders === 1 ? "" : "s"}`;
  }
  if (typeof row.units === "number") {
    return `${row.units} unit${row.units === 1 ? "" : "s"}`;
  }
  return "";
}

function SalesChart(): React.ReactElement {
  const result: ToolResult | null = useToolResult();

  if (result?.isError) {
    return <div className="sm-error">{errorText(result)}</div>;
  }

  const data = readData<ChartData>(result);

  if (!data) {
    return <p className="sm-note">Loading the sales summary…</p>;
  }

  if (data.rows.length === 0) {
    return (
      <div className="sm-card">
        <h2 className="sm-title">{TITLES[data.groupBy]}</h2>
        <p className="sm-empty">No sales rows for your company yet.</p>
        <p className="sm-note">{data.note}</p>
      </div>
    );
  }

  const labelKey = LABEL_KEY[data.groupBy];
  const values = data.rows.map((row) => Number(row.revenue ?? 0));
  const max = Math.max(...values, 1);

  return (
    <div className="sm-card">
      <h2 className="sm-title">{TITLES[data.groupBy]}</h2>
      <p className="sm-subtitle">
        {data.rowCount} row{data.rowCount === 1 ? "" : "s"}. Revenue in PKR.
      </p>

      <ul className="sm-chart" aria-label={`${TITLES[data.groupBy]}, in PKR`}>
        {data.rows.map((row, index) => {
          const label = String(row[labelKey] ?? "—");
          const value = values[index] ?? 0;
          const width = Math.max((value / max) * 100, 2);
          const extra = secondary(row);
          return (
            <li key={`${label}-${index}`}>
              <span className="sm-chart-label" title={label}>
                {label}
              </span>
              <span className="sm-chart-track" aria-hidden="true">
                <span
                  className="sm-chart-bar"
                  style={{ display: "block", width: `${width}%` }}
                />
              </span>
              <span className="sm-chart-value">
                {money(value)}
                {extra ? ` · ${extra}` : ""}
              </span>
            </li>
          );
        })}
      </ul>

      <p className="sm-note">{data.note}</p>
    </div>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<SalesChart />);
