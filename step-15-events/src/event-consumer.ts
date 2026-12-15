import { env } from "cloudflare:workers";
import { readTenantRecord } from "./db";
import {
  appendServerEvent,
  markOutboxPublished,
  readOutbox,
  type OutboxRow,
} from "./event-store";
import { registryEntry, type TenantContext, type TenantEnvelope } from "./tenant";

/**
 * The queue consumer that turns outbox rows into delivered events.
 *
 * The tool that changed the data wrote the event in the same transaction and
 * then sent this message. So by the time a message exists, the event is
 * committed: it can never announce an order that rolled back. If the send
 * itself fails, the outbox row stays unpublished and can be retried.
 *
 * Delivery is at least once. The insert into `server_events` is keyed by
 * (org_id, event_id), so a redelivered message stores nothing twice.
 */

/** What the producer puts on the queue. */
export interface EventQueueMessage extends TenantEnvelope {
  eventIds: string[];
}

/**
 * The tenant this delivery acts for, or a reason it may not.
 *
 * The sender's membership is read again here: a message can wait in the queue
 * after the user was removed. The company still owns its events, so a removed
 * sender does not delete them, but nothing is delivered as that user.
 */
async function tenantForMessage(
  message: TenantEnvelope,
): Promise<{ tenant: TenantContext } | { refused: string }> {
  const membership = await env.AUTH_DB.prepare(
    'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
  )
    .bind(message.orgId, message.userId)
    .first<{ role: string }>();

  if (!membership) {
    return {
      refused: "The user who caused this event is no longer a member of the company.",
    };
  }

  return {
    tenant: {
      userId: message.userId,
      organizationId: message.orgId,
      role:
        membership.role === "admin" || membership.role === "owner"
          ? "admin"
          : "member",
      ...registryEntry(await readTenantRecord(message.orgId)),
    },
  };
}

/** Stores each event once. Returns how many were new. */
export async function deliverEvents(
  tenant: TenantContext,
  rows: readonly OutboxRow[],
): Promise<number> {
  let stored = 0;

  for (const row of rows) {
    if (await appendServerEvent(tenant, row)) {
      stored += 1;
    }
  }

  return stored;
}

export async function handleEventBatch(
  batch: MessageBatch<EventQueueMessage>,
): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;

    try {
      const resolved = await tenantForMessage(body);

      if ("refused" in resolved) {
        // Nothing to deliver as this user. Mark the rows handled so they do
        // not retry forever, and leave the reason in the log.
        console.warn(`[events] skipped ${body.eventIds.join(", ")}: ${resolved.refused}`);
        await markOutboxPublished(
          {
            userId: body.userId,
            organizationId: body.orgId,
            role: "member",
            ...registryEntry(await readTenantRecord(body.orgId)),
          },
          body.eventIds,
        ).catch(() => null);
        message.ack();
        continue;
      }

      const rows = await readOutbox(resolved.tenant, body.eventIds);
      await deliverEvents(resolved.tenant, rows);
      await markOutboxPublished(
        resolved.tenant,
        rows.map((row) => row.event_id),
      );

      message.ack();
    } catch (error) {
      // A transient database or network failure: retry, and the dedupe makes
      // the second attempt safe.
      console.error(
        `[events] delivery failed for ${body.eventIds.join(", ")}: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      );
      message.retry();
    }
  }
}

/** The dead-letter consumer: records what kept failing, then drops it. */
export async function handleEventDlq(
  batch: MessageBatch<EventQueueMessage>,
): Promise<void> {
  for (const message of batch.messages) {
    console.error(
      `[events] giving up on ${message.body.eventIds.join(", ")} for company ${message.body.orgId}`,
    );
    message.ack();
  }
}
