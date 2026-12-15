import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkWriteRateLimit } from "./rate-limit";
import {
  APPROVAL_EVENT,
  insertQueuedReport,
  isFinished,
  newReportRunId,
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
import { requireTenant, tenantEnvelope } from "./tenant";

/**
 * The three tools that drive the sales-report Workflow:
 *
 *   start_sales_report — create one run and return its run ID at once
 *   get_report_status  — the current step, any error and, when ready, the report
 *   approve_report     — an admin sends the event the publish step waits for
 *
 * Long work never runs inside a tool call: the tool starts the run and returns,
 * so a client's tool-call timeout is never in play.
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
  months: z.array(monthlySchema),
  topProducts: z.array(namedSchema),
  topCustomers: z.array(namedSchema),
  totals: z.object({
    orders: z.number(),
    units: z.number(),
    revenue: z.string(),
  }),
});

/** The Workflow's own status, or null when the instance cannot be reached. */
async function workflowStatus(runId: string) {
  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
    return await instance.status();
  } catch {
    return null;
  }
}

export function registerReportTools(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start a durable year-end sales report for the signed-in user's company and return its run ID immediately. " +
        "The report is built in the background by a Workflow: it reads that year's orders, totals them by month, product and customer, then waits for an admin's approval. " +
        "Use get_report_status with the run ID to follow it. A run that is already finished cannot be reused; start a new one.",
      inputSchema: z.object({
        year: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .optional()
          .describe("The sales year to report on. Defaults to the current year."),
      }),
      outputSchema: z.object({
        runId: z.string(),
        year: z.number(),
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
    async ({ year }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      const reportYear = year ?? new Date().getUTCFullYear();
      const runId = newReportRunId();

      // Record the run before starting the Workflow, so a status call that
      // arrives first still finds the row instead of "no such report".
      try {
        await insertQueuedReport(tenant, runId, reportYear);
      } catch (error) {
        console.error(
          `[reports] could not record ${runId}: ${error instanceof Error ? error.message : "unknown error"}`,
        );
        return textResult(
          "The report could not be recorded, so nothing was started. This is usually a temporary database problem; try again in a moment.",
          true,
        );
      }

      try {
        await env.SALES_REPORT_WORKFLOW.create({
          id: runId,
          params: {
            ...tenantEnvelope(tenant, crypto.randomUUID()),
            year: reportYear,
          },
        });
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
        return textResult(
          `The report run ${runId} was recorded, but the background job could not start, so nothing will be read. Try again, or ask an admin to check the Workflow in the Cloudflare dashboard.`,
          true,
        );
      }

      const note = `Run ${runId} started for ${reportYear}. Follow it with get_report_status; an admin approves it with approve_report.`;
      return {
        content: [{ type: "text" as const, text: note }],
        structuredContent: {
          runId,
          year: reportYear,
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
      const summary = parseSummary(report.summary);

      return {
        content: [{ type: "text" as const, text: reportStatusText(report, workflow) }],
        structuredContent: {
          runId: report.run_id,
          year: report.year,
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
    "approve_report",
    {
      title: "Approve and publish a sales report",
      description:
        "Publish a year-end sales report that is waiting for approval. Only an admin of the signed-in user's company may approve. " +
        "The Workflow checks again, just before publishing, that the approver is still an admin and that the person who started the run is still a member; if either right is gone, nothing is published and the run is marked refused.",
      inputSchema: z.object({
        runId: z
          .string()
          .min(1)
          .max(100)
          .describe("The run ID of a report that is waiting for approval."),
      }),
      outputSchema: z.object({
        runId: z.string(),
        approvedBy: z.string(),
        note: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ runId }) => {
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
  );
}

/** jsonb arrives parsed from `pg`, but a string is accepted too. */
function parseSummary(value: ReportSummary | string | null): ReportSummary | null {
  if (!value) {
    return null;
  }
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as ReportSummary;
    } catch {
      return null;
    }
  }
  return value;
}

// Re-exported for tests that want the shaped report types.
export type { MonthlyTotal, NamedTotal, ReportSummary };
