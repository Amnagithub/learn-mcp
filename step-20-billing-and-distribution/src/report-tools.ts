import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkWriteRateLimit } from "./rate-limit";
import {
  APPROVAL_EVENT,
  insertQueuedReport,
  isFinished,
  newReportRunId,
  parseReportSummary,
  readReport,
  recordApproval,
  releaseApproval,
  reportStatusText,
  setReportState,
  statusLabel,
  type NamedTotal,
  type MonthlyTotal,
  type ReportSummary,
} from "./sales-report";
import {
  cancelReportRun,
  clientHasTasks,
  mayManageTask,
  TASK_POLL_INTERVAL_MS,
  TASK_TTL_MS,
  workflowStatus,
} from "./task-tools";
import { requireTenant, tenantEnvelope, type TenantContext } from "./tenant";
import { WIDGET_URIS } from "./widgets";
import { audited } from "./audit";
import {
  requireConfirmation,
  type ConfirmationContext,
  type ConfirmationOutcome,
} from "./confirmations";
import { effectivePlanId, readPlanRecord } from "./billing";
import { planFor } from "./plans";
import { withSpan } from "./spans";

/**
 * The tools that drive the sales-report Workflow:
 *
 *   generate_sales_report — the task-based start: a handle at once when the
 *                           client supports MCP Tasks, the run ID otherwise
 *   start_sales_report    — the plain start, for clients without Tasks
 *   get_report_status     — the current step, any error and, when ready, the report
 *   approve_report        — an admin sends the event the publish step waits for
 *   cancel_report         — stop a run (the tool form of tasks/cancel)
 *
 * Long work never runs inside a tool call: each tool starts the run and
 * returns, so a client's tool-call timeout is never in play.
 */

function textResult(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true as const } : {}),
  };
}

const monthlySchema = z.object({
  month: z.string(),
  orders: z.number(),
  units: z.number(),
  revenue: z.string(),
});

const namedSchema = z.object({
  name: z.string(),
  units: z.number(),
  revenue: z.string(),
});

const summarySchema = z.object({
  year: z.number(),
  throughYear: z.number(),
  months: z.array(monthlySchema),
  topProducts: z.array(namedSchema),
  topCustomers: z.array(namedSchema),
  totals: z.object({
    orders: z.number(),
    units: z.number(),
    revenue: z.string(),
  }),
});

const yearInput = z
  .number()
  .int()
  .min(2000)
  .max(2100)
  .optional()
  .describe("The sales year to report on. Defaults to the current year.");

const throughYearInput = z
  .number()
  .int()
  .min(2000)
  .max(2100)
  .optional()
  .describe(
    "The last year of a multi-year report. Leave it out for one year. A range of more than one year waits for the user's confirmation before it reads anything.",
  );

/** The year a call reports on, defaulting to the current one. */
function reportYears(year?: number, throughYear?: number): { from: number; through: number } {
  const from = year ?? new Date().getUTCFullYear();
  return { from, through: Math.max(throughYear ?? from, from) };
}

/**
 * Step 20: a multi-year report is confirmed before it starts, and the form
 * says what it costs against the plan.
 *
 * A report is the most expensive thing a tool call can start, so before the
 * server spends it the person sees how much of the month's report allowance it
 * uses. The confirmation reuses step 16's sealed request state: it is bound to
 * this company, this user, this tool and these years, expires, and is checked
 * again on the retry. The form is only a confirmation - it changes nothing, and
 * the plan is still read from the database.
 */
async function confirmLargeReport(input: {
  ctx: ConfirmationContext;
  tenant: TenantContext;
  tool: string;
  from: number;
  through: number;
  confirmation?: string;
}): Promise<ConfirmationOutcome> {
  const record = await readPlanRecord(input.tenant);
  const plan = planFor(effectivePlanId(record));
  const runs = plan.limits.report_runs;
  const share = Math.max(1, Math.round((1 / runs) * 100));

  return requireConfirmation({
    ctx: input.ctx,
    tenant: input.tenant,
    tool: input.tool,
    arguments: { year: input.from, throughYear: input.through },
    expected: `${input.from}-${input.through}`,
    action: `This report covers ${input.from} to ${input.through} and uses 1 of this month's ${runs} report runs on the ${plan.name} plan (about ${share}%). The orders are read in the background after you confirm.`,
    confirmation: input.confirmation,
    secret: env.CONFIRM_SECRET,
  });
}

