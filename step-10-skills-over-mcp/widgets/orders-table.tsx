/**
 * Orders table widget, linked to `list_orders`.
 *
 * It shows the tool's page of orders and offers a "Next page" button. The
 * button does not fetch anything itself: it asks the host to call `list_orders`
 * again, so the server checks the signed-in company exactly as it does for a
 * call the model makes.
 */
import { useEffect, useRef, useState } from "react";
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

function money(value: string): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return value;
  return number.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function OrdersTable(): React.ReactElement {
  const result: ToolResult | null = useToolResult();
  const data = readData<OrdersData>(result);
  const [page, setPage] = useState<{
    orders: OrderRow[];
    nextCursor: string | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // The result of our own "next page" call. A host may forward that result as a
  // tool-result notification too, and it must not reset the pages we hold.
  const lastNested = useRef<ToolResult | null>(null);

  // A fresh tool result from the model starts again from its own first page.
  useEffect(() => {
    if (result !== null && result === lastNested.current) return;
    setPage(null);
    setLoadError(null);
  }, [result]);

  if (result?.isError) {
    return <div className="sm-error">{errorText(result)}</div>;
  }

  if (!data) {
    return <p className="sm-note">Loading orders…</p>;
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
    } catch (error) {
      setLoadError(
        error instanceof Error ? error.message : "The next page failed.",
      );
    } finally {
      setBusy(false);
    }
  }

  if (rows.length === 0) {
    return (
      <div className="sm-card">
        <h2 className="sm-title">Orders</h2>
        <p className="sm-empty">No orders match this request.</p>
        <p className="sm-note">{data.note}</p>
      </div>
    );
  }

  const shown = rows.length;

  return (
    <div className="sm-card">
      <h2 className="sm-title">Orders</h2>
      <p className="sm-subtitle">
        {shown} order{shown === 1 ? "" : "s"}, newest first. Amounts in PKR.
      </p>

      <div className="sm-table-wrap">
        <table className="sm-table">
          <caption>
            {data.filters.from || data.filters.to
              ? `From ${data.filters.from ?? "the start"} to ${data.filters.to ?? "today"}`
              : "All dates"}
            {data.filters.customer ? `, customer “${data.filters.customer}”` : ""}
            {data.filters.product ? `, product “${data.filters.product}”` : ""}
          </caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col">Status</th>
              <th scope="col" className="sm-num">Lines</th>
              <th scope="col" className="sm-num">Units</th>
              <th scope="col" className="sm-num">Total (PKR)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((order) => (
              <tr key={order.order_id}>
                <td>{order.order_id}</td>
                <td>{order.order_date}</td>
                <td>{order.customer}</td>
                <td>
                  <span className="sm-status">{order.status}</span>
                </td>
                <td className="sm-num">{order.lines}</td>
                <td className="sm-num">{order.units}</td>
                <td className="sm-num">{money(order.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {loadError ? (
        <p className="sm-error" role="alert">
          {loadError}
        </p>
      ) : null}

      <p className="sm-note">{data.note}</p>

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
      ) : (
        <p className="sm-note">That is the last page.</p>
      )}
    </div>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<OrdersTable />);
