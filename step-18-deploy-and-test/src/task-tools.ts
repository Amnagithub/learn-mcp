import { env } from "cloudflare:workers";
import {
  McpServer,
  MissingRequiredClientCapabilityError,
  ProtocolError,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  isFinished,
  readReport,
  reportRange,
  reportSummaryText,
  SCOPE_EVENT,
  setReportState,
  type ReportRow,
} from "./sales-report";
import { requireTenant, tenantEnvelope, type TenantContext } from "./tenant";

/**
 * The MCP Tasks extension (`io.modelcontextprotocol/tasks`), as a thin face
 * over the step 13 Workflow.
 *
 * A task is one Workflow run: the task ID is the run ID. That is the whole
 * design. Because the Workflow instance is durable and any copy of the Worker
 * can read it, `tasks/get` from another copy still answers, and a task
 * survives the client restarting. No task state is kept in memory.
 *
 * The server advertises the extension in its capabilities, and each client
 * request says whether it supports it. A server must never return a task to a
 * client that did not ask for one, so the tool checks the per-request
 * capability before answering with a task handle.
 *
 * Every task request is checked twice: the company comes from the verified
 * token (readReport is scoped to it), and the user must own the task, or be an
 * admin for a cancel. A guessed ID from another company reads as "not found",
 * the same answer a missing one gets.
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** The extension's capability key inside the per-request client capabilities. */
const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";

/** A week: the longest a run waits for an approval. */
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Suggested polling: fast enough to feel live, slow enough not to hammer. */
export const TASK_POLL_INTERVAL_MS = 2_000;

/** The key of the elicitation in an `input_required` task. Unique per task. */
export const SCOPE_INPUT_KEY = "confirm-report-scope";

export type TaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface WorkflowStatusView {
  status: string;
  error?: { name: string; message: string };
  output?: unknown;
}

export interface DetailedTaskView {
  [key: string]: unknown;
  resultType?: "complete";
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

/**
 * Whether this request's client declared the Tasks extension.
 *
 * Capabilities are per request, not per connection: a client may support
 * tasks in one call and not in another, so this reads the envelope of the
 * call being answered.
 */
export function clientHasTasks(envelope: unknown): boolean {
  if (!envelope || typeof envelope !== "object") {
    return false;
  }

  const capabilities = (envelope as Record<string, unknown>)[
    CLIENT_CAPABILITIES_KEY
  ] as { extensions?: Record<string, unknown> } | undefined;

  return Boolean(capabilities?.extensions?.[TASKS_EXTENSION]);
}

/** The -32021 error the spec requires for a client that did not opt in. */
export function requireTasksCapability(envelope: unknown): void {
  if (clientHasTasks(envelope)) {
    return;
  }

  throw new MissingRequiredClientCapabilityError({
    requiredCapabilities: {
      extensions: { [TASKS_EXTENSION]: {} },
    },
  });
}

/** The error for a task that does not exist, or is not the caller's. */
function taskNotFound(): ProtocolError {
  return new ProtocolError(-32602, "Failed to retrieve task: Task not found");
}

/**
 * The task view of one report, as `tasks/get` answers it.
 *
 * This is a pure mapping from the stored report and the Workflow's status, so
 * every lifecycle state can be tested without a Workflow, a database or a
 * client:
 *
 *   queued / reading / awaiting approval  -> working
 *   awaiting the size confirmation       -> input_required
 *   published, refused or expired        -> completed (with the result)
 *   cancelled                            -> cancelled
 *   failed, or an errored Workflow        -> failed (with the error)
 */
export function taskView(
  report: ReportRow,
  workflow: WorkflowStatusView | null,
): DetailedTaskView {
  const base = {
    taskId: report.run_id,
    createdAt: report.created_at,
    lastUpdatedAt: report.updated_at ?? report.created_at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };

  if (report.status === "awaiting_scope") {
    return {
      ...base,
      status: "input_required",
      statusMessage: "Waiting for you to confirm the report's size.",
      inputRequests: scopeInputRequests(report),
    };
  }

  if (report.status === "cancelled") {
    return {
      ...base,
      status: "cancelled",
      statusMessage: report.error ?? "The task was cancelled.",
    };
  }

  if (report.status === "published") {
    return {
      ...base,
      status: "completed",
      statusMessage: "The report is published.",
      result: reportResult(report),
    };
  }

  if (report.status === "refused" || report.status === "expired") {
    return {
      ...base,
      status: "completed",
      statusMessage: report.error ?? "The report ended without publishing.",
      result: {
        content: [
          {
            type: "text" as const,
            text: report.error ?? `Report ${report.run_id} ended without publishing.`,
          },
        ],
        isError: true,
      },
    };
  }

  if (report.status === "failed" || workflow?.status === "errored") {
    return {
      ...base,
      status: "failed",
      statusMessage: report.error ?? workflow?.error?.message ?? "The report failed.",
      error: {
        code: -32603,
        message:
          report.error ?? workflow?.error?.message ?? "The report failed.",
      },
    };
  }

  // queued, reading, awaiting approval or approved: still working.
  const stage: Record<string, string> = {
    queued: "Queued; the run has not started reading yet.",
    reading: "Reading the orders and building the report.",
    awaiting_approval:
      "The report is ready and waits for an admin's approval (approve_report).",
    approved: "Approved; the publish step is re-checking who may publish.",
  };

  return {
    ...base,
    status: "working",
    statusMessage: stage[report.status] ?? report.current_step,
  };
}

/**
 * The form shown while a multi-year report waits.
 *
 * It states the real size (counted by the Workflow, not guessed) so the person
 * decides with the cost in front of them. The key never changes for a task, so
 * a client can deduplicate repeated polls.
 */
export function scopeInputRequests(
  report: Pick<ReportRow, "year" | "through_year" | "scope_orders">,
): Record<string, unknown> {
  const through = report.through_year ?? report.year;
  const orders = report.scope_orders ?? 0;

  return {
    [SCOPE_INPUT_KEY]: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message:
          `This report covers ${orders} order(s) from ${report.year} to ${through}, ` +
          "which is more than one year. Reading them all may take a while. Run it?",
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "boolean",
              title: "Run the report",
              description:
                "Accept to read the orders and build the report; decline to cancel it.",
            },
          },
          required: ["confirm"],
        },
      },
    },
  };
}

