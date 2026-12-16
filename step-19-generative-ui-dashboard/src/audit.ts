import { forTenant } from "./db";
import { requireTenant, type TenantContext } from "./tenant";

/**
 * The audit trail: one line and one row per audited tool call.
 *
 * It records who, which tool, when, how long and how it ended - never the
 * arguments, the result or an error message. Those can hold a customer's phone
 * number, a token, or a connection string, and an audit log is kept.
 *
 * A failure to write the audit must never fail the tool: the tool's own work
 * is what the user asked for, and losing an audit row is a lesser harm than
 * losing the order. It is logged so the gap is visible.
 */

export type AuditOutcome = "ok" | "error" | "threw";

export interface AuditEntry {
  tool: string;
  outcome: AuditOutcome;
  durationMs: number;
  /** A short machine word, e.g. an error's name. Never a message. */
  detail?: string;
}

/** One structured log line, with no arguments and no result. */
export function auditLine(entry: AuditEntry, tenant: TenantContext): string {
  return JSON.stringify({
    audit: "tool_call",
    tool: entry.tool,
    org: tenant.organizationId,
    user: tenant.userId,
    outcome: entry.outcome,
    ms: entry.durationMs,
    ...(entry.detail ? { detail: entry.detail } : {}),
  });
}

/** Writes the log line and the row; never throws. */
export async function recordAudit(entry: AuditEntry): Promise<void> {
  try {
    const tenant = requireTenant();
    console.log(auditLine(entry, tenant));

    await forTenant(tenant, (query) =>
      query(
        `insert into public.audit_log (org_id, user_id, tool, outcome, duration_ms, detail)
         values ($1, $2, $3, $4, $5, $6)`,
        [
          tenant.organizationId,
          tenant.userId,
          entry.tool,
          entry.outcome,
          entry.durationMs,
          entry.detail ?? null,
        ],
      ).then(() => undefined),
    );
  } catch (error) {
    console.error(
      `[audit] could not record ${entry.tool}: ${
        error instanceof Error ? error.name : "unknown"
      }`,
    );
  }
}

/**
 * Wraps a tool handler so every call is audited.
 *
 * The outcome is read from the result (`isError`), not guessed: a tool that
 * returns a recoverable error is "error", and one that throws is "threw". The
 * handler's types are kept, so a wrapped tool is written exactly like a plain
 * one.
 */
export function audited<Args, Ctx, Result>(
  tool: string,
  handler: (args: Args, ctx: Ctx) => Promise<Result>,
): (args: Args, ctx: Ctx) => Promise<Result> {
  return async (args, ctx) => {
    const started = Date.now();

    try {
      const result = await handler(args, ctx);
      const failed = Boolean((result as { isError?: boolean } | null)?.isError);

      await recordAudit({
        tool,
        outcome: failed ? "error" : "ok",
        durationMs: Date.now() - started,
      });

      return result;
    } catch (error) {
      await recordAudit({
        tool,
        outcome: "threw",
        durationMs: Date.now() - started,
        detail: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  };
}
