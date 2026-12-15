import { publishRefusal, type ReportParams } from "./sales-report";
import type { TenantEnvelope } from "./tenant";

/**
 * Who may publish a report, read from the database at publish time.
 *
 * A run can wait days between the approval and the publish step, and the
 * company's people can change in that time. So the approval event is a request
 * to publish, not proof of a right: this module re-reads the approver's role
 * and the starter's membership right before the consequential action.
 *
 * It is separate from the Workflow class so the rule can be tested without
 * starting a Workflow, and so the step that publishes stays short.
 */

export interface ApprovalPayload extends TenantEnvelope {
  /** The admin who approved. Their role is re-read here, never trusted. */
  approvedBy: string;
}

/**
 * Why the run must not publish, or null when it may.
 *
 * The event carries the same tenant envelope as the run, so an event that
 * names another company is refused even before the database is read.
 */
export async function publishDecision(
  env: Env,
  params: ReportParams,
  approval: ApprovalPayload | null,
): Promise<string | null> {
  if (approval && approval.orgId !== params.orgId) {
    return "The approval event named a different company, so nothing was published.";
  }

  const approvedBy = approval?.approvedBy ?? "";

  const [approver, starter] = await Promise.all([
    memberRole(env.AUTH_DB, params.orgId, approvedBy),
    memberRole(env.AUTH_DB, params.orgId, params.userId),
  ]);

  return publishRefusal({ approver, starter });
}

/** The user's current company role, normalized the same way as step 4's. */
export async function memberRole(
  db: D1Database,
  orgId: string,
  userId: string,
): Promise<"admin" | "member" | null> {
  if (!userId) {
    return null;
  }

  const row = await db
    .prepare(
      'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
    )
    .bind(orgId, userId)
    .first<{ role: string }>();

  if (!row) {
    return null;
  }

  return row.role === "admin" || row.role === "owner" ? "admin" : "member";
}
