/**
 * The two events this server publishes, as data and pure functions.
 *
 * An event is a small message about something that happened in the business:
 * an order was created, or a month's sales crossed the company's threshold.
 * It is not a copy of the record. It carries an ID the model can act on, a
 * total, and at most a display name, so a client that receives it still has to
 * call a tool (with the normal checks) for anything more.
 *
 * Every event has a stable `eventId`, so at-least-once delivery is harmless:
 * a client that sees the same ID twice drops the copy. The ID is built from
 * the thing that happened (company + order, or company + month + threshold),
 * not from a counter, so two paths that surface the same fact produce the
 * same ID.
 */

import { untrustedText } from "./untrusted";

/** The Events extension identifier. */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** The names this server publishes. */
export const ORDER_CREATED = "order.created";
export const THRESHOLD_REACHED = "sales.threshold_reached";

/** One delivered event, in the shape the extension defines. */
export interface EventOccurrence {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor?: string | null;
}

/** What `events/list` says about one event type. */
export interface EventDescriptor {
  [key: string]: unknown;
  name: string;
  title: string;
  description: string;
  /** This server supports poll only; push and webhook need a holding server. */
  delivery: Array<"poll" | "push" | "webhook">;
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
}

/** An event as it is written to the outbox and later stored. */
export interface NewEvent {
  eventId: string;
  name: string;
  data: Record<string, unknown>;
  timestamp: string;
}

/**
 * The catalog `events/list` returns.
 *
 * `delivery` is `["poll"]` for both: a poll is one self-contained request, so
 * it works in a stateless Worker with no held connection and no callback URL.
 * Push would hold an SSE request open, and webhook would mean storing callback
 * URLs and signing deliveries; neither is needed to show the model an event.
 */
export const EVENT_TYPES: EventDescriptor[] = [
  {
    name: ORDER_CREATED,
    title: "Order created",
    description:
      "Fires when an order is created in the signed-in user's company. Carries the order ID, its total and the customer's name - never the customer's contact details.",
    delivery: ["poll"],
    inputSchema: {
      type: "object",
      properties: {
        min_total: {
          type: "number",
          description: "Only deliver orders whose total is at least this many PKR.",
        },
      },
    },
    payloadSchema: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        total: { type: "string", description: "Order total in PKR, as a decimal string." },
        customerName: { type: "string" },
      },
      required: ["orderId", "total", "customerName"],
    },
  },
  {
    name: THRESHOLD_REACHED,
    title: "Sales threshold reached",
    description:
      "Fires once a month when the month's sales first reach the company's sales threshold (set with update_company_settings). Carries the month, the total and the threshold.",
    delivery: ["poll"],
    inputSchema: {
      type: "object",
      properties: {},
    },
    payloadSchema: {
      type: "object",
      properties: {
        month: { type: "string", description: "The month, as YYYY-MM." },
        total: { type: "string", description: "The month's sales so far, in PKR." },
        threshold: { type: "string", description: "The company's threshold, in PKR." },
      },
      required: ["month", "total", "threshold"],
    },
  },
];

/** The descriptor for a name, or null when this server does not publish it. */
export function eventDescriptor(name: string): EventDescriptor | null {
  return EVENT_TYPES.find((event) => event.name === name) ?? null;
}

/** The stable ID of "this order was created". */
export function orderEventId(orgId: string, orderId: string): string {
  return `${ORDER_CREATED}:${orgId}:${orderId}`;
}

/**
 * The stable ID of "this month reached this threshold".
 *
 * The threshold is part of the ID, so raising it makes a new fact that can fire
 * again, while a redelivery of the same crossing keeps its ID and is dropped.
 */
export function thresholdEventId(
  orgId: string,
  month: string,
  threshold: string,
): string {
  return `${THRESHOLD_REACHED}:${orgId}:${month}:${threshold}`;
}

/** The `order.created` event for a committed order. */
export function orderCreatedEvent(input: {
  orgId: string;
  orderId: string;
  total: string;
  customerName: string;
  occurredAt?: string;
}): NewEvent {
  return {
    eventId: orderEventId(input.orgId, input.orderId),
    name: ORDER_CREATED,
    timestamp: input.occurredAt ?? new Date().toISOString(),
    data: {
      orderId: input.orderId,
      total: input.total,
      customerName: input.customerName,
    },
  };
}

/** The `sales.threshold_reached` event for a month that just crossed. */
export function thresholdReachedEvent(input: {
  orgId: string;
  month: string;
  total: string;
  threshold: string;
  occurredAt?: string;
}): NewEvent {
  return {
    eventId: thresholdEventId(input.orgId, input.month, input.threshold),
    name: THRESHOLD_REACHED,
    timestamp: input.occurredAt ?? new Date().toISOString(),
    data: {
      month: input.month,
      total: input.total,
      threshold: input.threshold,
    },
  };
}

/**
 * A JSON string with sorted keys, for comparing arguments.
 *
 * `{"a":1,"b":2}` and `{"b":2,"a":1}` are the same subscription, so a key built
 * from the raw text would treat them as two. Sorting removes that.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }

  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));

  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

/** The identity of a subscription: the event name and its arguments. */
export function subscriptionKey(
  name: string,
  args: Record<string, unknown>,
): string {
  return `${name}:${canonicalJson(args)}`;
}

/**
 * Whether one event matches a subscription's arguments.
 *
 * Arguments are filters, not permissions: the company is already enforced by
 * the query, so an argument can only narrow what that company sees. An
 * unknown argument is ignored rather than silently widening the stream,
 * because the schema in `events/list` is what a client validates against.
 */
export function matchesArguments(
  name: string,
  args: Record<string, unknown> | undefined,
  event: Pick<EventOccurrence, "name" | "data">,
): boolean {
  if (event.name !== name || !args) {
    return event.name === name;
  }

  if (name === ORDER_CREATED) {
    const min = args.min_total;
    if (typeof min === "number" && Number(event.data.total) < min) {
      return false;
    }
  }

  return true;
}

/** A cursor is opaque to the client; this shape is ours. */
export function formatCursor(seq: number): string {
  return `v1:${seq}`;
}

/**
 * The sequence number in a cursor, or null when it is missing or unusable.
 *
 * A cursor is client-supplied text, so a bad one is not an error: it is treated
 * like "start from now", which loses nothing a client could have kept.
 */
export function parseCursor(cursor: unknown): number | null {
  if (typeof cursor !== "string") {
    return null;
  }

  const match = /^v1:(\d{1,18})$/.exec(cursor);
  if (!match) {
    return null;
  }

  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : null;
}

/** One line a model can read, without dumping the whole payload. */
export function eventText(event: EventOccurrence): string {
  if (event.name === ORDER_CREATED) {
    return `Order ${event.data.orderId} created for ${untrustedText("customer name", event.data.customerName)}: PKR ${event.data.total}.`;
  }
  if (event.name === THRESHOLD_REACHED) {
    return `Sales threshold reached in ${event.data.month}: PKR ${event.data.total} of PKR ${event.data.threshold}.`;
  }
  return `${event.name} at ${event.timestamp}.`;
}

/** The suggested wait between polls, in milliseconds. */
export const NEXT_POLL_MS = 15_000;
