/**
 * KPI cards widget, linked to `get_kpi_cards`.
 *
 * The smallest screen in the library: a row of KPI cards for the signed-in
 * company. It exists so "how is the business doing?" gets a number at once,
 * without a table or a chart for the model to fill.
 */
import { createRoot } from "react-dom/client";
import { errorText, readData, startWidget, useToolResult } from "./shared";
import { installStyles } from "./styles";
import { KpiRow, Section, type Kpi } from "./parts";

installStyles();

startWidget("StockroomKpiCards");

interface KpiData {
  title: string;
  subtitle: string;
  items: Kpi[];
  note: string;
}

function KpiCards(): React.ReactElement {
  const result = useToolResult();

  if (result?.isError) {
    return (
      <Section title="At a glance">
        <p className="sm-error" role="alert">
          {errorText(result)}
        </p>
      </Section>
    );
  }

  const data = readData<KpiData>(result);

  if (!data) {
    return (
      <Section title="At a glance">
        <p className="sm-note">Loading the key numbers…</p>
      </Section>
    );
  }

  return (
    <KpiRow
      title={data.title}
      subtitle={data.subtitle}
      items={data.items}
      note={data.note}
    />
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<KpiCards />);
