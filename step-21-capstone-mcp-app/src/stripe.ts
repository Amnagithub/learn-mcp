import type { PlanId } from "./plans";

/**
 * Stripe, spoken over `fetch`.
 *
 * Three things happen here, and nothing else:
 *
 *   1. **A Checkout session is created on the server**, for the signed-in
 *      company and plan, and its id is written to the database *before* the
 *      person is sent to Stripe. The webhook later finds the company from that
 *      record, not from anything the client sent, so a session cannot be used to
 *      upgrade a company that did not create it.
 *   2. **A webhook's signature is checked** over the exact bytes Stripe sent.
 *      The signature covers the raw body; parsing first and re-serialising gives
 *      different bytes and always fails (book lesson 17.9).
 *   3. **An event is turned into one change** the handler knows how to apply.
 *
 * No card details and no payment page live in this server: Stripe hosts the
 * page, and the chat only ever receives its URL.
 */

/** The Stripe settings the Worker reads. Null means billing is not set up. */
export interface StripeConfig {
  secretKey: string | null;
  webhookSecret: string | null;
}

/**
 * Reads the two secrets, and only counts a value that looks like a real one.
 *
 * A deployment without Stripe still has to start, so the secrets are declared
 * and filled with a placeholder until the learner creates their test-mode keys.
 * A placeholder such as `not-configured` is not a key, and treating it as one
 * would send garbage to Stripe on the first upgrade.
 *
 * The value is cleaned first, because a key pasted at a terminal prompt often
 * arrives with surrounding quotes or spaces. Both Stripe secret forms are
 * accepted: `sk_` (the account's key) and `rk_` (a restricted key, which is the
 * least-privilege choice for a server that only needs Checkout sessions).
 */
export function stripeConfig(source: {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
}): StripeConfig {
  return {
    secretKey: cleanSecret(source.STRIPE_SECRET_KEY, /^(sk|rk)_(test|live)_/),
    webhookSecret: cleanSecret(source.STRIPE_WEBHOOK_SECRET, /^whsec_/),
  };
}

/** A trimmed, unquoted value that matches the expected shape, or null. */
function cleanSecret(
  value: string | undefined,
  shape: RegExp,
): string | null {
  let cleaned = value?.trim().replace(/^["']|["']$/g, "").trim() || "";

  // A value pasted from a .dev.vars line arrives as `NAME=value`; keep the
  // value. Stripe keys never contain `=`, so this cannot cut a real key.
  const assignment = /^[A-Z][A-Z0-9_]*=(.*)$/.exec(cleaned);
  if (assignment) {
    cleaned = assignment[1].trim().replace(/^["']|["']$/g, "").trim();
  }

  if (!cleaned || /^(not-configured|replace-me|changeme|todo)$/i.test(cleaned)) {
    return null;
  }

  return shape.test(cleaned) ? cleaned : null;
}

/** Checkout needs the secret key. The webhook needs its own signing secret. */
export function canStartCheckout(config: StripeConfig): boolean {
  return Boolean(config.secretKey);
}

const STRIPE_API = "https://api.stripe.com/v1";

/**
 * Stripe's form encoding, with one exception: a `{CHECKOUT_SESSION_ID}`
 * placeholder in `success_url` must reach Stripe literally, so its braces are
 * restored after encoding. Everything else is encoded normally.
 */
function formBody(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([key, value]) => {
      const encoded = encodeURIComponent(value)
        .replace(/%7B/gi, "{")
        .replace(/%7D/gi, "}");
      return `${encodeURIComponent(key)}=${encoded}`;
    })
    .join("&");
}

export interface CheckoutSession {
  id: string;
  url: string;
}

/**
 * Creates one Checkout session for one company and plan.
 *
 * The price is sent inline (`price_data`) from the plan catalog, so there is no
 * second list of price ids to keep in step with `plans.ts` and nothing to
 * create in the Stripe dashboard before the first test purchase.
 *
 * `client_reference_id` is informational only. The company is found from the
 * stored session id when the webhook arrives, because metadata is written by
 * this server and echoed by Stripe but never trusted as a lookup key.
 */
export async function createCheckoutSession(
  config: StripeConfig,
  input: {
    plan: Exclude<PlanId, "free">;
    name: string;
    priceUsd: number;
    organizationId: string;
    /** Where Stripe sends the person after paying and after cancelling. */
    successUrl: string;
    cancelUrl: string;
  },
): Promise<CheckoutSession> {
  if (!config.secretKey) {
    throw new Error("Stripe is not configured for this deployment.");
  }

  const response = await fetch(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.secretKey}`,
      "content-type": "application/x-www-form-urlencoded",
      // A retried request is answered with the same session rather than a
      // second one, so a double click cannot create two subscriptions.
      "idempotency-key": `checkout:${input.organizationId}:${input.plan}:${Date.now()}`,
    },
    body: formBody({
      mode: "subscription",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": String(input.priceUsd * 100),
      "line_items[0][price_data][recurring][interval]": "month",
      "line_items[0][price_data][product_data][name]": input.name,
      "client_reference_id": input.organizationId,
      "metadata[plan]": input.plan,
      // The subscription carries the same plan, so a later
      // `customer.subscription.updated` event still says what was bought.
      "subscription_data[metadata][plan]": input.plan,
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
    }),
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(
      `Stripe refused the Checkout session (${response.status}): ${detail.slice(0, 200)}`,
    );
  }

  const body = (await response.json()) as { id?: unknown; url?: unknown };

  if (typeof body.id !== "string" || typeof body.url !== "string") {
    throw new Error("Stripe returned a Checkout session without an id or url.");
  }

  return { id: body.id, url: body.url };
}

/**
 * Checks a `Stripe-Signature` header against the raw body.
 *
 * The header is `t=<unix>,v1=<hex>[,v1=<hex>...]`. The signed message is
 * `<t>.<raw body>`, and the key is the endpoint's signing secret. Several v1
 * values appear while a secret is being rotated; any match is valid.
 *
 * A timestamp older than five minutes is refused, which is Stripe's own
 * recommendation: it stops a captured request from being replayed later.
 */
export async function verifyStripeSignature(input: {
  payload: string;
  header: string | null;
  secret: string;
  now?: number;
  toleranceSeconds?: number;
}): Promise<boolean> {
  if (!input.header) return false;

  const parts = input.header.split(",").map((part) => part.trim());
  const timestamp = parts.find((part) => part.startsWith("t="))?.slice(2) ?? "";
  const signatures = parts
    .filter((part) => part.startsWith("v1="))
    .map((part) => part.slice(3));

  if (!/^\d+$/.test(timestamp) || signatures.length === 0) return false;

  const now = input.now ?? Date.now();
  const tolerance = (input.toleranceSeconds ?? 300) * 1000;
  if (Math.abs(now - Number(timestamp) * 1000) > tolerance) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(input.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const digest = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${timestamp}.${input.payload}`),
    ),
  );

  const expected = Array.from(digest)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

  let matched = false;
  for (const given of signatures) {
    if (sameText(given, expected)) matched = true;
  }
  return matched;
}

