/**
 * TaskStatus widget, linked to `get_report_status`.
 *
 * It draws one report run: where it is, a five-stage progress list, and then
 * the finished report (monthly totals, top products and customers). When the
 * run is waiting for a size confirmation it says so, because the answer is
 * given in the app's own task UI, not here.
 *
 * Like every widget, it reads only the tool result the host forwards; it never
 * fetches data itself.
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

startWidget("StockroomTaskStatus");

interface MonthlyTotal {
  month: string;
  orders: number;
  units: number;
  revenue: string;
}

interface NamedTotal {
  name: string;
  units: number;
  revenue: string;
}

interface Summary {
  year: number;
  throughYear: number;
  months: MonthlyTotal[];
  topProducts: NamedTotal[];
  topCustomers: NamedTotal[];
  totals: { orders: number; units: number; revenue: string };
}

interface StatusData {
  runId: string;
  year: number;
  throughYear: number;
  status: string;
  currentStep: string;
  workflowStatus: string | null;
  finished: boolean;
  totals: { orders: number; units: number; revenue: string };
  approvedBy: string | null;
  error: string | null;
  summary: Summary | null;
}

/** The stages a run passes, in order, with the raw statuses that mean each. */
const STAGES: Array<{ label: string; matches: string[] }> = [
  { label: "Queued", matches: ["queued"] },
  { label: "Reading", matches: ["reading", "awaiting_scope"] },
  { label: "Awaiting approval", matches: ["awaiting_approval", "approved"] },
  { label: "Publishing", matches: ["approved"] },
  { label: "Finished", matches: ["published", "refused", "expired", "cancelled", "failed"] },
];

const STATUS_WORDS: Record<string, string> = {
  queued: "Queued",
  reading: "Reading the orders",
  awaiting_scope: "Waiting for your confirmation",
  awaiting_approval: "Waiting for an admin's approval",
  approved: "Approved, publishing",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  cancelled: "Cancelled",
  failed: "Failed",
};

function money(value: string | number): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  return number.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** The index of the stage a status has reached. */
function stageIndex(status: string): number {
  let reached = 0;
  STAGES.forEach((stage, index) => {
    if (stage.matches.includes(status)) reached = Math.max(reached, index);
  });
  return reached;
}

function Totals({ label, rows }: { label: string; rows: NamedTotal[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="sm-table-wrap" style={{ marginTop: 10 }}>
      <table className="sm-table">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col" className="sm-num">Units</th>
            <th scope="col" className="sm-num">Revenue</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name}>
              <td>{row.name}</td>
              <td className="sm-num">{row.units}</td>
              <td className="sm-num">{money(row.revenue)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TaskStatus(): React.ReactElement {
  const result: ToolResult | null = useToolResult();

  if (result?.isError) {
    return <div className="sm-error">{errorText(result)}</div>;
  }

  const data = readData<StatusData>(result);

  if (!data) {
    return <p className="sm-note">Loading the report…</p>;
  }

  const reached = stageIndex(data.status);
  const range =
    data.throughYear === data.year
      ? `${data.year}`
      : `${data.year}-${data.throughYear}`;

  return (
    <div className="sm-card">
      <h2 className="sm-title">Sales report {range}</h2>
      <p className="sm-subtitle">
        Run {data.runId} · <span className="sm-status">{STATUS_WORDS[data.status] ?? data.status}</span>
        {data.workflowStatus ? ` · Workflow: ${data.workflowStatus}` : ""}
      </p>

      <ol className="sm-chart" aria-label="Progress">
        {STAGES.map((stage, index) => (
          <li key={stage.label}>
            <span className="sm-chart-label">{stage.label}</span>
            <span className="sm-chart-track" aria-hidden="true">
              <span
                className="sm-chart-bar"
                style={{ display: "block", width: index <= reached ? "100%" : "0%" }}
              />
            </span>
            <span className="sm-chart-value">
              {index < reached ? "done" : index === reached ? "now" : ""}
            </span>
          </li>
        ))}
      </ol>

      <p className="sm-note">
        {data.totals.orders} order(s), {data.totals.units} unit(s), {money(data.totals.revenue)} PKR so far.
      </p>

      {data.status === "awaiting_approval" && (
        <p className="sm-note">An admin can publish it with approve_report.</p>
      )}

      {data.status === "awaiting_scope" && (
        <p className="sm-note">
          This report covers more than one year. Answer the confirmation in the app's task panel to run or cancel it.
        </p>
      )}

      {data.approvedBy && <p className="sm-note">Approved by {data.approvedBy}.</p>}

      {data.error && <p className="sm-error" style={{ marginTop: 10 }}>{data.error}</p>}

      {data.summary && (
        <>
          <div className="sm-table-wrap" style={{ marginTop: 10 }}>
            <table className="sm-table">
              <caption>By month</caption>
              <thead>
                <tr>
                  <th scope="col">Month</th>
                  <th scope="col" className="sm-num">Orders</th>
                  <th scope="col" className="sm-num">Units</th>
                  <th scope="col" className="sm-num">Revenue</th>
                </tr>
              </thead>
              <tbody>
                {data.summary.months.map((month) => (
                  <tr key={month.month}>
                    <td>{month.month}</td>
                    <td className="sm-num">{month.orders}</td>
                    <td className="sm-num">{month.units}</td>
                    <td className="sm-num">{money(month.revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <Totals label="Top products" rows={data.summary.topProducts} />
          <Totals label="Top customers" rows={data.summary.topCustomers} />
        </>
      )}
    </div>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<TaskStatus />);
