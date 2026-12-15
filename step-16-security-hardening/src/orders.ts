/**
 * The SQL and the small pure functions behind the three tools this step adds:
 * `list_orders`, `get_sales_summary` and `create_order`.
 *
 * Same rule as `sales.ts`: the SQL is written by us, the company always travels
 * as `$1`, and no value is ever built into the SQL text. The tool handlers in
 * `order-tools.ts` only validate, run these statements through `forTenant` and
 * format the result.
 *
 * Everything a test can reach without a database lives here: the statements
 * themselves (so a test can check that each one filters by company), the cursor
 * encoding, and the validation rules for a new order.
 */

/** How many orders one page holds when the model does not say. */
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 50;

/**
 * One page of orders, newest first.
 *
 * The company is `$1` and is always the verified tenant's. The date range,
 * customer and product filters are `$2`–`$5`, and a missing filter is passed as
 * null, so one statement serves every combination. `$6`/`$7` are the cursor and
 * `$8` is the page size.
 *
 * The cursor is a keyset, not an offset: "everything older than this order".
 * `OFFSET` would re-read and re-sort every skipped row, and it can skip or
 * repeat a row when another order is written while the user pages.
 *
 * The product filter is `exists` rather than a join so an order with two
 * matching lines still appears once, and so the outer aggregates stay per
 * order.
 */
export const LIST_ORDERS_SQL = `
  select
    o.order_id,
    o.order_date::text as order_date,
    cu.name as customer,
    o.status,
    count(i.line_no)::int as lines,
    sum(i.quantity)::int as units,
    round(sum(i.quantity * i.unit_price), 2)::text as total
  from public.orders o
  join public.customers cu
    on cu.org_id = o.org_id and cu.customer_id = o.customer_id
  join public.order_items i
    on i.org_id = o.org_id and i.order_id = o.order_id
  where o.org_id = $1
    and ($2::date is null or o.order_date >= $2::date)
    and ($3::date is null or o.order_date <= $3::date)
    and ($4::text is null or lower(cu.name) = lower($4::text))
    and ($5::text is null or exists (
      select 1
        from public.order_items line
        join public.products p
          on p.org_id = line.org_id and p.product_id = line.product_id
       where line.org_id = o.org_id
         and line.order_id = o.order_id
         and lower(p.name) = lower($5::text)
    ))
    and ($6::date is null or (o.order_date, o.order_id) < ($6::date, $7::text))
  group by o.order_id, o.order_date, cu.name, o.status
  order by o.order_date desc, o.order_id desc
  limit $8
`;

export interface OrderRow {
  order_id: string;
  order_date: string;
  customer: string;
  status: string;
  lines: number;
  units: number;
  total: string;
}

export interface ListOrdersFilters {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
}

export interface OrderCursor {
  orderDate: string;
  orderId: string;
}

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

/** The day after a `YYYY-MM-DD` day, in the same form. */
function dayAfter(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

/**
 * Turns the last row of a page into the next page's cursor.
 *
 * Both halves are needed: an order date alone is not unique, so two orders on
 * the same day could make a page repeat or lose its neighbour.
 */
export function encodeCursor(orderDate: string, orderId: string): string {
  return btoa(JSON.stringify({ d: orderDate, o: orderId }));
}

/**
 * Reads a cursor this tool issued, or null.
 *
 * A cursor is input from the model, so it is checked rather than trusted. Null
 * means "start from the first page": the tool reports that plainly instead of
 * passing half a cursor into SQL.
 */
export function decodeCursor(cursor: string | undefined): OrderCursor | null {
  if (!cursor) {
    return null;
  }

  try {
    const value: unknown = JSON.parse(atob(cursor));

    if (
      typeof value === "object" &&
      value !== null &&
      "d" in value &&
      "o" in value &&
      typeof (value as { d: unknown }).d === "string" &&
      typeof (value as { o: unknown }).o === "string"
    ) {
      const date = (value as { d: string }).d;
      const id = (value as { o: string }).o;

      if (DATE_SHAPE.test(date) && id.length > 0 && id.length <= 40) {
        return { orderDate: date, orderId: id };
      }
    }
  } catch {
    // Not base64, or not JSON. Both mean the same thing to the caller.
  }

  return null;
}

/** The values for `LIST_ORDERS_SQL`, in `$1` … `$8` order. */
export function listOrdersParams(
  organizationId: string,
  filters: ListOrdersFilters,
  cursor: OrderCursor | null,
  pageSize: number,
): unknown[] {
  return [
    organizationId,
    filters.from ?? null,
    filters.to ?? null,
    filters.customer?.trim() || null,
    filters.product?.trim() || null,
    cursor?.orderDate ?? null,
    cursor?.orderId ?? null,
    // One more than the page, so the tool can say whether another page exists
    // without a second count query.
    pageSize + 1,
  ];
}

// ---------------------------------------------------------------------------
// get_sales_summary: the same questions, grouped as a summary.
// ---------------------------------------------------------------------------

/**
 * The three ways a manager asks for a total. Each one reuses the question step
 * 5 already wrote, so a summary and an answer can never disagree.
 */
export const SUMMARY_GROUPS = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
} as const;

export type SummaryGroup = keyof typeof SUMMARY_GROUPS;

// ---------------------------------------------------------------------------
// create_order
// ---------------------------------------------------------------------------

/** One row of a new order, as the model supplies it. */
export interface OrderLineInput {
  product: string;
  quantity: number;
}

