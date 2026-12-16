/**
 * Reorder form widget, linked to `open_reorder_form`.
 *
 * The server sends the products at or below their reorder point and the
 * supplier names; the person picks a supplier, adjusts the quantities and
 * submits. The form calls `place_reorder` through the host, so the order is
 * created by the same tool, with the same checks, as a request typed in chat.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { errorText, readData, startWidget, useToolResult } from "./shared";
import { installStyles } from "./styles";
import { Section } from "./parts";

installStyles();

const { app, connected } = startWidget("StockroomReorderForm");

interface LowProduct {
  sku: string;
  name: string;
  stockQty: number;
  reorderPoint: number;
  suggestedQty: number;
}

interface FormData {
  products: LowProduct[];
  suppliers: string[];
  note: string;
}

function ReorderForm(): React.ReactElement {
  const result = useToolResult();
  const data = readData<FormData>(result);

  const [supplier, setSupplier] = useState("");
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (result?.isError) {
    return (
      <Section title="Reorder">
        <p className="sm-error" role="alert">
          {errorText(result)}
        </p>
      </Section>
    );
  }

  if (!data) {
    return (
      <Section title="Reorder">
        <p className="sm-note">Reading what is low…</p>
      </Section>
    );
  }

  const quantityFor = (product: LowProduct): number =>
    quantities[product.sku] ?? product.suggestedQty;

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setMessage(null);

    if (!supplier) {
      setError("Choose a supplier before placing the order.");
      return;
    }

    const lines = data!.products
      .map((product) => ({
        sku: product.sku,
        quantity: quantityFor(product),
      }))
      .filter((line) => line.quantity > 0);

    if (lines.length === 0) {
      setError("Every quantity is zero, so there is nothing to order.");
      return;
    }

    setBusy(true);
    try {
      await connected;
      const response = await app.callServerTool({
        name: "place_reorder",
        arguments: { supplier, lines },
      });

      if (response.isError) {
        setError(errorText(response));
        return;
      }

      const text = response.content?.find((block) => block.type === "text");
      setMessage(
        text?.type === "text" ? text.text : "The order was placed.",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section
      title="Reorder what is low"
      subtitle={`${data.products.length} product(s) at or below their reorder point`}
      note={data.note}
    >
      <form onSubmit={submit}>
        <label className="sm-field">
          <span>Supplier</span>
          <select
            className="sm-select"
            value={supplier}
            onChange={(event) => setSupplier(event.target.value)}
          >
            <option value="">Choose a supplier…</option>
            {data.suppliers.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>

        {data.products.map((product) => (
          <div className="sm-line" key={product.sku}>
            <span>
              {product.name}
              <br />
              <small className="sm-note">
                {product.sku} · {product.stockQty} left · reorder at{" "}
                {product.reorderPoint}
              </small>
            </span>
            <input
              className="sm-input"
              type="number"
              min={0}
              max={100000}
              value={quantityFor(product)}
              onChange={(event) =>
                setQuantities((current) => ({
                  ...current,
                  [product.sku]: Math.max(0, Number(event.target.value) || 0),
                }))
              }
            />
            <span className="sm-note">units</span>
          </div>
        ))}

        {error ? (
          <p className="sm-error" role="alert">
            {error}
          </p>
        ) : null}
        {message ? <p className="sm-success">{message}</p> : null}

        <div className="sm-actions">
          <button className="sm-button sm-button-primary" disabled={busy}>
            {busy ? "Placing…" : "Place the order"}
          </button>
        </div>
      </form>
    </Section>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<ReorderForm />);
