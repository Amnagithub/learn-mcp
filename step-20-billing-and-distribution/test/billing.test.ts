import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  PLANS,
  currentPeriod,
  exceeded,
  limitMessage,
  periodLabel,
  planFor,
  resetAt,
  usageLines,
} from "../src/plans";
import {
  billingChangeFor,
  parseStripeEvent,
  signStripePayload,
  verifyStripeSignature,
} from "../src/stripe";
import { effectivePlanId, planRecordFrom } from "../src/billing";
import { costOf, gatedCallback } from "../src/plan-gate";
import { runWithTenant, tenantObjectName, type TenantContext } from "../src/tenant";
import type { UsageMeter } from "../src/usage-meter";
import { callTool, signedIn } from "./tenancy/harness";

/**
 * Step 20's tests: the plan arithmetic, the Stripe signature, the event
 * mapping, the meter's exactness under a burst, and the gate that wraps a tool.
 *
 * What they do NOT test is the webhook's database work: it needs Neon, which
 * the test runtime does not have. Those paths are exercised by hand in the
 * learner's test-mode purchase, and the webhook's HTTP answers are tested here.
 */

const TENANT: TenantContext = {
  userId: "user-1",
  organizationId: "ORG-BILLING-TEST",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

/** A fresh company per test, so one test's meter never reaches another's. */
function freshTenant(role: "admin" | "member" = "admin"): TenantContext {
  return { ...TENANT, organizationId: `ORG-${crypto.randomUUID()}`, role };
}

function meter(tenant: TenantContext): DurableObjectStub<UsageMeter> {
  const id = env.USAGE_METER.idFromName(tenantObjectName(tenant));
  return env.USAGE_METER.get(id) as unknown as DurableObjectStub<UsageMeter>;
}

function text(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.map((part) => part.text ?? "").join("\n") ?? "";
}

describe("plans", () => {
  it("has one limit per metric and no gaps", () => {
    for (const plan of Object.values(PLANS)) {
      expect(plan.limits.tool_calls).toBeGreaterThan(0);
      expect(plan.limits.report_runs).toBeGreaterThan(0);
      expect(usageLines(plan, {})).toHaveLength(4);
    }
  });

  it("turns a period into a label and a reset date", () => {
    expect(currentPeriod(new Date("2026-12-16T10:00:00Z"))).toBe("2026-12");
    expect(periodLabel("2026-12")).toBe("December 2026");
    expect(resetAt("2026-12")).toBe("2027-01-01");
  });

  it("names every metric a wanted call would go past", () => {
    const plan = PLANS.free;
    expect(
      exceeded(plan, { report_runs: 0 }, { report_runs: 1, tool_calls: 1 }),
    ).toEqual([]);
    expect(
      exceeded(
        plan,
        { report_runs: plan.limits.report_runs },
        { report_runs: 1 },
      ),
    ).toEqual(["report_runs"]);
  });

  it("computes remaining and percent without going below zero", () => {
    const [line] = usageLines(PLANS.free, { tool_calls: 2_000 });
    expect(line.used).toBe(2_000);
    expect(line.remaining).toBe(0);
    expect(line.percent).toBe(100);
  });

  it("says what the limit is, when it resets and where to upgrade", () => {
    const message = limitMessage({
      plan: PLANS.free,
      metric: "report_runs",
      used: 3,
      limit: 3,
      period: "2026-12",
      upgradeUrl: "https://checkout.stripe.com/c/pay/cs_test_1",
    });

    expect(message).toContain("3");
    expect(message).toContain("2027-01-01");
    expect(message).toContain("https://checkout.stripe.com/c/pay/cs_test_1");
    expect(message).toContain("only when Stripe confirms");
  });

  it("falls back to the free plan for an unknown id", () => {
    expect(planFor("enterprise").id).toBe("free");
    expect(planFor(null).id).toBe("free");
    expect(planFor("team").id).toBe("team");
  });
});

describe("the Stripe signature", () => {
  const SECRET = "whsec_test_secret";
  const payload = '{"id":"evt_1","type":"checkout.session.completed"}';
  const now = 1_800_000_000_000;

  it("accepts the header Stripe would send for this body", async () => {
    const header = await signStripePayload({
      payload,
      secret: SECRET,
      timestamp: Math.floor(now / 1000),
    });

    await expect(
      verifyStripeSignature({ payload, header, secret: SECRET, now }),
    ).resolves.toBe(true);
  });

  it("refuses a body changed after signing", async () => {
    const header = await signStripePayload({
      payload,
      secret: SECRET,
      timestamp: Math.floor(now / 1000),
    });

    await expect(
      verifyStripeSignature({
        payload: payload.replace("evt_1", "evt_2"),
        header,
        secret: SECRET,
        now,
      }),
    ).resolves.toBe(false);
  });

  it("refuses another endpoint's secret", async () => {
    const header = await signStripePayload({
      payload,
      secret: "whsec_someone_else",
      timestamp: Math.floor(now / 1000),
    });

    await expect(
      verifyStripeSignature({ payload, header, secret: SECRET, now }),
    ).resolves.toBe(false);
  });

  it("refuses a captured request replayed later", async () => {
    const header = await signStripePayload({
      payload,
      secret: SECRET,
      timestamp: Math.floor(now / 1000) - 600,
    });

    await expect(
      verifyStripeSignature({ payload, header, secret: SECRET, now }),
    ).resolves.toBe(false);
  });

  it("accepts any v1 during a secret rotation", async () => {
    const timestamp = Math.floor(now / 1000);
    const good = await signStripePayload({ payload, secret: SECRET, timestamp });
    const signature = good.split("v1=")[1];
    const header = `t=${timestamp},v1=${"0".repeat(64)},v1=${signature}`;

    await expect(
      verifyStripeSignature({ payload, header, secret: SECRET, now }),
    ).resolves.toBe(true);
  });

  it("refuses a missing or malformed header", async () => {
    for (const header of [null, "", "v1=abc", "t=xyz,v1=abc"]) {
      await expect(
        verifyStripeSignature({ payload, header, secret: SECRET, now }),
      ).resolves.toBe(false);
    }
  });
});

describe("Stripe events", () => {
  it("rejects anything that is not an event", () => {
    expect(parseStripeEvent("not json")).toBeNull();
    expect(parseStripeEvent("{}")).toBeNull();
    expect(
      parseStripeEvent('{"id":"evt_1","type":"x","created":1}'),
    ).toBeNull();
  });

  it("reads a Checkout completion as an activation of the named plan", () => {
    const event = parseStripeEvent(
      JSON.stringify({
        id: "evt_1",
        type: "checkout.session.completed",
        created: 100,
        data: {
          object: {
            id: "cs_test_1",
            subscription: "sub_1",
            customer: "cus_1",
            metadata: { plan: "pro" },
          },
        },
      }),
    );

    expect(event).not.toBeNull();
    expect(billingChangeFor(event!)).toEqual({
      kind: "activate",
      plan: "pro",
      sessionId: "cs_test_1",
      subscriptionId: "sub_1",
      customerId: "cus_1",
    });
  });

  it("never carries a company from event metadata", () => {
    const event = parseStripeEvent(
      JSON.stringify({
        id: "evt_2",
        type: "checkout.session.completed",
        created: 100,
        data: {
          object: {
            id: "cs_test_2",
            metadata: { plan: "team", orgId: "ORG-VICTIM", organizationId: "ORG-VICTIM" },
          },
        },
      }),
    );

    const change = billingChangeFor(event!);
    // The change names the session, and the handler looks the company up from
    // that stored session row. No field of the change holds a company.
    expect(JSON.stringify(change)).not.toContain("ORG-VICTIM");
    expect(change).toMatchObject({ kind: "activate", sessionId: "cs_test_2" });
  });

  it("reads a subscription cancellation as canceled", () => {
    const event = parseStripeEvent(
      JSON.stringify({
        id: "evt_3",
        type: "customer.subscription.deleted",
        created: 200,
        data: { object: { id: "sub_1", status: "canceled", metadata: { plan: "pro" } } },
      }),
    );

    expect(billingChangeFor(event!)).toEqual({
      kind: "subscription",
      status: "canceled",
      plan: "pro",
      subscriptionId: "sub_1",
    });
  });

  it("ignores event types it does not act on", () => {
    const event = parseStripeEvent(
      JSON.stringify({
        id: "evt_4",
        type: "invoice.paid",
        created: 300,
        data: { object: { id: "in_1" } },
      }),
    );

    expect(billingChangeFor(event!)).toBeNull();
  });
});

describe("a stored plan", () => {
  it("is checked rather than trusted", () => {
    expect(planRecordFrom(null)).toBeNull();
    expect(planRecordFrom({ plan: "enterprise", status: "active" })).toBeNull();
    expect(planRecordFrom({ plan: "pro", status: "weird" })).toBeNull();
    expect(planRecordFrom({ plan: "pro", status: "active" })).toEqual({
      plan: "pro",
      status: "active",
      periodEnd: null,
      subscriptionId: null,
    });
  });

  it("gives a cancelled subscription the free allowance", () => {
    expect(
      effectivePlanId({
        plan: "team",
        status: "canceled",
        periodEnd: null,
        subscriptionId: "sub_1",
      }),
    ).toBe("free");
    expect(
      effectivePlanId({
        plan: "team",
        status: "active",
        periodEnd: null,
        subscriptionId: "sub_1",
      }),
    ).toBe("team");
  });
});

describe("the usage meter", () => {
  it("counts a burst one at a time, so the limit holds exactly", async () => {
    const tenant = freshTenant();

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        meter(tenant).reserve({
          period: "2026-12",
          items: [{ metric: "report_runs", amount: 1, limit: 5 }],
        }),
      ),
    );

    expect(results.filter((result) => result.allowed)).toHaveLength(5);

    const after = await meter(tenant).usage("2026-12");
    expect(after.report_runs).toBe(5);
  });

  it("starts a new month at zero", async () => {
    const tenant = freshTenant();

    await meter(tenant).reserve({
      period: "2026-11",
      items: [{ metric: "tool_calls", amount: 10, limit: 100 }],
    });

    expect(await meter(tenant).usage("2026-12")).toEqual({});
  });

  it("is all or nothing: a refused call spends nothing", async () => {
    const tenant = freshTenant();

    const refused = await meter(tenant).reserve({
      period: "2026-12",
      items: [
        { metric: "tool_calls", amount: 1, limit: 100 },
        { metric: "report_runs", amount: 1, limit: 0 },
      ],
    });

    expect(refused.allowed).toBe(false);
    expect(refused.blocked).toBe("report_runs");
    expect(await meter(tenant).usage("2026-12")).toEqual({});
  });
});

