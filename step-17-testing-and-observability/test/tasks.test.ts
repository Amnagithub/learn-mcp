import { describe, expect, it } from "vitest";
import { scopeAnswerRefusal } from "../src/publish-authority";
import type { ReportRow } from "../src/sales-report";
import {
  SCOPE_INPUT_KEY,
  TASKS_EXTENSION,
  clientHasTasks,
  mayManageTask,
  scopeInputRequests,
  taskForCaller,
  taskView,
  type TaskLookup,
} from "../src/task-tools";

const REPORT: ReportRow = {
  run_id: "RPT-1",
  year: 2026,
  through_year: 2027,
  status: "awaiting_scope",
  current_step: "awaiting_scope",
  requested_by: "user-a",
  approved_by: null,
  scope_orders: 48,
  summary: null,
  total_orders: 0,
  total_units: 0,
  total_revenue: "0.00",
  error: null,
  created_at: "2026-12-15T00:00:00Z",
  updated_at: "2026-12-15T00:01:00Z",
  published_at: null,
};

const TENANT = {
  userId: "user-a",
  organizationId: "org-a",
  role: "admin" as const,
  tier: "shared" as const,
  databaseBinding: "HYPERDRIVE",
};

const ENVELOPE_WITH_TASKS = {
  "io.modelcontextprotocol/clientCapabilities": {
    extensions: { [TASKS_EXTENSION]: {} },
  },
};

describe("declaring the Tasks extension", () => {
  it("is read per request from the client capabilities", () => {
    expect(clientHasTasks(ENVELOPE_WITH_TASKS)).toBe(true);
    expect(clientHasTasks({})).toBe(false);
    expect(clientHasTasks(undefined)).toBe(false);
    // A client that supports other extensions but not Tasks gets a plain call.
    expect(
      clientHasTasks({
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: { "io.modelcontextprotocol/apps": {} },
        },
      }),
    ).toBe(false);
  });
});

describe("mapping a report to a task", () => {
  it("answers input_required while a multi-year report waits", () => {
    const view = taskView(REPORT, { status: "waiting" });

    expect(view.status).toBe("input_required");
    const request = view.inputRequests?.[SCOPE_INPUT_KEY] as {
      method: string;
      params: { message: string; requestedSchema: { properties: object } };
    };
    expect(request.method).toBe("elicitation/create");
    expect(request.params.message).toContain("48 order(s)");
    expect(request.params.message).toContain("2026 to 2027");
    expect(request.params.requestedSchema.properties).toHaveProperty("confirm");
  });

  it("answers working while the run reads or waits for approval", () => {
    expect(taskView({ ...REPORT, status: "reading" }, { status: "running" }).status).toBe(
      "working",
    );

    const waiting = taskView(
      { ...REPORT, status: "awaiting_approval" },
      { status: "waiting" },
    );
    expect(waiting.status).toBe("working");
    expect(waiting.statusMessage).toContain("approve_report");
  });

  it("answers completed with the report's tool result when published", () => {
    const published = taskView(
      {
        ...REPORT,
        status: "published",
        total_orders: 2,
        total_units: 3,
        total_revenue: "400.00",
        summary: {
          year: 2026,
          throughYear: 2027,
          months: [],
          topProducts: [],
          topCustomers: [],
          totals: { orders: 2, units: 3, revenue: "400.00" },
        },
      },
      { status: "complete" },
    );

    expect(published.status).toBe("completed");
    const result = published.result as {
      content: { type: string; text: string }[];
      structuredContent: { totals: { revenue: string } };
    };
    expect(result.content[0]?.text).toContain("400.00");
    expect(result.structuredContent.totals.revenue).toBe("400.00");
  });

  it("answers completed with isError when the run refused or expired", () => {
    // A business refusal is a finished tool result, not a protocol failure:
    // the spec reserves 'failed' for JSON-RPC errors.
    const refused = taskView(
      { ...REPORT, status: "refused", error: "The approver is no longer an admin." },
      { status: "complete" },
    );

    expect(refused.status).toBe("completed");
    expect((refused.result as { isError?: boolean }).isError).toBe(true);
  });

  it("answers failed with the reason when the run errored", () => {
    const view = taskView(
      { ...REPORT, status: "reading" },
      { status: "errored", error: { name: "Error", message: "Neon timeout" } },
    );

    expect(view.status).toBe("failed");
    expect(view.statusMessage).toContain("Neon timeout");
    expect(view.error).toMatchObject({ message: "Neon timeout" });
  });

  it("answers cancelled for a cancelled run", () => {
    const view = taskView(
      { ...REPORT, status: "cancelled", error: "Cancelled by user user-a." },
      { status: "terminated" },
    );

    expect(view.status).toBe("cancelled");
    expect(view.statusMessage).toContain("Cancelled");
  });

  it("gives every answer the same handle and polling fields", () => {
    const view = taskView(REPORT, null);

    expect(view.taskId).toBe("RPT-1");
    expect(view.createdAt).toBe("2026-12-15T00:00:00Z");
    expect(view.lastUpdatedAt).toBe("2026-12-15T00:01:00Z");
    expect(view.ttlMs).toBeGreaterThan(0);
    expect(view.pollIntervalMs).toBeGreaterThanOrEqual(1000);
  });

  it("names the real size in the form, from the stored count", () => {
    const requests = scopeInputRequests({
      year: 2025,
      through_year: 2027,
      scope_orders: 123,
    });
    const request = requests[SCOPE_INPUT_KEY] as { params: { message: string } };

    expect(request.params.message).toContain("123 order(s)");
    expect(request.params.message).toContain("2025 to 2027");
  });
});

