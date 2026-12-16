/**
 * `open_order_form`: the tool whose widget lets a person fill in an order.
 *
 * The tool itself reads only two small lists, the company's customer names and
 * product names with catalog prices. The form then calls the existing
 * `create_order` tool through the host, so the validation, pricing and
 * transaction stay in one place and run as the signed-in user.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import { requireTenant } from "./tenant";
import { WIDGET_URIS } from "./widgets";

/** Enough names to fill a form, small enough for a tool result. */
export const FORM_CUSTOMERS_SQL = `
  select name
    from public.customers
   where org_id = $1
   order by name
   limit 100
`;

export const FORM_PRODUCTS_SQL = `
  select name, unit_price::text as unit_price
    from public.products
   where org_id = $1
   order by name
   limit 100
`;

export function registerWidgetTools(server: McpServer): void {
  server.registerTool(
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Open an interactive order form so a person can choose a customer, add products and units, and submit the order themselves. Use it when the user wants to enter an order by hand or fill in a form. The form calls create_order for them, with the same checks. Never invent customer or product names; the form lists the real ones.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        customers: z.array(z.string()),
        products: z.array(
          z.object({
            name: z.string(),
            unitPrice: z.string(),
          }),
        ),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.orderForm } },
    },
    async () => {
      const tenant = requireTenant();

      try {
        const result = await forTenant(tenant, async (query) => {
          const customers = await query<{ name: string }>(
            FORM_CUSTOMERS_SQL,
            [tenant.organizationId],
          );
          const products = await query<{
            name: string;
            unit_price: string;
          }>(FORM_PRODUCTS_SQL, [tenant.organizationId]);

          return { customers, products };
        });

        const customers = result.customers.map((row) => row.name);
        const products = result.products.map((row) => ({
          name: row.name,
          unitPrice: row.unit_price,
        }));

        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Order form ready: ${customers.length} customer(s) and ${products.length} product(s) for your company.`,
                "If this client cannot show the form, collect the customer name, products and quantities in the chat and call create_order instead.",
              ].join("\n"),
            },
          ],
          structuredContent: {
            customers,
            products,
            note: "Only your company's customers and products are listed. Submitting the form calls create_order, which prices each line from the catalog and writes the order in one transaction.",
          },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`[widgets] form data query failed: ${detail}`);

        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: "The customer and product lists could not be read. Check that the HYPERDRIVE binding is set for this Worker and that the migrations have run on its branch, then try again.",
            },
          ],
        };
      }
    },
  );
}
