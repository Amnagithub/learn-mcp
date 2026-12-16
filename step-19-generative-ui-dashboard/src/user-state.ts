import { DurableObject, env } from "cloudflare:workers";
import { THRESHOLD_REACHED, subscriptionKey } from "./events";
import { tenantObjectName, type TenantContext } from "./tenant";

/**
 * Per-user state that must be strongly consistent.
 *
 * One instance of this object exists per signed-in user, named from the verified
 * company and user (`org:<orgId>:user:<userId>`). Every request for that name
 * reaches the same object, so two calls cannot both read a stale count or both
 * win the same rate-limit slot. That is the property Workers KV does not give
 * (KV is eventually consistent) and Neon is the wrong place for (drafts/counters
 * are small, short-lived, per-user coordination state).
 *
 * The /mcp handler stays stateless (it still uses createMcpHandler and builds a
 * fresh server per request). This object holds application state *behind* the
 * verified identity, not an MCP session. That is the Cloudflare-recommended
 * pattern, and it is different from the old McpAgent pattern where one Durable
 * Object was the MCP session itself.
 */

export interface DraftLine {
  product: string;
  quantity: number;
}

export interface DraftOrder {
  customer?: string;
  orderDate?: string;
  status?: "draft" | "placed";
  lines: DraftLine[];
  updatedAt: number;
  /** The order id once this draft was submitted successfully. */
  submittedOrderId?: string;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  /** Whole seconds until the window resets (0 when allowed). */
  retryAfterSeconds: number;
  limit: number;
  windowSeconds: number;
}

/** One event subscription this user made, e.g. order.created with min_total. */
export interface EventSubscription {
  name: string;
  arguments: EventArguments;
  updatedAt: number;
}

/**
 * A subscription argument's value.
 *
 * Only JSON scalars: this crosses the Durable Object RPC boundary, and the
 * Workers RPC type mapping refuses richer shapes. The events this server
 * publishes take numbers and strings only.
 */
export type EventArgumentValue = string | number | boolean | null;
export type EventArguments = Record<string, EventArgumentValue>;

/** The part of an event that per-user delivery needs. */
export interface EventForUser {
  eventId: string;
  name: string;
  data: EventArguments;
}

/**
 * The Durable Object name for one signed-in user's state.
 *
 * Built only from the verified tenant (company + user from the token), never
 * from tool input. The company comes first so names stay partitioned by company,
 * and the user is appended so two users in the same company never share an
 * object. Two different companies can have the same user id string only in
 * theory, but the company prefix makes the name unambiguous regardless.
 */
export function userStateObjectName(tenant: TenantContext): string {
  return `${tenantObjectName(tenant)}:user:${tenant.userId}`;
}

/** A stub for the current user's UserState Durable Object. */
export function getUserStateStub(tenant: TenantContext): DurableObjectStub<UserState> {
  const name = userStateObjectName(tenant);
  const id = env.USER_STATE.idFromName(name);
  return env.USER_STATE.get(id) as unknown as DurableObjectStub<UserState>;
}

interface RateLimitState {
  windowStart: number;
  count: number;
}

const DRAFT_KEY = "draft";
const RATE_KEY = "rate";
const LIMIT = 20;
const WINDOW_MS = 60_000;
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/** Event subscriptions and the delivery ledger live beside the draft. */
const EVENTS_KEY = "event-subscriptions";
const DELIVERED_KEY = "event-delivered";
const THRESHOLD_KEY = "threshold-sent";

/** A subscription nobody refreshed for a week is treated as gone. */
const SUBSCRIPTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** How many delivered event IDs one user's ledger keeps. */
const DELIVERED_LIMIT = 200;

/** How many months of threshold history one user's ledger keeps. */
const THRESHOLD_LIMIT = 60;

function nowMs(): number {
  return Date.now();
}

function emptyDraft(): DraftOrder {
  return { lines: [], updatedAt: nowMs() };
}

