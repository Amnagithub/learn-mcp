import { describe, expect, it } from "vitest";
import {
  migrationNumber,
  orphanedVersions,
  planMigrations,
} from "../src/migrations";

/**
 * The runner itself needs a database; deciding what to run does not. These
 * tests cover the part where a mistake is silent and expensive: the order.
 */

describe("migration file names", () => {
  it("reads the number that orders the file", () => {
    expect(migrationNumber("0001_flat_sales.sql")).toBe(1);
    expect(migrationNumber("0012_add_orders.sql")).toBe(12);
  });

  it("refuses a name without a four-digit number", () => {
    expect(() => migrationNumber("1_flat_sales.sql")).toThrow(/four digits/);
    expect(() => migrationNumber("flat_sales.sql")).toThrow(/four digits/);
    expect(() => migrationNumber("0001-FlatSales.sql")).toThrow(/four digits/);
  });

  it("refuses a name that is not SQL", () => {
    expect(() => migrationNumber("0001_flat_sales.txt")).toThrow(/four digits/);
  });
});

describe("planning a run", () => {
  it("orders by number, not by the order the folder was read in", () => {
    const pending = planMigrations(
      ["0010_ten.sql", "0002_two.sql", "0001_one.sql"],
      [],
    );

    expect(pending).toEqual(["0001_one.sql", "0002_two.sql", "0010_ten.sql"]);
  });

  it("leaves out what has already run", () => {
    const pending = planMigrations(
      ["0001_one.sql", "0002_two.sql", "0003_three.sql"],
      ["0001_one.sql", "0002_two.sql"],
    );

    expect(pending).toEqual(["0003_three.sql"]);
  });

  it("has nothing to do when every file has run", () => {
    expect(
      planMigrations(["0001_one.sql"], ["0001_one.sql"]),
    ).toEqual([]);
  });

  it("refuses two files with the same number", () => {
    expect(() =>
      planMigrations(["0001_one.sql", "0001_other.sql"], []),
    ).toThrow(/share the number 1/);
  });

  it("applies a file that a previous run never reached", () => {
    // A run that stopped at 0002 leaves 0003 and 0004 to do, in order.
    const pending = planMigrations(
      ["0004_four.sql", "0003_three.sql", "0002_two.sql"],
      ["0001_one.sql", "0002_two.sql"],
    );

    expect(pending).toEqual(["0003_three.sql", "0004_four.sql"]);
  });
});

describe("versions with no file", () => {
  it("reports a recorded version that no file matches, and names nothing else", () => {
    expect(
      orphanedVersions(
        ["0002_two.sql", "0003_three.sql"],
        ["0001_one.sql", "0002_two.sql"],
      ),
    ).toEqual(["0001_one.sql"]);
  });
});
