import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { publishDecision } from "../../src/publish-authority";
import { tenantKey } from "../../src/tenant";
import { DEDICATED_BINDING } from "../../src/tenant-routing";
import {
  ORIGIN,
  callTool,
  rawRpc,
  rpc,
  signedIn,
} from "./harness";

/**
 * The request half of the cross-tenant suite.
 *
 * Each test acts as a real signed-in user, with a token minted by the same key
 * and audience the OAuth server uses, and tries one way across a company line:
 *
 *   - a token that names a company the user does not belong to
 *   - a call made after the membership was removed
 *   - an admin tool called after the admin was demoted
 *   - an extra company or user id in a tool's arguments
 *   - a KV key built without the company
 *
 * Every attempt must fail, or must be ignored in favour of the verified tenant.
 * Row-level security itself is proved by `npm run matrix` (see TENANCY.md);
 * these tests prove the layers above it, which a request reaches first.
 */

describe("a token may only speak for a company the user belongs to", () => {
  it("refuses a token that names another company", async () => {
    const user = await signedIn("admin");
    const other = await signedIn("admin");

    const forged = await user.mint(other.organizationId);
    const response = await rawRpc(
      "tools/list",
      { _meta: {} },
      forged,
    );

    expect(response.status).toBe(403);
    expect(response.body?.error?.message ?? "").toMatch(/not a member/i);
  });

  it("refuses the call after the membership is removed", async () => {
    const user = await signedIn("member");

    // Before removal the token works.
    const before = await rpc("tools/list", { _meta: {} }, user.token);
    expect(before.error).toBeUndefined();

    await env.AUTH_DB.prepare(
      'DELETE FROM member WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(user.organizationId, user.userId)
      .run();

    // The token's signature is still valid; the database says the right is
    // gone, so the next call is refused. This is the gap step 4's token left
    // open, closed by re-reading membership on every request.
    const after = await rawRpc("tools/list", { _meta: {} }, user.token);
    expect(after.status).toBe(403);
    expect(after.body?.error?.message ?? "").toMatch(/not a member/i);
  });

  it("demotes an admin's rights on the next call, without a new token", async () => {
    const user = await signedIn("admin");

    const before = await callTool("list_company_members", {}, user.token);
    expect(before.result?.isError ?? false).toBe(false);

    await env.AUTH_DB.prepare('UPDATE member SET role = ? WHERE "userId" = ?')
      .bind("member", user.userId)
      .run();

    // Same token, lower role. The admin tool now refuses, while a read-only
    // tool still works, because the role is re-read rather than remembered.
    const refused = await callTool("list_company_members", {}, user.token);
    expect(refused.result?.isError).toBe(true);
    expect(refused.result?.content?.[0]?.text ?? "").toContain("403");

    const stillAllowed = await callTool(
      "answer_business_question",
      { question: "customer_orders" },
      user.token,
    );
    expect(stillAllowed.error).toBeUndefined();
  });

  it("ignores a company or user id written into a tool's arguments", async () => {
    const admin = await signedIn("admin");
    const other = await signedIn("admin");

    // The schema has no such fields, so the values are stripped. The call still
    // answers for the token's company, which is the only company that matters.
    const response = await callTool(
      "list_company_members",
      { orgId: other.organizationId, userId: other.userId },
      admin.token,
    );

    expect(response.result?.isError ?? false).toBe(false);

    const members = response.result?.structuredContent?.members as
      | Array<{ email: string }>
      | undefined;

    expect(members?.map((entry) => entry.email)).toContain(admin.email);
    expect(members?.map((entry) => entry.email)).not.toContain(other.email);
  });
});

describe("no tool takes a company or user id as input", () => {
  it("names none of those fields in any tool's schema", async () => {
    const user = await signedIn("admin");
    const response = await rpc("tools/list", { _meta: {} }, user.token);

    const tools = response.result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);

    const forbidden = [
      "org",
      "orgid",
      "organization",
      "organizationid",
      "tenant",
      "tenantid",
      "user",
      "userid",
    ];

    for (const tool of tools) {
      const properties = Object.keys(tool.inputSchema?.properties ?? {});
      for (const property of properties) {
        expect(
          forbidden.includes(property.toLowerCase()),
          `${tool.name} accepts ${property}`,
        ).toBe(false);
      }
    }
  });

  it("serves only fixed widget resources and the shared skills, and no prompts", async () => {
    const a = await signedIn("admin");
    const b = await signedIn("admin");

    const listFor = async (token: string): Promise<string[]> => {
      const response = await rpc("resources/list", { _meta: {} }, token);
      expect(response.error).toBeUndefined();
      return (response.result?.resources ?? []).map((entry) => entry.uri);
    };

    const forA = await listFor(a.token);
    const forB = await listFor(b.token);

    // The URIs are the same for every company and name no company or user id,
    // so there is nothing an attacker could guess and read across a line. The
    // shared monthly-sales-review and sales-dashboard skills are fixed too; the
    // per-company playbook is served at the same URI for every company but its
    // *content* differs, which skills.test.ts proves.
    const fixed = [
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/order-form.html",
      "ui://stockroom/task-status.html",
      "ui://stockroom/kpi-card.html",
      "ui://stockroom/dashboard.html",
      "ui://stockroom/plan-usage.html",
      "skill://monthly-sales-review/SKILL.md",
      "skill://sales-dashboard/SKILL.md",
    ];
    for (const uri of fixed) {
      expect(forA).toContain(uri);
    }
    for (const uri of forA) {
      expect([...fixed, "skill://company-playbook/SKILL.md"]).toContain(uri);
    }
    expect(forB).toEqual(forA);

    for (const uri of [...forA, ...forB]) {
      expect(uri).not.toContain(a.organizationId);
      expect(uri).not.toContain(b.organizationId);
    }

    // Reading a widget gives both companies the same document: the page is
    // code, and a company's rows arrive only with an authenticated tool call.
    const readFor = async (token: string): Promise<string | undefined> => {
      const response = await rpc(
        "resources/read",
        { uri: "ui://stockroom/orders-table.html", _meta: {} },
        token,
      );
      expect(response.error).toBeUndefined();
      return response.result?.contents?.[0]?.text;
    };

    const pageA = await readFor(a.token);
    expect(pageA).toBeTruthy();
    expect(pageA).toBe(await readFor(b.token));

    // Prompts stay unregistered, so there is no prompt an attacker could name.
    const prompts = await rawRpc("prompts/list", { _meta: {} }, a.token);
    expect(prompts.status).toBe(404);
  });
});