/** The finished tool result a completed task carries. */
function reportResult(report: ReportRow): unknown {
  const summary = report.summary;

  return {
    content: [
      {
        type: "text" as const,
        text: summary
          ? reportSummaryText(summary)
          : `Report ${report.run_id} for ${reportRange(report)} is published.`,
      },
    ],
    structuredContent: {
      runId: report.run_id,
      year: report.year,
      throughYear: report.through_year ?? report.year,
      status: report.status,
      totals: {
        orders: report.total_orders,
        units: report.total_units,
        revenue: report.total_revenue,
      },
      summary,
    },
  };
}

/**
 * Whether this caller may answer or cancel a task.
 *
 * The company is already checked by the read. Within it, answering is for the
 * person who started the task, while cancelling is also for an admin: a
 * colleague must not push someone's report on, but an admin must be able to
 * stop work that a departed employee left running.
 */
export function mayManageTask(
  report: Pick<ReportRow, "requested_by">,
  tenant: Pick<TenantContext, "userId" | "role">,
  action: "update" | "cancel",
): boolean {
  if (report.requested_by === tenant.userId) {
    return true;
  }
  return action === "cancel" && tenant.role === "admin";
}

/** Where a task lookup reads the run. Injected so tests need no database. */
export interface TaskLookup {
  readReport(tenant: TenantContext, taskId: string): Promise<ReportRow | null>;
}

/**
 * One task the caller may act on, or the spec's error.
 *
 * `readReport` filters by the caller's company, so another company's run ID is
 * indistinguishable from a missing one. That is deliberate: an error that said
 * "belongs to another company" would confirm the ID exists. A task the company
 * can see is then checked against the caller for the action: answering is for
 * the person who started it, cancelling also for an admin.
 *
 * `lookup` is injectable so tests need no database.
 */
export async function taskForCaller(
  taskId: string,
  tenant: TenantContext,
  action: "get" | "update" | "cancel",
  lookup: TaskLookup = { readReport },
): Promise<ReportRow> {
  const report = await lookup.readReport(tenant, taskId);

  if (!report) {
    throw taskNotFound();
  }

  if (action !== "get" && !mayManageTask(report, tenant, action)) {
    throw new ProtocolError(
      -32602,
      action === "update"
        ? "Only the user who started this task can answer it."
        : "Only the user who started this task or an admin may cancel it.",
    );
  }

  return report;
}

