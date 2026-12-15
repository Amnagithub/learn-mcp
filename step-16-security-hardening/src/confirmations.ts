import { acceptedContent, inputRequired, type CallToolResult, type InputRequiredResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { canonicalJson } from "./events";
import { requireTenant, type TenantContext } from "./tenant";

/**
 * Sealed request state for confirmations, and the one way a tool asks for one.
 *
 * A stateless server cannot remember "this person is halfway through deleting
 * something", so the confirmation's context travels to the client and comes
 * back on the retry. That makes it attacker-controlled input: it must be
 * signed, bound, and expiring, or a client could edit it, replay it, or hand it
 * to another user.
 *
 * The seal is an HMAC-SHA256 over a JSON payload with `CONFIRM_SECRET`, a
 * Worker secret of its own (rotating it invalidates pending confirmations and
 * nothing else). The payload binds:
 *
 *   - the company and the user (from the verified token, never from the tool)
 *   - the tool name
 *   - a hash of the tool's arguments (so a confirmed cancel of one run cannot
 *     be replayed for another)
 *   - an expiry (ten minutes) and a random nonce
 *
 * The comparison is constant-time, and a state that is missing, edited,
 * expired, for another company, for another user, for another tool or for
 * other arguments is refused with a reason the caller can print.
 */

/** How long a confirmation stays valid. */
export const CONFIRM_TTL_MS = 10 * 60 * 1000;

/** The key of the elicitation and of the input response. */
export const CONFIRM_KEY = "confirm";

/** What a sealed state binds. */
export interface ConfirmationBinding {
  organizationId: string;
  userId: string;
  tool: string;
  arguments: unknown;
}

export type ConfirmationCheck =
  | { ok: true; expiresAt: string }
  | { ok: false; reason: string };

interface SealedPayload {
  v: 1;
  org: string;
  user: string;
  tool: string;
  args: string;
  exp: number;
  nonce: string;
}

const encoder = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

async function hmac(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

/** SHA-256 of the canonical arguments, so the seal holds a short fingerprint. */
async function argumentsHash(args: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(canonicalJson(args ?? {})));
  return base64Url(new Uint8Array(digest));
}

/** Compares two byte strings without returning early on the first difference. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }

  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }

  return difference === 0;
}

/** Signs the binding into one opaque string for the client to echo back. */
export async function sealConfirmation(
  secret: string,
  binding: ConfirmationBinding,
  now: number = Date.now(),
): Promise<string> {
  const payload: SealedPayload = {
    v: 1,
    org: binding.organizationId,
    user: binding.userId,
    tool: binding.tool,
    args: await argumentsHash(binding.arguments),
    exp: now + CONFIRM_TTL_MS,
    nonce: crypto.randomUUID(),
  };

  const body = base64Url(encoder.encode(JSON.stringify(payload)));
  return `${body}.${base64Url(await hmac(secret, body))}`;
}

/**
 * Checks a returned state against the request being retried now.
 *
 * Every reason is separate, so the tool can tell the user what changed
 * instead of a generic "invalid".
 */
export async function verifyConfirmation(
  secret: string,
  state: string,
  binding: ConfirmationBinding,
  now: number = Date.now(),
): Promise<ConfirmationCheck> {
  if (!state) {
    return { ok: false, reason: "no confirmation was sent back" };
  }

  const [body, signature, extra] = state.split(".");
  if (!body || !signature || extra !== undefined) {
    return { ok: false, reason: "the confirmation is malformed" };
  }

  const given = fromBase64Url(signature);
  if (!given || !sameBytes(given, await hmac(secret, body))) {
    return { ok: false, reason: "the confirmation was not signed by this server" };
  }

  const raw = fromBase64Url(body);
  if (!raw) {
    return { ok: false, reason: "the confirmation is malformed" };
  }

  let payload: SealedPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw)) as SealedPayload;
  } catch {
    return { ok: false, reason: "the confirmation is malformed" };
  }

  if (payload.v !== 1) {
    return { ok: false, reason: "the confirmation is from an older server" };
  }

  if (payload.exp <= now) {
    return {
      ok: false,
      reason: "the confirmation expired; ask again for a fresh one",
    };
  }

  // The checks after the signature are still separate from it: a correctly
  // signed state can be replayed somewhere it does not belong.
  if (payload.org !== binding.organizationId) {
    return { ok: false, reason: "the confirmation was made in another company" };
  }
  if (payload.user !== binding.userId) {
    return { ok: false, reason: "the confirmation was made by another user" };
  }
  if (payload.tool !== binding.tool) {
    return { ok: false, reason: "the confirmation was made for another tool" };
  }
  if (payload.args !== (await argumentsHash(binding.arguments))) {
    return { ok: false, reason: "the request changed after it was confirmed" };
  }

  return { ok: true, expiresAt: new Date(payload.exp).toISOString() };
}