describe("company-scoped caches", () => {
  it("keeps two companies' settings under different keys", async () => {
    const a = await signedIn("admin");
    const b = await signedIn("admin");

    const keyA = tenantKey({ organizationId: a.organizationId }, "settings");
    const keyB = tenantKey({ organizationId: b.organizationId }, "settings");

    expect(keyA).not.toBe(keyB);

    await env.TENANT_KV.put(
      keyA,
      JSON.stringify({
        currency: "PKR",
        fiscalYearStartMonth: 7,
        salesThreshold: 1000,
      }),
    );

    expect(await env.TENANT_KV.get(keyA, "json")).not.toBeNull();
    expect(await env.TENANT_KV.get(keyB, "json")).toBeNull();
  });

  it("does not let one company's tier change another's", async () => {
    const a = await signedIn("admin");
    const b = await signedIn("admin");

    await env.TENANT_KV.put(
      tenantKey({ organizationId: a.organizationId }, "registry"),
      JSON.stringify({ tier: "dedicated", databaseBinding: DEDICATED_BINDING }),
    );

    // A dedicated registry entry is read per company. Company B has none, so it
    // stays on the shared tier; a single cache entry is not a global switch.
    const response = await rpc("tools/list", { _meta: {} }, b.token);
    expect(response.error).toBeUndefined();
    expect(response.result?.tools?.length ?? 0).toBeGreaterThan(0);
  });
});

describe("a company's people and sign-in", () => {
  it("lists only the caller's company in list_my_companies", async () => {
    const user = await signedIn("admin");
    const other = await signedIn("admin");

    const response = await callTool("list_my_companies", {}, user.token);
    expect(response.error).toBeUndefined();

    const companies = response.result?.structuredContent?.companies as
      | Array<{ id: string; current: boolean }>
      | undefined;

    expect(companies?.map((company) => company.id)).toContain(
      user.organizationId,
    );
    expect(companies?.map((company) => company.id)).not.toContain(
      other.organizationId,
    );
    expect(companies?.find((company) => company.current)?.id).toBe(
      user.organizationId,
    );

    // The answer points at a browser page, not a tool, because no tool may
    // change which company a token speaks for.
    expect(response.result?.structuredContent?.chooseUrl).toBe(
      `${env.BETTER_AUTH_URL}/choose-company`,
    );
  });

  it("keeps the company picker closed to a signed-out browser", async () => {
    const res = await SELF.fetch(`${ORIGIN}/choose-company/list`);
    expect(res.status).toBe(401);
  });
});

describe("authority at publish time", () => {
  // A report can wait days between approval and publish. These tests change
  // the company's people in that gap and check the publish gate refuses.
  const year = 2026;

  it("refuses to publish after the approver is demoted", async () => {
    const starter = await signedIn("admin");
    const approver = await signedIn("admin");

    // Put both people in the starter's company.
    await env.AUTH_DB.prepare(
      'UPDATE member SET "organizationId" = ?, role = ? WHERE "userId" = ?',
    )
      .bind(starter.organizationId, "admin", approver.userId)
      .run();

    const params = {
      orgId: starter.organizationId,
      userId: starter.userId,
      requestId: "req-start",
      year,
    };
    const approval = {
      orgId: starter.organizationId,
      userId: approver.userId,
      requestId: "req-approve",
      approvedBy: approver.userId,
    };

    // At approval time the right was there.
    expect(await publishDecision(env, params, approval)).toBeNull();

    // Demoted after approving, before the publish step runs.
    await env.AUTH_DB.prepare(
      'UPDATE member SET role = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", starter.organizationId, approver.userId)
      .run();

    expect(await publishDecision(env, params, approval)).toMatch(
      /no longer an admin/,
    );
  });

  it("refuses an approval event that names another company", async () => {
    const starter = await signedIn("admin");
    const other = await signedIn("admin");

    const params = {
      orgId: starter.organizationId,
      userId: starter.userId,
      requestId: "req-start",
      year,
    };

    expect(
      await publishDecision(env, params, {
        orgId: other.organizationId,
        userId: starter.userId,
        requestId: "req-approve",
        approvedBy: starter.userId,
      }),
    ).toMatch(/different company/);
  });
});
