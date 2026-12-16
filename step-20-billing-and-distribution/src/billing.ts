import { env } from "cloudflare:workers";
import { forBillingProbe, forTenant } from "./db";
import { tenantForOrganization, tenantKey, type TenantContext } from "./tenant";
import {
  PLANS,
  USAGE_METRICS,
  currentPeriod,
  planFor,
  type PlanId,
  type UsageCounts,
  type UsageMetric,
} from "./plans";
import { usageMeterStub } from "./usage-meter";
import {
  canStartCheckout,
  createCheckoutSession,
  stripeConfig,
  type BillingChange,
  type StripeEvent,
} from "./stripe";

/**
 * The company's plan record: what was bought, copied from Stripe.
 *
 * Stripe is the payment system, not the plan store. Every row here was written
 * by the webhook from an event Stripe signed, so the plan a tool checks is one
 * Stripe confirmed, never one a client asked for.
 */
export interface PlanRecord {
  plan: PlanId;
  status: "active" | "past_due" | "canceled";
  /** The end of the paid period, when Stripe sent one. */
  periodEnd: string | null;
  subscriptionId: string | null;
}

/** What a company has before it buys anything. */
export const FREE_PLAN_RECORD: PlanRecord = {
  plan: "free",
  status: "active",
  periodEnd: null,
  subscriptionId: null,
};

/** A cached or stored value, checked rather than trusted. */
export function planRecordFrom(value: unknown): PlanRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;

  const plan = record.plan;
  if (plan !== "free" && plan !== "pro" && plan !== "team") return null;

  const status = record.status;
  if (status !== "active" && status !== "past_due" && status !== "canceled") {
    return null;
  }

  return {
    plan,
    status,
    periodEnd: typeof record.periodEnd === "string" ? record.periodEnd : null,
    subscriptionId:
      typeof record.subscriptionId === "string" ? record.subscriptionId : null,
  };
}

/**
 * The plan a record actually gives the company right now.
 *
 * A cancelled subscription leaves the plan's name in the row for the record,
 * but the company uses the free allowance: it is not paying, so it is not
 * getting the paid limits.
 */
export function effectivePlanId(record: PlanRecord): PlanId {
  return record.status === "canceled" ? "free" : record.plan;
}

/**
 * The company's plan, from KV first and Neon behind it.
 *
 * The cache makes the plan check cheap on the request path. It is written by
 * the webhook (so a payment is visible at once) and by this read, and it holds
 * nothing the database would not return.
 *
 * A read that fails gives the free allowance, never a paid one. During an
 * outage a paying company is limited like a trial company, which is visible and
 * temporary; the other direction would hand out paid work for free.
 */
