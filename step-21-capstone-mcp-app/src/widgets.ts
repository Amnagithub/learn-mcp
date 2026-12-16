/**
 * The MCP Apps screens this server can show.
 *
 * A widget has two halves. The tool names the screen through
 * `_meta.ui.resourceUri`, and the resource serves the HTML bundle. The host
 * fetches the resource, renders it in a sandboxed iframe and forwards the tool
 * result to it. The same standard is used in Claude and ChatGPT.
 *
 * The screens are a small library (widgets/parts.tsx): KPI cards, a bar chart,
 * a data table, plus composed screens - the stock table, the reorder form, the
 * purchase-order card, the inventory dashboard and the plan. The descriptions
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
import stockTableHtml from "../widgets/dist/stock-table.html?raw";
import reorderFormHtml from "../widgets/dist/reorder-form.html?raw";
import poCardHtml from "../widgets/dist/po-card.html?raw";
import kpiCardsHtml from "../widgets/dist/kpi-card.html?raw";
import dashboardHtml from "../widgets/dist/dashboard.html?raw";
import planUsageHtml from "../widgets/dist/plan-usage.html?raw";

/** The URIs tools point at with `_meta.ui.resourceUri`. */
export const WIDGET_URIS = {
  stockTable: "ui://stockroom/stock-table.html",
  reorderForm: "ui://stockroom/reorder-form.html",
  poCard: "ui://stockroom/po-card.html",
  kpiCards: "ui://stockroom/kpi-card.html",
  dashboard: "ui://stockroom/dashboard.html",
  planUsage: "ui://stockroom/plan-usage.html",
} as const;

const WIDGETS = [
  {
    name: "Stock table",
    uri: WIDGET_URIS.stockTable,
    description:
      "A pageable table of this company's products with their stock level, reorder point, cost and supplier. Use it when the question is about what is in stock or what is low.",
    html: stockTableHtml,
  },
  {
    name: "Reorder form",
    uri: WIDGET_URIS.reorderForm,
    description:
      "A form to reorder the products at or below their reorder point: choose a supplier, adjust quantities and place the order. Use it when a person wants to fill the reorder in themselves.",
    html: reorderFormHtml,
  },
  {
    name: "Purchase order card",
    uri: WIDGET_URIS.poCard,
    description:
      "One purchase order: status, supplier, who requested and approved it, its total and its lines.",
    html: poCardHtml,
  },
  {
    name: "KPI cards",
    uri: WIDGET_URIS.kpiCards,
    description:
      "A row of key numbers for this company (products, low stock, stock value, open orders). Use it for a short 'how are we doing' answer.",
    html: kpiCardsHtml,
  },
  {
    name: "Inventory dashboard",
    uri: WIDGET_URIS.dashboard,
    description:
      "A composed screen: KPI cards, a chart and tables, arranged by intent. Use it when the question needs more than one view at once.",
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
