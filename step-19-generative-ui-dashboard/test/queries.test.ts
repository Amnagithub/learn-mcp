import { describe, expect, it } from "vitest";
import {
  CUSTOMER_LOOKUP_SQL,
  DEFAULT_PAGE_SIZE,
  INSERT_ORDER_SQL,
  LIST_ORDERS_SQL,
  MAX_ORDER_LINES,
  PRODUCT_LOOKUP_SQL,
  SUMMARY_GROUPS,
  createOrderProblems,
  decodeCursor,
  encodeCursor,
  insertOrderItemsSql,
  listOrdersParams,
  newOrderId,
} from "../src/orders";
import { BUSINESS_QUESTION_IDS, QUESTION_SPECS } from "../src/sales";
import { GET_SETTINGS_SQL, UPSERT_SETTINGS_SQL } from "../src/company-settings";
import {
  DELETE_POLICY_DOC_SQL,
  DELETE_POLICY_PASSAGES_SQL,
  FIND_POLICY_DOC_SQL,
  FIND_PRODUCTS_SQL,
  INSERT_POLICY_DOC_SQL,
  INSERT_POLICY_PASSAGE_SQL,
  SEARCH_POLICY_SQL,
} from "../src/search-tools";

/**
 * The query check of book lesson 19.12.
 *
 * Row-level security hides another company's rows even when a query forgets its
 * `where org_id = …`, so the data matrix cannot see that mistake: the answer
 * still comes back empty for the probe company instead of returning a leak. The
 * only check that catches it is a look at the SQL itself, which is what this
 * file does for every statement a tool can run.
 *
 * It is deliberately simple to read: each business statement must carry the
 * company as `$1`. Remove the filter from one and the matching test fails.
 */

/** True only when the statement filters on the company that travels in `$1`. */
function hasOwnCompanyFilter(sql: string): boolean {
  return /org_id\s*=\s*\$1\b/.test(sql);
}

const SELECTS: Array<[name: string, sql: string]> = [
  ...BUSINESS_QUESTION_IDS.map(
    (id) => [id, QUESTION_SPECS[id].sql] as [string, string],
  ),
  ["list_orders", LIST_ORDERS_SQL],
  ["create_order: the customer lookup", CUSTOMER_LOOKUP_SQL],
  ["create_order: the product lookup", PRODUCT_LOOKUP_SQL],
  ["get_company_settings", GET_SETTINGS_SQL],
  ["search_sales_policy", SEARCH_POLICY_SQL],
  ["find_products", FIND_PRODUCTS_SQL],
  ["add_policy_document: find existing", FIND_POLICY_DOC_SQL],
];

describe("every business query carries the company filter", () => {
  it("covers the sales questions and the new order tools", () => {
    // A reminder in the failure message: a new tool must be added here, not
    // only in the handler.
    expect(SELECTS.map(([name]) => name)).toEqual(
      expect.arrayContaining(["list_orders", "create_order: the customer lookup"]),
    );
  });

  for (const [name, sql] of SELECTS) {
    it(`${name} filters by org_id = $1`, () => {
      expect(hasOwnCompanyFilter(sql)).toBe(true);
    });
  }

  it("would fail a query with no company filter, which is the bug the matrix misses", () => {
    // This is the planted third bug: a tool query with no `org_id` in its
    // `where`. The matrix passes it; this check does not.
    expect(hasOwnCompanyFilter("select count(*) from public.orders")).toBe(false);
    expect(
      hasOwnCompanyFilter(
        "select * from public.orders where status = $1",
      ),
    ).toBe(false);
  });
});

