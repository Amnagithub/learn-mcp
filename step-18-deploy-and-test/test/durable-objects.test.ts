import { describe, expect, it } from "vitest";
import { userStateObjectName } from "../src/user-state";
import { tenantObjectName } from "../src/tenant";
import { callTool, signedIn } from "./tenancy/harness";

describe("user-state durable object naming", () => {
  it("names the object from verified company and user, never from tool input", () => {
    const a = userStateObjectName({ organizationId: "org_a", userId: "user_1" } as never);
    const b = userStateObjectName({ organizationId: "org_b", userId: "user_1" } as never);
    const c = userStateObjectName({ organizationId: "org_a", userId: "user_2" } as never);

    expect(a).toBe("org:org_a:user:user_1");
    expect(b).toBe("org:org_b:user:user_1");
    expect(c).toBe("org:org_a:user:user_2");
    // Same user id in different companies must never share an object.
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    // Company prefix is always present (tenantObjectName contract).
    expect(a.startsWith(tenantObjectName({ organizationId: "org_a" }) + ":user:")).toBe(true);
  });
});

describe("draft order tools", () => {
  it("builds a draft over several calls and keeps it per user", async () => {
    const user = await signedIn();

    const add1 = await callTool(
      "add_to_draft",
      { customer: "Sara Khan", product: "Basmati Rice 5kg", quantity: 2 },
      user.token,
    );
    expect(add1.result?.isError).toBeFalsy();
    expect(JSON.stringify(add1.result?.structuredContent)).toContain("Basmati Rice 5kg");

    const add2 = await callTool(
      "add_to_draft",
      { product: "Cooking Oil 5L", quantity: 1 },
      user.token,
    );
    expect(add2.result?.isError).toBeFalsy();
    const lines = (add2.result?.structuredContent as any)?.draft?.lines ?? [];
    expect(lines).toHaveLength(2);

    const view = await callTool("view_draft", {}, user.token);
    expect(view.result?.isError).toBeFalsy();
    const draft = (view.result?.structuredContent as any)?.draft;
    expect(draft?.lineCount).toBe(2);
    expect(draft?.customer).toBe("Sara Khan");

    // Clearing removes it.
    const cleared = await callTool("clear_draft", {}, user.token);
    expect(cleared.result?.isError).toBeFalsy();
    const after = await callTool("view_draft", {}, user.token);
    expect((after.result?.structuredContent as any)?.empty).toBe(true);
  });

  it("refuses to submit an incomplete draft (and keeps the draft)", async () => {
    const user = await signedIn();
    // No customer, no lines.
    const res = await callTool("submit_draft", {}, user.token);
    expect(res.result?.isError).toBe(true);
    const text = res.result?.content?.[0]?.text ?? "";
    expect(text).toContain("not ready to submit");
    expect(text).toContain("customer");

    // Add a line but still no customer - still not ready.
    await callTool("add_to_draft", { product: "Basmati Rice 5kg", quantity: 1 }, user.token);
    const res2 = await callTool("submit_draft", {}, user.token);
    expect(res2.result?.isError).toBe(true);
    expect(res2.result?.content?.[0]?.text).toContain("customer");

    // Draft is still there (submit didn't clear it).
    const view = await callTool("view_draft", {}, user.token);
    expect((view.result?.structuredContent as any)?.draft?.lineCount).toBe(1);
  });

  it("isolates drafts per user and company (no cross-tenant leak)", async () => {
    const a = await signedIn();
    const b = await signedIn();

    await callTool(
      "add_to_draft",
      { customer: "Sara Khan", product: "Basmati Rice 5kg", quantity: 1 },
      a.token,
    );

    const viewA = await callTool("view_draft", {}, a.token);
    const viewB = await callTool("view_draft", {}, b.token);

    expect((viewA.result?.structuredContent as any)?.draft?.lineCount).toBe(1);
    expect((viewA.result?.structuredContent as any)?.draft?.customer).toBe("Sara Khan");
    expect((viewB.result?.structuredContent as any)?.empty).toBe(true);
  });

  it("returns a clear rate-limit error when write limit is exceeded", async () => {
    const user = await signedIn();
    let limited: any = null;

    // 20 write calls per minute. Each add_to_draft is a write. Fire enough to
    // cross the limit; the DO serializes them so the count is exact.
    for (let i = 0; i < 25; i++) {
      const res = await callTool(
        "add_to_draft",
        { product: "Basmati Rice 5kg", quantity: 1 },
        user.token,
      );
      if (res.result?.isError && JSON.stringify(res.result).includes("Rate limit")) {
        limited = res;
        break;
      }
    }

    expect(limited).not.toBeNull();
    const text = limited.result?.content?.[0]?.text ?? "";
    expect(text).toContain("Rate limit reached");
    expect(text).toMatch(/Try again in about \d+ seconds?/);
    expect(text).toContain("Do not retry sooner");
    expect((limited.result?.structuredContent as any)?.error).toBe("rate_limit_exceeded");
    expect((limited.result?.structuredContent as any)?.retryAfterSeconds).toBeGreaterThan(0);
  });
});
