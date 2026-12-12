/**
 * The questions this server can answer about a company's sales.
 *
 * Everything here is plain data and pure functions: the SQL is written by us,
 * the company always travels as `$1`, and no value is ever built into the SQL
 * text. The tools in `sales-tools.ts` only choose a question, run it and format
 * the rows, so the part that could leak one company's data to another is small
 * enough to read in one sitting.
 *
 * The model never writes SQL. It picks one of these named questions, which is
 * the design practice question 4 asks about.
 */

export const BUSINESS_QUESTION_IDS = [
  "monthly_revenue",
  "top_products",
  "top_products_by_units",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "largest_orders",
  "catalog_vs_sold_price",
  "customer_orders",
] as const;

export type BusinessQuestionId = (typeof BUSINESS_QUESTION_IDS)[number];

export interface QuestionSpec {
  id: BusinessQuestionId;
  title: string;
  /** One line for the tool's enum description, written for the model. */
  description: string;
  /** Fixed SQL. The company is always `$1`; never a value from the model. */
  sql: string;
  /** A top-N question: the second parameter is the limit. */
  usesLimit?: boolean;
  /** `customer_orders`: the second parameter is the customer's name. */
  needsCustomer?: boolean;
}

export const DEFAULT_LIMIT = 5;

const MONEY = "round(sum(i.quantity * i.unit_price), 2)::text";

