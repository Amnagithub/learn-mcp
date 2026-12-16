/**
 * Order form widget, opened by `open_order_form`.
 *
 * The screen is one part from the library (`OrderForm` in parts.tsx) inside a
 * card. The part calls the existing `create_order` tool through the host, so
 * the validation, pricing and transaction stay in one place and run as the
 * signed-in user.
 */
import { createRoot } from "react-dom/client";
import { errorText, readData, startWidget, useToolResult } from "./shared";
import { installStyles } from "./styles";
import { OrderForm, Section } from "./parts";

installStyles();

const { app, connected } = startWidget("StockroomOrderForm");

interface FormData {
  customers: string[];
  products: Array<{ name: string; unitPrice: string }>;
  note: string;
}

function OrderFormScreen(): React.ReactElement {
  const result = useToolResult();

  if (result?.isError) {
    return (
      <Section title="New order">
        <p className="sm-error" role="alert">
          {errorText(result)}
        </p>
      </Section>
    );
  }

  const data = readData<FormData>(result);

  if (!data) {
    return (
      <Section title="New order">
        <p className="sm-note">Loading the customer and product lists…</p>
      </Section>
    );
  }

  return (
    <Section title="New order">
      <OrderForm app={app} connected={connected} data={data} />
    </Section>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("The widget root is missing.");
createRoot(rootElement).render(<OrderFormScreen />);
