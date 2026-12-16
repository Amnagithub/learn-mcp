/**
 * The events Stockroom Inventory publishes, as data and pure functions.
 *
 * An event is a small message about something that happened in the business:
 * an item fell to its reorder point, a manager approved an order, a delivery
 * arrived. It is not a copy of the record. It carries an ID the model can act
 * on, a count or a total, and at most a display name, so a client that receives
 * it still has to call a tool (with the normal checks) for anything more.
 *
 * Every event has a stable `eventId`, so at-least-once delivery is harmless: a
 * client that sees the same ID twice drops the copy. The ID is built from the
 * thing that happened (company + subject), not from a counter, so two paths
 * that surface the same fact produce the same ID.
 */

import { untrustedText } from "./untrusted";

/** The Events extension identifier. */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** The names this server publishes. */
export const STOCK_LOW = "stock.low";
export const PO_APPROVED = "po.approved";
export const DELIVERY_RECEIVED = "delivery.received";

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
 * `delivery` is `["poll"]` for all three: a poll is one self-contained request,
 * so it works in a stateless Worker with no held connection and no callback
 * URL. Push would hold an SSE request open, and webhook would mean storing
 * callback URLs and signing deliveries; neither is needed to show the model an
 * event.
 */
export const EVENT_TYPES: EventDescriptor[] = [
  {
    name: STOCK_LOW,
    title: "Stock at or below its reorder point",
    description:
      "Fires when a stock movement leaves a product at or below its reorder point. Carries the SKU, the product's name, the new level and the reorder point.",
    delivery: ["poll"],
    inputSchema: {
      type: "object",
      properties: {
        sku: {
          type: "string",
          description: "Only deliver this product's events.",
        },
      },
    },
    payloadSchema: {
      type: "object",
      properties: {
        sku: { type: "string" },
        name: { type: "string" },
        stockQty: { type: "number" },
        reorderPoint: { type: "number" },
      },
      required: ["sku", "name", "stockQty", "reorderPoint"],
    },
  },
  {
    name: PO_APPROVED,
    title: "Purchase order approved",
    description:
      "Fires when a manager approves a purchase order, right before it is sent to the supplier. Carries the order ID, its total and who approved it.",
    delivery: ["poll"],
    inputSchema: {
      type: "object",
      properties: {
        po_id: {
          type: "string",
          description: "Only deliver this purchase order's event.",
        },
      },
    },
    payloadSchema: {
      type: "object",
      properties: {
        poId: { type: "string" },
        total: { type: "string" },
        approvedBy: { type: "string" },
      },
      required: ["poId", "total", "approvedBy"],
    },
  },
  {
    name: DELIVERY_RECEIVED,
    title: "Delivery received",
    description:
      "Fires when a purchase order's delivery is received and its lines added to stock. Carries the order ID and how many lines were added.",
    delivery: ["poll"],
    inputSchema: {
      type: "object",
      properties: {},
    },
    payloadSchema: {
      type: "object",
      properties: {
        poId: { type: "string" },
        lines: { type: "number" },
      },
      required: ["poId", "lines"],
    },
  },
];

/** The descriptor for a name, or null when this server does not publish it. */
export function eventDescriptor(name: string): EventDescriptor | null {
  return EVENT_TYPES.find((event) => event.name === name) ?? null;
}

/** The stable ID of "this product is low on stock at this level". */
export function stockLowEventId(orgId: string, sku: string, level: number): string {
  return `${STOCK_LOW}:${orgId}:${sku}:${level}`;
}

export function stockLowEvent(input: {
  orgId: string;
  sku: string;
  name: string;
  stockQty: number;
  reorderPoint: number;
  occurredAt?: string;
}): NewEvent {
  return {
    eventId: stockLowEventId(input.orgId, input.sku, input.stockQty),
    name: STOCK_LOW,
    timestamp: input.occurredAt ?? new Date().toISOString(),
    data: {
      sku: input.sku,
      name: input.name,
      stockQty: input.stockQty,
      reorderPoint: input.reorderPoint,
    },
  };
}

/** The stable ID of "this order was approved". One event per order. */
export function poApprovedEventId(orgId: string, poId: string): string {
  return `${PO_APPROVED}:${orgId}:${poId}`;
}

export function poApprovedEvent(input: {
  orgId: string;
  poId: string;
  total: string;
  approvedBy: string;
  occurredAt?: string;
}): NewEvent {
  return {
    eventId: poApprovedEventId(input.orgId, input.poId),
    name: PO_APPROVED,
    timestamp: input.occurredAt ?? new Date().toISOString(),
    data: {
      poId: input.poId,
      total: input.total,
      approvedBy: input.approvedBy,
    },
  };
}

/** The stable ID of "this delivery was received". */
export function deliveryReceivedEventId(orgId: string, poId: string): string {
  return `${DELIVERY_RECEIVED}:${orgId}:${poId}`;
}

export function deliveryReceivedEvent(input: {
  orgId: string;
  poId: string;
  lines: number;
  occurredAt?: string;
}): NewEvent {
  return {
    eventId: deliveryReceivedEventId(input.orgId, input.poId),
    name: DELIVERY_RECEIVED,
    timestamp: input.occurredAt ?? new Date().toISOString(),
    data: { poId: input.poId, lines: input.lines },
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
 * the query, so an argument can only narrow what that company sees. An unknown
 * argument is ignored rather than silently widening the stream, because the
 * schema in `events/list` is what a client validates against.
 */
export function matchesArguments(
  name: string,
  args: Record<string, unknown> | undefined,
  event: Pick<EventOccurrence, "name" | "data">,
): boolean {
  if (event.name !== name) return false;
  if (!args) return true;

  if (name === STOCK_LOW) {
    const sku = args.sku;
    if (typeof sku === "string" && sku !== event.data.sku) return false;
  }

  if (name === PO_APPROVED) {
    const poId = args.po_id;
    if (typeof poId === "string" && poId !== event.data.poId) return false;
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
  if (event.name === STOCK_LOW) {
    return `${untrustedText("product name", event.data.name)} (${event.data.sku}) is low: ${event.data.stockQty} left, reorder point ${event.data.reorderPoint}.`;
  }
  if (event.name === PO_APPROVED) {
    return `Purchase order ${event.data.poId} approved by ${event.data.approvedBy}: total ${event.data.total}.`;
  }
  if (event.name === DELIVERY_RECEIVED) {
    return `Delivery for ${event.data.poId} received: ${event.data.lines} line(s) added to stock.`;
  }
  return `${event.name} at ${event.timestamp}.`;
}

/** The suggested wait between polls, in milliseconds. */
export const NEXT_POLL_MS = 15_000;