export const QUESTION_SPECS: Record<BusinessQuestionId, QuestionSpec> = {
  monthly_revenue: {
    id: "monthly_revenue",
    title: "Monthly revenue",
    description: "revenue, orders and units for each month",
    sql: `
      select
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month,
        count(distinct o.order_id)::int as orders,
        sum(i.quantity)::int as units,
        ${MONEY} as revenue
      from public.orders o
      join public.order_items i
        on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
      group by 1
      order by 1
    `,
  },

  top_products: {
    id: "top_products",
    title: "Top products by revenue",
    description: "the products that earned the most",
    usesLimit: true,
    sql: `
      select
        p.name as product,
        c.name as category,
        sum(i.quantity)::int as units,
        ${MONEY} as revenue
      from public.order_items i
      join public.products p
        on p.org_id = i.org_id and p.product_id = i.product_id
      join public.categories c
        on c.org_id = p.org_id and c.category_id = p.category_id
      where i.org_id = $1
      group by p.name, c.name
      order by sum(i.quantity * i.unit_price) desc, p.name
      limit $2
    `,
  },

  top_products_by_units: {
    id: "top_products_by_units",
    title: "Top products by units",
    description: "the products that sold the most units",
    usesLimit: true,
    sql: `
      select
        p.name as product,
        c.name as category,
        sum(i.quantity)::int as units,
        ${MONEY} as revenue
      from public.order_items i
      join public.products p
        on p.org_id = i.org_id and p.product_id = i.product_id
      join public.categories c
        on c.org_id = p.org_id and c.category_id = p.category_id
      where i.org_id = $1
      group by p.name, c.name
      order by sum(i.quantity) desc, p.name
      limit $2
    `,
  },

  best_customers: {
    id: "best_customers",
    title: "Best customers by revenue",
    description: "the customers who spent the most",
    usesLimit: true,
    sql: `
      select
        cu.name as customer,
        cu.city,
        count(distinct o.order_id)::int as orders,
        ${MONEY} as revenue
      from public.orders o
      join public.customers cu
        on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      join public.order_items i
        on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
      group by cu.name, cu.city
      order by sum(i.quantity * i.unit_price) desc, cu.name
      limit $2
    `,
  },

  revenue_by_category: {
    id: "revenue_by_category",
    title: "Revenue by category",
    description: "revenue and share for each product category",
    sql: `
      select
        c.name as category,
        sum(i.quantity)::int as units,
        ${MONEY} as revenue,
        round(
          100 * sum(i.quantity * i.unit_price)
            / nullif(sum(sum(i.quantity * i.unit_price)) over (), 0),
          1
        )::text as share_percent
      from public.order_items i
      join public.products p
        on p.org_id = i.org_id and p.product_id = i.product_id
      join public.categories c
        on c.org_id = p.org_id and c.category_id = p.category_id
      where i.org_id = $1
      group by c.name
      order by sum(i.quantity * i.unit_price) desc, c.name
    `,
  },

  revenue_by_city: {
    id: "revenue_by_city",
    title: "Revenue by customer city",
    description: "revenue and orders for each customer city",
    sql: `
      select
        cu.city,
        count(distinct o.order_id)::int as orders,
        ${MONEY} as revenue
      from public.orders o
      join public.customers cu
        on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      join public.order_items i
        on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
      group by cu.city
      order by sum(i.quantity * i.unit_price) desc, cu.city
    `,
  },

  average_order_value: {
    id: "average_order_value",
    title: "Average order value",
    description: "the average value of an order for each month",
    sql: `
      select
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month,
        count(distinct o.order_id)::int as orders,
        round(
          sum(i.quantity * i.unit_price) / count(distinct o.order_id),
          2
        )::text as average_order_value
      from public.orders o
      join public.order_items i
        on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
      group by 1
      order by 1
    `,
  },

  largest_orders: {
    id: "largest_orders",
    title: "Largest orders",
    description: "the orders with the highest value",
    usesLimit: true,
    sql: `
      select
        o.order_id,
        o.order_date::text as order_date,
        cu.name as customer,
        count(i.line_no)::int as lines,
        sum(i.quantity)::int as units,
        ${MONEY} as total
      from public.orders o
      join public.customers cu
        on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      join public.order_items i
        on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
      group by o.order_id, o.order_date, cu.name
      order by sum(i.quantity * i.unit_price) desc, o.order_id
      limit $2
    `,
  },

  catalog_vs_sold_price: {
    id: "catalog_vs_sold_price",
    title: "Catalog price vs the price charged",
    description: "each product's current catalog price beside its lowest and highest charged price",
    sql: `
      select
        p.name as product,
        p.unit_price::text as catalog_price,
        round(min(i.unit_price), 2)::text as lowest_charged,
        round(max(i.unit_price), 2)::text as highest_charged,
        (p.unit_price <> min(i.unit_price) or p.unit_price <> max(i.unit_price))
          as catalog_differs
      from public.products p
      join public.order_items i
        on i.org_id = p.org_id and i.product_id = p.product_id
      where p.org_id = $1
      group by p.product_id, p.name, p.unit_price
      order by p.name
    `,
  },

  customer_orders: {
    id: "customer_orders",
    title: "One customer's orders",
    description: "the orders placed by one named customer",
    usesLimit: true,
    needsCustomer: true,
    sql: `
      select
        o.order_id,
        o.order_date::text as order_date,
        o.status,
        count(i.line_no)::int as lines,
        sum(i.quantity)::int as units,
        ${MONEY} as total
      from public.orders o
      join public.customers cu
        on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      join public.order_items i
        on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1 and lower(cu.name) = lower($2)
      group by o.order_id, o.order_date, o.status
      order by o.order_date desc, o.order_id desc
      limit $3
    `,
  },
};

/** The enum values and what each one means, for the tool's own description. */
export const QUESTION_CHOICES = BUSINESS_QUESTION_IDS.map(
  (id) => `${id} (${QUESTION_SPECS[id].description})`,
).join("; ");

/**
 * The values for one question, in `$1`, `$2`, … order.
 *
 * The company is always first and always comes from the verified tenant, never
 * from the model. `customer_orders` takes the name as a parameter too, so a
 * quote in a customer's name is data, not SQL.
 */
export function questionParams(
  id: BusinessQuestionId,
  organizationId: string,
  options: { limit?: number; customer?: string } = {},
): unknown[] {
  const spec = QUESTION_SPECS[id];
  const limit = options.limit ?? DEFAULT_LIMIT;

  if (spec.needsCustomer) {
    return [organizationId, options.customer ?? "", limit];
  }

  return spec.usesLimit ? [organizationId, limit] : [organizationId];
}

