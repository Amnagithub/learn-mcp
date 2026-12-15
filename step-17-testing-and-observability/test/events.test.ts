import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  eventText,
  formatCursor,
  matchesArguments,
  ORDER_CREATED,
  orderCreatedEvent,
  orderEventId,
  parseCursor,
  subscriptionKey,
  THRESHOLD_REACHED,
  thresholdEventId,
  thresholdReachedEvent,
} from "../src/events";
import { getUserStateStub, userStateObjectName } from "../src/user-state";
import type { EventForUser } from "../src/user-state";

const TENANT = {
  userId: "user-a",
  organizationId: "org-a",
  role: "admin" as const,
  tier: "shared" as const,
  databaseBinding: "HYPERDRIVE",
};

describe("event payloads", () => {
  it("carries the order id, total and customer name, and no personal data", () => {
    const event = orderCreatedEvent({
      orgId: "org-a",
      orderId: "SO-1001",
      total: "1250.00",
      customerName: "Sunrise Stationers",
      occurredAt: "2026-12-15T10:00:00Z",
    });

    expect(event.data).toEqual({
      orderId: "SO-1001",
      total: "1250.00",
      customerName: "Sunrise Stationers",
    });
    expect(event.timestamp).toBe("2026-12-15T10:00:00Z");

    // The customer's contact details stay in the database, behind a tool that
    // checks the caller; an event travels to whoever subscribed.
    const text = JSON.stringify(event.data).toLowerCase();
    for (const field of ["email", "phone", "address", "city", "password"]) {
      expect(text).not.toContain(field);
    }
  });

  it("gives the same fact the same id, and different facts different ids", () => {
    expect(orderEventId("org-a", "SO-1")).toBe(orderEventId("org-a", "SO-1"));
    expect(orderEventId("org-a", "SO-1")).not.toBe(orderEventId("org-a", "SO-2"));
    // The company is part of the id, so two companies' orders never collide.
    expect(orderEventId("org-a", "SO-1")).not.toBe(orderEventId("org-b", "SO-1"));

    expect(thresholdEventId("org-a", "2026-12", "50000.00")).toBe(
      thresholdEventId("org-a", "2026-12", "50000.00"),
    );
    // A raised threshold is a new fact that may fire again.
    expect(thresholdEventId("org-a", "2026-12", "50000.00")).not.toBe(
      thresholdEventId("org-a", "2026-12", "60000.00"),
    );
  });

  it("builds a threshold event with the month, total and threshold", () => {
    const event = thresholdReachedEvent({
      orgId: "org-a",
      month: "2026-12",
      total: "51200.00",
      threshold: "50000.00",
    });

    expect(event.name).toBe(THRESHOLD_REACHED);
    expect(event.data).toEqual({
      month: "2026-12",
      total: "51200.00",
      threshold: "50000.00",
    });
  });

  it("writes one readable line per event", () => {
    const order = orderCreatedEvent({
      orgId: "org-a",
      orderId: "SO-1",
      total: "100.00",
      customerName: "Acme",
    });

    expect(
      eventText({ eventId: order.eventId, name: order.name, timestamp: order.timestamp, data: order.data }),
    ).toContain("SO-1");

    const threshold = thresholdReachedEvent({
      orgId: "org-a",
      month: "2026-12",
      total: "100.00",
      threshold: "90.00",
    });

    expect(
      eventText({
        eventId: threshold.eventId,
        name: threshold.name,
        timestamp: threshold.timestamp,
        data: threshold.data,
      }),
    ).toContain("2026-12");
  });
});

describe("subscriptions and filters", () => {
  it("treats reordered arguments as the same subscription", () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }));
    expect(subscriptionKey(ORDER_CREATED, { min_total: 10, x: "y" })).toBe(
      subscriptionKey(ORDER_CREATED, { x: "y", min_total: 10 }),
    );
  });

  it("narrows by min_total without widening by an unknown argument", () => {
    const event = {
      name: ORDER_CREATED,
      data: { orderId: "SO-1", total: "100.00", customerName: "Acme" },
    };

    expect(matchesArguments(ORDER_CREATED, { min_total: 50 }, event)).toBe(true);
    expect(matchesArguments(ORDER_CREATED, { min_total: 150 }, event)).toBe(false);
    // An argument the schema does not define cannot make another company's
    // event match: the company filter already happened in SQL.
    expect(matchesArguments(ORDER_CREATED, { orgId: "org-b" }, event)).toBe(true);
    expect(matchesArguments(THRESHOLD_REACHED, {}, event)).toBe(false);
  });
});

describe("cursors", () => {
  it("round-trips a sequence number", () => {
    expect(parseCursor(formatCursor(42))).toBe(42);
  });

  it("treats anything unusable as 'start from now'", () => {
    expect(parseCursor(undefined)).toBeNull();
    expect(parseCursor(null)).toBeNull();
    expect(parseCursor("")).toBeNull();
    expect(parseCursor("v2:1")).toBeNull();
    expect(parseCursor("v1:abc")).toBeNull();
    expect(parseCursor("v1:-1")).toBeNull();
  });
});

describe("the per-user delivery ledger", () => {
  const event: EventForUser = {
    eventId: "order.created:org-a:SO-1",
    name: ORDER_CREATED,
    data: { orderId: "SO-1", total: "100.00", customerName: "Acme" },
  };

  it("delivers an event once and ignores a duplicate delivery", async () => {
    const stub = getUserStateStub(TENANT);

    expect(await stub.filterNewEvents([event])).toEqual([event]);
    // At-least-once delivery: the same event arrives again.
    expect(await stub.filterNewEvents([event])).toEqual([]);
  });

  it("sends one threshold alert per month, even for a new event id", async () => {
    const stub = getUserStateStub(TENANT);

    const first = await stub.filterNewEvents([
      {
        eventId: "threshold:org-a:2026-12:50000",
        name: THRESHOLD_REACHED,
        data: { month: "2026-12", total: "51000", threshold: "50000" },
      },
    ]);
    expect(first).toHaveLength(1);

    // The threshold changed, so the outbox made a new event id - but this
    // person was already told about December.
    const second = await stub.filterNewEvents([
      {
        eventId: "threshold:org-a:2026-12:60000",
        name: THRESHOLD_REACHED,
        data: { month: "2026-12", total: "61000", threshold: "60000" },
      },
    ]);
    expect(second).toHaveLength(0);
  });

  it("keeps two companies' subscriptions in different objects", () => {
    const a = userStateObjectName({ ...TENANT, organizationId: "org-a" });
    const b = userStateObjectName({ ...TENANT, organizationId: "org-b" });

    expect(a).not.toBe(b);
    expect(a).toContain("org-a");
    expect(b).toContain("org-b");
  });

  it("records a subscription and lists it back", async () => {
    const stub = getUserStateStub(TENANT);

    await stub.recordEventSubscription(ORDER_CREATED, { min_total: 100 });
    const subscriptions = await stub.listEventSubscriptions();

    expect(
      subscriptions.some(
        (subscription) =>
          subscription.name === ORDER_CREATED &&
          subscription.arguments.min_total === 100,
      ),
    ).toBe(true);
  });
});
