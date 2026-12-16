/**
 * The three MCP Apps screens this step adds.
 *
 * A widget has two halves. The tool names the screen through
 * `_meta.ui.resourceUri`, and the resource serves the HTML bundle. The host
 * fetches the resource, renders it in a sandboxed iframe and forwards the tool
 * result to it. The same standard is used in Claude and ChatGPT.
 *
 * The HTML is imported with Vite's `?raw` loader, so the bundle is inlined into
 * the Worker at build time. `npm run build:widgets` creates it first.
 */
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import ordersTableHtml from "../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../widgets/dist/sales-chart.html?raw";
import orderFormHtml from "../widgets/dist/order-form.html?raw";
import taskStatusHtml from "../widgets/dist/task-status.html?raw";

/** The URIs tools point at with `_meta.ui.resourceUri`. */
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status.html",
} as const;

const WIDGETS = [
  {
    name: "Orders table",
    uri: WIDGET_URIS.ordersTable,
    description:
      "An orders table with the order id, date, customer, status, line count, units and total.",
    html: ordersTableHtml,
  },
  {
    name: "Sales chart",
    uri: WIDGET_URIS.salesChart,
    description:
      "A horizontal bar chart of sales totals by month, product or customer.",
    html: salesChartHtml,
  },
  {
    name: "Order form",
    uri: WIDGET_URIS.orderForm,
    description:
      "A form to record a new order; it calls create_order through the host.",
    html: orderFormHtml,
  },
  {
    name: "Task status",
    uri: WIDGET_URIS.taskStatus,
    description:
      "The progress of one sales-report task, then its finished report.",
    html: taskStatusHtml,
  },
] as const;

/** Registers every widget as a `ui://` resource the host can render. */
export function registerWidgets(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description },
      async (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: RESOURCE_MIME_TYPE,
            text: widget.html,
          },
        ],
      }),
    );
  }
}
