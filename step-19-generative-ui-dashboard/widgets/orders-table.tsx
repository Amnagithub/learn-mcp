/**
 * Orders table widget, linked to `list_orders`.
 *
 * It shows the tool's page of orders in the library's `DataTable` part and
 * offers a "Next page" button. The button does not fetch anything itself: it
 * asks the host to call `list_orders` again, so the server checks the
 * signed-in company exactly as it does for a call the model makes.
 */
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { errorText, readData, startWidget, useToolResult } from "./shared";
import { installStyles } from "./styles";
import { DataTable, money, Section, type TableRow } from "./parts";

installStyles();

const { app } = startWidget("StockroomOrdersTable");

interface OrderRow {
  order_id: string;
  order_date: string;
  customer: string;
  status: string;
  lines: number;
  units: number;
  total: string;
}

interface OrdersData {
  orders: OrderRow[];
  count: number;
  nextCursor: string | null;
  filters: {
    from: string | null;
    to: string | null;
    customer: string | null;
    product: string | null;
  };
  note: string;
}

function OrdersTable(): React.ReactElement {
  const result = useToolResult();
  const data = readData<OrdersData>(result);
  const [page, setPage] = useState<{
    orders: OrderRow[];
    nextCursor: string | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // The result of our own "next page" call. A host may forward that result as a
  // tool-result notification too, and it must not reset the pages we hold.
  const lastNested = useRef<unknown>(null);

  // A fresh tool result from the model starts again from its own first page.
  useEffect(() => {
    if (result !== null && result === lastNested.current) return;
    setPage(null);
    setLoadError(null);
  }, [result]);

  if (result?.isError) {
    return (
      <Section title="Orders">
        <p className="sm-error" role="alert">
          {errorText(result)}
        </p>
      </Section>
    );
  }

  if (!data) {
    return (
      <Section title="Orders">
        <p className="sm-note">Loading orders…</p>
      </Section>
    );
  }

  const rows = page ? [...data.orders, ...page.orders] : data.orders;
  const nextCursor = page ? page.nextCursor : data.nextCursor;

  async function loadMore(): Promise<void> {
    if (!data || !nextCursor) return;
    setBusy(true);
    setLoadError(null);

    const filters = data.filters;
    const args: Record<string, unknown> = { cursor: nextCursor };
    if (filters.from) args.from = filters.from;
    if (filters.to) args.to = filters.to;
    if (filters.customer) args.customer = filters.customer;
    if (filters.product) args.product = filters.product;

    try {
      const response = await app.callServerTool({
        name: "list_orders",
        arguments: args,
      });
      lastNested.current = response;
      const next = readData<OrdersData>(response);
      if (!next) {
        setLoadError("The next page could not be read.");
        return;
      }
      setPage((current) => ({
        orders: [...(current?.orders ?? []), ...next.orders],
        nextCursor: next.nextCursor,
      }));
    } catch (caught) {
      setLoadError(
        caught instanceof Error ? caught.message : "The next page failed.",
      );
    } finally {
      setBusy(false);
    }
  }

  const shown = rows.length;

  return (
    <DataTable
      title="Orders"
      subtitle={`${shown} order${shown === 1 ? "" : "s"}, newest first. Amounts in PKR.`}
      columns={[
        { key: "order_id", header: "Order" },
        { key: "order_date", header: "Date" },
        { key: "customer", header: "Customer" },
        { key: "status", header: "Status" },
        { key: "lines", header: "Lines", numeric: true },
        { key: "units", header: "Units", numeric: true },
        { key: "total", header: "Total (PKR)", numeric: true },
      ]}
      rows={rows.map<TableRow>((order) => ({
        order_id: order.order_id,
        order_date: order.order_date,
        customer: order.customer,
        status: order.status,
        lines: order.lines,
        units: order.units,
        total: money(order.total),
      }))}
      note={[
        data.filters.from || data.filters.to
          ? `From ${data.filters.from ?? "the start"} to ${data.filters.to ?? "today"}`
          : "All dates",
        data.filters.customer ? `customer "${data.filters.customer}"` : "",
        data.filters.product ? `product "${data.filters.product}"` : "",
        data.note,
      ]
        .filter(Boolean)
        .join(". ")}
      empty="No orders match this request."
      footer={
        <>
          {loadError ? (
            <p className="sm-error" role="alert">
              {loadError}
            </p>
          ) : null}
          {nextCursor ? (
            <div className="sm-actions">
              <button
                type="button"
                className="sm-button"
                onClick={loadMore}
                disabled={busy}
              >
                {busy ? "Loading…" : "Next page"}
              </button>
            </div>
          ) : shown > 0 ? (
            <p className="sm-note">That is the last page.</p>
          ) : null}
        </>
      }
    />
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<OrdersTable />);