/** The Workflow's own status, or null when the instance cannot be reached. */
export async function workflowStatus(
  runId: string,
): Promise<WorkflowStatusView | null> {
  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
    return await instance.status();
  } catch {
    return null;
  }
}

/**
 * Stops a run for good: terminate the Workflow, then record why.
 *
 * Terminating first means a cancelled task cannot publish in the gap between
 * the status read and the write. Both calls are safe to repeat.
 */
export async function cancelReportRun(
  tenant: TenantContext,
  report: Pick<ReportRow, "run_id" | "status">,
  reason: string = `Cancelled by user ${tenant.userId}.`,
): Promise<void> {
  if (!isFinished(report.status)) {
    try {
      const instance = await env.SALES_REPORT_WORKFLOW.get(report.run_id);
      await instance.terminate();
    } catch {
      // Already finished or never started: the status write below still
      // records the outcome, and there is no running work to stop.
    }
  }

  await setReportState(tenant, report.run_id, "cancelled", "cancelled", reason);
}

// ---------------------------------------------------------------------------
// The wire shapes.
//
// The SDK carries the Tasks extension's schemas as types but has no runtime for
// them (they are 2025-11-25 vocabulary kept for interoperability). Registering
// the methods with explicit schemas is the supported way to serve them: the
// server validates the params and the era gate lets the extension's method
// names through.
// ---------------------------------------------------------------------------

const taskIdParams = z.object({
  taskId: z.string().min(1).max(100),
});

const detailedTaskResult = z.looseObject({
  resultType: z.literal("complete").optional(),
  taskId: z.string(),
  status: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
  statusMessage: z.string().optional(),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  ttlMs: z.number().nullable(),
  pollIntervalMs: z.number().optional(),
  inputRequests: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

const updateParams = z.object({
  taskId: z.string().min(1).max(100),
  inputResponses: z.record(z.string(), z.unknown()).optional(),
});

const ackResult = z.looseObject({
  resultType: z.literal("complete").optional(),
});

/** One bare elicitation response, as the client sends it. */
const elicitationResponse = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Registers the extension's capability and its three methods on the server.
 *
 * `registerCapabilities` adds the extension to what `server/discover` reports,
 * so a client knows before calling that the server can return tasks.
 */
export function registerTaskMethods(server: McpServer): void {
  server.server.registerCapabilities({
    extensions: { [TASKS_EXTENSION]: {} },
  });

  server.server.setRequestHandler(
    "tasks/get",
    { params: taskIdParams, result: detailedTaskResult },
    async (params, ctx) => {
      requireTasksCapability(ctx.mcpReq.envelope);

      const tenant = requireTenant();
      const report = await taskForCaller(params.taskId, tenant, "get");

      return taskView(report, await workflowStatus(report.run_id));
    },
  );

  server.server.setRequestHandler(
    "tasks/update",
    { params: updateParams, result: ackResult },
    async (params, ctx) => {
      requireTasksCapability(ctx.mcpReq.envelope);

      const tenant = requireTenant();
      const report = await taskForCaller(params.taskId, tenant, "update");

      // Unknown keys, and answers to a question that is no longer open, are
      // ignored: the spec asks servers to be tolerant here, because a client
      // may answer from a stale poll.
      const response = params.inputResponses?.[SCOPE_INPUT_KEY];
      if (report.status !== "awaiting_scope" || response === undefined) {
        return { resultType: "complete" as const };
      }

      const parsed = elicitationResponse.safeParse(response);
      const confirmed =
        parsed.success &&
        parsed.data.action === "accept" &&
        parsed.data.content?.confirm === true;

      try {
        const instance = await env.SALES_REPORT_WORKFLOW.get(report.run_id);
        await instance.sendEvent({
          type: SCOPE_EVENT,
          payload: {
            ...tenantEnvelope(tenant, crypto.randomUUID()),
            confirmed,
          },
        });
      } catch {
        throw new ProtocolError(
          -32603,
          "The answer could not be delivered to the run. Check the task again and retry.",
        );
      }

      return { resultType: "complete" as const };
    },
  );

  server.server.setRequestHandler(
    "tasks/cancel",
    { params: taskIdParams, result: ackResult },
    async (params, ctx) => {
      requireTasksCapability(ctx.mcpReq.envelope);

      const tenant = requireTenant();
      const report = await taskForCaller(params.taskId, tenant, "cancel");

      await cancelReportRun(tenant, report);
      return { resultType: "complete" as const };
    },
  );
}
