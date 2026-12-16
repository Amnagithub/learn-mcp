import type { McpServer } from "@modelcontextprotocol/server";
import { ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod";
import { headSeq, readEventsAfter, recentEvents } from "./event-store";
import {
  EVENTS_EXTENSION,
  EVENT_TYPES,
  DELIVERY_RECEIVED,
  PO_APPROVED,
  STOCK_LOW,
  eventDescriptor,
  eventText,
  formatCursor,
  matchesArguments,
  NEXT_POLL_MS,
  parseCursor,
} from "./events";
import { getUserStateStub } from "./user-state";
import { requireTenant } from "./tenant";

/**
 * The MCP Events extension (`io.modelcontextprotocol/events`), served by poll.
 *
 *   events/list  the event types, their arguments and their payload shapes
 *   events/poll  new occurrences after a cursor, for the caller's company
 *
 * Poll is the mode that fits a stateless Worker: each request carries its own
 * subscription (name, arguments, cursor), so the server holds nothing per
 * connection and any copy answers. The user's Durable Object keeps the small
 * per-user state instead: the subscription and what that user was already
 * given, so a redelivery is ignored.
 *
 * The fallback tool `list_recent_events` returns the same events to clients
 * that do not support the extension yet.
 */

const occurrenceSchema = z.looseObject({
  eventId: z.string(),
  name: z.string(),
  timestamp: z.string(),
  data: z.record(z.string(), z.unknown()),
  cursor: z.string().nullable().optional(),
});

const listResult = z.looseObject({
  resultType: z.literal("complete").optional(),
  events: z.array(z.looseObject({ name: z.string() })),
  nextCursor: z.string().optional(),
});

const pollParams = z.object({
  name: z.string().min(1).max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).max(200).optional(),
});

const pollResult = z.looseObject({
  resultType: z.literal("complete").optional(),
  events: z.array(occurrenceSchema),
  cursor: z.string().nullable(),
  truncated: z.boolean().optional(),
  hasMore: z.boolean().optional(),
  nextPollMs: z.number().optional(),
});

/** The most events one poll or one fallback listing returns. */
const MAX_EVENTS = 50;

export function registerEventMethods(server: McpServer): void {
  // Advertised in server/discover. An empty settings object means support
  // with no list-changed notifications (the event catalog is fixed).
  server.server.registerCapabilities({
    extensions: { [EVENTS_EXTENSION]: {} },
  });

  server.server.setRequestHandler(
    "events/list",
    { params: z.object({ cursor: z.string().optional() }), result: listResult },
    async () => ({ resultType: "complete" as const, events: EVENT_TYPES }),
  );

  server.server.setRequestHandler(
    "events/poll",
    { params: pollParams, result: pollResult },
    async (params) => {
      // The company is the verified one; a poll has no company argument, so
      // there is nothing a caller could widen.
      const tenant = requireTenant();

      const descriptor = eventDescriptor(params.name);
      if (!descriptor) {
        throw new ProtocolError(
          -32602,
          `NotFound: no event type named "${params.name}".`,
        );
      }

      const args = params.arguments ?? {};
      const stub = getUserStateStub(tenant);

      // Every poll refreshes the subscription, so the object knows who wants
      // what; a client that stops polling loses it after a week.
      await stub.recordEventSubscription(
        params.name,
        args as Record<string, string | number | boolean | null>,
      );

      const cursor = parseCursor(params.cursor);

      // A null cursor starts from now: the response says where "now" is and
      // carries no events, which is what the extension asks for.
      if (cursor === null) {
        return {
          resultType: "complete" as const,
          events: [],
          cursor: formatCursor(await headSeq(tenant)),
          truncated: false,
          hasMore: false,
          nextPollMs: NEXT_POLL_MS,
        };
      }

      const limit = Math.min(params.maxEvents ?? 20, MAX_EVENTS);

      // Row-level security and the explicit org_id both scope this read to
      // the caller's company, so another company's events cannot appear.
      const rows = await readEventsAfter(tenant, {
        name: params.name,
        after: cursor,
        limit,
      });

      const occurrences = rows
        .map((row) => ({
          eventId: row.event_id,
          name: row.name,
          timestamp: row.created_at,
          data: row.payload,
        }))
        .filter((event) => matchesArguments(params.name, args, event));

      // The user's own object drops what this user already received, so a
      // repeated delivery of the same event ID never reaches them twice.
      const fresh = await stub.filterNewEvents(
        occurrences.map(({ eventId, name, data }) => ({
          eventId,
          name,
          data: data as Record<string, string | number | boolean | null>,
        })),
      );
      const freshIds = new Set(fresh.map((event) => event.eventId));

      const last = rows[rows.length - 1];

      return {
        resultType: "complete" as const,
        events: occurrences.filter((event) => freshIds.has(event.eventId)),
        cursor: last ? formatCursor(Number(last.seq)) : formatCursor(cursor),
        truncated: false,
        hasMore: rows.length === limit,
        nextPollMs: NEXT_POLL_MS,
      };
    },
  );
}

/** `list_recent_events`: the same events as plain tool output. */
export function registerEventTools(server: McpServer): void {
  server.registerTool(
    "list_recent_events",
    {
      title: "List recent events",
      description:
        "Show the most recent events for the signed-in user's company: stock.low (a product fell to its reorder point), po.approved (a manager approved a purchase order) and delivery.received (a delivery was added to stock). " +
        "This is the fallback for clients that do not support the MCP Events extension; when a client supports it, the same events arrive through events/poll. " +
        "An event is a hint, not a record: after one, call a normal tool (for example get_purchase_order or list_products) for the real data. Only your company's events are ever listed.",
      inputSchema: z.object({
        name: z
          .enum([STOCK_LOW, PO_APPROVED, DELIVERY_RECEIVED])
          .optional()
          .describe("Only events of this type. Leave it out for all types."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_EVENTS)
          .optional()
          .describe("How many events to return, newest last. Defaults to 10."),
      }),
      outputSchema: z.object({
        events: z.array(
          z.object({
            eventId: z.string(),
            name: z.string(),
            timestamp: z.string(),
            summary: z.string(),
          }),
        ),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name, limit }) => {
      const tenant = requireTenant();
      const rows = await recentEvents(tenant, limit ?? 10);

      const events = rows
        .filter((row) => !name || row.name === name)
        .map((row) => {
          const occurrence = {
            eventId: row.event_id,
            name: row.name,
            timestamp: row.created_at,
            data: row.payload,
          };

          return {
            eventId: row.event_id,
            name: row.name,
            timestamp: row.created_at,
            summary: eventText(occurrence),
          };
        });

      const note = events.length
        ? "Events describe what changed; they carry IDs and counts, not full records. Call a tool for the details."
        : "No events yet for this company. Events are recorded when stock falls to its reorder point, a purchase order is approved, or a delivery is received.";

      return {
        content: [
          {
            type: "text" as const,
            text: events.length
              ? [note, "", ...events.map((event) => `- ${event.summary}`)].join("\n")
              : note,
          },
        ],
        structuredContent: { events, note },
      };
    },
  );
}
