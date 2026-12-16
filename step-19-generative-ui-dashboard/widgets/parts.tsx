/**
 * The widget library: the small set of approved parts every screen is composed
 * from.
 *
 * The idea from book lesson 20.10 is that the model should choose the screen,
 * but not invent it. So each screen is a combination of these parts - a KPI
 * row, a bar chart, a data table, a form, a progress list and a report block -
 * and every part takes the same few props: a title, a subtitle, the data and a
 * note. Colours come from the host's CSS variables (see styles.ts), so a part
 * looks native in Claude and in ChatGPT without a client-specific branch.
 *
 * A part never fetches anything. It renders the tool result the host forwards
 * and sends actions back through the host, so the server still checks the
 * signed-in user on every call.
 */
import { useState, type ReactElement, type ReactNode } from "react";
import type { App } from "@modelcontextprotocol/ext-apps";
import { errorText, readData, type ToolResult } from "./shared";

/** A number as money, or the original text when it is not a number. */
export function money(value: string | number | null | undefined): string {
  const number = Number(value);
  if (value === null || value === undefined || !Number.isFinite(number)) {
    return String(value ?? "");
  }
  return number.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** The card every screen sits in. */
export function Section({
  title,
  subtitle,
  note,
  children,
}: {
  title: string;
  subtitle?: string;
  note?: string;
  children?: ReactNode;
}): ReactElement {
  return (
    <div className="sm-card">
      <h2 className="sm-title">{title}</h2>
      {subtitle ? <p className="sm-subtitle">{subtitle}</p> : null}
      {children}
      {note ? <p className="sm-note">{note}</p> : null}
    </div>
  );
}

/** The one error look, so a failed part reads the same everywhere. */
export function ErrorBox({ result }: { result: ToolResult }): ReactElement {
  return (
    <div className="sm-error" role="alert">
      {errorText(result)}
    </div>
  );
}

/** A short status word in a pill: queued, published, placed. */
export function StatusPill({ children }: { children: ReactNode }): ReactElement {
  return <span className="sm-status">{children}</span>;
}

export interface Kpi {
  label: string;
  value: string;
  hint?: string;
}

/**
 * A row of KPI cards: the "how are we doing" part. Each card is one number and
 * one label, because a card with three numbers is a table wearing a costume.
 */
export function KpiRow({
  items,
  title,
  subtitle,
  note,
}: {
  items: Kpi[];
  title?: string;
  subtitle?: string;
  note?: string;
}): ReactElement {
  return (
    <Section title={title ?? "At a glance"} subtitle={subtitle} note={note}>
      <ul className="sm-kpis" aria-label={title ?? "Key numbers"}>
        {items.map((item) => (
          <li className="sm-kpi" key={item.label}>
            <span className="sm-kpi-label">{item.label}</span>
            <span className="sm-kpi-value">{item.value}</span>
            {item.hint ? <span className="sm-kpi-hint">{item.hint}</span> : null}
          </li>
        ))}
      </ul>
    </Section>
  );
}

export interface ChartRow {
  label: string;
  value: number;
  secondary?: string;
}

/**
 * A horizontal bar chart. Every bar also carries its label and value as text,
 * so the chart works without colour and with a screen reader.
 */
export function BarChart({
  rows,
  title,
  subtitle,
  note,
  empty = "No rows for this request.",
}: {
  rows: ChartRow[];
  title: string;
  subtitle?: string;
  note?: string;
  empty?: string;
}): ReactElement {
  if (rows.length === 0) {
    return (
      <Section title={title} subtitle={subtitle} note={note}>
        <p className="sm-empty">{empty}</p>
      </Section>
    );
  }

  const max = Math.max(...rows.map((row) => Math.abs(row.value)), 1);

  return (
    <Section title={title} subtitle={subtitle} note={note}>
      <ul className="sm-chart" aria-label={title}>
        {rows.map((row, index) => (
          <li key={`${row.label}-${index}`}>
            <span className="sm-chart-label" title={row.label}>
              {row.label}
            </span>
            <span className="sm-chart-track" aria-hidden="true">
              <span
                className="sm-chart-bar"
                style={{
                  display: "block",
                  width: `${Math.max((Math.abs(row.value) / max) * 100, 2)}%`,
                }}
              />
            </span>
            <span className="sm-chart-value">
              {money(row.value)}
              {row.secondary ? ` · ${row.secondary}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

export interface TableColumn {
  key: string;
  header: string;
  /** Right-align the column, as numbers are. */
  numeric?: boolean;
}

export type TableRow = Record<string, string | number | boolean | null>;

/**
 * A data table. Cells are rendered as text: a product name from the database is
 * data, never markup, so a name that looks like HTML shows as characters.
 */
export function DataTable({
  columns,
  rows,
  title,
  subtitle,
  note,
  empty = "Nothing to show for this request.",
  footer,
}: {
  columns: TableColumn[];
  rows: TableRow[];
  title: string;
  subtitle?: string;
  note?: string;
  empty?: string;
  /** Controls that belong to this table, such as a "Next page" button. */
  footer?: ReactNode;
}): ReactElement {
  if (rows.length === 0) {
    return (
      <Section title={title} subtitle={subtitle} note={note}>
        <p className="sm-empty">{empty}</p>
        {footer}
      </Section>
    );
  }

  return (
    <Section title={title} subtitle={subtitle} note={note}>
      <div className="sm-table-wrap">
        <table className="sm-table">
          <thead>
            <tr>
              {columns.map((column) => (
                <th
                  key={column.key}
                  scope="col"
                  className={column.numeric ? "sm-num" : undefined}
                >
                  {column.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                {columns.map((column) => {
                  const value = row[column.key];
                  return (
                    <td
                      key={column.key}
                      className={column.numeric ? "sm-num" : undefined}
                    >
                      {value === null || value === undefined ? "—" : String(value)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {footer}
    </Section>
  );
}

/**
 * A five-stage progress list, used by the report part. `reached` is the index
 * of the stage the run is on; everything before it is done.
 */
export function ProgressStages({
  stages,
  reached,
}: {
  stages: string[];
  reached: number;
}): ReactElement {
  return (
    <ol className="sm-chart" aria-label="Progress">
      {stages.map((stage, index) => (
        <li key={stage}>
          <span className="sm-chart-label">{stage}</span>
          <span className="sm-chart-track" aria-hidden="true">
            <span
              className="sm-chart-bar"
              style={{
                display: "block",
                width: index <= reached ? "100%" : "0%",
              }}
            />
          </span>
          <span className="sm-chart-value">
            {index < reached ? "done" : index === reached ? "now" : ""}
          </span>
        </li>
      ))}
    </ol>
  );
}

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

/**
 * The order form part, shared by the form screen and the dashboard. It calls
 * `create_order` through the host, so the server does the real work: it
 * re-checks the company, prices each line from the catalog and writes the order
 * in one transaction.
 */
export function OrderForm({
  app,
  connected,
  data,
}: {
  app: App;
  connected: Promise<void>;
  data: FormData;
}): ReactElement {
  const [customer, setCustomer] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [status, setStatus] = useState<"placed" | "draft">("placed");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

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

    if (
      wanted.some((line) => !Number.isInteger(line.quantity) || line.quantity < 1)
    ) {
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
      <>
        <p className="sm-success">Order created</p>
        <p className="sm-subtitle">
          {created.order.orderId} · {created.order.customer} ·{" "}
          {created.order.orderDate} · {created.order.status}
        </p>
        <DataTable
          title="Lines for this order"
          subtitle="Amounts in PKR."
          columns={[
            { key: "line", header: "Line", numeric: true },
            { key: "product", header: "Product" },
            { key: "units", header: "Units", numeric: true },
            { key: "unitPrice", header: "Unit price", numeric: true },
            { key: "lineTotal", header: "Line total", numeric: true },
          ]}
          rows={created.order.lines.map((line) => ({
            line: line.lineNo,
            product: line.product,
            units: line.quantity,
            unitPrice: money(line.unitPrice),
            lineTotal: money(line.lineTotal),
          }))}
          note={`Total: PKR ${money(created.order.total)}. ${created.note}`}
        />
        <div className="sm-actions">
          <button type="button" className="sm-button" onClick={reset}>
            Create another order
          </button>
        </div>
      </>
    );
  }

  return (
    <form onSubmit={submit} aria-label="Create an order">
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
          disabled={
            busy || data.customers.length === 0 || data.products.length === 0
          }
        >
          {busy ? "Creating…" : "Create order"}
        </button>
      </div>
    </form>
  );
}
