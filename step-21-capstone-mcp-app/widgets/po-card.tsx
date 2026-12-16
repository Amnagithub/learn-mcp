/**
 * Purchase-order card widget, linked to `get_purchase_order` and
 * `list_purchase_orders`.
 *
 * One order: its status, who asked and who approved, its total, and its lines.
 * It sends nothing back - approving is a tool call with its own role check,
 * never a button in a widget.
 */
import { createRoot } from "react-dom/client";
import { errorText, readData, startWidget, useToolResult } from "./shared";
import { installStyles } from "./styles";
import { DataTable, Section, StatusPill, money } from "./parts";

installStyles();

startWidget("StockroomPurchaseOrder");

interface PoItem {
  lineNo: number;
  sku: string;
  name: string;
  quantity: number;
  unitCost: string;
  lineTotal: string;
}

interface PoData {
  poId: string;
  supplierName: string;
  status: string;
  total: string;
  requestedBy: string;
  approvedBy: string | null;
  note: string;
  items: PoItem[];
}

function PurchaseOrder(): React.ReactElement {
  const result = useToolResult();

  if (result?.isError) {
    return (
      <Section title="Purchase order">
        <p className="sm-error" role="alert">
          {errorText(result)}
        </p>
      </Section>
    );
  }

  const data = readData<PoData>(result);

  if (!data) {
    return (
      <Section title="Purchase order">
        <p className="sm-note">Reading the order…</p>
      </Section>
    );
  }

  return (
    <Section
      title={`${data.poId} · ${data.supplierName}`}
      subtitle={`${money(data.total)} total · requested by ${data.requestedBy}${data.approvedBy ? ` · approved by ${data.approvedBy}` : ""}`}
      note={data.note}
    >
      <p className="sm-row">
        <StatusPill>{data.status}</StatusPill>
      </p>
      <DataTable
        title="Order lines"
        columns={[
          { key: "sku", header: "SKU" },
          { key: "name", header: "Product" },
          { key: "quantity", header: "Qty", numeric: true },
          { key: "unitCost", header: "Unit cost", numeric: true },
          { key: "lineTotal", header: "Line total", numeric: true },
        ]}
        rows={data.items.map((item) => ({
          sku: item.sku,
          name: item.name,
          quantity: item.quantity,
          unitCost: money(item.unitCost),
          lineTotal: money(item.lineTotal),
        }))}
      />
    </Section>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<PurchaseOrder />);
