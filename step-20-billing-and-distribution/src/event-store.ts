/**
 * The SQL behind events: the transactional outbox and the delivered log.
 *
 * Every function takes the tenant and passes its company as `$1`; both tables
 * have forced row-level security, so a query that forgot it would see nothing
 * rather than another company's rows. Nothing here takes a company from a tool
 * argument.
 */
import type { TenantQuery } from "./db";
import { forTenant } from "./db";
import type { NewEvent } from "./events";
import type { TenantContext } from "./tenant";

/** One row of the outbox, as the publisher reads it. */
export interface OutboxRow {
  event_id: string;
  name: string;
  payload: Record<string, unknown>;
  created_at: string;
}

/** One delivered event, with its cursor position. */
export interface ServerEventRow {
  seq: number;
  event_id: string;
  name: string;
  payload: Record<string, unknown>;
  created_at: string;
}

/**
 * Writes one event into the outbox *inside the caller's transaction*.
 *
 * `on conflict do nothing` makes it idempotent: a retried order step, or a
 * second order in the same month crossing the same threshold, writes nothing
 * new. The caller passes the same query it used for the business change, so
 * the event and the change commit or roll back together.
 */
export async function writeOutbox(
  query: TenantQuery,
  tenant: TenantContext,
  event: NewEvent,
): Promise<void> {
  await query(
    `insert into public.event_outbox (org_id, event_id, name, payload, created_at)
     values ($1, $2, $3, $4::jsonb, $5::timestamptz)
     on conflict (org_id, event_id) do nothing`,
    [
      tenant.organizationId,
      event.eventId,
      event.name,
      JSON.stringify(event.data),
      event.timestamp,
    ],
  );
}

/** The outbox rows for a message's event IDs, in this company only. */
export async function readOutbox(
  tenant: TenantContext,
  eventIds: readonly string[],
): Promise<OutboxRow[]> {
  if (eventIds.length === 0) {
    return [];
  }

  return forTenant(tenant, (query) =>
    query<OutboxRow>(
      `select event_id, name, payload, created_at::text as created_at
         from public.event_outbox
        where org_id = $1 and event_id = any($2::text[])
        order by created_at, event_id`,
      [tenant.organizationId, [...eventIds]],
    ),
  );
}

/** Marks rows published after their events are stored. */
export async function markOutboxPublished(
  tenant: TenantContext,
  eventIds: readonly string[],
): Promise<void> {
  if (eventIds.length === 0) {
    return;
  }

  await forTenant(tenant, (query) =>
    query(
      `update public.event_outbox
          set published_at = now(), attempts = attempts + 1
        where org_id = $1 and event_id = any($2::text[]) and published_at is null`,
      [tenant.organizationId, [...eventIds]],
    ).then(() => undefined),
  );
}

/**
 * Stores one event in the delivered log. Returns false when it was already
 * there: the unique key (org_id, event_id) is the deduplication, so a message
 * delivered twice changes nothing.
 */
export async function appendServerEvent(
  tenant: TenantContext,
  event: { event_id: string; name: string; payload: Record<string, unknown>; created_at: string },
): Promise<boolean> {
  return forTenant(tenant, async (query) => {
    const rows = await query<{ seq: number }>(
      `insert into public.server_events (org_id, event_id, name, payload, created_at)
       values ($1, $2, $3, $4::jsonb, $5::timestamptz)
       on conflict (org_id, event_id) do nothing
       returning seq`,
      [
        tenant.organizationId,
        event.event_id,
        event.name,
        JSON.stringify(event.payload),
        event.created_at,
      ],
    );
    return rows.length > 0;
  });
}

/** Events of one name after a cursor, in cursor order. */
export async function readEventsAfter(
  tenant: TenantContext,
  input: { name: string; after: number; limit: number },
): Promise<ServerEventRow[]> {
  return forTenant(tenant, (query) =>
    query<ServerEventRow>(
      `select seq, event_id, name, payload, created_at::text as created_at
         from public.server_events
        where org_id = $1 and name = $2 and seq > $3
        order by seq
        limit $4`,
      [tenant.organizationId, input.name, input.after, input.limit],
    ),
  );
}

/**
 * The event IDs written but not yet published, oldest first.
 *
 * A tool calls this after its transaction, so a message lost to a network
 * failure is picked up again by the next write in the company instead of
 * staying in the outbox forever.
 */
export async function pendingOutboxIds(
  tenant: TenantContext,
  limit: number,
): Promise<string[]> {
  const rows = await forTenant(tenant, (query) =>
    query<{ event_id: string }>(
      `select event_id
         from public.event_outbox
        where org_id = $1 and published_at is null
        order by created_at, event_id
        limit $2`,
      [tenant.organizationId, limit],
    ),
  );

  return rows.map((row) => row.event_id);
}

/** The newest cursor position for the company, 0 when it has no events. */export async function headSeq(tenant: TenantContext): Promise<number> {
  return forTenant(tenant, async (query) => {
    const rows = await query<{ seq: string | number }>(
      `select coalesce(max(seq), 0) as seq from public.server_events where org_id = $1`,
      [tenant.organizationId],
    );
    return Number(rows[0]?.seq ?? 0);
  });
}

/** The latest events, newest last, for the fallback tool. */
export async function recentEvents(
  tenant: TenantContext,
  limit: number,
): Promise<ServerEventRow[]> {
  const rows = await forTenant(tenant, (query) =>
    query<ServerEventRow>(
      `select seq, event_id, name, payload, created_at::text as created_at
         from public.server_events
        where org_id = $1
        order by seq desc
        limit $2`,
      [tenant.organizationId, limit],
    ),
  );

  return rows.reverse();
}
