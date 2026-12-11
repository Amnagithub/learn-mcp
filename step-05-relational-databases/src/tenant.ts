import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "cloudflare:workers";

/**
 * The signed-in caller, resolved once per request.
 *
 * Every tool, resource and prompt reads this instead of taking an id from its
 * arguments: the model writes arguments, so an id in an argument is a request,
 * not proof of identity.
 */
export interface TenantContext {
  userId: string;
  organizationId: string;
  /** `owner` is normalized to `admin`; Better Auth's defaults allow both. */
  role: "admin" | "member";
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
 * The start of every key that belongs to this caller: their company first, then
 * the user.
 *
 * KV has no permissions of its own. In a namespace shared by every company,
 * the only thing that separates one caller's data from another's is this
 * prefix, used on every read, list and write. Starting with `org:` also matches
 * the rule the rest of the bootcamp follows for KV, Durable Objects and logs.
 */
export function tenantKeyPrefix(tenant: TenantContext): string {
  return `org:${tenant.organizationId}:user:${tenant.userId}:`;
}

/**
 * Turns verified access-token claims into a tenant, or refuses.
 *
 * The company comes from the token's `org_id` claim, never from a tool
 * argument. Membership and role are then re-read from D1 on every request, so
 * removing someone or demoting them takes effect on their next call, not when
 * their token expires.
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
  };
}
