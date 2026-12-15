import { describe, expect, it } from "vitest";
import { embedDeterministic, EMBEDDING_DIMENSIONS, toPgvector } from "../src/embed";
import { splitIntoPassages } from "../src/search-tools";

describe("deterministic test embedder", () => {
  it("returns a vector with the model's dimensions", () => {
    const vector = embedDeterministic("Can I give a 15% discount to a new customer?");
    expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(vector.every((value) => Number.isFinite(value))).toBe(true);
  });

  it("is deterministic for the same text", () => {
    const a = embedDeterministic("returns policy for opened items");
    const b = embedDeterministic("returns policy for opened items");
    expect(a).toEqual(b);
  });

  it("puts similar texts closer than unrelated texts", () => {
    const query = embedDeterministic("cold storage vaccine fridge temperature");
    const close = embedDeterministic("Vaccine cold box keeps medicines cold between 2 and 8 degrees.");
    const far = embedDeterministic("A5 notebook five pack for school and office writing.");

    const dot = (x: number[], y: number[]) => x.reduce((sum, v, i) => sum + v * (y[i] ?? 0), 0);
    expect(dot(query, close)).toBeGreaterThan(dot(query, far));
  });

  it("formats as a pgvector literal", () => {
    expect(toPgvector([1, 2.5, -3])).toBe("[1,2.5,-3]");
  });
});

describe("passage splitting", () => {
  it("splits numbered rules into one passage per rule", () => {
    const content = [
      "Discounts",
      "1. New customers may receive up to 10% discount.",
      "2. Orders above 100000 PKR need manager approval.",
      "3. No discount applies to clearance items.",
    ].join("\n");

    const passages = splitIntoPassages(content);
    // The title line may appear as its own passage; the numbered rules must be split.
    const rules = passages.filter((p) => /^\d+\./.test(p.content));
    expect(rules).toHaveLength(3);
    expect(rules[0]?.content).toContain("10% discount");
    expect(rules[2]?.content).toContain("clearance");
  });

  it("keeps a wrapped rule on the same passage", () => {
    const content = "1. Returns are accepted within 14 days.\n   The item must be unopened.\n2. Refunds go to the original payment method.";
    const passages = splitIntoPassages(content);
    expect(passages).toHaveLength(2);
    expect(passages[0]?.content).toContain("unopened");
    expect(passages[0]?.lineEnd).toBe(2);
  });

  it("returns an empty list for empty content", () => {
    expect(splitIntoPassages("   \n\n  ")).toEqual([]);
  });
});
