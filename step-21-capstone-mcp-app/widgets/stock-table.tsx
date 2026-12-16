/**
 * Stock table widget, linked to `list_products`.
 *
 * The columns and rows come from the server, which reads them inside the
 * tenant's transaction. The widget renders them as a table and nothing more:
 * it has no data of its own and no way to ask for another company's.
 */
import { createRoot } from "react-dom/client";
import { errorText, readData, startWidget, useToolResult } from "./shared";
import { installStyles } from "./styles";
import { DataTable, Section, type TableColumn, type TableRow } from "./parts";

installStyles();

startWidget("StockroomStockTable");

interface StockData {
  title: string;
  subtitle: string;
  columns: TableColumn[];
  rows: TableRow[];
  note: string;
}

function StockTable(): React.ReactElement {
  const result = useToolResult();

  if (result?.isError) {
    return (
      <Section title="Stock">
        <p className="sm-error" role="alert">
          {errorText(result)}
        </p>
      </Section>
    );
  }

  const data = readData<StockData>(result);

  if (!data) {
    return (
      <Section title="Stock">
        <p className="sm-note">Reading stock levels…</p>
      </Section>
    );
  }

  return (
    <DataTable
      columns={data.columns}
      rows={data.rows}
      title={data.title}
      subtitle={data.subtitle}
      note={data.note}
    />
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<StockTable />);
