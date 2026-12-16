/**
 * The three tools this step adds to the server:
 *
 *   list_orders       — page through orders with filters and a cursor
 *   get_sales_summary — totals by month, product or customer
 *   create_order      — one validated, transactional write
 *
 * Each handler reads the company from the verified tenant (never from an
 * argument), runs fixed SQL through `forTenant` so the company is set for that
 * transaction, and returns a short text answer beside structured content.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import {
  CUSTOMER_LOOKUP_SQL,
  DEFAULT_PAGE_SIZE,
  INSERT_ORDER_SQL,
  LIST_ORDERS_SQL,
  MAX_PAGE_SIZE,
  MONTH_SALES_SQL,
  PRODUCT_LOOKUP_SQL,
  SALES_THRESHOLD_SQL,
  SUMMARY_GROUPS,
  createOrderProblems,
  decodeCursor,
  encodeCursor,
  insertOrderItemsSql,
  listOrdersParams,
  newOrderId,
  type OrderRow,
  type ProductLookupRow,
} from "./orders";
import {
  BUSINESS_QUESTION_IDS,
  QUESTION_SPECS,
  answerText,
  formatAmount,
  formatRows,
  questionParams,
  type SalesRow,
} from "./sales";
import { requireTenant, tenantEnvelope } from "./tenant";
import { checkWriteRateLimit } from "./rate-limit";
import { WIDGET_URIS } from "./widgets";
import { writeOutbox, pendingOutboxIds } from "./event-store";
import { orderCreatedEvent, thresholdReachedEvent } from "./events";
import { env } from "cloudflare:workers";
import { audited } from "./audit";
import { safeErrorMessage } from "./secrets";
import { withSpan } from "./spans";

/** A row value after `pg` has parsed it. */
const rowSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);

const orderRowSchema = z.object({
  order_id: z.string(),
  order_date: z.string(),
  customer: z.string(),
  status: z.string(),
  lines: z.number(),
  units: z.number(),
  total: z.string(),
});

/**
 * A database failure is not the model's mistake, so the answer says what to
 * check instead of sending a raw driver message. The detail goes to the log,
 * where it is useful and where nothing is shown to the user.
 */
function databaseFailure(error: unknown) {
  console.error(`[orders] database query failed: ${safeErrorMessage(error)}`);

  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: "The sales database could not answer that. Check that the HYPERDRIVE binding is set for this Worker and that the migrations have run on its branch, then try again.",
      },
    ],
  };
}

