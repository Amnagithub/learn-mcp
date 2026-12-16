import type { TenantContext } from "./tenant";

/**
 * The plans, and the one arithmetic every limit check shares.
 *
 * Three plans are sold to a company, not to a person: the company pays, and
 * everyone in it shares the month's allowance. The numbers here are the shape of
 * the offer; the cost of a call is what sets them (book lesson 17.9), not how
 * many tools the server happens to have.
 *
 *   free   a trial that is useful on real data and cheap to run
 *   pro    a small distributor's working month
 *   team   several people, imports and month-end reports
 *
 * Nothing here touches a database, Stripe or the network, so the tests can hold
 * the arithmetic still while the rest of the server changes.
 */

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

/** What usage is counted against. One counter per company per month. */
export const USAGE_METRICS = [
  "tool_calls",
  "report_runs",
  "import_rows",
  "searches",
] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

export type PlanLimits = Record<UsageMetric, number>;

export interface Plan {
  id: PlanId;
  name: string;
  /** The monthly price shown to a person, in US dollars. */
  priceUsd: number;
  blurb: string;
  limits: PlanLimits;
}

export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: "free",
    name: "Free",
    priceUsd: 0,
    blurb: "One company, enough to try the server on real data.",
    limits: {
      tool_calls: 1_000,
      report_runs: 3,
      import_rows: 500,
      searches: 50,
    },
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceUsd: 29,
    blurb: "A working month for a small distributor: imports, reports, search.",
    limits: {
      tool_calls: 25_000,
      report_runs: 100,
      import_rows: 25_000,
      searches: 2_000,
    },
  },
  team: {
    id: "team",
    name: "Team",
    priceUsd: 99,
    blurb: "Several people and month-end reporting, with room to spare.",
    limits: {
      tool_calls: 100_000,
      report_runs: 500,
      import_rows: 100_000,
      searches: 10_000,
    },
  },
};

/** The metric's name as a person reads it. */
export const METRIC_LABELS: Record<UsageMetric, string> = {
  tool_calls: "Tool calls",
  // The metric id is historical; in this product it counts purchase orders.
  report_runs: "Purchase orders",
  import_rows: "Imported rows",
  searches: "Searches",
};

/** A period is a calendar month in UTC, so every company's month ends together. */
export function currentPeriod(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

/** `2026-12` as `December 2026`. */
export function periodLabel(period: string): string {
  const [year, month] = period.split("-").map(Number);
  if (!year || !month) return period;
  const name = new Date(Date.UTC(year, month - 1, 1)).toLocaleString("en", {
    month: "long",
    timeZone: "UTC",
  });
  return `${name} ${year}`;
}

/** When a period's counters reset: the first day of the next month, UTC. */
export function resetAt(period: string): string {
  const [year, month] = period.split("-").map(Number);
  if (!year || !month) return "";
  return new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
}

/** Usage as the counters hold it: a number per metric, missing means zero. */
export type UsageCounts = Partial<Record<UsageMetric, number>>;

export interface UsageLine {
  metric: UsageMetric;
  label: string;
  used: number;
  limit: number;
  remaining: number;
  /** 0 to 100, for a progress bar. */
  percent: number;
}

/** Every metric of a plan against the usage so far, for a screen or a message. */
export function usageLines(plan: Plan, usage: UsageCounts): UsageLine[] {
  return USAGE_METRICS.map((metric) => {
    const used = Math.max(0, Math.trunc(usage[metric] ?? 0));
    const limit = plan.limits[metric];
    return {
      metric,
      label: METRIC_LABELS[metric],
      used,
      limit,
      remaining: Math.max(0, limit - used),
      percent: limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100,
    };
  });
}

/** The metrics a call would go past, given the plan and the usage so far. */
export function exceeded(
  plan: Plan,
  usage: UsageCounts,
  wanted: UsageCounts,
): UsageMetric[] {
  return USAGE_METRICS.filter((metric) => {
    const amount = wanted[metric] ?? 0;
    if (amount <= 0) return false;
    return (usage[metric] ?? 0) + amount > plan.limits[metric];
  });
}

/** What a rejected call says. It names the limit, the reset and the way up. */
export function limitMessage(input: {
  plan: Plan;
  metric: UsageMetric;
  used: number;
  limit: number;
  period: string;
  upgradeUrl: string | null;
}): string {
  const lines = [
    `Your company's ${input.plan.name} plan covers ${input.limit.toLocaleString("en")} ${METRIC_LABELS[input.metric].toLowerCase()} a month, and this one would go past it (${input.used.toLocaleString("en")} used).`,
    `The count resets on ${resetAt(input.period)}.`,
  ];

  if (input.upgradeUrl) {
    lines.push(
      `To do more this month, upgrade to Pro or Team: ${input.upgradeUrl}`,
      "The link opens Stripe's payment page outside this chat. Your plan changes only when Stripe confirms the payment.",
    );
  } else {
    lines.push(
      "An admin of your company can upgrade from this server when billing is configured for this deployment.",
    );
  }

  return lines.join("\n");
}

/** The plan a company has when nothing has been bought. */
export function planFor(id: string | null | undefined): Plan {
  return PLANS[(id as PlanId) ?? "free"] ?? PLANS.free;
}

/** Whether a role may change what the company pays for. */
export function mayManageBilling(tenant: Pick<TenantContext, "role">): boolean {
  return tenant.role === "admin";
}
