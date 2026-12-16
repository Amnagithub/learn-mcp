import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "cloudflare:workers";
import { readTenantRecord } from "./db";

/**
 * The signed-in caller, resolved once per request.
 *
 * Every tool, resource and prompt reads this instead of taking an id from its
 * arguments: the model writes arguments, so an id in an argument is a request,
 * not proof of identity.
 *
 * Step 6 carried the user, company and role. Step 7 adds the isolation tier and
 * the Hyperdrive binding that leads to this tenant's database, so the rest of
 * the server never has to know whether a company shares a database or has its
 * own.
 */
export type TenantTier = "shared" | "dedicated";

export interface TenantContext {
  userId: string;
  organizationId: string;
  /** `owner` is normalized to `admin`; Better Auth's defaults allow both. */
  role: "admin" | "member";
  tier: TenantTier;
  /** The Hyperdrive binding that holds this tenant's database. */
  databaseBinding: string;
}

/** A refusal the MCP client should see as an HTTP error, not a crash. */
export class TenantError extends Error {
  constructor(
    readonly status: 401 | 403,
    message: string,
  ) {
    super(message);
    this.name = "TenantError";
  }
}

/**
 * Request-scoped storage. The value lives for one request and is invisible to
 * every other request, even in the same Worker copy. That is what makes it safe
 * to read from a tool without threading it through every function, and it works
 * the same for tools, resources and prompts (whose callbacks do not all receive
 * request context).
 */
const tenantStorage = new AsyncLocalStorage<TenantContext>();

export function runWithTenant<T>(tenant: TenantContext, fn: () => T): T {
  return tenantStorage.run(tenant, fn);
}

/** The caller for the current request. Throws if a handler runs outside one. */
export function requireTenant(): TenantContext {
  const tenant = tenantStorage.getStore();
  if (!tenant) {
    throw new Error(
      "No tenant in this request. Every MCP handler must run inside runWithTenant().",
    );
  }
  return tenant;
}

/**
 * A name that belongs to one company, whatever the server stores.
 *
 * KV has no permissions of its own. In a namespace shared by every company, the
 * prefix is the only thing that separates one company's data from another's, so
 * every KV key is built here and never from a string the model wrote.
 *
 * The same shape is used for Durable Object names (`tenantObjectName`), queue
 * messages, Workflow runs, tasks and events (the `TenantEnvelope` below), so a
 * later step cannot invent a second convention that forgets the company.
 */
export function tenantKey(
  tenant: Pick<TenantContext, "organizationId">,
  ...parts: string[]
): string {
  return `org:${tenant.organizationId}:${parts.join(":")}`;
}

/**
 * The Durable Object name for company-wide state.
 *
 * A per-user object appends the user: `tenantObjectName(tenant) + ":user:" +
 * tenant.userId`. The company stays first in both, so list and cleanup by
 * prefix stay possible.
 */
export function tenantObjectName(
  tenant: Pick<TenantContext, "organizationId">,
): string {
  return `org:${tenant.organizationId}`;
}

/**
 * What every piece of background work carries.
 *
 * A queue message, a Workflow run, a task or an event may be handled minutes or
 * hours after the request that started it, and the person may have been removed
 * since. The envelope names the company and user so the handler can re-check
 * both before touching data, and the request id so one request's work can be
 * followed across services.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function tenantEnvelope(
  tenant: TenantContext,
  requestId: string,
): TenantEnvelope {
  return {
    orgId: tenant.organizationId,
    userId: tenant.userId,
    requestId,
  };
}

/** The registry entry a company has when it shares the main database. */
export const SHARED_TIER: Pick<TenantContext, "tier" | "databaseBinding"> = {
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

/**
 * A registry value, or the safe default when it is missing or unusable.
 *
 * This is the one place the fallback lives, so the cache path, the database
 * path and the unit tests all agree: anything that is not a well-formed
 * Hyperdrive entry means the shared tier.
 */
export function registryEntry(
  value: unknown,
): Pick<TenantContext, "tier" | "databaseBinding"> {
  return parseRegistry(value) ?? SHARED_TIER;
}

/**
 * Turns verified access-token claims into a tenant, or refuses.
 *
 * The company comes from the token's `org_id` claim, never from a tool
 * argument. Membership and role are then re-read from D1 on every request, so
 * removing someone or demoting them takes effect on their next call, not when
 * their token expires.
 *
 * The tier is read from the tenant registry in KV, which is filled on the first
 * miss from the `tenants` table in the shared Neon database. A missing entry
 * means "shared", which fails closed because a dedicated company's rows are not
 * in the shared database.
 */
export async function resolveTenant(claims: {
  sub?: unknown;
  org_id?: unknown;
}): Promise<TenantContext> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const organizationId =
    typeof claims.org_id === "string" ? claims.org_id : "";

  if (!userId) {
    throw new TenantError(401, "The access token has no user.");
  }

  if (!organizationId) {
    throw new TenantError(
      403,
      "This sign-in is not linked to a company. Disconnect the connector and sign in again.",
    );
  }

  const membership = await env.AUTH_DB.prepare(
    'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
  )
    .bind(organizationId, userId)
    .first<{ role: string }>();

  if (!membership) {
    throw new TenantError(
      403,
      "You are not a member of this company. Ask your admin for access.",
    );
  }

  return {
    userId,
    organizationId,
    role:
      membership.role === "admin" || membership.role === "owner"
        ? "admin"
        : "member",
    ...(await readRegistry(organizationId)),
  };
}