describe("the writes", () => {
  it("names the company column and binds it to $1", () => {
    expect(INSERT_ORDER_SQL).toMatch(/insert into public\.orders\s*\(/);
    expect(INSERT_ORDER_SQL).toContain("org_id");
    expect(INSERT_ORDER_SQL).toMatch(/values\s*\(\$1,/);

    // The settings upsert writes the company as its first value and only
    // updates the row with the same company.
    expect(UPSERT_SETTINGS_SQL).toContain("insert into public.company_settings");
    expect(UPSERT_SETTINGS_SQL).toMatch(/values\s*\(\$1,/);
    expect(UPSERT_SETTINGS_SQL).toContain("on conflict (org_id)");

    // The line insert is built per order, so it is checked in its finished
    // form: every tuple starts with the company and five bound values.
    const items = insertOrderItemsSql(2);
    expect(items).toMatch(/insert into public\.order_items\s*\(/);
    expect(items).toContain("org_id");
    expect(items).toMatch(/values\s*\(\$1, \$2, \$3, \$4, \$5, \$6\), \(\$7, \$8, \$9, \$10, \$11, \$12\)/);

    // Policy document writes are also scoped to the company.
    expect(FIND_POLICY_DOC_SQL).toMatch(/org_id\s*=\s*\$1/);
    expect(DELETE_POLICY_PASSAGES_SQL).toMatch(/org_id\s*=\s*\$1/);
    expect(DELETE_POLICY_DOC_SQL).toMatch(/org_id\s*=\s*\$1/);
    expect(INSERT_POLICY_DOC_SQL).toMatch(/values\s*\(\$1,/);
    expect(INSERT_POLICY_PASSAGE_SQL).toMatch(/values\s*\(\$1,/);
  });

  it("never writes a value into the SQL text", () => {
    for (const [, sql] of SELECTS) {
      expect(sql).not.toContain("${");
    }

    expect(insertOrderItemsSql(3)).not.toContain("${");
  });
});

describe("the order cursor", () => {
  it("round-trips a date and an id, because a date alone is not unique", () => {
    const cursor = encodeCursor("2026-03-14", "SO-1007");
    expect(decodeCursor(cursor)).toEqual({
      orderDate: "2026-03-14",
      orderId: "SO-1007",
    });
  });

  it("treats a missing cursor as the first page", () => {
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor("")).toBeNull();
  });

  it("refuses a cursor it did not issue", () => {
    expect(decodeCursor("not-base64-%%%")).toBeNull();
    expect(decodeCursor(btoa("{}"))).toBeNull();
    expect(decodeCursor(btoa(JSON.stringify({ d: "yesterday", o: "x" })))).toBeNull();
    expect(decodeCursor(btoa(JSON.stringify({ d: "2026-03-14", o: "" })))).toBeNull();
  });

  it("asks for one row more than a page, to learn whether a next page exists", () => {
    const params = listOrdersParams(
      "org-1",
      { from: "2026-01-01", customer: "  Sunrise Stationers " },
      { orderDate: "2026-03-14", orderId: "SO-1007" },
      20,
    );

    expect(params).toEqual([
      "org-1",
      "2026-01-01",
      null,
      "Sunrise Stationers",
      null,
      "2026-03-14",
      "SO-1007",
      21,
    ]);
  });

  it("passes a blank filter as null, so one statement serves every combination", () => {
    const params = listOrdersParams("org-1", { customer: "   " }, null, DEFAULT_PAGE_SIZE);
    expect(params).toEqual(["org-1", null, null, null, null, null, null, 21]);
  });
});

describe("a new order's input", () => {
  const today = "2026-12-11";

  it("accepts a well-formed order", () => {
    expect(
      createOrderProblems(
        {
          customer: "Sunrise Stationers",
          orderDate: "2026-12-10",
          lines: [{ product: "A5 Notebook (5-pack)", quantity: 3 }],
        },
        today,
      ),
    ).toEqual([]);
  });

  it("treats an empty date as no date, because a model sends one for today", () => {
    expect(
      createOrderProblems(
        {
          customer: "Sunrise Stationers",
          orderDate: "",
          lines: [{ product: "A5 Notebook (5-pack)", quantity: 3 }],
        },
        today,
      ),
    ).toEqual([]);
  });

  it("names every problem at once, so the model can fix them in one retry", () => {
    const problems = createOrderProblems(
      {
        customer: "  ",
        orderDate: "2026-13-40",
        lines: [
          { product: "A5 Notebook (5-pack)", quantity: 0 },
          { product: "a5 notebook (5-pack)", quantity: 2 },
          { product: "", quantity: 1 },
        ],
      },
      today,
    );

    expect(problems).toHaveLength(5);
    expect(problems[0]).toContain("customer name");
    expect(problems.join(" ")).toContain("appears twice");
    expect(problems.join(" ")).toContain("real date");
  });

  it("allows the next day, because a caller ahead of UTC is already there", () => {
    expect(
      createOrderProblems(
        {
          customer: "Sunrise Stationers",
          orderDate: "2026-12-12",
          lines: [{ product: "A5 Notebook (5-pack)", quantity: 1 }],
        },
        today,
      ),
    ).toEqual([]);
  });

  it("refuses an order that has not happened yet, and names the date", () => {
    const problems = createOrderProblems(
      {
        customer: "Sunrise Stationers",
        orderDate: "2026-12-13",
        lines: [{ product: "A5 Notebook (5-pack)", quantity: 1 }],
      },
      today,
    );

    expect(problems).toEqual([expect.stringContaining("future")]);
    expect(problems[0]).toContain("2026-12-13");
    expect(problems[0]).toContain("Leave the date out");
  });

  it("holds at most 20 lines", () => {
    const lines = Array.from({ length: MAX_ORDER_LINES + 1 }, (_, index) => ({
      product: `Product ${index}`,
      quantity: 1,
    }));

    expect(
      createOrderProblems({ customer: "Sunrise Stationers", lines }, today),
    ).toEqual([expect.stringContaining("at most")]);
  });

  it("rejects a fractional quantity", () => {
    expect(
      createOrderProblems(
        {
          customer: "Sunrise Stationers",
          lines: [{ product: "A5 Notebook (5-pack)", quantity: 1.5 }],
        },
        today,
      ),
    ).toEqual([expect.stringContaining("whole number")]);
  });
});

describe("the summary groups", () => {
  it("reuse the step 5 questions instead of copying their SQL", () => {
    expect(SUMMARY_GROUPS).toEqual({
      month: "monthly_revenue",
      product: "top_products",
      customer: "best_customers",
    });
  });
});

describe("a new order id", () => {
  it("is unique without a shared counter", () => {
    const ids = new Set(Array.from({ length: 100 }, () => newOrderId()));
    expect(ids.size).toBe(100);

    for (const id of ids) {
      expect(id).toMatch(/^SO-[0-9A-F]{8}$/);
    }
  });
});
