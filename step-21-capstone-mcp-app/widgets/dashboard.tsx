/**
 * Dashboard widget, linked to `open_inventory_dashboard`.
 *
 * The model chooses an approved intent and the server decides which parts go
 * on the screen; the widget only draws them. Each section is one part from the
 * library (parts.tsx):
 *
 *   kpis    a row of KPI cards
 *   chart   a horizontal bar chart
 *   table   a data table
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
  Section,
  type ChartRow,
  type Kpi,
  type TableColumn,
  type TableRow,
} from "./parts";

installStyles();

startWidget("StockroomInventoryDashboard");

interface DashboardSection {
  type: string;
  title: string;
  subtitle?: string;
  note?: string;
  items?: Kpi[];
  rows?: ChartRow[];
  columns?: TableColumn[];
  table?: TableRow[];
}

interface DashboardData {
  intent: string;
  title: string;
  subtitle: string;
  note: string;
  sections: DashboardSection[];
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
      <Section title="Inventory dashboard">
        <p className="sm-error" role="alert">
          {errorText(result)}
        </p>
      </Section>
    );
  }

  const data = readData<DashboardData>(result);

  if (!data) {
    return (
      <Section title="Inventory dashboard">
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