/**
 * Why an answer cannot start, or null when it can.
 *
 * Kept as a function so the rule is testable without a database, and so the
 * tool returns a sentence the model can act on instead of an empty result.
 */
export function missingAnswerInput(
  id: BusinessQuestionId,
  customer: string | undefined,
): string | null {
  if (QUESTION_SPECS[id].needsCustomer && !customer?.trim()) {
    return 'The "customer_orders" question needs a customer name. Use best_customers first to get the exact name, then ask again with it.';
  }

  return null;
}

/** A row from a fixed query: text, a count, a flag, or a missing value. */
export type SalesRow = Record<string, string | number | boolean | null>;

/** Formats a money value the same way everywhere, with thousands separators. */
export function formatAmount(value: string | number): string {
  const text = String(value);
  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const [whole = "0", fraction = ""] = unsigned.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const cents = fraction.padEnd(2, "0").slice(0, 2);

  return `${negative ? "-" : ""}${grouped}.${cents}`;
}

/**
 * A small Markdown table, because some clients pass only the text content to
 * the model. A JSON-only answer would arrive there as `[object Object]`.
 */
export function formatRows<Row extends object>(rows: readonly Row[]): string {
  if (rows.length === 0) {
    return "_No rows._";
  }

  const first = rows[0];

  if (!first) {
    return "_No rows._";
  }

  const columns = Object.keys(first);
  const header = `| ${columns.join(" | ")} |`;
  const rule = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => {
    const cells = columns.map((column) =>
      formatCell(row[column as keyof Row]),
    );
    return `| ${cells.join(" | ")} |`;
  });

  return [header, rule, ...body].join("\n");
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) {
    return "—";
  }

  if (typeof value === "boolean") {
    return value ? "yes" : "no";
  }

  // A pipe would end the cell early and shift every later column.
  return String(value).replace(/\|/g, "\\|");
}

/** The text half of an answer: what the tool found, and how it is scoped. */
export function answerText(
  id: BusinessQuestionId,
  rows: readonly SalesRow[],
  rowCount: number,
): string {
  const spec = QUESTION_SPECS[id];

  if (rowCount === 0) {
    return `${spec.title}: no rows for your company. If this is the demo data, run \`npm run seed -- --org <your organization id>\` first.`;
  }

  return `${spec.title} — ${rowCount} row(s) for your company. Amounts in PKR.\n\n${formatRows(rows)}`;
}

// ---------------------------------------------------------------------------
// describe_schema: the design, not the data.
// ---------------------------------------------------------------------------

/**
 * The public business tables, their columns and their keys.
 *
 * `schema_migrations` is left out because it records the runner's own work, not
 * the client's data. Row counts are added separately, scoped to the caller.
 */
export const SCHEMA_COLUMNS_SQL = `
  select
    c.relname as table_name,
    a.attname as column_name,
    format_type(a.atttypid, a.atttypmod) as data_type,
    not a.attnotnull as nullable,
    pg_get_expr(d.adbin, d.adrelid) as default_value
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a
    on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  left join pg_attrdef d
    on d.adrelid = c.oid and d.adnum = a.attnum
  where n.nspname = 'public'
    and c.relkind = 'r'
    and c.relname <> 'schema_migrations'
  order by c.relname, a.attnum
`;

/**
 * Primary, unique and foreign keys, one row per key column.
 *
 * `unnest(...) with ordinality` keeps the columns in the order the constraint
 * declares them, which matters for a composite key like `(org_id, order_id)`.
 */