/**
 * The tenant's isolation tier, from KV with the registry table behind it.
 *
 * The value is never taken from a tool argument or from the token: both are
 * written by the model or by the client. Only the server's own registry can
 * say which database a company's queries reach.
 *
 * The cache is filled on the first miss from the `tenants` table, then kept for
 * five minutes. A tier change therefore takes at most five minutes to reach a
 * request, and the registry row stays the source of truth.
 *
 * The entry is checked rather than trusted. A malformed value falls back to the
 * shared tier, and a binding name must look like an environment binding, so a
 * bad registry row cannot point the server at an arbitrary property of `env`.
 */
async function readRegistry(
  organizationId: string,
): Promise<Pick<TenantContext, "tier" | "databaseBinding">> {
  const key = tenantKey({ organizationId }, "registry");

  try {
    const cached = await env.TENANT_KV.get(key, "json");

    // A key that exists but holds something unusable is not a miss. It is a
    // cache entry that was written wrong, and the safe answer is the shared
    // tier; going to the database could "repair" a bad value into a tier the
    // registry never intended.
    if (cached !== null && cached !== undefined) {
      return registryEntry(cached);
    }
  } catch {
    // KV being unreachable falls through to the registry read, which has the
    // same fail-closed default.
  }

  const record = await readTenantRecord(organizationId);
  const parsed = registryEntry(record);

  try {
    await env.TENANT_KV.put(key, JSON.stringify(parsed), {
      expirationTtl: 300,
    });
  } catch {
    // A cache that cannot be written is a slower server, not a leak.
  }

  return parsed;
}

/**
 * A tenant for a company with no signed-in user: a webhook or a scheduled job.
 *
 * Background work still needs `TenantContext` to reach the right database and
 * to set the tenant on its transaction. The user id names the service identity,
 * and the audit trail says so; the role is the least authority the job needs,
 * not the role of any person.
 */
export async function tenantForOrganization(
  organizationId: string,
  serviceUser: string,
  role: "admin" | "member",
): Promise<TenantContext> {
  const key = tenantKey({ organizationId }, "registry");

  let cached: unknown = null;
  try {
    cached = await env.TENANT_KV.get(key, "json");
  } catch {
    cached = null;
  }

  let entry = registryEntry(cached);
  if (cached === null || cached === undefined) {
    try {
      entry = registryEntry(await readTenantRecord(organizationId));
    } catch {
      entry = registryEntry(null);
    }
  }

  return {
    userId: serviceUser,
    organizationId,
    role,
    ...entry,
  };
}

/** A value only counts if it names a real tier and a binding-shaped name. */
function parseRegistry(
  value: unknown,
): Pick<TenantContext, "tier" | "databaseBinding"> | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const tier = (value as { tier?: unknown }).tier;
  const databaseBinding = (value as { databaseBinding?: unknown })
    .databaseBinding;

  if (tier === "shared") {
    return SHARED_TIER;
  }

  if (tier !== "dedicated" || typeof databaseBinding !== "string") {
    return null;
  }

  if (!/^HYPERDRIVE(_[A-Z0-9_]+)?$/.test(databaseBinding)) {
    return null;
  }

  return { tier: "dedicated", databaseBinding };
}
