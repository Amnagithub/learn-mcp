import { getUserStateStub, type RateLimitResult } from "./user-state";
import type { TenantContext } from "./tenant";

/**
 * Per-user write rate limit, enforced at the start of every write tool.
 *
 * The counter lives in the user's Durable Object (one object per verified
 * company+user). Because a Durable Object handles requests one at a time, two
 * parallel calls cannot both read the same remaining slot — the race that makes
 * a KV counter unsafe for an exact limit. The object's name comes from the
 * verified tenant, never from tool input.
 *
 * When the limit is exceeded we return a clear, recoverable error that tells the
 * model when to try again, so it can stop retrying immediately instead of
 * hammering the server.
 */
export async function checkWriteRateLimit(tenant: TenantContext) {
  const stub = getUserStateStub(tenant);
  const result = (await stub.checkWriteLimit()) as RateLimitResult;

  if (result.allowed) {
    return null;
  }

  const seconds = result.retryAfterSeconds;
  const when = seconds === 1 ? "1 second" : `${seconds} seconds`;
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Rate limit reached for this user: ${result.limit} write-tool calls per ${result.windowSeconds} seconds. ` +
          `Try again in about ${when}. Do not retry sooner — the limit resets after that wait.`,
      },
    ],
    structuredContent: {
      error: "rate_limit_exceeded",
      limit: result.limit,
      windowSeconds: result.windowSeconds,
      retryAfterSeconds: result.retryAfterSeconds,
    },
  };
}
