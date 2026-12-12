import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import {
  SHARED_TIER,
  TenantError,
  registryEntry,
  requireTenant,
  resolveTenant,
  runWithTenant,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../../src/tenant";
import {
  DEDICATED_BINDING,
  SHARED_BINDING,
  bindingNameForTier,
  hyperdriveFor,
} from "../../src/tenant-routing";
import { signedIn } from "./harness";

/**
 * The unit half of the cross-tenant suite: the helpers every later step will
 * use to name things, and the router that turns a tier into a binding.
 *
 * These run without Neon. The database proofs (row-level security, the shared
 * and dedicated databases) are `npm run matrix` and the cross-tenant requests
 * in isolation.test.ts; this file covers the naming rules and the routing
 * decision, where a mistake would be silent until a leak reached production.
 */

const tenantA: TenantContext = {
  userId: "user-a",
  organizationId: "org-a",
  role: "admin",
  tier: "shared",
  databaseBinding: SHARED_BINDING,
};

const tenantB: TenantContext = {
  userId: "user-b",
  organizationId: "org-b",
  role: "member",
  tier: "shared",
  databaseBinding: SHARED_BINDING,
};

describe("tenant-scoped names", () => {
  it("starts every KV key with the company", () => {
    expect(tenantKey(tenantA, "settings")).toBe("org:org-a:settings");
    expect(tenantKey(tenantB, "settings")).toBe("org:org-b:settings");
    expect(tenantKey(tenantA, "settings")).not.toBe(tenantKey(tenantB, "settings"));
  });

  it("joins several parts in order without losing the company", () => {
    expect(tenantKey(tenantA, "imports", "batch-1", "row-7")).toBe(
      "org:org-a:imports:batch-1:row-7",
    );
  });

  it("builds a Durable Object name from the company, never from tool input", () => {
    expect(tenantObjectName(tenantA)).toBe("org:org-a");
    expect(tenantObjectName(tenantB)).toBe("org:org-b");
  });

  it("keeps the company and user in the background-work envelope", () => {
    const envelope = tenantEnvelope(tenantA, "req-1");

    expect(envelope).toEqual({
      orgId: "org-a",
      userId: "user-a",
      requestId: "req-1",
    });

    // The shape is plain JSON: a queue message, Workflow param, task or event
    // can carry it without a class or a Date.
    expect(JSON.parse(JSON.stringify(envelope))).toEqual(envelope);
  });
});

describe("the tenant context is request-scoped", () => {
  it("is invisible outside the request that set it", () => {
    expect(() => requireTenant()).toThrow(/No tenant/);

    runWithTenant(tenantA, () => {
      expect(requireTenant().organizationId).toBe("org-a");
    });

    expect(() => requireTenant()).toThrow(/No tenant/);
  });

  it("does not let one request see another's tenant", async () => {
    const seen = await Promise.all([
      runWithTenant(tenantA, async () => {
        await Promise.resolve();
        return requireTenant().organizationId;
      }),
      runWithTenant(tenantB, async () => {
        await Promise.resolve();
        return requireTenant().organizationId;
      }),
    ]);

    expect(seen).toEqual(["org-a", "org-b"]);
  });
});

describe("the tenant router", () => {
  it("maps each tier to its binding name", () => {
    expect(bindingNameForTier("shared")).toBe(SHARED_BINDING);
    expect(bindingNameForTier("dedicated")).toBe(DEDICATED_BINDING);
  });

  it("picks the binding the registry names, not the tier's default", () => {
    const bindings = {
      HYPERDRIVE: { connectionString: "shared" },
      HYPERDRIVE_ENTERPRISE: { connectionString: "enterprise" },
    };

    expect(hyperdriveFor(tenantA, bindings).connectionString).toBe("shared");
    expect(
      hyperdriveFor(
        { ...tenantA, tier: "dedicated", databaseBinding: DEDICATED_BINDING },
        bindings,
      ).connectionString,
    ).toBe("enterprise");
  });

  it("refuses to fall through to a database that is not configured", () => {
    // A dedicated tenant with no binding must fail loudly. Quietly using the
    // shared database would show the company an empty account (its rows are in
    // its own database), and worse, would look like a working connection.
    expect(() =>
      hyperdriveFor(
        { ...tenantA, tier: "dedicated", databaseBinding: DEDICATED_BINDING },
        { HYPERDRIVE: { connectionString: "shared" } },
      ),
    ).toThrow(/HYPERDRIVE_ENTERPRISE/);
  });
});

describe("resolving the tenant from verified claims", () => {
  it("refuses claims with no user", async () => {
    await expect(resolveTenant({ org_id: "org-a" })).rejects.toBeInstanceOf(
      TenantError,
    );
  });

  it("refuses claims with no company", async () => {
    const user = await signedIn("admin");
    await expect(resolveTenant({ sub: user.userId })).rejects.toMatchObject({
      status: 403,
    });
  });

  it("refuses a company the user does not belong to", async () => {
    const user = await signedIn("admin");
    const other = await signedIn("admin");

    await expect(
      resolveTenant({ sub: user.userId, org_id: other.organizationId }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("treats a missing or unusable registry value as the shared tier", () => {
    // A company with no row, an empty object and a binding that is not a
    // Hyperdrive config all land on the safe default. The database half of
    // this decision is proved by `npm run matrix`; this is the rule itself.
    expect(registryEntry(null)).toEqual(SHARED_TIER);
    expect(registryEntry(undefined)).toEqual(SHARED_TIER);
    expect(registryEntry({})).toEqual(SHARED_TIER);
    expect(registryEntry({ tier: "shared" })).toEqual(SHARED_TIER);
    expect(
      registryEntry({ tier: "dedicated", databaseBinding: "AUTH_DB" }),
    ).toEqual(SHARED_TIER);
    expect(
      registryEntry({ tier: "dedicated", databaseBinding: DEDICATED_BINDING }),
    ).toEqual({ tier: "dedicated", databaseBinding: DEDICATED_BINDING });
  });

  it("keeps the caller's role from the membership row", async () => {
    const user = await signedIn("admin");

    const tenant = await resolveTenant({
      sub: user.userId,
      org_id: user.organizationId,
    });

    expect(tenant.tier).toBe("shared");
    expect(tenant.databaseBinding).toBe(SHARED_BINDING);
    expect(tenant.role).toBe("admin");
  });

  it("reads a dedicated tier from the company-scoped registry cache", async () => {
    const user = await signedIn("admin");

    await env.TENANT_KV.put(
      tenantKey({ organizationId: user.organizationId }, "registry"),
      JSON.stringify({ tier: "dedicated", databaseBinding: DEDICATED_BINDING }),
    );

    const tenant = await resolveTenant({
      sub: user.userId,
      org_id: user.organizationId,
    });

    expect(tenant.tier).toBe("dedicated");
    expect(tenant.databaseBinding).toBe(DEDICATED_BINDING);
  });

  it("ignores a registry entry that names something other than a Hyperdrive binding", async () => {
    const user = await signedIn("admin");

    // A cached value is not trusted. `AUTH_DB` is a real binding, but it is
    // D1, not Hyperdrive; using it would hand a query to the wrong object.
    await env.TENANT_KV.put(
      tenantKey({ organizationId: user.organizationId }, "registry"),
      JSON.stringify({ tier: "dedicated", databaseBinding: "AUTH_DB" }),
    );

    const tenant = await resolveTenant({
      sub: user.userId,
      org_id: user.organizationId,
    });

    expect(tenant.tier).toBe("shared");
    expect(tenant.databaseBinding).toBe(SHARED_BINDING);
  });

  it("normalizes Better Auth's owner role to admin", async () => {
    const user = await signedIn("admin");

    await env.AUTH_DB.prepare('UPDATE member SET role = ? WHERE "userId" = ?')
      .bind("owner", user.userId)
      .run();

    const tenant = await resolveTenant({
      sub: user.userId,
      org_id: user.organizationId,
    });

    expect(tenant.role).toBe("admin");
  });
});
