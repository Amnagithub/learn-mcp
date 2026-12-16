/**
 * Dashboard widget, linked to `open_dashboard`.
 *
 * This is the north star of the bootcamp made concrete: the model chooses which
 * approved parts go on the screen, and the server fills them with the signed-in
 * company's data. The screen is a list of sections, and each section is one part
 * from the library (parts.tsx):
 *
 *   kpis    a row of KPI cards
 *   chart   a horizontal bar chart
 *   table   a data table
 *   report  a report run: its progress and, when finished, its tables
 *   form    the order form, which calls create_order through the host
 *
 * An unknown section type is shown as text, never rendered as markup, which is
 * the safe fallback the server's schema also enforces.
 */
import { createRoot } from "react-dom/client";
import { errorText, readData, startWidget, useToolResult } from "./shared";
import { installStyles } from "./styles";
import {
  BarChart,
  DataTable,
  KpiRow,
  OrderForm,
  ProgressStages,
  Section,
  StatusPill,
  money,
  type ChartRow,
  type Kpi,
  type TableColumn,
  type TableRow,
} from "./parts";

installStyles();

const { app, connected } = startWidget("StockroomDashboard");

type Value = string | number | boolean | null;

interface ReportSection {
  status: string;
  stages: string[];
  reached: number;
  totals: { orders: number; units: number; revenue: string };
  months?: Array<{ month: string; orders: number; units: number; revenue: string }>;
  topProducts?: Array<{ name: string; units: number; revenue: string }>;
  topCustomers?: Array<{ name: string; units: number; revenue: string }>;
  error?: string | null;
}

interface DashboardSection {
  type: string;
  title: string;
  subtitle?: string;
  note?: string;
  items?: Kpi[];
  rows?: ChartRow[];
  columns?: TableColumn[];
  table?: TableRow[];
  report?: ReportSection;
  form?: {
    customers: string[];
    products: Array<{ name: string; unitPrice: string }>;
    note: string;
  };
}

interface DashboardData {
  intent: string;
  title: string;
  subtitle: string;
  note: string;
  sections: DashboardSection[];
}

function ReportPart({
  section,
}: {
  section: DashboardSection;
}): React.ReactElement {
  const report = section.report;
  if (!report) {
    return <Section title={section.title} note="The report details are missing." />;
  }

  return (
    <Section
      title={section.title}
      subtitle={section.subtitle}
      note={`${report.totals.orders} order(s), ${report.totals.units} unit(s), ${money(report.totals.revenue)} PKR.`}
    >
      <p className="sm-subtitle">
        <StatusPill>{report.status}</StatusPill>
      </p>
      <ProgressStages stages={report.stages} reached={report.reached} />
      {report.error ? (
        <p className="sm-error" role="alert">
          {report.error}
        </p>
      ) : null}
      {report.months && report.months.length > 0 ? (
        <DataTable
          title="By month"
          columns={[
            { key: "month", header: "Month" },
            { key: "orders", header: "Orders", numeric: true },
            { key: "units", header: "Units", numeric: true },
            { key: "revenue", header: "Revenue", numeric: true },
          ]}
          rows={report.months.map((month) => ({
            month: month.month,
            orders: month.orders,
            units: month.units,
            revenue: money(month.revenue),
          }))}
        />
      ) : null}
      {report.topProducts && report.topProducts.length > 0 ? (
        <DataTable
          title="Top products"
          columns={[
            { key: "name", header: "Product" },
            { key: "units", header: "Units", numeric: true },
            { key: "revenue", header: "Revenue", numeric: true },
          ]}
          rows={report.topProducts.map((row) => ({
            name: row.name,
            units: row.units,
            revenue: money(row.revenue),
          }))}
        />
      ) : null}
      {report.topCustomers && report.topCustomers.length > 0 ? (
        <DataTable
          title="Top customers"
          columns={[
            { key: "name", header: "Customer" },
            { key: "units", header: "Units", numeric: true },
            { key: "revenue", header: "Revenue", numeric: true },
          ]}
          rows={report.topCustomers.map((row) => ({
            name: row.name,
            units: row.units,
            revenue: money(row.revenue),
          }))}
        />
      ) : null}
    </Section>
  );
}

function SectionView({ section }: { section: DashboardSection }) {
  switch (section.type) {
    case "kpis":
      return (
        <KpiRow
          items={section.items ?? []}
          title={section.title}
          subtitle={section.subtitle}
          note={section.note}
        />
      );
    case "chart":
      return (
        <BarChart
          rows={section.rows ?? []}
          title={section.title}
          subtitle={section.subtitle}
          note={section.note}
        />
      );
    case "table":
      return (
        <DataTable
          columns={section.columns ?? []}
          rows={section.table ?? []}
          title={section.title}
          subtitle={section.subtitle}
          note={section.note}
        />
      );
    case "report":
      return <ReportPart section={section} />;
    case "form":
      return (
        <Section title={section.title} subtitle={section.subtitle} note={section.note}>
          {section.form ? (
            <OrderForm app={app} connected={connected} data={section.form} />
          ) : (
            <p className="sm-note">
              The customer and product lists could not be read.
            </p>
          )}
        </Section>
      );
    default:
      // Not a part the server approved: show the words, render nothing.
      return (
        <Section title={section.title} note={section.note}>
          <p className="sm-note">
            This section is not a widget this server can draw.
          </p>
        </Section>
      );
  }
}

function Dashboard(): React.ReactElement {
  const result = useToolResult();

  if (result?.isError) {
    return (
      <Section title="Dashboard">
        <p className="sm-error" role="alert">
          {errorText(result)}
        </p>
      </Section>
    );
  }

  const data = readData<DashboardData>(result);

  if (!data) {
    return (
      <Section title="Dashboard">
        <p className="sm-note">Loading the dashboard…</p>
      </Section>
    );
  }

  const sections = Array.isArray(data.sections) ? data.sections : [];

  return (
    <div className="sm-stack">
      <Section title={data.title} subtitle={data.subtitle} note={data.note} />
      {sections.map((section, index) => (
        <SectionView key={`${section.type}-${index}`} section={section} />
      ))}
      {sections.length === 0 ? (
        <Section
          title="Nothing to show"
          note="This request needs a tool that returns data first."
        />
      ) : null}
    </div>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<Dashboard />);