/**
 * Records a run and starts its Workflow.
 *
 * The row is written first, so a status call that arrives before the Workflow
 * starts still finds it instead of "no such report".
 */
async function startReportRun(
  tenant: TenantContext,
  from: number,
  through: number,
): Promise<{ runId: string } | { error: ReturnType<typeof textResult> }> {
  const runId = newReportRunId();

  try {
    await insertQueuedReport(tenant, runId, from, through);
  } catch (error) {
    console.error(
      `[reports] could not record ${runId}: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    return {
      error: textResult(
        "The report could not be recorded, so nothing was started. This is usually a temporary database problem; try again in a moment.",
        true,
      ),
    };
  }

  try {
    await withSpan("workflow.create", { "workflow.name": "sales-report" }, () =>
      env.SALES_REPORT_WORKFLOW.create({
        id: runId,
        params: {
          ...tenantEnvelope(tenant, crypto.randomUUID()),
          year: from,
          throughYear: through,
        },
      }),
    );
  } catch (error) {
    console.error(
      `[reports] could not start ${runId}: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    await setReportState(
      tenant,
      runId,
      "failed",
      "failed",
      "The report was recorded but its Workflow could not start.",
    );
    return {
      error: textResult(
        `The report run ${runId} was recorded, but the background job could not start, so nothing will be read. Try again, or ask an admin to check the Workflow in the Cloudflare dashboard.`,
        true,
      ),
    };
  }

  return { runId };
}

export function registerReportTools(server: McpServer): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report (task)",
      description:
        "Start a durable sales report for the signed-in user's company. " +
        "If this client supports the MCP Tasks extension, the call returns a task handle at once: the task ID is the Workflow run ID, and the client reads progress and the finished report with tasks/get, cancels it with tasks/cancel, and answers the size confirmation with tasks/update. " +
        "If the client does not support Tasks, it returns the run ID and the text tools start_sales_report and get_report_status do the same job. " +
        "A report covering more than one year asks the user to confirm its size before it reads anything.",
      inputSchema: z.object({
        year: yearInput,
        throughYear: throughYearInput,
        confirmation: z
          .string()
          .max(500)
          .optional()
          .describe(
            "Only for clients without a confirmation form, and only for a report over more than one year: the sealed token the first call returned. Do not invent one.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year, throughYear, confirmation }, ctx) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      const { from, through } = reportYears(year, throughYear);

      if (through > from) {
        const gate = await confirmLargeReport({
          ctx,
          tenant,
          tool: "generate_sales_report",
          from,
          through,
          confirmation,
        });
        if (gate.status !== "confirmed") return gate.result;
      }

      const started = await startReportRun(tenant, from, through);
      if ("error" in started) return started.error;

      const { runId } = started;

      // A task may only be returned to a client that declared the extension
      // on this request. The same tool is a plain call for everyone else.
      if (!clientHasTasks(ctx.mcpReq.envelope)) {
        const note = `Run ${runId} started for ${from}${through === from ? "" : `-${through}`}. Follow it with get_report_status; an admin approves it with approve_report.`;
        return textResult(note);
      }

      const now = new Date().toISOString();
      const task = {
        resultType: "task",
        taskId: runId,
        status: "working",
        statusMessage: `Reading ${from}${through === from ? "" : `-${through}`} sales.`,
        createdAt: now,
        lastUpdatedAt: now,
        ttlMs: TASK_TTL_MS,
        pollIntervalMs: TASK_POLL_INTERVAL_MS,
      };

      // The task result is a protocol shape the SDK's tool result type does
      // not include (its Tasks support is wire types only), so it is returned
      // as the result object itself.
      return task as unknown as { content: { type: "text"; text: string }[] };
    },
  );

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start a durable year-end sales report for the signed-in user's company and return its run ID immediately. " +
        "The report is built in the background by a Workflow: it reads that year's orders, totals them by month, product and customer, then waits for an admin's approval. " +
        "Use get_report_status with the run ID to follow it. A run that is already finished cannot be reused; start a new one.",
      inputSchema: z.object({
        year: yearInput,
        throughYear: throughYearInput,
        confirmation: z
          .string()
          .max(500)
          .optional()
          .describe(
            "Only for clients without a confirmation form, and only for a report over more than one year: the sealed token the first call returned. Do not invent one.",
          ),
      }),
      outputSchema: z.object({
        runId: z.string(),
        year: z.number(),
        throughYear: z.number(),
        status: z.string(),
        note: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year, throughYear, confirmation }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      const { from, through } = reportYears(year, throughYear);
      const started = await startReportRun(tenant, from, through);
      if ("error" in started) return started.error;

      const { runId } = started;
      const range = through === from ? `${from}` : `${from}-${through}`;
      const note = `Run ${runId} started for ${range}. Follow it with get_report_status; an admin approves it with approve_report.`;

      return {
        content: [{ type: "text" as const, text: note }],
        structuredContent: {
          runId,
          year: from,
          throughYear: through,
          status: "queued",
          note,
        },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get sales report status",
      description:
        "Show one year-end sales report run: its current step, any error, and when it is ready, the report itself (totals by month, top products and top customers). " +
        "Only looks at runs from the signed-in user's own company; another company's run ID is reported as not found.",
      inputSchema: z.object({
        runId: z
          .string()
          .min(1)
          .max(100)
          .describe("The run ID returned by start_sales_report."),
      }),
      outputSchema: z.object({
        runId: z.string(),
        year: z.number(),
        throughYear: z.number(),
        status: z.string(),
        currentStep: z.string(),
        workflowStatus: z.string().nullable(),
        finished: z.boolean(),
        totals: z.object({
          orders: z.number(),
          units: z.number(),
          revenue: z.string(),
        }),
        approvedBy: z.string().nullable(),
        error: z.string().nullable(),
        summary: summarySchema.nullable(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      // The same status, drawn: the TaskStatus widget shows the stage, the
      // progress and then the report. A host without MCP Apps ignores this.
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
    },
    async ({ runId }) => {
      const tenant = requireTenant();
      const report = await readReport(tenant, runId);

      if (!report) {
        return textResult(
          `No report run found with ID "${runId}" for this company. Check the run ID, or start a report with start_sales_report.`,
          true,
        );
      }

      const workflow = await workflowStatus(runId);
      const summary = parseReportSummary(report.summary);

      return {
        content: [{ type: "text" as const, text: reportStatusText(report, workflow) }],
        structuredContent: {
          runId: report.run_id,
          year: report.year,
          throughYear: report.through_year ?? report.year,
          status: report.status,
          currentStep: report.current_step,
          workflowStatus: workflow?.status ?? null,
          finished: isFinished(report.status),
          totals: {
            orders: report.total_orders,
            units: report.total_units,
            revenue: report.total_revenue,
          },
          approvedBy: report.approved_by,
          error: report.error,
          summary,
        },
      };
    },
  );

  server.registerTool(
    "cancel_report",
    {
      title: "Cancel a sales report run",
      description:
        "Stop a sales report run for good: terminates its Workflow and marks it cancelled, so it cannot publish later. " +
        "The user who started the run, or an admin of the company, may cancel it. This is the plain-tool form of tasks/cancel for clients without Tasks support.",
      inputSchema: z.object({
        runId: z
          .string()
          .min(1)
          .max(100)
          .describe("The run ID to cancel."),
        confirmation: z
          .string()
          .max(500)
          .optional()
          .describe(
            "Only for clients without a confirmation form: the sealed token the first call returned. Do not invent one.",
          ),
      }),
      // No outputSchema: this tool can answer with a normal result, a
      // confirmation request (input_required) or a sealed-token text, which
      // have different shapes. The success answer still carries
      // structuredContent for clients that read it.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    audited("cancel_report", async ({ runId, confirmation }, ctx) => {
      const tenant = requireTenant();
      const report = await readReport(tenant, runId);

      if (!report) {
        return textResult(
          `No report run found with ID "${runId}" for this company. Check the run ID.`,
          true,
        );
      }

      if (!mayManageTask(report, tenant, "cancel")) {
        return textResult(
          "Only the user who started this report or an admin of the company can cancel it.",
          true,
        );
      }

      const gate = await requireConfirmation({
        ctx,
        tenant,
        tool: "cancel_report",
        arguments: { runId },
        expected: runId,
        action: `This cancels report ${runId}: its Workflow is terminated and it can never publish.`,
        confirmation,
        secret: env.CONFIRM_SECRET,
      });
      if (gate.status !== "confirmed") return gate.result;

      await cancelReportRun(tenant, report);

      const note = `Run ${runId} is cancelled. Its Workflow is terminated, so it cannot publish later.`;
      return {
        content: [{ type: "text" as const, text: note }],
        structuredContent: { runId, status: "cancelled", note },
      };
    }),
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve and publish a sales report",
      description:
        "Publish a year-end sales report that is waiting for approval. Only an admin of the signed-in user's company may approve. " +
        "This is irreversible, so it asks for confirmation first: the client shows a form (or, without elicitation, a second call sends the sealed token from the first answer). " +
        "The Workflow checks again, just before publishing, that the approver is still an admin and that the person who started the run is still a member; if either right is gone, nothing is published and the run is marked refused.",
      inputSchema: z.object({
        runId: z
          .string()
          .min(1)
          .max(100)
          .describe("The run ID of a report that is waiting for approval."),
        confirmation: z
          .string()
          .max(500)
          .optional()
          .describe(
            "Only for clients without a confirmation form: the sealed token the first call returned. Do not invent one.",
          ),
      }),
      // No outputSchema, for the same reason as cancel_report: a confirmation
      // request is a different result shape from the published answer.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    audited(
      "approve_report",
      async ({ runId, confirmation }, ctx) => {
        const tenant = requireTenant();

        if (tenant.role !== "admin") {
          return textResult(
            "Only an admin of this company can approve and publish a sales report. Ask an admin to run approve_report, or to change your role.",
            true,
          );
        }

        const limited = await checkWriteRateLimit(tenant);
        if (limited) return limited;

        const report = await readReport(tenant, runId);

        if (!report) {
          return textResult(
            `No report run found with ID "${runId}" for this company. Check the run ID, or start a report with start_sales_report.`,
            true,
          );
        }

        if (report.status !== "awaiting_approval") {
          return textResult(
            `Report ${runId} is ${statusLabel(report.status)}, so there is nothing to approve. Start a new report if you need one.`,
            true,
          );
        }

        // Publishing cannot be undone, so the person confirms it first, and
        // the seal binds this company, this user, this tool and this run ID.
        const gate = await requireConfirmation({
          ctx,
          tenant,
          tool: "approve_report",
          arguments: { runId },
          expected: runId,
          action: `This publishes report ${runId}: its totals become visible to the whole company, and the run cannot be changed afterwards.`,
          confirmation,
          secret: env.CONFIRM_SECRET,
        });
        if (gate.status !== "confirmed") return gate.result;

        // Claim the approval first: the update only lands while no one else has
        // approved, so two admins cannot both send an event for one run.
        const claimed = await recordApproval(tenant, runId, tenant.userId);
        if (!claimed) {
          return textResult(
            `Report ${runId} has already been approved by another admin and is being published. Check it with get_report_status.`,
            true,
          );
        }

        try {
          const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
          await instance.sendEvent({
            type: APPROVAL_EVENT,
            payload: {
              ...tenantEnvelope(tenant, crypto.randomUUID()),
              approvedBy: tenant.userId,
            },
          });
        } catch (error) {
          // The event never reached the run, so release the claim and let
          // another admin try instead of leaving it stuck as approved.
          await releaseApproval(tenant, runId);
          console.error(
            `[reports] could not send approval for ${runId}: ${error instanceof Error ? error.message : "unknown error"}`,
          );
          return textResult(
            `The approval for ${runId} could not be delivered, so nothing was published. Check the run with get_report_status; if it is no longer waiting, start a new report.`,
            true,
          );
        }

        const note = `Approval sent for ${runId}. The publish step re-checks the approver and starter, then publishes; check get_report_status for the result.`;
        return {
          content: [{ type: "text" as const, text: note }],
          structuredContent: { runId, approvedBy: tenant.userId, note },
        };
      },
    ),
  );
}

// Re-exported for tests that want the shaped report types.
export type { MonthlyTotal, NamedTotal, ReportSummary };