describe("what a call costs", () => {
  it("counts every call, and adds the expensive work", () => {
    expect(costOf("list_orders", {})).toEqual({ tool_calls: 1 });
    expect(costOf("start_sales_report", { year: 2026 })).toEqual({
      tool_calls: 1,
      report_runs: 1,
    });
    expect(costOf("search_sales_policy", { query: "returns" })).toEqual({
      tool_calls: 1,
      searches: 1,
    });
    expect(
      costOf("bulk_import_orders", { csv: "customer,product\nA,B\nC,D\n" }),
    ).toEqual({ tool_calls: 1, import_rows: 2 });
  });
});

describe("the plan gate", () => {
  it("lets a call run while the plan has room", async () => {
    const tenant = freshTenant();
    const callback = gatedCallback("list_orders", async () => ({
      content: [{ type: "text", text: "ran" }],
    }));

    const result = await runWithTenant(tenant, () => callback({}, undefined));

    expect(text(result)).toBe("ran");
  });

  it("refuses the call past the report limit, with a message the model can use", async () => {
    const tenant = freshTenant();
    const callback = gatedCallback("start_sales_report", async () => ({
      content: [{ type: "text", text: "ran" }],
    }));

    const results = await runWithTenant(tenant, () =>
      Promise.all(
        Array.from({ length: 5 }, () => callback({ year: 2026 }, undefined)),
      ),
    );

    const ran = results.filter((result) => text(result) === "ran");
    const refused = results.filter((result) => text(result) !== "ran");

    // The free plan allows three report runs a month, and the meter counted
    // the five simultaneous calls one at a time.
    expect(ran).toHaveLength(3);
    expect(refused).toHaveLength(2);
    for (const result of refused) {
      expect((result as { isError?: boolean }).isError).toBe(true);
      expect(text(result)).toContain("Free plan covers");
      expect(text(result)).toContain("resets on");
    }
  });

  it("keeps the plan tools usable when a limit is reached", async () => {
    const tenant = freshTenant();
    const callback = gatedCallback("get_my_plan", async () => ({
      content: [{ type: "text", text: "plan shown" }],
    }));

    // Exhaust the meter first: the exempt tool does not consult it at all.
    await meter(tenant).reserve({
      period: currentPeriod(),
      items: [{ metric: "tool_calls", amount: 1_000, limit: 1_000 }],
    });

    const result = await runWithTenant(tenant, () => callback({}, undefined));
    expect(text(result)).toBe("plan shown");
  });
});