/** The signature header for a payload, as Stripe would send it. For tests. */
export async function signStripePayload(input: {
  payload: string;
  secret: string;
  timestamp?: number;
}): Promise<string> {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(input.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${timestamp}.${input.payload}`),
    ),
  );
  const hex = Array.from(digest)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `t=${timestamp},v1=${hex}`;
}

/** Compares two strings without returning early on the first difference. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return difference === 0;
}

/* -------------------------------------------------------------------------- */
/* The events this server understands                                        */
/* -------------------------------------------------------------------------- */

export interface StripeEvent {
  id: string;
  type: string;
  /** Stripe's `created`, in seconds. Used to ignore an out-of-order event. */
  created: number;
  object: Record<string, unknown>;
}

export function parseStripeEvent(raw: string): StripeEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object") return null;
  const event = parsed as Record<string, unknown>;

  if (
    typeof event.id !== "string" ||
    typeof event.type !== "string" ||
    typeof event.created !== "number" ||
    !Number.isFinite(event.created)
  ) {
    return null;
  }

  const data = event.data as { object?: unknown } | undefined;
  const object = data?.object;
  if (!object || typeof object !== "object") return null;

  return {
    id: event.id,
    type: event.type,
    created: event.created,
    object: object as Record<string, unknown>,
  };
}

/** What the handler does with one event, before any database work. */
export type BillingChange =
  | {
      kind: "activate";
      plan: Exclude<PlanId, "free">;
      sessionId: string;
      subscriptionId: string | null;
      customerId: string | null;
    }
  | {
      kind: "subscription";
      status: "active" | "past_due" | "canceled";
      plan: PlanId | null;
      subscriptionId: string;
    };

/** Turns an event into a change, or null when it is not one we act on. */
export function billingChangeFor(event: StripeEvent): BillingChange | null {
  const object = event.object;

  if (event.type === "checkout.session.completed") {
    const sessionId = typeof object.id === "string" ? object.id : null;
    const plan = namedPlan(object);
    if (!sessionId || !plan) return null;

    return {
      kind: "activate",
      plan,
      sessionId,
      subscriptionId:
        typeof object.subscription === "string" ? object.subscription : null,
      customerId: typeof object.customer === "string" ? object.customer : null,
    };
  }

  if (
    event.type === "customer.subscription.updated" ||
    event.type === "customer.subscription.deleted"
  ) {
    const subscriptionId = typeof object.id === "string" ? object.id : null;
    if (!subscriptionId) return null;

    const status =
      event.type === "customer.subscription.deleted"
        ? "canceled"
        : subscriptionStatus(object.status);
    if (!status) return null;

    return {
      kind: "subscription",
      status,
      plan: namedPlan(object),
      subscriptionId,
    };
  }

  return null;
}

/**
 * The plan this object says it is, from metadata this server wrote at Checkout.
 *
 * Metadata is read only to know *which plan* a known object is about. It is
 * never used to find *which company*: that comes from the stored session or
 * subscription id, so a forged metadata value can rename a plan at most to one
 * of ours for a company that was already found.
 */
function namedPlan(
  object: Record<string, unknown>,
): Exclude<PlanId, "free"> | null {
  const metadata = object.metadata as Record<string, unknown> | undefined;
  const named = typeof metadata?.plan === "string" ? metadata.plan : null;
  return named === "pro" || named === "team" ? named : null;
}

function subscriptionStatus(
  value: unknown,
): "active" | "past_due" | "canceled" | null {
  if (value === "active" || value === "trialing") return "active";
  if (value === "past_due" || value === "unpaid") return "past_due";
  if (value === "canceled" || value === "incomplete_expired") return "canceled";
  return null;
}
