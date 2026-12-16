import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { readTenantRecord } from "./db";
import {
  type ApprovalPayload,
  memberRole,
  publishDecision,
  scopeAnswerRefusal,
  type ScopeAnswerPayload,
} from "./publish-authority";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  collectSalesRange,
  countRangeOrders,
  saveReport,
  SCOPE_EVENT,
  SCOPE_TIMEOUT,
  setReportState,
  type ReportParams,
} from "./sales-report";
import { registryEntry, type TenantContext } from "./tenant";
import { effectivePlanId, readPlanRecord } from "./billing";
import { planFor } from "./plans";

/**
 * Step 13's durable job: build a year-end sales report, wait for an admin's
 * approval, then publish it.
 *
 * Each `step.do` saves its return value, so a crash or a redeploy resumes at
 * the next step instead of starting again. The approval wait is
 * `step.waitForEvent`: the instance hibernates (no CPU) until `approve_report`
 * sends the event, or until the timeout, whichever comes first.
 *
 * The company comes from the params, which the starting tool filled from the
 * verified tenant. No step takes a company or user id from anywhere else.
 */

/** The event type `approve_report` sends. Letters, digits, `-` and `_` only. */
export { APPROVAL_EVENT, APPROVAL_TIMEOUT } from "./sales-report";

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(
    event: Readonly<WorkflowEvent<ReportParams>>,
    step: WorkflowStep,
  ): Promise<{ runId: string; status: string }> {
    const params = event.payload;
    const runId = event.instanceId;
    const tenant = await tenantForReport(params);

    // A run can start after the request that asked for it, and can wait days
    // for approval. Rights are re-read here as well as before publishing, so a
    // removed starter's report is never even read.
    const starter = await step.do("check the starter is still a member", async () => ({
      role: await memberRole(this.env.AUTH_DB, params.orgId, params.userId),
    }));

    if (!starter.role) {
      await step.do("mark the run refused", async () => {
        await setReportState(
          tenant,
          runId,
          "refused",
          "refused",
          "The user who started this report is no longer a member of the company, so nothing was read.",
        );
        return "refused";
      });
      return { runId, status: "refused" };
    }

    await step.do("mark the run as reading", async () => {
      await setReportState(tenant, runId, "reading", "reading");
      return "reading";
    });

    // ---------------------------------------------------------------
    // Step 20: the plan is checked again when the run actually runs.
    //
    // The run may have waited in the queue behind a cancellation. A
    // subscription that ended since the request means the paid work stops
    // here, at the check, instead of finishing on a plan the company no
    // longer has. The plan is read from the record Stripe's webhook wrote,
    // never from the params.
    // ---------------------------------------------------------------
    const plan = await step.do("check the company's plan", async () => {
      const record = await readPlanRecord({ organizationId: params.orgId });
      return {
        effective: effectivePlanId(record),
        canceled: record.status === "canceled",
      };
    });

    if (plan.canceled) {
      await step.do("mark the run refused", async () => {
        await setReportState(
          tenant,
          runId,
          "refused",
          "refused",
          `The company's subscription is cancelled, so this report was stopped before it read anything. The ${planFor(plan.effective).name} plan is in force; start a new report after upgrading.`,
        );
        return "refused";
      });
      return { runId, status: "refused" };
    }

    const throughYear = params.throughYear ?? params.year;

    // ---------------------------------------------------------------
    // A range of more than one year is confirmed before it is read.
    //
    // The task moves to input_required with a form that states the size, and
    // the run parks here (no CPU) until tasks/update sends the answer. The
    // answer is checked against this run's company and user, and the user's
    // membership is read again now: a person removed while it waited cannot
    // push it on.
    // ---------------------------------------------------------------
    if (throughYear > params.year) {
      const scope = await step.do("count the orders in the range", async () => {
        const orders = await countRangeOrders(tenant, params.year, throughYear);
        await setReportState(
          tenant,
          runId,
          "awaiting_scope",
          "awaiting_scope",
          null,
          orders,
        );
        return { orders };
      });

      let answer: ScopeAnswerPayload | null = null;

      try {
        const received = await step.waitForEvent<ScopeAnswerPayload>(
          "wait for the size confirmation",
          { type: SCOPE_EVENT, timeout: SCOPE_TIMEOUT },
        );
        answer = received.payload;
      } catch {
        await step.do("mark the run cancelled", async () => {
          await setReportState(
            tenant,
            runId,
            "cancelled",
            "cancelled",
            `No one confirmed a report over ${scope.orders} order(s) in time, so nothing was read.`,
          );
          return "cancelled";
        });
        return { runId, status: "cancelled" };
      }

      const decision = await step.do("re-check who may confirm", async () => ({
        refusal:
          scopeAnswerRefusal({
            params,
            answer: answer as ScopeAnswerPayload,
            responder: await memberRole(this.env.AUTH_DB, params.orgId, params.userId),
          }) ?? "",
      }));

      if (decision.refusal) {
        await step.do("mark the run cancelled", async () => {
          await setReportState(
            tenant,
            runId,
            "cancelled",
            "cancelled",
            decision.refusal,
          );
          return "cancelled";
        });
        return { runId, status: "cancelled" };
      }

      await step.do("mark the run as reading again", async () => {
        await setReportState(tenant, runId, "reading", "reading");
        return "reading";
      });
    }

    // A durable pause, so a client that checks at once sees the run move from
    // queued to reading instead of jumping straight to the approval wait.
    await step.sleep("pause before reading", "2 seconds");

    const summary = await step.do(
      "read the orders",
      {
        retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
        timeout: "2 minutes",
      },
      async () => collectSalesRange(tenant, params.year, throughYear),
    );

    // Idempotent by (org_id, run_id): a retried step upserts the same row.
    await step.do(
      "save the report",
      {
        retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
        timeout: "30 seconds",
      },
      async () => {
        await saveReport(tenant, runId, summary, params.userId);
        return { orders: summary.totals.orders, revenue: summary.totals.revenue };
      },
    );

    // ---------------------------------------------------------------
    // Wait for an admin's approval.
    // ---------------------------------------------------------------
    let approval: ApprovalPayload | null = null;

    try {
      const received = await step.waitForEvent<ApprovalPayload>(
        "wait for an admin's approval",
        { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT },
      );
      approval = received.payload;
    } catch {
      // A timeout throws. Catch it so the run ends as a recorded outcome
      // instead of an anonymous crash, and nothing is published.
      await step.do("mark the run expired", async () => {
        await setReportState(
          tenant,
          runId,
          "expired",
          "expired",
          "No admin approved the report in time, so nothing was published.",
        );
        return "expired";
      });
      return { runId, status: "expired" };
    }

    // The approval may be days old. Check the rights again at the moment of
    // the consequential action, not only when the event was sent.
    const check = await step.do("re-check who may publish", async () => ({
      refusal: (await publishDecision(this.env, params, approval)) ?? "",
    }));

    if (check.refusal) {
      await step.do("mark the run refused", async () => {
        await setReportState(tenant, runId, "refused", "refused", check.refusal);
        return "refused";
      });
      return { runId, status: "refused" };
    }

    await step.do("publish the report", async () => {
      await setReportState(tenant, runId, "published", "published");
      return "published";
    });

    return { runId, status: "published" };
  }
}

/**
 * Builds the tenant this run's queries use.
 *
 * The envelope carries the company and user. The tier is read from the same
 * registry the request path uses, so a dedicated company's report is read from
 * its own database. The role is not trusted from here: the authority checks
 * read it fresh from D1.
 */
async function tenantForReport(params: ReportParams): Promise<TenantContext> {
  const record = await readTenantRecord(params.orgId);

  return {
    userId: params.userId,
    organizationId: params.orgId,
    role: "member",
    ...registryEntry(record),
  };
}