describe("who may change the plan", () => {
  it("refuses an upgrade by a member", async () => {
    const member = await signedIn("member");

    const response = await callTool("upgrade_plan", { plan: "pro" }, member.token);

    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content?.[0]?.text).toContain("admin");
  });

  it("shows the plan and usage to any member", async () => {
    const member = await signedIn("member");

    const response = await callTool("get_my_plan", {}, member.token);

    expect(response.result?.isError ?? false).toBe(false);
    expect(response.result?.structuredContent?.plan).toMatchObject({
      id: "free",
    });
    expect(
      (response.result?.structuredContent?.usage as unknown[]) ?? [],
    ).toHaveLength(4);
  });
});

describe("the billing routes", () => {
  it("answers only POST on the webhook", async () => {
    const response = await SELF.fetch("https://learn-mcp-step-20.example.com/api/stripe/webhook");
    expect(response.status).toBe(405);
  });

  it("refuses an unsigned webhook", async () => {
    const response = await SELF.fetch(
      "https://learn-mcp-step-20.example.com/api/stripe/webhook",
      { method: "POST", body: "{}" },
    );
    // No webhook secret is set in the tests, so the route says billing is not
    // configured instead of accepting anything.
    expect(response.status).toBe(503);
  });

  it("serves the two pages Stripe redirects to", async () => {
    const success = await SELF.fetch("https://learn-mcp-step-20.example.com/billing/success");
    expect(success.status).toBe(200);
    expect(await success.text()).toContain("Payment received");

    const cancelled = await SELF.fetch("https://learn-mcp-step-20.example.com/billing/cancelled");
    expect(cancelled.status).toBe(200);
    expect(await cancelled.text()).toContain("Checkout cancelled");
  });
});
