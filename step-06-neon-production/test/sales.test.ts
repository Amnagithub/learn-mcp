import { describe, expect, it } from "vitest";
import {
  BUSINESS_QUESTION_IDS,
  COMPARE_QUESTION_IDS,
  QUESTION_SPECS,
  buildComparisonChecks,
  comparisonAnomalies,
  describeTables,
  formatAmount,
  formatRows,
  missingAnswerInput,
  questionParams,
  type ComparisonFacts,
  type SchemaColumnRow,
  type SchemaConstraintRow,
} from "../src/sales";

/**
 * The SQL needs a database to be proven right; these tests cover the rules
 * around it that are cheap to get wrong and expensive to miss: every question
 * is scoped by `$1`, no value is built into the text, and the catalog rows are
 * assembled into a description a model can read.
 */

describe("the fixed questions", () => {
  it("has a specification for every question and no extras", () => {
    for (const id of BUSINESS_QUESTION_IDS) {
      expect(QUESTION_SPECS[id].id).toBe(id);
      expect(QUESTION_SPECS[id].sql.length).toBeGreaterThan(0);
    }

    expect(Object.keys(QUESTION_SPECS).sort()).toEqual(
      [...BUSINESS_QUESTION_IDS].sort(),
    );
  });

  it("scopes every query to the company in $1, never to an argument", () => {
    for (const id of BUSINESS_QUESTION_IDS) {
      const sql = QUESTION_SPECS[id].sql;

      // The company comes from the verified tenant and always travels in $1.
      // A question without this filter could answer with another company's
      // rows even though the tool has no company argument.
      expect(sql).toContain("org_id = $1");
      expect(sql).not.toContain("${");
    }
  });

  it("never writes a value into the SQL text", () => {
    for (const id of BUSINESS_QUESTION_IDS) {
      // Parameters are `$1`, `$2`, …; a value concatenated into the string
      // would be SQL injection, however harmless the value looks.
      expect(QUESTION_SPECS[id].sql).toMatch(/\$\d/);
      expect(QUESTION_SPECS[id].sql).not.toMatch(/like\s+'%/i);
    }
  });

  it("puts the company first and a limit only where the question uses one", () => {
    expect(questionParams("monthly_revenue", "org-1")).toEqual(["org-1"]);
    expect(questionParams("top_products", "org-1", { limit: 3 })).toEqual([
      "org-1",
      3,
    ]);
    expect(questionParams("top_products", "org-1")).toEqual(["org-1", 5]);
    expect(
      questionParams("customer_orders", "org-1", {
        customer: "Sunrise Stationers",
        limit: 2,
      }),
    ).toEqual(["org-1", "Sunrise Stationers", 2]);
  });

  it("asks for the customer name only when the question needs one", () => {
    expect(missingAnswerInput("customer_orders", undefined)).toContain(
      "customer name",
    );
    expect(missingAnswerInput("customer_orders", "   ")).toContain(
      "customer name",
    );
    expect(missingAnswerInput("customer_orders", "Sunrise")).toBeNull();
    expect(missingAnswerInput("monthly_revenue", undefined)).toBeNull();
  });

  it("compares only the questions the flat table can also answer", () => {
    for (const id of COMPARE_QUESTION_IDS) {
      expect(BUSINESS_QUESTION_IDS).toContain(id);
    }
  });
});

describe("formatting an answer", () => {
  it("groups thousands and keeps two decimal places", () => {
    expect(formatAmount("1545720.00")).toBe("1,545,720.00");
    expect(formatAmount("950")).toBe("950.00");
    expect(formatAmount("0")).toBe("0.00");
    expect(formatAmount("-1234.5")).toBe("-1,234.50");
  });

  it("writes a Markdown table that keeps a pipe inside a cell", () => {
    const table = formatRows([
      { customer: "A|B Traders", units: 3, active: true, city: null },
    ]);

    expect(table).toContain("| customer | units | active | city |");
    expect(table).toContain("A\\|B Traders");
    expect(table).toContain("yes");
    expect(table).toContain("—");
  });

  it("says so when there is nothing to show", () => {
    expect(formatRows([])).toBe("_No rows._");
  });
});

describe("describing the schema", () => {
  const columns: SchemaColumnRow[] = [
    {
      table_name: "orders",
      column_name: "org_id",
      data_type: "text",
      nullable: false,
      default_value: null,
    },
    {
      table_name: "orders",
      column_name: "order_id",
      data_type: "text",
      nullable: false,
      default_value: null,
    },
    {
      table_name: "orders",
      column_name: "customer_id",
      data_type: "text",
      nullable: false,
      default_value: null,
    },
    {
      table_name: "products",
      column_name: "org_id",
      data_type: "text",
      nullable: false,
      default_value: null,
    },
  ];

  const constraints: SchemaConstraintRow[] = [
    {
      table_name: "orders",
      constraint_name: "orders_pkey",
      constraint_type: "p",
      position: 2,
      column_name: "order_id",
      references_table: null,
      references_column: null,
    },
    {
      table_name: "orders",
      constraint_name: "orders_pkey",
      constraint_type: "p",
      position: 1,
      column_name: "org_id",
      references_table: null,
      references_column: null,
    },
    {
      table_name: "orders",
      constraint_name: "orders_customer_fk",
      constraint_type: "f",
      position: 2,
      column_name: "customer_id",
      references_table: "public.customers",
      references_column: "customer_id",
    },
    {
      table_name: "orders",
      constraint_name: "orders_customer_fk",
      constraint_type: "f",
      position: 1,
      column_name: "org_id",
      references_table: "public.customers",
      references_column: "org_id",
    },
    {
      table_name: "orders",
      constraint_name: "orders_org_uq",
      constraint_type: "u",
      position: 1,
      column_name: "org_id",
      references_table: null,
      references_column: null,
    },
  ];

  it("puts key columns back in the order the constraint declares them", () => {
    const tables = describeTables(columns, constraints, {
      orders: 48,
      products: 12,
    });

    expect(tables.map((table) => table.name)).toEqual(["orders", "products"]);

    const orders = tables[0];
    expect(orders?.rowCount).toBe(48);
    expect(orders?.primaryKey).toEqual(["org_id", "order_id"]);
    expect(orders?.uniqueKeys).toEqual([["org_id"]]);
    expect(orders?.foreignKeys).toEqual([
      {
        columns: ["org_id", "customer_id"],
        referencesTable: "customers",
        referencesColumns: ["org_id", "customer_id"],
      },
    ]);
    expect(orders?.columns.map((column) => column.name)).toEqual([
      "org_id",
      "order_id",
      "customer_id",
    ]);

    // A table with no counts row still appears, with zero rather than missing.
    expect(tables[1]?.rowCount).toBe(12);
  });

  it("gives a table with no count a zero instead of leaving it out", () => {
    const tables = describeTables(columns, constraints, {});
    expect(tables.map((table) => [table.name, table.rowCount])).toEqual([
      ["orders", 0],
      ["products", 0],
    ]);
  });
});

describe("comparing the two designs", () => {
  const facts: ComparisonFacts = {
    flat_money: "1545720.00",
    normalized_money: "1545720.00",
    flat_lines: 98,
    normalized_lines: 101,
    flat_units: 945,
    normalized_units: 949,
    flat_products: 16,
    normalized_products: 12,
    flat_combined_cells: 4,
    flat_orders: 48,
    normalized_orders: 48,
    flat_two_city_customers: ["Sunrise Stationers"],
    normalized_two_city_customers: 0,
  };

  it("says the money agrees when the copy was carried across", () => {
    const checks = buildComparisonChecks(facts);
    const revenue = checks.find((check) => check.check === "Revenue for the year");

    expect(revenue?.flat).toBe("1,545,720.00 PKR");
    expect(revenue?.meaning).toContain("Both agree");
  });

  it("says the money differs instead of hiding it", () => {
    const checks = buildComparisonChecks({
      ...facts,
      normalized_money: "1541070.00",
    });
    const revenue = checks.find((check) => check.check === "Revenue for the year");

    expect(revenue?.meaning).toContain("differ");
    expect(revenue?.meaning).toContain("seed");
  });

  it("reports the anomalies and asks for the seed when the company is empty", () => {
    const empty = comparisonAnomalies("top_products", {
      ...facts,
      normalized_money: "0",
      normalized_lines: 0,
      normalized_units: 0,
      normalized_products: 0,
      normalized_orders: 0,
      normalized_two_city_customers: 0,
    });

    expect(empty.join(" ")).toContain("npm run seed");
    expect(empty.join(" ")).toContain("flat table has 98 rows");

    const seeded = comparisonAnomalies("top_products", facts);
    expect(seeded.join(" ")).not.toContain("npm run seed");
    expect(seeded.join(" ")).toContain("Sunrise Stationers");
    expect(seeded.join(" ")).toContain("bundle");
  });
});
