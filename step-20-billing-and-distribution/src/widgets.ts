/**
 * The MCP Apps screens this server can show.
 *
 * A widget has two halves. The tool names the screen through
 * `_meta.ui.resourceUri`, and the resource serves the HTML bundle. The host
 * fetches the resource, renders it in a sandboxed iframe and forwards the tool
 * result to it. The same standard is used in Claude and ChatGPT.
 *
 * From step 19 the screens are a small library (widgets/parts.tsx): KPI cards,
 * a bar chart, a data table, a form and a report block, plus `open_dashboard`,
 * which composes them into one screen from the user's intent. The descriptions
 * below are written for the model, because they are how it picks a screen.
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
import kpiCardsHtml from "../widgets/dist/kpi-card.html?raw";
import dashboardHtml from "../widgets/dist/dashboard.html?raw";
import planUsageHtml from "../widgets/dist/plan-usage.html?raw";

/** The URIs tools point at with `_meta.ui.resourceUri`. */
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status.html",
  kpiCards: "ui://stockroom/kpi-card.html",
  dashboard: "ui://stockroom/dashboard.html",
  planUsage: "ui://stockroom/plan-usage.html",
} as const;

const WIDGETS = [
  {
    name: "Orders table",
    uri: WIDGET_URIS.ordersTable,
    description:
      "A pageable table of this company's orders: id, date, customer, status, lines, units and total. Use it when the question is about individual orders.",
    html: ordersTableHtml,
  },
  {
    name: "Sales chart",
    uri: WIDGET_URIS.salesChart,
    description:
      "A horizontal bar chart of revenue by month, product or customer. Use it for one trend or ranking, not for a table of records.",
    html: salesChartHtml,
  },
  {
    name: "Order form",
    uri: WIDGET_URIS.orderForm,
    description:
      "A form to record a new order by hand; it calls create_order through the host. Use it when a person wants to fill the order in themselves.",
    html: orderFormHtml,
  },
  {
    name: "Report status",
    uri: WIDGET_URIS.taskStatus,
    description:
      "One sales-report run: its progress, then the finished report's monthly, product and customer totals.",
    html: taskStatusHtml,
  },
  {
    name: "KPI cards",
    uri: WIDGET_URIS.kpiCards,
    description:
      "A row of key numbers for this company (revenue, orders, average order value and so on). Use it for a short 'how are we doing' answer.",
    html: kpiCardsHtml,
  },
  {
    name: "Dashboard",
    uri: WIDGET_URIS.dashboard,
    description:
      "A composed screen: KPI cards, a chart, a table, a report or the order form, arranged by intent. Use it when the question needs more than one view at once.",
    html: dashboardHtml,
  },
  {
    name: "Plan and usage",
    uri: WIDGET_URIS.planUsage,
    description:
      "The company's plan, its monthly limits and how much of each is used, with the reset date. Use it when the user asks what plan they are on or why something was refused.",
    html: planUsageHtml,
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
