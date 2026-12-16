import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";
import type { UsageCounts, UsageMetric } from "./plans";

/**
 * The company's meter: how much of this month's allowance it has used.
 *
 * A Durable Object, not a table, because the count has to be exact under a
 * burst. Two tool calls arriving at the same moment both read "one run left";
 * Neon would happily let both write, and the company would get two runs for one
 * allowance. A Durable Object handles one request at a time, so the check and
 * the increment are a single step, and the twenty-first call is refused rather
 * than counted twice (book lesson 18.11).
 *
 * There is one object per company: its name comes from `tenantObjectName`, so
 * the company is the whole identity of the meter. No user id is part of the
 * name, because the allowance belongs to the company, and no name is ever built
 * from an argument.
 *
 * The object stores one period's counters. A new month replaces them, so the
 * state stays small and an old month cannot leak into a new one.
 */

interface MeterState {
  period: string;
  counts: UsageCounts;
}

export interface ReservationItem {
  metric: UsageMetric;
  amount: number;
  limit: number;
}

export interface Reservation {
  allowed: boolean;
  period: string;
  /** The counts after the reservation, or as they were when it was refused. */
  counts: UsageCounts;
  /** The metric that had no room, when one did not. */
  blocked: UsageMetric | null;
}

const KEY = "usage";

/** The company's meter stub. The name comes only from the verified tenant. */
export function usageMeterStub(
  tenant: Pick<TenantContext, "organizationId">,
): DurableObjectStub<UsageMeter> {
  const id = env.USAGE_METER.idFromName(tenantObjectName(tenant));
  return env.USAGE_METER.get(id) as unknown as DurableObjectStub<UsageMeter>;
}

export class UsageMeter extends DurableObject<Env> {
  private async load(period: string): Promise<MeterState> {
    const stored = await this.ctx.storage.get<MeterState>(KEY);

    // A stored period that is not this one is last month's: start fresh. The
    // replacement is written on the next successful reservation, and a refused
    // one writes nothing, so a refused call cannot wipe a month's history.
    if (!stored || stored.period !== period) {
      return { period, counts: {} };
    }

    return stored;
  }

  /**
   * Checks every metric and, if all of them have room, counts them.
   *
   * All or nothing: a call that would go past the report limit because of its
   * call count is refused without spending either. That keeps the message about
   * one limit, and stops a refused call from using up another allowance.
   */
  async reserve(input: {
    period: string;
    items: ReservationItem[];
  }): Promise<Reservation> {
    const state = await this.load(input.period);

    for (const item of input.items) {
      const amount = Math.max(0, Math.trunc(item.amount));
      if (amount === 0) continue;
      const used = state.counts[item.metric] ?? 0;
      if (used + amount > item.limit) {
        return {
          allowed: false,
          period: input.period,
          counts: { ...state.counts },
          blocked: item.metric,
        };
      }
    }

    for (const item of input.items) {
      const amount = Math.max(0, Math.trunc(item.amount));
      if (amount === 0) continue;
      state.counts[item.metric] = (state.counts[item.metric] ?? 0) + amount;
    }

    await this.ctx.storage.put(KEY, state);

    return {
      allowed: true,
      period: input.period,
      counts: { ...state.counts },
      blocked: null,
    };
  }

  /** This period's counts, without changing them. */
  async usage(period: string): Promise<UsageCounts> {
    const state = await this.usageState(period);
    return { ...state.counts };
  }

  private async usageState(period: string): Promise<MeterState> {
    const stored = await this.ctx.storage.get<MeterState>(KEY);
    return stored && stored.period === period
      ? stored
      : { period, counts: {} };
  }
}