export interface CreateOrderInput {
  customer: string;
  orderDate?: string;
  status?: "draft" | "placed";
  lines: OrderLineInput[];
}

export const MAX_ORDER_LINES = 20;
export const MAX_LINE_QUANTITY = 1000;

/** The catalog row a line is priced from, read inside the transaction. */
export interface ProductLookupRow {
  product_id: string;
  name: string;
  unit_price: string;
}

export const CUSTOMER_LOOKUP_SQL = `
  select customer_id, name
    from public.customers
   where org_id = $1 and lower(name) = lower($2)
`;

export const PRODUCT_LOOKUP_SQL = `
  select product_id, name, unit_price::text
    from public.products
   where org_id = $1 and lower(name) = any($2::text[])
`;

export const INSERT_ORDER_SQL = `
  insert into public.orders (org_id, order_id, customer_id, order_date, status)
  values ($1, $2, $3, $4, $5)
`;

/**
 * The month's sales so far, for the threshold event.
 *
 * It runs after the new order's lines are inserted, in the same transaction,
 * so the total includes the order that may have just crossed the threshold.
 */
export const MONTH_SALES_SQL = `
  select to_char(date_trunc('month', $2::date), 'YYYY-MM') as month,
         coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::text as total
    from public.orders o
    join public.order_items i
      on i.org_id = o.org_id and i.order_id = o.order_id
   where o.org_id = $1
     and o.order_date >= date_trunc('month', $2::date)
     and o.order_date < date_trunc('month', $2::date) + interval '1 month'
`;

/** The company's sales threshold; 0 when it has no settings row. */
export const SALES_THRESHOLD_SQL = `
  select coalesce(max(sales_threshold), 0)::numeric(14,2)::text as threshold
    from public.company_settings
   where org_id = $1
`;

/** The fixed head of the line insert; the rows are built per order. */
export const INSERT_ORDER_ITEMS_SQL = `
  insert into public.order_items
    (org_id, order_id, line_no, product_id, quantity, unit_price)
  values
`;

/**
 * The line insert with one tuple per line.
 *
 * Each line is six parameters starting at `$1` for the company, so the whole
 * statement is still parameterised: no product name, quantity or price is ever
 * written into the SQL text.
 */
export function insertOrderItemsSql(lineCount: number): string {
  const tuples = Array.from({ length: lineCount }, (_, index) => {
    const base = index * 6;
    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`;
  });

  return `${INSERT_ORDER_ITEMS_SQL} ${tuples.join(", ")}`;
}

/**
 * A new order id that cannot collide with another request's.
 *
 * The demo data uses `SO-1001` style ids, which would need a shared counter and
 * a lock to extend. A random suffix needs neither: two requests can create an
 * order at the same moment and the primary key still holds.
 */
export function newOrderId(): string {
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
  return `SO-${random}`;
}

/**
 * What is wrong with a new order, or an empty list.
 *
 * Kept separate from the handler so the rules are testable without a database,
 * and so the tool can name every problem at once instead of failing on the
 * first one. The model can then fix the input and retry.
 */
export function createOrderProblems(
  input: CreateOrderInput,
  today: string,
): string[] {
  const problems: string[] = [];
  const customer = input.customer.trim();

  if (customer.length === 0) {
    problems.push("A customer name is required.");
  } else if (customer.length > 100) {
    problems.push("The customer name is longer than 100 characters.");
  }

  if (input.lines.length === 0) {
    problems.push("An order needs at least one line.");
  } else if (input.lines.length > MAX_ORDER_LINES) {
    problems.push(`An order can hold at most ${MAX_ORDER_LINES} lines.`);
  }

  const seen = new Set<string>();

  for (const [index, line] of input.lines.entries()) {
    const product = line.product.trim();
    const position = index + 1;

    if (product.length === 0) {
      problems.push(`Line ${position}: a product name is required.`);
    } else {
      const key = product.toLowerCase();

      if (seen.has(key)) {
        // Two lines for one product would hide the total quantity in two
        // places, and the model usually means one line.
        problems.push(
          `Line ${position}: "${product}" appears twice. Put both quantities on one line.`,
        );
      }
      seen.add(key);
    }

    if (
      !Number.isInteger(line.quantity) ||
      line.quantity < 1 ||
      line.quantity > MAX_LINE_QUANTITY
    ) {
      problems.push(
        `Line ${position}: quantity must be a whole number from 1 to ${MAX_LINE_QUANTITY}.`,
      );
    }
  }

  if (input.orderDate !== undefined) {
    const date = input.orderDate.trim();

    // An optional field the model filled with an empty string means "not
    // given", not "the empty date". Treating it as absent lets a harmless
    // no-op retry succeed instead of failing the call on a schema detail.
    if (date.length > 0) {
      const parsed = new Date(`${date}T00:00:00Z`);

      if (!DATE_SHAPE.test(date) || Number.isNaN(parsed.getTime())) {
        problems.push("The order date must be a real date in YYYY-MM-DD form.");
      } else if (date > dayAfter(today)) {
        // `today` is the server's UTC day, but a person in a timezone ahead of
        // UTC can already be on the next day, and the form sends the date they
        // picked. So one day ahead is allowed; two is a mistake.
        problems.push(
          `The order date ${date} is in the future. Today is ${today}; an order records a sale that has happened. Leave the date out to date the order today.`,
        );
      }
    }
  }

  return problems;
}
