import { describe, expect, it } from "vitest";
import { parseImportCsv, chunk, newImportId } from "../src/imports";

describe("import CSV parsing", () => {
  it("parses valid rows and reports bad rows", () => {
    const csv = [
      "customer,product,quantity,orderDate,status",
      "Sara Khan,Basmati Rice 5kg,2,2026-12-01,placed",
      "Missing Product,,1,2026-12-01,placed",
      "Bad Qty,Sugar 1kg,abc,2026-12-01,placed",
    ].join("\n");
    const parsed = parseImportCsv(csv);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0].customer).toBe("Sara Khan");
    expect(parsed.rows[0].quantity).toBe(2);
    expect(parsed.errors).toHaveLength(2);
    expect(parsed.errors[0].rowNumber).toBe(2);
  });

  it("rejects missing required headers", () => {
    const parsed = parseImportCsv("foo,bar\n1,2");
    expect(parsed.rows).toHaveLength(0);
    expect(parsed.errors[0].message).toContain("Missing required header");
  });

  it("chunks rows", () => {
    expect(chunk([1,2,3,4,5], 2)).toEqual([[1,2],[3,4],[5]]);
  });

  it("makes import ids", () => {
    expect(newImportId()).toMatch(/^IMP-/);
  });
});