export const SCHEMA_CONSTRAINTS_SQL = `
  select
    c.relname as table_name,
    con.conname as constraint_name,
    con.contype as constraint_type,
    k.ord::int as position,
    a.attname as column_name,
    case when con.confrelid <> 0
      then con.confrelid::regclass::text
    end as references_table,
    fa.attname as references_column
  from pg_constraint con
  join pg_class c on c.oid = con.conrelid
  join pg_namespace n on n.oid = c.relnamespace
  join lateral unnest(con.conkey) with ordinality as k(attnum, ord) on true
  join pg_attribute a
    on a.attrelid = c.oid and a.attnum = k.attnum
  left join lateral unnest(con.confkey) with ordinality as fk(attnum, ord)
    on fk.ord = k.ord
  left join pg_attribute fa
    on fa.attrelid = con.confrelid and fa.attnum = fk.attnum
  where n.nspname = 'public'
    and c.relname <> 'schema_migrations'
    and con.contype in ('p', 'u', 'f')
  order by c.relname, con.conname, k.ord
`;

/** One row of counts, so the caller sees how much of the design is their data. */
export const SCHEMA_COUNTS_SQL = `
  select
    (select count(*) from public.customers where org_id = $1)::int as customers,
    (select count(*) from public.categories where org_id = $1)::int as categories,
    (select count(*) from public.products where org_id = $1)::int as products,
    (select count(*) from public.orders where org_id = $1)::int as orders,
    (select count(*) from public.order_items where org_id = $1)::int as order_items
`;

export interface SchemaColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  nullable: boolean;
  default_value: string | null;
}

export interface SchemaConstraintRow {
  table_name: string;
  constraint_name: string;
  constraint_type: "p" | "u" | "f";
  position: number;
  column_name: string;
  references_table: string | null;
  references_column: string | null;
}

export interface TableDescription {
  name: string;
  columns: Array<{
    name: string;
    type: string;
    nullable: boolean;
    default: string | null;
  }>;
  primaryKey: string[];
  uniqueKeys: string[][];
  foreignKeys: Array<{
    columns: string[];
    referencesTable: string;
    referencesColumns: string[];
  }>;
  rowCount: number;
}

/**
 * Joins the catalog rows into one description per table.
 *
 * The catalog returns one row per column and per key column, which is a shape
 * no model should have to reassemble. Doing it here also keeps the tool's
 * result small: a description, not a dump of `pg_catalog`.
 */
