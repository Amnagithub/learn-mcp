import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import { pendingOutboxIds, writeOutbox } from "./event-store";
import type { NewEvent } from "./events";
import type { EventQueueMessage } from "./event-consumer";
import { tenantEnvelope, type TenantContext } from "./tenant";

/**
 * Getting a committed event to the queue.
 *
 * The rule from step 15 is unchanged: the event is written in the *same
 * transaction* as the business change (callers use `writeOutbox` inside their
 * own query), and the queue message is sent after the commit. A message can
 * therefore never announce something that rolled back, and a send that fails
 * leaves the outbox row unpublished for the next attempt.
 */

/** Sends the queue message for events that are already committed. */
export async function publishOutbox(
  tenant: TenantContext,
  eventIds: readonly string[],
): Promise<void> {
  if (eventIds.length === 0) return;

  const message: EventQueueMessage = {
    ...tenantEnvelope(tenant, crypto.randomUUID()),
    eventIds: [...eventIds],
  };

  try {
    await env.EVENTS_QUEUE.send(message);
  } catch (error) {
    // Not fatal: the row stays in the outbox and the next write retries it.
    console.error(
      `[events] could not publish ${eventIds.length} event(s): ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
  }
}

/**
 * Writes one event in its own transaction and publishes it.
 *
 * For places that have no business transaction of their own, such as a
 * Workflow step that only announces what already happened.
 */
export async function emitEvent(
  tenant: TenantContext,
  event: NewEvent,
): Promise<void> {
  await forTenant(tenant, (query) => writeOutbox(query, tenant, event));
  await publishOutbox(tenant, [event.eventId]);
}

/**
 * Retries events that were written but never sent, oldest first.
 *
 * A lost queue send would otherwise leave an event in the outbox forever. Every
 * tool that writes an event calls this after its own publish, so the next write
 * in the company repairs the previous failure.
 */
export async function flushPending(
  tenant: TenantContext,
  limit = 20,
): Promise<void> {
  try {
    const ids = await pendingOutboxIds(tenant, limit);
    await publishOutbox(tenant, ids);
  } catch (error) {
    console.error(
      `[events] could not flush the outbox: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
  }
}
