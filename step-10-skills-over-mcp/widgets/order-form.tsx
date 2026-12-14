/**
 * Order form widget, opened by `open_order_form`.
 *
 * The form collects a customer, one or more product lines, an optional date and
 * a status, then calls the existing `create_order` tool through the host. The
 * server does the real work: it re-checks the company, prices each line from
 * the catalog and writes the order in one transaction.
 */
import { useState } from "react";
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

const { app, connected } = startWidget("StockroomOrderForm");

interface FormData {
  customers: string[];
  products: Array<{ name: string; unitPrice: string }>;
  note: string;
}

interface CreatedOrder {
  order: {
    orderId: string;
    orderDate: string;
    status: string;
    customer: string;
    lines: Array<{
      lineNo: number;
      product: string;
      quantity: number;
      unitPrice: string;
      lineTotal: string;
    }>;
    total: string;
  };
  note: string;
}

interface Line {
  product: string;
  quantity: number;
}

function money(value: string): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return value;
  return number.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function OrderForm(): React.ReactElement {
  const result: ToolResult | null = useToolResult();
  const data = readData<FormData>(result);

  const [customer, setCustomer] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [status, setStatus] = useState<"placed" | "draft">("placed");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  if (result?.isError) {
    return <div className="sm-error">{errorText(result)}</div>;
  }

  if (!data) {
    return <p className="sm-note">Loading the customer and product lists…</p>;
  }

  function updateLine(index: number, patch: Partial<Line>): void {
    setLines((current) =>
      current.map((line, position) =>
        position === index ? { ...line, ...patch } : line,
      ),
    );
  }

  function addLine(): void {
    setLines((current) =>
      current.length >= 20
        ? current
        : [...current, { product: "", quantity: 1 }],
    );
  }

  function removeLine(index: number): void {
    setLines((current) =>
      current.length === 1
        ? current
        : current.filter((_line, position) => position !== index),
    );
  }

  function reset(): void {
    setCustomer("");
    setOrderDate("");
    setStatus("placed");
    setLines([{ product: "", quantity: 1 }]);
    setError(null);
    setCreated(null);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);

    if (!customer.trim()) {
      setError("Choose a customer before submitting.");
      return;
    }

    const wanted = lines.filter((line) => line.product.trim());
    if (wanted.length === 0) {
      setError("Add at least one product.");
      return;
    }

    if (wanted.some((line) => !Number.isInteger(line.quantity) || line.quantity < 1)) {
      setError("Every line needs a whole number of units, at least 1.");
      return;
    }

    const args: Record<string, unknown> = {
      customer: customer.trim(),
      status,
      lines: wanted.map((line) => ({
        product: line.product,
        quantity: line.quantity,
      })),
    };
    if (orderDate) args.orderDate = orderDate;

    setBusy(true);
    try {
      await connected;
      const response = await app.callServerTool({
        name: "create_order",
        arguments: args,
      });

      if (response.isError) {
        setError(errorText(response));
        return;
      }

      const payload = readData<CreatedOrder>(response);
      if (!payload) {
        setError("The order was sent, but its result could not be read.");
        return;
      }
      setCreated(payload);
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "The order could not be sent.",
      );
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <div className="sm-card">
        <h2 className="sm-title">
          <span className="sm-success">Order created</span>
        </h2>
        <p className="sm-subtitle">
          {created.order.orderId} · {created.order.customer} ·{" "}
          {created.order.orderDate} · {created.order.status}
        </p>

        <div className="sm-table-wrap">
          <table className="sm-table">
            <caption>Lines for this order. Amounts in PKR.</caption>
            <thead>
              <tr>
                <th scope="col" className="sm-num">Line</th>
                <th scope="col">Product</th>
                <th scope="col" className="sm-num">Units</th>
                <th scope="col" className="sm-num">Unit price</th>
                <th scope="col" className="sm-num">Line total</th>
              </tr>
            </thead>
            <tbody>
              {created.order.lines.map((line) => (
                <tr key={line.lineNo}>
                  <td className="sm-num">{line.lineNo}</td>
                  <td>{line.product}</td>
                  <td className="sm-num">{line.quantity}</td>
                  <td className="sm-num">{money(line.unitPrice)}</td>
                  <td className="sm-num">{money(line.lineTotal)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <p className="sm-note">
          Total: PKR {money(created.order.total)}. {created.note}
        </p>

        <div className="sm-actions">
          <button type="button" className="sm-button" onClick={reset}>
            Create another order
          </button>
        </div>
      </div>
    );
  }

  return (
    <form className="sm-card" onSubmit={submit} aria-label="Create an order">
      <h2 className="sm-title">New order</h2>
      <p className="sm-subtitle">
        The order is written for your company only, with catalog prices.
      </p>

      <div className="sm-field">
        <label htmlFor="order-customer">Customer</label>
        {/* A <select> rather than a <datalist>: some hosts draw widget pages in
            a sandboxed frame that refuses the datalist popup, which left the
            customer list impossible to open. */}
        <select
          id="order-customer"
          className="sm-select"
          value={customer}
          onChange={(event) => setCustomer(event.target.value)}
        >
          <option value="">Choose a customer</option>
          {data.customers.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>

      <fieldset className="sm-fieldset">
        <legend className="sm-subtitle">Products</legend>

        {lines.map((line, index) => (
          <div className="sm-line" key={index}>
            <div className="sm-field">
              <label htmlFor={`order-product-${index}`}>
                Product {index + 1}
              </label>
              <select
                id={`order-product-${index}`}
                className="sm-select"
                value={line.product}
                onChange={(event) =>
                  updateLine(index, { product: event.target.value })
                }
              >
                <option value="">Choose a product</option>
                {data.products.map((product) => (
                  <option key={product.name} value={product.name}>
                    {product.name} — PKR {money(product.unitPrice)}
                  </option>
                ))}
              </select>
            </div>

            <div className="sm-field">
              <label htmlFor={`order-quantity-${index}`}>Units</label>
              <input
                id={`order-quantity-${index}`}
                className="sm-input"
                type="number"
                min={1}
                max={1000}
                step={1}
                value={line.quantity}
                onChange={(event) =>
                  updateLine(index, { quantity: Number(event.target.value) })
                }
              />
            </div>

            <button
              type="button"
              className="sm-button sm-button-danger"
              onClick={() => removeLine(index)}
              disabled={lines.length === 1}
              aria-label={`Remove product ${index + 1}`}
            >
              Remove
            </button>
          </div>
        ))}

        <button
          type="button"
          className="sm-button"
          onClick={addLine}
          disabled={lines.length >= 20}
        >
          Add another product
        </button>
      </fieldset>

      <div className="sm-row">
        <div className="sm-field">
          <label htmlFor="order-date">Date (optional)</label>
          <input
            id="order-date"
            className="sm-input"
            type="date"
            value={orderDate}
            onChange={(event) => setOrderDate(event.target.value)}
          />
        </div>

        <div className="sm-field">
          <label htmlFor="order-status">Status</label>
          <select
            id="order-status"
            className="sm-select"
            value={status}
            onChange={(event) =>
              setStatus(event.target.value === "draft" ? "draft" : "placed")
            }
          >
            <option value="placed">placed</option>
            <option value="draft">draft</option>
          </select>
        </div>
      </div>

      {error ? (
        <p className="sm-error" role="alert">
          {error}
        </p>
      ) : null}

      {data.customers.length === 0 || data.products.length === 0 ? (
        <p className="sm-note">
          This company has no customers or products yet, so there is nothing to
          order. Add some data first.
        </p>
      ) : null}

      <p className="sm-note">{data.note}</p>

      <div className="sm-actions">
        <button
          type="submit"
          className="sm-button sm-button-primary"
          disabled={busy || data.customers.length === 0 || data.products.length === 0}
        >
          {busy ? "Creating…" : "Create order"}
        </button>
      </div>
    </form>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<OrderForm />);