export async function readPlanRecord(
  tenant: Pick<TenantContext, "organizationId">,
): Promise<PlanRecord> {
  const key = tenantKey(tenant, "plan");

  try {
    const cached = await env.TENANT_KV.get(key, "json");
    const record = planRecordFrom(cached);
    if (record) return record;
  } catch {
    // A cache that cannot be read is a slower check, not a wrong one.
  }

  try {
    const rows = await forTenant(tenant as TenantContext, (query) =>
      query<{
        plan: string;
        status: string;
        current_period_end: string | null;
        stripe_subscription_id: string | null;
      }>(
        `select plan, status, current_period_end::text as current_period_end,
                stripe_subscription_id
           from public.company_plans
          where org_id = $1
          limit 1`,
        [tenant.organizationId],
      ),
    );

    const row = rows[0];
    const record: PlanRecord = row
      ? {
          plan:
            row.plan === "pro" || row.plan === "team" ? row.plan : "free",
          status:
            row.status === "past_due" || row.status === "canceled"
              ? row.status
              : "active",
          periodEnd: row.current_period_end,
          subscriptionId: row.stripe_subscription_id,
        }
      : FREE_PLAN_RECORD;

    await cachePlan(tenant.organizationId, record);
    return record;
  } catch (error) {
    console.error(
      `[billing] could not read the plan, using the free allowance: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
    return FREE_PLAN_RECORD;
  }
}

/** Writes the plan to KV, so the next tool call does not need the database. */
export async function cachePlan(
  organizationId: string,
  record: PlanRecord,
  ttlSeconds = 300,
): Promise<void> {
  try {
    await env.TENANT_KV.put(
      tenantKey({ organizationId }, "plan"),
      JSON.stringify(record),
      { expirationTtl: ttlSeconds },
    );
  } catch {
    // A cache that cannot be written is a slower server, not a leak.
  }
}

/** Drops the cache entry, so the next read goes to the database. */
export async function forgetPlan(organizationId: string): Promise<void> {
  try {
    await env.TENANT_KV.delete(tenantKey({ organizationId }, "plan"));
  } catch {
    // The entry expires on its own.
  }
}

/**
 * Whether this deployment may show an upgrade link.
 *
 * A ChatGPT listing may not sell, show plans or link to checkout, so that
 * deployment sets `UPGRADE_LINKS=hidden`. The limits are unchanged: only the
 * link is left out, and the message still says an admin can upgrade.
 */
export function upgradeLinksShown(): boolean {
  return env.UPGRADE_LINKS !== "hidden";
}

export interface UsageVerdict {
  allowed: boolean;
  plan: ReturnType<typeof planFor>;
  period: string;
  /** The counts after the reservation, or as they were when it was refused. */
  used: UsageCounts;
  /** The metric that had no room, when one did not. */
  blocked: UsageMetric | null;
}

/**
 * Checks the plan and the month's usage, and counts the call if it fits.
 *
 * One Durable Object request does the check and the increment together, so two
 * calls arriving at the same moment cannot both see "one left". The metric list
 * is fixed here, so a tool cannot invent a metric and escape a limit.
 */
export async function reserveUsage(
  tenant: TenantContext,
  wanted: UsageCounts,
): Promise<UsageVerdict> {
  const record = await readPlanRecord(tenant);
  const plan = planFor(effectivePlanId(record));
  const period = currentPeriod();

  const items = USAGE_METRICS.filter((metric) => (wanted[metric] ?? 0) > 0).map(
    (metric) => ({
      metric,
      amount: Math.max(1, Math.trunc(wanted[metric] ?? 0)),
      limit: plan.limits[metric],
    }),
  );

  if (items.length === 0) {
    return { allowed: true, plan, period, used: {}, blocked: null };
  }

  const reservation = await usageMeterStub(tenant).reserve({ period, items });

  return {
    allowed: reservation.allowed,
    plan,
    period,
    used: reservation.counts,
    blocked: reservation.blocked,
  };
}

/** This month's counts, without counting anything. For `get_my_plan`. */
export async function readUsage(
  tenant: Pick<TenantContext, "organizationId">,
): Promise<{ period: string; counts: UsageCounts }> {
  const period = currentPeriod();
  try {
    const counts = await usageMeterStub(tenant).usage(period);
    return { period, counts };
  } catch (error) {
    console.error(
      `[billing] could not read the meter: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
    return { period, counts: {} };
  }
}

/* -------------------------------------------------------------------------- */
/* Checkout                                                                  */
/* -------------------------------------------------------------------------- */

/** Records which company asked for a Checkout session, before it is opened. */
export async function recordCheckoutSession(
  tenant: TenantContext,
  sessionId: string,
  plan: Exclude<PlanId, "free">,
): Promise<void> {
  await forTenant(tenant, (query) =>
    query(
      `insert into public.billing_checkout_sessions
         (org_id, session_id, plan, created_by)
       values ($1, $2, $3, $4)
       on conflict (org_id, session_id) do nothing`,
      [tenant.organizationId, sessionId, plan, tenant.userId],
    ),
  );
}

/**
 * The company that created a Checkout session, or null.
 *
 * The webhook has no signed-in user, so there is no tenant to set. This one
 * read runs through the narrow policy that reveals a row only when the caller
 * already knows the session id, and it returns the company and nothing else.
 */
export async function companyForSession(
  sessionId: string,
): Promise<string | null> {
  if (!sessionId) return null;
  const rows = await forBillingProbe(
    "app.billing_session_id",
    sessionId,
    (query) =>
      query<{ org_id: string }>(
        `select org_id
           from public.billing_checkout_sessions
          where session_id = $1
          limit 1`,
        [sessionId],
      ),
  );
  return rows[0]?.org_id ?? null;
}

/** The company a subscription belongs to, or null. Same narrow probe. */
export async function companyForSubscription(
  subscriptionId: string,
): Promise<string | null> {
  if (!subscriptionId) return null;
  const rows = await forBillingProbe(
    "app.billing_subscription_id",
    subscriptionId,
    (query) =>
      query<{ org_id: string }>(
        `select org_id
           from public.company_plans
          where stripe_subscription_id = $1
          limit 1`,
        [subscriptionId],
      ),
  );
  return rows[0]?.org_id ?? null;
}

/** Where a person lands after paying, or after cancelling. */
function billingUrls(): { successUrl: string; cancelUrl: string } {
  const base = String(env.BETTER_AUTH_URL).replace(/\/+$/, "");
  return {
    successUrl: `${base}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${base}/billing/cancelled`,
  };
}

export interface UpgradeLink {
  url: string;
  plan: Exclude<PlanId, "free">;
}

/**
 * The Checkout URL for a company and plan, or null when billing is not set up.
 *
 * The URL is cached for half an hour: a company that reaches a limit twice, or
 * opens the link twice, gets the same page instead of a second subscription.
 * The session row is written before the person can pay, because that row is how
 * the webhook finds the company.
 */
export async function ensureCheckoutUrl(
  tenant: TenantContext,
  plan: Exclude<PlanId, "free">,
): Promise<UpgradeLink | null> {
  const config = stripeConfig(env);
  if (!canStartCheckout(config)) return null;

  const key = tenantKey(tenant, "billing", "checkout", plan);

  try {
    const cached = await env.TENANT_KV.get(key);
    if (cached) return { url: cached, plan };
  } catch {
    // Fall through to a fresh session.
  }

  try {
    const { successUrl, cancelUrl } = billingUrls();
    const session = await createCheckoutSession(config, {
      plan,
      name: `Stockroom ${PLANS[plan].name}`,
      priceUsd: PLANS[plan].priceUsd,
      organizationId: tenant.organizationId,
      successUrl,
      cancelUrl,
    });

    await recordCheckoutSession(tenant, session.id, plan);

    try {
      await env.TENANT_KV.put(key, session.url, { expirationTtl: 1800 });
    } catch {
      // Without the cache the next request creates another session; the
      // database still records which company owns each one.
    }

    return { url: session.url, plan };
  } catch (error) {
    console.error(
      `[billing] checkout could not start: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Applying a Stripe event                                                   */
/* -------------------------------------------------------------------------- */

export type ApplyResult = "applied" | "duplicate" | "stale";

/** The tenant a webhook acts for: the company, with a service identity. */
async function tenantForWebhook(organizationId: string): Promise<TenantContext> {
  return tenantForOrganization(organizationId, "stripe-webhook", "admin");
}

/**
 * Applies one Stripe event to one company, once.
 *
 * Three guards, in the order the book teaches them (lesson 19.6):
 *
 *   1. The event id is the primary key of `billing_events`, so a retry finds
 *      the row and changes nothing.
 *   2. The company row is locked for this transaction, so two events for the
 *      same company are applied one after the other.
 *   3. `last_event_created` remembers Stripe's timestamp of the newest event
 *      applied. An older event that arrives late is recorded and ignored, so it
 *      cannot undo a newer change.
 */
export async function applyBillingChange(input: {
  organizationId: string;
  change: BillingChange;
  event: StripeEvent;
}): Promise<ApplyResult> {
  const tenant = await tenantForWebhook(input.organizationId);

  const result = await forTenant(tenant, async (query): Promise<ApplyResult> => {
    const recorded = await query<{ event_id: string }>(
      `insert into public.billing_events (event_id, org_id, type, event_created)
       values ($1, $2, $3, $4)
       on conflict (event_id) do nothing
       returning event_id`,
      [input.event.id, input.organizationId, input.event.type, input.event.created],
    );

    if (recorded.length === 0) {
      // A retry of an event that was already applied. Nothing changes.
      return "duplicate";
    }

    const [current] = await query<{ last_event_created: string }>(
      `select last_event_created::text as last_event_created
         from public.company_plans
        where org_id = $1
        for update`,
      [input.organizationId],
    );

    const last = Number(current?.last_event_created ?? 0);
    if (input.event.created < last) {
      // Older than a change already applied: record it, change nothing.
      return "stale";
    }

    const change = input.change;

    if (change.kind === "activate") {
      // An upsert, not an update: a company created after the migration has
      // no plan row yet, and an update would silently change nothing.
      await query(
        `insert into public.company_plans
           (org_id, plan, status, stripe_customer_id, stripe_subscription_id,
            last_event_created, changed_at, updated_at)
         values ($1, $2, 'active', $3, $4, $5, now(), now())
         on conflict (org_id) do update
           set plan = excluded.plan,
               status = 'active',
               stripe_customer_id = coalesce(excluded.stripe_customer_id, public.company_plans.stripe_customer_id),
               stripe_subscription_id = coalesce(excluded.stripe_subscription_id, public.company_plans.stripe_subscription_id),
               last_event_created = excluded.last_event_created,
               changed_at = now(),
               updated_at = now()`,
        [
          input.organizationId,
          change.plan,
          change.customerId,
          change.subscriptionId,
          input.event.created,
        ],
      );

      await query(
        `update public.billing_checkout_sessions
            set completed_at = coalesce(completed_at, now())
          where org_id = $1 and session_id = $2`,
        [input.organizationId, change.sessionId],
      );
    } else {
      await query(
        `update public.company_plans
            set status = $2,
                plan = coalesce($3, plan),
                last_event_created = $4,
                changed_at = now(),
                updated_at = now()
          where org_id = $1`,
        [
          input.organizationId,
          change.status,
          change.plan,
          input.event.created,
        ],
      );
    }

    return "applied";
  });

  // A retry or a late event must not undo what the cache already says; a real
  // change must be visible on the very next tool call, so the entry is dropped
  // rather than written with a guess.
  if (result === "applied") {
    await forgetPlan(input.organizationId);
  }

  return result;
}