/** The part of the request context a confirmation needs. */
export interface ConfirmationContext {
  mcpReq: {
    envelope?: unknown;
    inputResponses?: Record<string, unknown>;
    requestState: <T = unknown>() => T | undefined;
  };
}

/** Whether this request's client can show a form (elicitation). */
export function clientSupportsElicitation(envelope: unknown): boolean {
  if (!envelope || typeof envelope !== "object") {
    return false;
  }

  const capabilities = (envelope as Record<string, unknown>)[
    "io.modelcontextprotocol/clientCapabilities"
  ] as { elicitation?: unknown } | undefined;

  return Boolean(capabilities?.elicitation);
}

/**
 * The confirmation form. A person types the exact word (the run ID), so a
 * click-through or a copied "yes" cannot confirm the wrong thing.
 */
export function confirmSchema(expected: string) {
  return z.object({
    [CONFIRM_KEY]: z
      .string()
      .max(100)
      .describe(
        `Type exactly ${expected} to confirm. Anything else cancels nothing.`,
      ),
  });
}

export type ConfirmationOutcome =
  | { status: "confirmed" }
  | { status: "pending"; result: InputRequiredResult }
  | { status: "token"; result: CallToolResult }
  | { status: "refused"; result: CallToolResult };

function refusal(reason: string): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Nothing was done: ${reason}. Ask for the action again to get a fresh confirmation.`,
      },
    ],
  };
}

/**
 * Asks for, or checks, a confirmation for one tool call.
 *
 * Three paths, chosen per client:
 *
 *   1. the client sent the form's answer back → check the sealed state;
 *   2. the client has no elicitation → the first call returned a sealed token
 *      in the text, and the second call sends it in `confirmation`;
 *   3. neither yet → return `input_required` with the form (or the token).
 *
 * The caller returns `outcome.result` for every status but "confirmed", and
 * the sealed state is always checked against the arguments of *this* call.
 */
export async function requireConfirmation(input: {
  ctx: ConfirmationContext;
  tenant: TenantContext;
  tool: string;
  arguments: Record<string, unknown>;
  /** What the person must type, e.g. the run ID. */
  expected: string;
  /** One sentence saying exactly what will happen. */
  action: string;
  /** The fallback token from the tool's arguments, if the client sent one. */
  confirmation?: string;
  secret: string;
  now?: number;
}): Promise<ConfirmationOutcome> {
  const binding: ConfirmationBinding = {
    organizationId: input.tenant.organizationId,
    userId: input.tenant.userId,
    tool: input.tool,
    arguments: input.arguments,
  };

  const schema = confirmSchema(input.expected);
  const message = `${input.action} Type ${input.expected} to confirm.`;

  const accepted = acceptedContent(
    input.ctx.mcpReq.inputResponses,
    CONFIRM_KEY,
    schema,
  );

  if (accepted) {
    const state = input.ctx.mcpReq.requestState<string>() ?? "";
    const check = await verifyConfirmation(
      input.secret,
      state,
      binding,
      input.now,
    );

    if (!check.ok) {
      return { status: "refused", result: refusal(check.reason) };
    }

    if (accepted[CONFIRM_KEY].trim() !== input.expected) {
      return {
        status: "refused",
        result: refusal(`the typed word did not match ${input.expected}`),
      };
    }

    return { status: "confirmed" };
  }

  if (input.confirmation) {
    const check = await verifyConfirmation(
      input.secret,
      input.confirmation,
      binding,
      input.now,
    );

    if (!check.ok) {
      return { status: "refused", result: refusal(check.reason) };
    }

    return { status: "confirmed" };
  }

  const sealed = await sealConfirmation(input.secret, binding, input.now);

  if (clientSupportsElicitation(input.ctx.mcpReq.envelope)) {
    return {
      status: "pending",
      result: inputRequired({
        inputRequests: {
          [CONFIRM_KEY]: inputRequired.elicit({
            message,
            requestedSchema: schema,
          }),
        },
        requestState: sealed,
      }),
    };
  }

  return {
    status: "token",
    result: {
      content: [
        {
          type: "text",
          text: [
            input.action,
            "",
            "This client cannot show a confirmation form, so confirm in a second call:",
            `call the ${input.tool} tool again with the same arguments and confirmation set to:`,
            sealed,
            "",
            "It expires in 10 minutes and works only for this exact request from this account.",
          ].join("\n"),
        },
      ],
    },
  };
}

/** The tenant of the current request, for a tool that needs one. */
export function confirmationTenant(): TenantContext {
  return requireTenant();
}
