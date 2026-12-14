import type { TenantContext, TenantTier } from "./tenant";

/**
 * The one place that turns a tenant into a database.
 *
 * Tools never see this decision. They call `forTenant`, which asks this module
 * for a connection string, so a shared-tier company and a dedicated-tier
 * company run the same tool code. A tier check written inside a tool would be
 * copied into every tool and one copy would eventually be wrong.
 *
 * Both bindings are declared in `cloudflare.config.ts`:
 *
 *   HYPERDRIVE            the shared Neon database (steps 5 and 6)
 *   HYPERDRIVE_ENTERPRISE the dedicated database for an enterprise company
 *
 * A second dedicated customer adds a third binding and a registry row; no tool
 * changes.
 */

export const SHARED_BINDING = "HYPERDRIVE";
export const DEDICATED_BINDING = "HYPERDRIVE_ENTERPRISE";

/** The default binding for a tier, used when the registry names none. */
export function bindingNameForTier(tier: TenantTier): string {
  return tier === "dedicated" ? DEDICATED_BINDING : SHARED_BINDING;
}

export interface HyperdriveLike {
  connectionString: string;
}

/**
 * The Hyperdrive binding that holds this tenant's database.
 *
 * `bindings` is `env`. It is passed in rather than imported so the routing can
 * be tested without the Workers runtime, and so this module never holds a
 * connection string of its own.
 */
export function hyperdriveFor(
  tenant: Pick<TenantContext, "tier" | "databaseBinding">,
  bindings: Record<string, unknown>,
): HyperdriveLike {
  const name = tenant.databaseBinding || bindingNameForTier(tenant.tier);
  const binding = bindings[name];
  const connectionString = (binding as HyperdriveLike | undefined)
    ?.connectionString;

  if (typeof connectionString !== "string" || connectionString.length === 0) {
    throw new Error(
      `No Hyperdrive binding named ${name} is configured. Check cloudflare.config.ts and the tenant registry.`,
    );
  }

  return binding as HyperdriveLike;
}
