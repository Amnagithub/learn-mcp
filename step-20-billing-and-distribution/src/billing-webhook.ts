import { env } from "cloudflare:workers";
import {
  applyBillingChange,
  companyForSession,
  companyForSubscription,
} from "./billing";
import { page } from "./pages";
import {
  billingChangeFor,
  parseStripeEvent,
  stripeConfig,
  verifyStripeSignature,
} from "./stripe";

/**
 * `POST /api/stripe/webhook`: Stripe's word is the only thing that changes a plan.
 *
 * The order matters and is the lesson:
 *
 *   1. the signature is checked over the **raw** body, before it is parsed,
 *      because that is the bytes Stripe signed;
 *   2. the event is parsed and turned into a change, or acknowledged and ignored;
 *   3. the company is found from the session or subscription id this server
 *      stored earlier - never from metadata, which any caller can write;
 *   4. the change is applied once, under the company's tenant, by
 *      `applyBillingChange`.
 *
 * A failure after the signature check answers 500 on purpose: Stripe retries,
 * and the retry is safe because the event id is recorded before anything changes.
 */

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export async function stripeWebhook(request: Request): Promise<Response> {
  const config = stripeConfig(env);

  if (!config.webhookSecret) {
    // Not set up yet: Stripe should keep the event and retry later rather than
    // treat it as delivered.
    return json(503, { error: "billing is not configured on this deployment" });
  }

  const raw = await request.text();

  const valid = await verifyStripeSignature({
    payload: raw,
    header: request.headers.get("stripe-signature"),
    secret: config.webhookSecret,
  });

  if (!valid) {
    return json(400, { error: "invalid Stripe signature" });
  }

  const event = parseStripeEvent(raw);
  if (!event) {
    return json(400, { error: "malformed Stripe event" });
  }

  const change = billingChangeFor(event);
  if (!change) {
    // Other event types are acknowledged so Stripe stops sending them; they
    // are not recorded, because the ledger is for events that changed a plan.
    return json(200, { received: true, ignored: true });
  }

  try {
    const organizationId =
      change.kind === "activate"
        ? await companyForSession(change.sessionId)
        : await companyForSubscription(change.subscriptionId);

    if (!organizationId) {
      // A session this server did not create, or a subscription from another
      // environment sharing the Stripe account. Acknowledged: retrying would
      // find nothing again.
      console.error(
        `[billing] no company for Stripe event ${event.id} (${event.type})`,
      );
      return json(200, { received: true, unknown: true });
    }

    const result = await applyBillingChange({
      organizationId,
      change,
      event,
    });

    return json(200, { received: true, result });
  } catch (error) {
    console.error(
      `[billing] event ${event.id} failed: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
    // 500: Stripe retries, and the retry is safe (see the event ledger).
    return json(500, { error: "could not apply the event" });
  }
}

/** `/billing/success`: where Stripe sends a person after paying. */
export function billingSuccessPage(): Response {
  return page(
    "Payment received",
    [
      "<h1>Payment received</h1>",
      '<p class="muted">Stripe has your payment. Your company\'s plan changes when Stripe confirms it to the server, which is usually a few seconds.</p>',
      '<p class="muted">Close this page, go back to the chat and ask <strong>get_my_plan</strong> to see the new plan and limits.</p>',
      '<p class="muted">You can close this tab.</p>',
    ].join("\n"),
    "",
  );
}

/** `/billing/cancelled`: where Stripe sends a person who backs out. */
export function billingCancelledPage(): Response {
  return page(
    "Checkout cancelled",
    [
      "<h1>Checkout cancelled</h1>",
      '<p class="muted">Nothing was charged and the plan is unchanged.</p>',
      '<p class="muted">Go back to the chat if you want to try again.</p>',
    ].join("\n"),
    "",
  );
}