export function describeTables(
  columns: readonly SchemaColumnRow[],
  constraints: readonly SchemaConstraintRow[],
  counts: Record<string, number>,
): TableDescription[] {
  const tables = new Map<string, TableDescription>();

  for (const column of columns) {
    let table = tables.get(column.table_name);

    if (!table) {
      table = {
        name: column.table_name,
        columns: [],
        primaryKey: [],
        uniqueKeys: [],
        foreignKeys: [],
        rowCount: counts[column.table_name] ?? 0,
      };
      tables.set(column.table_name, table);
    }

    table.columns.push({
      name: column.column_name,
      type: column.data_type,
      nullable: column.nullable,
      default: column.default_value,
    });
  }

  const keys = new Map<
    string,
    {
      table: string;
      type: "p" | "u" | "f";
      referencesTable: string | null;
      columns: Array<{
        position: number;
        name: string;
        referencesColumn: string | null;
      }>;
    }
  >();

  for (const constraint of constraints) {
    const key = `${constraint.table_name}\u0000${constraint.constraint_name}`;
    let entry = keys.get(key);

    if (!entry) {
      entry = {
        table: constraint.table_name,
        type: constraint.constraint_type,
        referencesTable: constraint.references_table,
        columns: [],
      };
      keys.set(key, entry);
    }

    entry.columns.push({
      position: constraint.position,
      name: constraint.column_name,
      referencesColumn: constraint.references_column,
    });
  }

  for (const entry of keys.values()) {
    const table = tables.get(entry.table);

    if (!table) {
      continue;
    }

    const ordered = [...entry.columns].sort((a, b) => a.position - b.position);
    const columnNames = ordered.map((column) => column.name);

    if (entry.type === "p") {
      table.primaryKey = columnNames;
    } else if (entry.type === "u") {
      table.uniqueKeys.push(columnNames);
    } else {
      table.foreignKeys.push({
        columns: columnNames,
        referencesTable: (entry.referencesTable ?? "?").replace(/^public\./, ""),
        referencesColumns: ordered.map(
          (column) => column.referencesColumn ?? "?",
        ),
      });
    }
  }

  return [...tables.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The text half of `describe_schema`: compact enough for a model to read. */
export function describeText(
  tables: readonly TableDescription[],
  organizationId: string,
): string {
  const lines = [
    `The sales design, for company ${organizationId}:`,
    "",
  ];

  for (const table of tables) {
    lines.push(`${table.name} — ${table.rowCount} row(s) for this company`);

    for (const column of table.columns) {
      const flags = [
        table.primaryKey.includes(column.name) ? "PK" : "",
        column.nullable ? "" : "not null",
      ].filter(Boolean);
      lines.push(
        `  ${column.name} ${column.type}${flags.length ? ` [${flags.join(", ")}]` : ""}`,
      );
    }

    if (table.primaryKey.length > 0) {
      lines.push(`  primary key (${table.primaryKey.join(", ")})`);
    }

    for (const unique of table.uniqueKeys) {
      lines.push(`  unique (${unique.join(", ")})`);
    }

    for (const foreignKey of table.foreignKeys) {
      lines.push(
        `  foreign key (${foreignKey.columns.join(", ")}) -> ${foreignKey.referencesTable}(${foreignKey.referencesColumns.join(", ")})`,
      );
    }

    lines.push("");
  }

  lines.push(
    "Every business table carries org_id, and every foreign key includes it, so no row can point at another company's row.",
    "The flat spreadsheet this design replaced is staging.flat_sales; compare_designs shows the same question answered both ways.",
  );

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// compare_designs: the same question, asked of both designs.
// ---------------------------------------------------------------------------

/** The questions the flat table can answer too, so they can be compared. */
export const COMPARE_QUESTION_IDS = [
  "monthly_revenue",
  "top_products",
  "revenue_by_category",
  "revenue_by_city",
  "best_customers",
] as const satisfies readonly BusinessQuestionId[];

export type CompareQuestionId = (typeof COMPARE_QUESTION_IDS)[number];

/**
 * The flat version of each question. `staging.flat_sales` has no `org_id`:
 * it is the sample year loaded by the migrations, and the seed copies it into a
 * real company. That is why the flat side is the same for every caller while
 * the normalized side is scoped to theirs.
 */
export const FLAT_SQL: Record<CompareQuestionId, string> = {
  monthly_revenue: `
    select
      to_char(date_trunc('month', order_date), 'YYYY-MM') as month,
      count(distinct order_id)::int as orders,
      sum(quantity)::int as units,
      round(sum(line_total), 2)::text as revenue
    from staging.flat_sales
    group by 1
    order by 1
  `,

  top_products: `
    select
      product_name as product,
      category,
      sum(quantity)::int as units,
      round(sum(line_total), 2)::text as revenue
    from staging.flat_sales
    group by product_name, category
    order by sum(line_total) desc, product_name
    limit $1
  `,

  revenue_by_category: `
    select
      category,
      sum(quantity)::int as units,
      round(sum(line_total), 2)::text as revenue
    from staging.flat_sales
    group by category
    order by sum(line_total) desc, category
  `,

  revenue_by_city: `
    select
      customer_city as city,
      count(distinct order_id)::int as orders,
      round(sum(line_total), 2)::text as revenue
    from staging.flat_sales
    group by customer_city
    order by sum(line_total) desc, customer_city
  `,

  best_customers: `
    select
      customer_name as customer,
      customer_city as city,
      count(distinct order_id)::int as orders,
      round(sum(line_total), 2)::text as revenue
    from staging.flat_sales
    group by customer_name, customer_city
    order by sum(line_total) desc, customer_name
    limit $1
  `,
};

/** The flat side's parameters: only the two top-N questions take a limit. */
export function flatParams(
  id: CompareQuestionId,
  limit: number = DEFAULT_LIMIT,
): unknown[] {
  return QUESTION_SPECS[id].usesLimit ? [limit] : [];
}

/**
 * Counts measured once per comparison.
 *
 * The money is expected to agree, because `order_items.unit_price` keeps the
 * price charged. Everything else is expected to disagree, and each difference
 * is one of the anomalies the step is about.
 */
export const COMPARISON_FACTS_SQL = `
  select
    (select coalesce(sum(line_total), 0)::text from staging.flat_sales)
      as flat_money,
    (select coalesce(sum(quantity * unit_price), 0)::text
       from public.order_items where org_id = $1) as normalized_money,
    (select count(*)::int from staging.flat_sales) as flat_lines,
    (select count(*)::int
       from public.order_items where org_id = $1) as normalized_lines,
    (select coalesce(sum(quantity), 0)::int from staging.flat_sales)
      as flat_units,
    (select coalesce(sum(quantity), 0)::int
       from public.order_items where org_id = $1) as normalized_units,
    (select count(distinct product_name)::int from staging.flat_sales)
      as flat_products,
    (select count(*)::int from public.products where org_id = $1)
      as normalized_products,
    (select count(*)::int from staging.flat_sales
       where product_name like '%,%') as flat_combined_cells,
    (select count(distinct order_id)::int from staging.flat_sales)
      as flat_orders,
    (select count(*)::int from public.orders where org_id = $1)
      as normalized_orders,
    (select coalesce(array_agg(customer_name order by customer_name), '{}'::text[])
       from (
         select customer_name
           from staging.flat_sales
          group by customer_name
         having count(distinct customer_city) > 1
       ) two_city) as flat_two_city_customers,
    (select count(*)::int
       from (
         select name
           from public.customers
          where org_id = $1
          group by name
         having count(distinct city) > 1
       ) two_city) as normalized_two_city_customers
`;

export interface ComparisonFacts {
  flat_money: string;
  normalized_money: string;
  flat_lines: number;
  normalized_lines: number;
  flat_units: number;
  normalized_units: number;
  flat_products: number;
  normalized_products: number;
  flat_combined_cells: number;
  flat_orders: number;
  normalized_orders: number;
  flat_two_city_customers: string[];
  normalized_two_city_customers: number;
}

export interface ComparisonCheck {
  check: string;
  flat: string;
  normalized: string;
  meaning: string;
}

/**
 * Turns the measured facts into the rows the tool returns.
 *
 * Only the money is allowed to agree. If it does not, the check says so in
 * plain words instead of quietly returning two different totals.
 */
export function buildComparisonChecks(
  facts: ComparisonFacts,
): ComparisonCheck[] {
  const moneyAgrees = facts.flat_money === facts.normalized_money;

  return [
    {
      check: "Revenue for the year",
      flat: `${formatAmount(facts.flat_money)} PKR`,
      normalized: `${formatAmount(facts.normalized_money)} PKR`,
      meaning: moneyAgrees
        ? "Both agree. The price charged was carried into order_items.unit_price, so normalizing did not change the money."
        : "These differ. If this company has no sales yet, run the seed script first; otherwise a row is missing or counted twice.",
    },
    {
      check: "Order lines",
      flat: `${facts.flat_lines} spreadsheet rows`,
      normalized: `${facts.normalized_lines} order lines`,
      meaning:
        "A flat row is not always an order line. 1NF split the combined cells into separate lines, and 2NF merged one duplicate line, so a spreadsheet row count is not a line count.",
    },
    {
      check: "Units sold",
      flat: `${facts.flat_units} units`,
      normalized: `${facts.normalized_units} units`,
      meaning:
        "One combined cell recorded one unit for two products. Splitting it adds the second product's unit, so the design counts more units than the sheet.",
    },
    {
      check: "Product names",
      flat: `${facts.flat_products} distinct values`,
      normalized: `${facts.normalized_products} products`,
      meaning:
        "A product_name value can hold two products. A per-product total from the flat table cannot see the product hidden in the cell.",
    },
    {
      check: "Cells holding two products",
      flat: `${facts.flat_combined_cells} rows`,
      normalized: "0",
      meaning:
        "First normal form: one value per cell. Nothing can sum, sort or match a cell that holds two values.",
    },
    {
      check: "Customers shown in two cities",
      flat:
        facts.flat_two_city_customers.length === 0
          ? "none"
          : facts.flat_two_city_customers.join(", "),
      normalized: `${facts.normalized_two_city_customers}`,
      meaning:
        "The flat table repeats the address on every order line, so a move leaves half the rows behind. The design keeps one current address per customer; keeping the shipping address per order is a deliberate copy for a later step.",
    },
  ];
}

const COMPARISON_NOTES: Record<CompareQuestionId, string> = {
  monthly_revenue:
    "The flat totals can still be right while the detail is wrong: the combined cells hide which product earned what.",
  top_products:
    "In the flat table a bundle appears as its own product, so the best-selling lamp is split between its own line and the combined 'Aurora Desk Lamp, Linen Shade' line.",
  revenue_by_category:
    "The flat table invents categories such as 'Lighting, Home' and 'Packaging, Stationery' because two categories share a cell.",
  revenue_by_city:
    "The flat table shows Sunrise Stationers in both Karachi and Lahore; the design shows one current city, so its revenue is no longer split.",
  best_customers:
    "The flat table splits Sunrise Stationers into two rows by city, so the customer's revenue is not one total.",
};

/** The plain-language anomalies for one comparison. */
export function comparisonAnomalies(
  id: CompareQuestionId,
  facts: ComparisonFacts,
): string[] {
  const anomalies: string[] = [];

  if (facts.normalized_orders === 0) {
    anomalies.push(
      "This company has no sales data yet. Run `npm run seed -- --org <your organization id>` and ask again. The flat side is the sample year loaded by the migrations.",
    );
  }

  if (facts.flat_lines !== facts.normalized_lines) {
    anomalies.push(
      `The flat table has ${facts.flat_lines} rows and the design has ${facts.normalized_lines} lines, so a spreadsheet row is not a safe unit to count.`,
    );
  }

  if (facts.flat_products !== facts.normalized_products) {
    anomalies.push(
      `The flat table has ${facts.flat_products} distinct product_name values for ${facts.normalized_products} products.`,
    );
  }

  if (facts.flat_combined_cells > 0) {
    anomalies.push(
      `${facts.flat_combined_cells} flat rows put two products in one cell, so any per-product answer from the flat table is incomplete.`,
    );
  }

  if (facts.flat_two_city_customers.length > 0) {
    anomalies.push(
      `The flat table shows ${facts.flat_two_city_customers.join(", ")} in more than one city; the design stores one current city per customer.`,
    );
  }

  anomalies.push(COMPARISON_NOTES[id]);

  return anomalies;
}

/** The text half of `compare_designs`: checks, anomalies and both tables. */
export function comparisonText(
  id: CompareQuestionId,
  flat: readonly SalesRow[],
  normalized: readonly SalesRow[],
  checks: readonly ComparisonCheck[],
  anomalies: readonly string[],
): string {
  const title = QUESTION_SPECS[id].title;
  const checkLines = checks.map(
    (check) =>
      `- ${check.check}: flat ${check.flat} / design ${check.normalized}. ${check.meaning}`,
  );

  return [
    `${title}: the flat spreadsheet beside the normalized design.`,
    "Amounts in PKR. The flat side is the sample year; the design side is this company's data.",
    "",
    "Checks:",
    ...checkLines,
    "",
    "Anomalies:",
    ...anomalies.map((anomaly) => `- ${anomaly}`),
    "",
    "Flat spreadsheet:",
    formatRows(flat),
    "",
    "Normalized design:",
    formatRows(normalized),
  ].join("\n");
}
