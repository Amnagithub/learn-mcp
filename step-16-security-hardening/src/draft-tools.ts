import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { executeCreateOrder } from "./order-tools";
import { checkWriteRateLimit } from "./rate-limit";
import { requireTenant } from "./tenant";
import { getUserStateStub, type DraftOrder } from "./user-state";

function draftText(draft: DraftOrder): string {
  const lines = draft.lines.length
    ? draft.lines
        .map((l, i) => `${i + 1}. ${l.product} x ${l.quantity}`)
        .join("\n")
    : "(no lines yet)";
  const header = [
    `Customer: ${draft.customer ?? "(not set)"}`,
    `Order date: ${draft.orderDate ?? "(default: today)"}`,
    `Status: ${draft.status ?? "placed"}`,
  ].join("\n");
  const submitted = draft.submittedOrderId
    ? `\nSubmitted order: ${draft.submittedOrderId}`
    : "";
  return `${header}\nLines:\n${lines}${submitted}`;
}

function missingDraftFields(draft: DraftOrder): string[] {
  const problems: string[] = [];
  if (!draft.customer || draft.customer.trim().length === 0) {
    problems.push("customer is required (set it with add_to_draft).");
  }
  if (draft.lines.length === 0) {
    problems.push("at least one line is required (add a product with add_to_draft).");
  }
  return problems;
}

export function registerDraftTools(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to draft order",
      description:
        "Add a product line to the signed-in user's draft order, or update an existing line's quantity. You can also set the customer, orderDate (YYYY-MM-DD) and status (draft/placed) on the same call. The draft is stored per user in a Durable Object so it survives across messages; it is not written to Neon until submit_draft. Use this to build an order over several calls.",
      inputSchema: z.object({
        product: z
          .string()
          .min(1)
          .max(100)
          .describe("The product's exact name, as it appears in the catalog."),
        quantity: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .describe("How many units (1-1000). Replaces the quantity if the product is already in the draft."),
        customer: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("The customer's exact name. Set it once; later calls can omit it."),
        orderDate: z
          .string()
          .regex(/^(\d{4}-\d{2}-\d{2})?$/)
          .optional()
          .describe("Order date YYYY-MM-DD (optional; defaults to today on submit)."),
        status: z
          .enum(["draft", "placed"])
          .optional()
          .describe("Order status (default placed)."),
      }),
      outputSchema: z.object({
        draft: z.object({
          customer: z.string().nullable(),
          orderDate: z.string().nullable(),
          status: z.string(),
          lines: z.array(z.object({ product: z.string(), quantity: z.number() })),
          lineCount: z.number(),
        }),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ product, quantity, customer, orderDate, status }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      const stub = getUserStateStub(tenant);
      const draft = (await stub.addToDraft({
        product,
        quantity,
        customer,
        orderDate,
        status,
      })) as DraftOrder;

      return {
        content: [
          {
            type: "text" as const,
            text: `Draft updated for this user.\n${draftText(draft)}\n\nUse submit_draft to place it, or view_draft/clear_draft to review/reset.`,
          },
        ],
        structuredContent: {
          draft: {
            customer: draft.customer ?? null,
            orderDate: draft.orderDate ?? null,
            status: draft.status ?? "placed",
            lines: draft.lines,
            lineCount: draft.lines.length,
          },
        },
      };
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View draft order",
      description:
        "Show the signed-in user's current draft order (customer, date, status, lines). The draft is per-user and stored in a Durable Object; it is not visible to other users or other companies.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        draft: z.object({
          customer: z.string().nullable(),
          orderDate: z.string().nullable(),
          status: z.string(),
          lines: z.array(z.object({ product: z.string(), quantity: z.number() })),
          lineCount: z.number(),
          submittedOrderId: z.string().nullable(),
        }),
        empty: z.boolean(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const tenant = requireTenant();
      const stub = getUserStateStub(tenant);
      const draft = (await stub.getDraft()) as DraftOrder;
      const empty = draft.lines.length === 0 && !draft.customer;
      return {
        content: [
          {
            type: "text" as const,
            text: empty
              ? "No draft order for this user. Use add_to_draft to start one."
              : `Current draft for this user.\n${draftText(draft)}`,
          },
        ],
        structuredContent: {
          draft: {
            customer: draft.customer ?? null,
            orderDate: draft.orderDate ?? null,
            status: draft.status ?? "placed",
            lines: draft.lines,
            lineCount: draft.lines.length,
            submittedOrderId: draft.submittedOrderId ?? null,
          },
          empty,
        },
      };
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear draft order",
      description:
        "Clear the signed-in user's draft order without creating an order. Use this to start over. It only affects this user's draft.",
      inputSchema: z.object({}),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      const stub = getUserStateStub(tenant);
      await stub.clearDraft();
      return {
        content: [{ type: "text" as const, text: "Draft cleared for this user." }],
        structuredContent: { cleared: true },
      };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit draft order",
      description:
        "Validate the signed-in user's draft and create the order in Neon using the same rules as create_order. The draft is cleared only after the order is saved, so a failed save leaves the draft in place for a retry. Use view_draft first if you need to confirm it.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        order: z
          .object({
            orderId: z.string(),
            orderDate: z.string(),
            status: z.string(),
            customer: z.string(),
            lines: z.array(
              z.object({
                lineNo: z.number(),
                product: z.string(),
                quantity: z.number(),
                unitPrice: z.string(),
                lineTotal: z.string(),
              }),
            ),
            total: z.string(),
          })
          .nullable(),
        note: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      const stub = getUserStateStub(tenant);
      const draft = (await stub.getDraft()) as DraftOrder;

      // If a previous submit saved the order but clearing the draft failed,
      // return the already-created order instead of creating a duplicate.
      if (draft.submittedOrderId) {
        await stub.clearDraft();
        return {
          content: [
            {
              type: "text" as const,
              text: `Draft was already submitted as order ${draft.submittedOrderId}. The draft has been cleared.`,
            },
          ],
          structuredContent: { order: null, note: `Already submitted as ${draft.submittedOrderId}.` },
        };
      }

      const problems = missingDraftFields(draft);
      if (problems.length > 0) {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text:
                "The draft is not ready to submit. Fix these and try again:\n" +
                problems.map((p) => `- ${p}`).join("\n"),
            },
          ],
        };
      }

      // Validate/create through the existing create_order logic (same validation,
      // same transaction, same catalog lookups). We pass the draft as the input.
      const result = await executeCreateOrder(tenant, {
        customer: draft.customer!,
        orderDate: draft.orderDate,
        status: draft.status,
        lines: draft.lines.map((l) => ({ product: l.product, quantity: l.quantity })),
      });

      if ((result as { isError?: boolean }).isError) {
        // Save failed or validation failed — keep the draft so the user can fix it.
        return result;
      }

      // The order is saved in Neon. Only now clear the draft.
      const order = (result as { structuredContent?: { order?: { orderId: string } } })
        .structuredContent?.order;
      if (order?.orderId) {
        // Mark then clear: if clear fails after mark, a retry returns the same order.
        await stub.markSubmitted(order.orderId);
      }
      await stub.clearDraft();

      return result;
    },
  );
}