/** Today as `YYYY-MM-DD`, the form Postgres stores a date in. */
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function registerOrderTools(server: McpServer): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Page through this company's orders, newest first. Optional filters: a date range, a customer's exact name, and a product's exact name. Each page is small, and the answer carries a cursor to fetch the next page; pass that cursor back unchanged. Use this instead of asking for all orders, and use it when the user asks to see, browse or page through orders.",
      inputSchema: z.object({
        from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Earliest order date to include, as YYYY-MM-DD."),
        to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Latest order date to include, as YYYY-MM-DD."),
        customer: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Only orders placed by this customer, matched on the exact name. Use best_customers first if you are unsure of the spelling.",
          ),
        product: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Only orders that contain this product, matched on the exact name. Use top_products first if you are unsure of the name.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_PAGE_SIZE)
          .optional()
          .describe(
            `How many orders this page holds, from 1 to ${MAX_PAGE_SIZE}. Defaults to ${DEFAULT_PAGE_SIZE}.`,
          ),
        cursor: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe(
            "The nextCursor from the previous page, unchanged. Leave it out for the first page.",
          ),
      }),
      outputSchema: z.object({
        orders: z.array(orderRowSchema),
        count: z.number(),
        nextCursor: z.string().nullable(),
        filters: z.object({
          from: z.string().nullable(),
          to: z.string().nullable(),
          customer: z.string().nullable(),
          product: z.string().nullable(),
        }),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      // The orders table widget. A host that does not render apps simply shows
      // the text and structured content above, so the tool still works there.
      _meta: { ui: { resourceUri: WIDGET_URIS.ordersTable } },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      const tenant = requireTenant();
      const pageSize = limit ?? DEFAULT_PAGE_SIZE;

      if (from && to && from > to) {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: `The range starts on ${from}, after it ends on ${to}. Give a start date on or before the end date, or leave one of them out.`,
            },
          ],
        };
      }

      const position = decodeCursor(cursor);

      if (cursor && !position) {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: "That cursor is not one list_orders issued. Call list_orders again without a cursor to start from the first page.",
            },
          ],
        };
      }

      try {
        const rows = await forTenant(tenant, (query) =>
          query<OrderRow>(
            LIST_ORDERS_SQL,
            listOrdersParams(
              tenant.organizationId,
              { from, to, customer, product },
              position,
              pageSize,
            ),
          ),
        );

        // The query asks for one more row than a page holds, so this tells us
        // whether a next page exists without a second query.
        const hasMore = rows.length > pageSize;
        const orders = hasMore ? rows.slice(0, pageSize) : rows;
        const last = orders[orders.length - 1];
        const nextCursor =
          hasMore && last
            ? encodeCursor(last.order_date, last.order_id)
            : null;

        const filterLine = [
          from ? `from ${from}` : "",
          to ? `to ${to}` : "",
          customer ? `customer "${customer.trim()}"` : "",
          product ? `product "${product.trim()}"` : "",
        ]
          .filter(Boolean)
          .join(", ");

        const heading =
          orders.length === 0
            ? `No orders match${filterLine ? ` (${filterLine})` : ""}.`
            : `${orders.length} order(s), newest first${filterLine ? ` (${filterLine})` : ""}. Amounts in PKR.`;

        return {
          content: [
            {
              type: "text" as const,
              text:
                orders.length === 0
                  ? heading
                  : [
                      heading,
                      "",
                      formatRows(orders),
                      "",
                      nextCursor
                        ? `More orders: call list_orders again with cursor "${nextCursor}".`
                        : "That is the last page.",
                    ].join("\n"),
            },
          ],
          structuredContent: {
            orders,
            count: orders.length,
            nextCursor,
            filters: {
              from: from ?? null,
              to: to ?? null,
              customer: customer?.trim() ?? null,
              product: product?.trim() ?? null,
            },
            note: "Scoped to your company only. Every page starts where the previous one stopped, so paging never repeats or skips an order.",
          },
        };
      } catch (error) {
        return databaseFailure(error);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Give a short summary of this company's sales, grouped by month, by product or by customer. Use it when the user asks for totals, a breakdown or how the business is doing. Amounts are in PKR, and the answer is a summary, never the whole table.",
      inputSchema: z.object({
        groupBy: z
          .enum(["month", "product", "customer"])
          .describe(
            "How to group the totals: month (revenue, orders and units per month), product (top products by revenue) or customer (top customers by revenue).",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe(
            "How many rows for product and customer. From 1 to 20; defaults to 5. Ignored for month, which lists every month.",
          ),
      }),
      outputSchema: z.object({
        groupBy: z.enum(["month", "product", "customer"]),
        question: z.enum(BUSINESS_QUESTION_IDS),
        rows: z.array(rowSchema),
        rowCount: z.number(),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      // The sales chart widget.
      _meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
    },
    async ({ groupBy, limit }) => {
      const tenant = requireTenant();
      // Reuse the step 5 question rather than a second copy of the SQL, so a
      // summary and an answer to the same question cannot disagree.
      const question = SUMMARY_GROUPS[groupBy];

      try {
        const rows = await forTenant(tenant, (query) =>
          query<SalesRow>(
            QUESTION_SPECS[question].sql,
            questionParams(question, tenant.organizationId, { limit }),
          ),
        );

        return {
          content: [
            {
              type: "text" as const,
              text: answerText(question, rows, rows.length),
            },
          ],
          structuredContent: {
            groupBy,
            question,
            rows,
            rowCount: rows.length,
            note: "Scoped to your company only. Amounts are in PKR.",
          },
        };
      } catch (error) {
        return databaseFailure(error);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for this company: one customer, one or more products with quantities, and an optional date. The order and its lines are written in one transaction, so either all of it is stored or none of it is. Unit prices are copied from the catalog, so a later price change does not rewrite this order. The customer and product names must match rows that already exist; the answer says which name was not found.",
      inputSchema: z.object({
        customer: z
          .string()
          .min(1)
          .max(100)
          .describe("The customer's exact name, as it appears in this company's data."),
        orderDate: z
          .string()
          // An empty string is how a model often says "no date". Accept it as
          // absent; a real date still has to be YYYY-MM-DD.
          .regex(/^(\d{4}-\d{2}-\d{2})?$/)
          .optional()
          .describe(
            "The date of a sale that has already happened, as YYYY-MM-DD. Leave it out (or empty) to date the order today; do not guess a date the user did not give you.",
          ),
        status: z
          .enum(["draft", "placed"])
          .optional()
          .describe(
            "placed (default) stores a sale that has happened; draft stores an order still being prepared.",
          ),
        lines: z
          .array(
            z.object({
              product: z
                .string()
                .min(1)
                .max(100)
                .describe("The product's exact name, as it appears in this company's catalog."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(1000)
                .describe("How many units, from 1 to 1000."),
            }),
          )
          .min(1)
          .max(20)
          .describe("The order's lines, one per product. At most 20."),
      }),
      outputSchema: z.object({
        order: z.object({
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
        }),
        note: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    audited("create_order", async (input) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;
      return executeCreateOrder(tenant, input);
    }),
  );
}

export async function executeCreateOrder(
  tenant: ReturnType<typeof requireTenant>,
  input: {
    customer: string;
    orderDate?: string;
    status?: "draft" | "placed";
    lines: { product: string; quantity: number }[];
  },
) {
  const todayText = today();
  const problems = createOrderProblems(input, todayText);

  if (problems.length > 0) {
    return {
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text: [
            "The order was not created. Fix these and try again:",
            ...problems.map((problem) => `- ${problem}`),
          ].join("\n"),
        },
      ],
    };
  }

  const customerName = input.customer.trim();
  const wanted = input.lines.map((line) => line.product.trim().toLowerCase());

  try {
    const result = await forTenant(tenant, async (query) => {
      // Everything below runs in one transaction with the company set, so
      // a customer or product of another company is simply not visible. The
      // "not found" answer is therefore the same whether the row is missing
      // or belongs to someone else (book lesson 19.10).
      const [customer] = await query<{ customer_id: string; name: string }>(
        CUSTOMER_LOOKUP_SQL,
        [tenant.organizationId, customerName],
      );

      if (!customer) {
        return { kind: "no-customer" as const };
      }

      const products = await query<ProductLookupRow>(PRODUCT_LOOKUP_SQL, [
        tenant.organizationId,
        wanted,
      ]);

      const byName = new Map(
        products.map((product) => [product.name.toLowerCase(), product]),
      );

      const missing = input.lines
        .map((line) => line.product.trim())
        .filter((name) => !byName.has(name.toLowerCase()));

      if (missing.length > 0) {
        return { kind: "no-products" as const, missing };
      }

      const orderId = newOrderId();
      const orderDate = input.orderDate?.trim() || todayText;
      const status = input.status ?? "placed";

      await query(INSERT_ORDER_SQL, [
        tenant.organizationId,
        orderId,
        customer.customer_id,
        orderDate,
        status,
      ]);

      const lines = input.lines.map((line, index) => {
        const product = byName.get(line.product.trim().toLowerCase());

        // The missing check above guarantees this, and the throw documents
        // the guarantee instead of hiding it behind `!`.
        if (!product) {
          throw new Error(`product disappeared inside the transaction: ${line.product}`);
        }

        return {
          lineNo: index + 1,
          product: product.name,
          productId: product.product_id,
          quantity: line.quantity,
          unitPrice: product.unit_price,
          lineTotal: (Number(product.unit_price) * line.quantity).toFixed(2),
        };
      });

      // One insert for all lines: each line is six parameters, starting at
      // $1 for the company, so no value can be read as SQL.
      const values: unknown[] = [];

      for (const line of lines) {
        values.push(
          tenant.organizationId,
          orderId,
          line.lineNo,
          line.productId,
          line.quantity,
          line.unitPrice,
        );
      }

      await query(insertOrderItemsSql(lines.length), values);

      const total = lines
        .reduce((sum, line) => sum + Number(line.lineTotal), 0)
        .toFixed(2);

      // Step 15: the events are written in this same transaction, so a
      // rolled-back order can never announce itself. The outbox is a table,
      // not a send: nothing here waits on a subscriber.
      const events = [
        orderCreatedEvent({
          orgId: tenant.organizationId,
          orderId,
          total,
          customerName: customer.name,
        }),
      ];

      const [month] = await query<{ month: string; total: string }>(
        MONTH_SALES_SQL,
        [tenant.organizationId, orderDate],
      );

      const [settings] = await query<{ threshold: string }>(
        SALES_THRESHOLD_SQL,
        [tenant.organizationId],
      );

      const threshold = Number(settings?.threshold ?? 0);
      const monthTotal = Number(month?.total ?? 0);

      if (month && threshold > 0 && monthTotal >= threshold) {
        events.push(
          thresholdReachedEvent({
            orgId: tenant.organizationId,
            month: month.month,
            total: month.total,
            threshold: threshold.toFixed(2),
          }),
        );
      }

      for (const event of events) {
        await writeOutbox(query, tenant, event);
      }

      return {
        kind: "created" as const,
        order: {
          orderId,
          orderDate,
          status,
          customer: customer.name,
          lines: lines.map(({ productId: _productId, ...line }) => line),
          total,
        },
        eventIds: events.map((event) => event.eventId),
      };
    });

    if (result.kind === "no-customer") {
      return {
        isError: true as const,
        content: [
          {
            type: "text" as const,
            text: `There is no customer named "${customerName}" in this company. Use best_customers to see the exact names, then try again. No order was created.`,
          },
        ],
      };
    }

    if (result.kind === "no-products") {
      return {
        isError: true as const,
        content: [
          {
            type: "text" as const,
            text: [
              `These products are not in this company's catalog: ${result.missing.map((name) => `"${name}"`).join(", ")}.`,
              "Use top_products or describe_schema to see the exact names, then try again. No order was created.",
            ].join("\n"),
          },
        ],
      };
    }

    const { order } = result;

    // Publish after the commit. The outbox rows are the truth and this
    // message only speeds delivery up; it also re-sends anything left by an
    // earlier failed send, so a lost message is retried by the next order
    // instead of staying in the outbox forever.
    const pending = await pendingOutboxIds(tenant, 50).catch(() => []);

    if (pending.length > 0) {
      try {
        await withSpan("queue.send", { "queue.name": "events" }, () =>
          env.EVENTS_QUEUE.send({
            ...tenantEnvelope(tenant, crypto.randomUUID()),
            eventIds: pending,
          }),
        );
      } catch (error) {
        console.error(
          `[events] could not enqueue ${pending.join(", ")}: ${
            error instanceof Error ? error.message : "unknown error"
          }`,
        );
      }
    }

    return {
      content: [
        {
          type: "text" as const,
          text: [
            `Created order ${order.orderId} for ${order.customer} on ${order.orderDate} (${order.status}).`,
            "",
            formatRows(
              order.lines.map((line) => ({
                line: line.lineNo,
                product: line.product,
                quantity: line.quantity,
                unit_price: line.unitPrice,
                line_total: line.lineTotal,
              })),
            ),
            "",
            `Total: ${formatAmount(order.total)} PKR. Unit prices are the catalog prices at the moment of the order.`,
          ].join("\n"),
        },
      ],
      structuredContent: {
        order,
        note: "Written in one transaction for your company only. The order and its lines are stored together, or not at all.",
      },
    };
  } catch (error) {
    return databaseFailure(error);
  }
}