export class UserState extends DurableObject<Env> {
  private async loadDraft(): Promise<DraftOrder | null> {
    return (await this.ctx.storage.get<DraftOrder>(DRAFT_KEY)) ?? null;
  }

  private async saveDraft(draft: DraftOrder): Promise<void> {
    draft.updatedAt = nowMs();
    await this.ctx.storage.put(DRAFT_KEY, draft);
    // Refresh the cleanup alarm: a draft left untouched for 24 hours is cleared.
    // If no requests arrive, the alarm still fires and the object wakes just to
    // delete the stale draft, then goes idle again (it is not kept alive).
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
  }

  /** Current draft, or an empty one (never null) so callers can display it. */
  async getDraft(): Promise<DraftOrder> {
    return (await this.loadDraft()) ?? emptyDraft();
  }

  /**
   * Add/update one line and optionally set header fields. Merges by product name
   * (case-insensitive) so repeating a product updates its quantity instead of
   * creating a duplicate line.
   */
  async addToDraft(input: {
    product: string;
    quantity: number;
    customer?: string;
    orderDate?: string;
    status?: "draft" | "placed";
  }): Promise<DraftOrder> {
    const draft = (await this.loadDraft()) ?? emptyDraft();

    if (input.customer !== undefined) draft.customer = input.customer;
    if (input.orderDate !== undefined) draft.orderDate = input.orderDate;
    if (input.status !== undefined) draft.status = input.status;

    const name = input.product.trim();
    const key = name.toLowerCase();
    const existing = draft.lines.find((l) => l.product.toLowerCase() === key);
    if (existing) {
      existing.quantity = input.quantity;
      existing.product = name; // keep the latest spelling
    } else {
      draft.lines.push({ product: name, quantity: input.quantity });
    }

    await this.saveDraft(draft);
    return draft;
  }

  /** Set header fields without adding a line (used by submit flow/setup). */
  async setDraftHeader(input: {
    customer?: string;
    orderDate?: string;
    status?: "draft" | "placed";
  }): Promise<DraftOrder> {
    const draft = (await this.loadDraft()) ?? emptyDraft();
    if (input.customer !== undefined) draft.customer = input.customer;
    if (input.orderDate !== undefined) draft.orderDate = input.orderDate;
    if (input.status !== undefined) draft.status = input.status;
    await this.saveDraft(draft);
    return draft;
  }

  /** Mark the draft as submitted (stores the order id) before clearing. */
  async markSubmitted(orderId: string): Promise<void> {
    const draft = (await this.loadDraft()) ?? emptyDraft();
    draft.submittedOrderId = orderId;
    await this.saveDraft(draft);
  }

  /** Clear the draft and any pending alarm. */
  async clearDraft(): Promise<void> {
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
  }

  /**
   * Enforce the per-user write rate limit: at most LIMIT calls per WINDOW_MS.
   *
   * This runs inside a single Durable Object, so concurrent calls are serialized
   * and cannot both slip past the same remaining slot (the KV race the step warns
   * about). The counter lives in storage so it survives object eviction.
   */
  async checkWriteLimit(): Promise<RateLimitResult> {
    const now = nowMs();
    const state = (await this.ctx.storage.get<RateLimitState>(RATE_KEY)) ?? {
      windowStart: now,
      count: 0,
    };

    // New window?
    if (now - state.windowStart >= WINDOW_MS) {
      state.windowStart = now;
      state.count = 0;
    }

    if (state.count >= LIMIT) {
      const retryAfterMs = Math.max(0, state.windowStart + WINDOW_MS - now);
      const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
        limit: LIMIT,
        windowSeconds: WINDOW_MS / 1000,
      };
    }

