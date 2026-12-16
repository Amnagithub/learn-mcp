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

/** The answer a `tasks/update` sends for a report covering several years. */
export interface ScopeAnswerPayload extends TenantEnvelope {
  /** True only when the person accepted the report's size. */
  confirmed: boolean;
}

/**
 * Why a multi-year report must be cancelled, or null when it may go on.
 *
 * This is the rule the Workflow applies when the answer arrives, and it is a
 * pure function so a test can remove the starter between the question and the
 * answer without running a Workflow. The answer is a request, not a right:
 * the company and user in it are compared with the run, and the starter's
 * membership is read from D1 now, not from when the task was created.
 */
export function scopeAnswerRefusal(input: {
  params: Pick<ReportParams, "orgId" | "userId">;
  answer: ScopeAnswerPayload;
  /** The starter's current role, or null when they are no longer a member. */
  responder: "admin" | "member" | null;
}): string | null {
  if (input.answer.orgId !== input.params.orgId) {
    return "The answer named a different company, so nothing was read.";
  }
  if (input.answer.userId !== input.params.userId) {
    return "Only the person who started this report can answer it, so nothing was read.";
  }
  if (!input.responder) {
    return "The user who started this report is no longer a member of the company, so it was cancelled.";
  }
  if (!input.answer.confirmed) {
    return "The user declined the report's size, so nothing was read.";
  }
  return null;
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