describe("who may act on a task", () => {
  it("lets the starter answer and cancel", () => {
    expect(mayManageTask(REPORT, TENANT, "update")).toBe(true);
    expect(mayManageTask(REPORT, TENANT, "cancel")).toBe(true);
  });

  it("does not let a colleague answer or cancel someone else's task", () => {
    const colleague = { ...TENANT, userId: "user-b", role: "member" as const };

    expect(mayManageTask(REPORT, colleague, "update")).toBe(false);
    expect(mayManageTask(REPORT, colleague, "cancel")).toBe(false);
  });

  it("lets an admin cancel, but not answer, another user's task", () => {
    const admin = { ...TENANT, userId: "user-c", role: "admin" as const };

    expect(mayManageTask(REPORT, admin, "cancel")).toBe(true);
    expect(mayManageTask(REPORT, admin, "update")).toBe(false);
  });
});

describe("a task ID from another company", () => {
  // readReport filters by the caller's company in SQL, so this fake mimics
  // exactly that: the other company's row is simply not returned.
  const lookup: TaskLookup = {
    readReport: async (_tenant, taskId) =>
      taskId === "RPT-foreign" ? null : REPORT,
  };

  it("is refused by tasks/get", async () => {
    await expect(
      taskForCaller("RPT-foreign", TENANT, "get", lookup),
    ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("Task not found") });
  });

  it("is refused by tasks/cancel, even for an admin", async () => {
    const admin = { ...TENANT, userId: "user-c", role: "admin" as const };

    await expect(
      taskForCaller("RPT-foreign", admin, "cancel", lookup),
    ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("Task not found") });
  });

  it("answers the same as a task that never existed", async () => {
    const missing = { readReport: async () => null };

    const foreign = await taskForCaller("RPT-foreign", TENANT, "get", lookup).catch(
      (error: Error) => error.message,
    );
    const never = await taskForCaller("RPT-never", TENANT, "get", missing).catch(
      (error: Error) => error.message,
    );

    expect(foreign).toBe(never);
  });
});

describe("the answer to the size confirmation", () => {
  const params = { orgId: "org-a", userId: "user-a" };
  const answer = {
    orgId: "org-a",
    userId: "user-a",
    requestId: "req-1",
    confirmed: true,
  };

  it("continues when the starter accepted and is still a member", () => {
    expect(scopeAnswerRefusal({ params, answer, responder: "member" })).toBeNull();
  });

  it("cancels when the starter was removed while the task waited", () => {
    expect(
      scopeAnswerRefusal({ params, answer, responder: null }),
    ).toMatch(/no longer a member/);
  });

  it("cancels when the answer comes from another user", () => {
    expect(
      scopeAnswerRefusal({
        params,
        answer: { ...answer, userId: "user-b" },
        responder: "admin",
      }),
    ).toMatch(/Only the person who started/);
  });

  it("cancels when the answer names another company", () => {
    expect(
      scopeAnswerRefusal({
        params,
        answer: { ...answer, orgId: "org-b" },
        responder: "admin",
      }),
    ).toMatch(/different company/);
  });

  it("cancels when the starter declined", () => {
    expect(
      scopeAnswerRefusal({ params, answer: { ...answer, confirmed: false }, responder: "admin" }),
    ).toMatch(/declined/);
  });
});