    state.count += 1;
    await this.ctx.storage.put(RATE_KEY, state);
    // Keep a small alarm-less expiry by resetting on next window; no alarm needed
    // for the counter itself (it resets by time). The draft alarm is separate.
    return {
      allowed: true,
      remaining: LIMIT - state.count,
      retryAfterSeconds: 0,
      limit: LIMIT,
      windowSeconds: WINDOW_MS / 1000,
    };
  }

  /**
   * Alarm: clear a draft left untouched for 24 hours.
   *
   * When no requests arrive, the object may be evicted from memory; its storage
   * (and the alarm) persist. The alarm wakes the object, we clear the stale
   * draft, and the object goes idle again until the next request.
   */
  async alarm(): Promise<void> {
    const draft = await this.loadDraft();
    if (!draft) {
      return;
    }
    const age = nowMs() - (draft.updatedAt ?? 0);
    if (age >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete(DRAFT_KEY);
      // leave rate-limit state alone; it is time-windowed
      return;
    }
    // Touched recently (e.g. alarm raced a write) — reschedule for the rest.
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
  }

  // -------------------------------------------------------------------------
  // Event subscriptions and the per-user delivery ledger (step 15).
  //
  // Subscriptions live per user, not per company, because that is who made
  // them and who can lose access. The trade-off: a company-wide event has to
  // reach each user's own object, one at a time, instead of one company
  // object fanning out. With poll delivery that costs nothing extra, since
  // each user's poll already runs as that user.
  // -------------------------------------------------------------------------

  /**
   * Records (or refreshes) a subscription. Called on every poll, so a client
   * that keeps polling keeps its subscription alive; one that stops is
   * dropped after the TTL.
   */
  async recordEventSubscription(
    name: string,
    args: EventArguments,
  ): Promise<void> {
    const now = nowMs();
    const all =
      (await this.ctx.storage.get<Record<string, EventSubscription>>(
        EVENTS_KEY,
      )) ?? {};

    for (const [key, subscription] of Object.entries(all)) {
      if (now - subscription.updatedAt > SUBSCRIPTION_TTL_MS) {
        delete all[key];
      }
    }

    all[subscriptionKey(name, args)] = {
      name,
      arguments: args,
      updatedAt: now,
    };

    await this.ctx.storage.put(EVENTS_KEY, all);
  }

  /** This user's live subscriptions. */
  async listEventSubscriptions(): Promise<EventSubscription[]> {
    const now = nowMs();
    const all =
      (await this.ctx.storage.get<Record<string, EventSubscription>>(
        EVENTS_KEY,
      )) ?? {};

    return Object.values(all).filter(
      (subscription) => now - subscription.updatedAt <= SUBSCRIPTION_TTL_MS,
    );
  }

  /**
   * Drops events this user has already received, and records the rest.
   *
   * This is what makes at-least-once delivery safe per user: the event ID is
   * the key, so a second delivery of the same fact is ignored. A threshold
   * event is also limited to one per month, so a changed threshold or a
   * replayed event cannot alert the same person twice in a month.
   */
  async filterNewEvents(events: EventForUser[]): Promise<EventForUser[]> {
    const now = nowMs();
    const delivered =
      (await this.ctx.storage.get<Record<string, number>>(DELIVERED_KEY)) ?? {};
    const thresholds =
      (await this.ctx.storage.get<Record<string, string>>(THRESHOLD_KEY)) ?? {};

    const fresh: EventForUser[] = [];

    for (const event of events) {
      if (delivered[event.eventId]) {
        continue;
      }

      if (event.name === THRESHOLD_REACHED) {
        const month = String(event.data.month ?? "");
        if (month && thresholds[month]) {
          continue;
        }
        if (month) {
          thresholds[month] = event.eventId;
        }
      }

      delivered[event.eventId] = now;
      fresh.push(event);
    }

    // Keep both ledgers bounded: the object is small state, not a log.
    const newestDelivered = Object.entries(delivered)
      .sort((a, b) => b[1] - a[1])
      .slice(0, DELIVERED_LIMIT);
    const newestThresholds = Object.entries(thresholds)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-THRESHOLD_LIMIT);

    await this.ctx.storage.put(
      DELIVERED_KEY,
      Object.fromEntries(newestDelivered),
    );
    await this.ctx.storage.put(
      THRESHOLD_KEY,
      Object.fromEntries(newestThresholds),
    );

    return fresh;
  }
}
