import type { McpServer } from "@modelcontextprotocol/server";
import { ensureCheckoutUrl, reserveUsage, upgradeLinksShown } from "./billing";
import { limitMessage, type UsageCounts } from "./plans";
import { requireTenant } from "./tenant";

/**
 * The plan check that wraps every tool.
 *
 * It is installed once, on the server object, before any tool registers: from
 * then on `server.registerTool(...)` registers a checked tool. That is the
 * point - a tool cannot forget the check, because the check is not in the tool.
 * A new tool gets it by being a tool.
 *
 * The model, the widget and the client are all outside the trust boundary, so
 * none of them is asked whether a call may run. The server asks the company's
 * meter (a Durable Object, so the answer is exact under a burst) and refuses
 * with a message the model can act on: the limit, the reset date, and where an
 * admin can upgrade.
 */

/** Tools that must work even when the plan is exhausted: the way out. */
const EXEMPT = new Set(["get_my_plan", "upgrade_plan"]);

/** Tools whose real work is one durable report run. */
const REPORT_TOOLS = new Set(["start_sales_report", "generate_sales_report"]);

/** Tools that read the document index, which costs an embedding each time. */
const SEARCH_TOOLS = new Set(["search_sales_policy", "find_products"]);

/** Tools that write many order rows at once. */
const IMPORT_TOOLS = new Set(["bulk_import_orders"]);

/**
 * What one call costs against the plan.
 *
 * Every call is one tool call. The few tools that do expensive work add the
 * metric the work belongs to, so the limits protect the things that actually
 * cost money: a report run reads a year of orders, a search pays for an
 * embedding, an import writes a row per line.
 *
 * The import's row count is estimated from the CSV before it is parsed. An
 * over-estimate only means an import is refused a little early, which is the
 * safe direction; the exact count is checked again when the rows are written.
 */
export function costOf(name: string, args: Record<string, unknown>): UsageCounts {
  const cost: UsageCounts = { tool_calls: 1 };

  if (REPORT_TOOLS.has(name)) cost.report_runs = 1;
  if (SEARCH_TOOLS.has(name)) cost.searches = 1;

  if (IMPORT_TOOLS.has(name) && typeof args.csv === "string") {
    const rows = args.csv
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length - 1; // minus the header
    cost.import_rows = Math.max(0, rows);
  }

  return cost;
}

/** The tool result for a call the plan does not allow. Recoverable, not a crash. */
async function overLimit(verdict: {
  plan: Parameters<typeof limitMessage>[0]["plan"];
  period: string;
  used: UsageCounts;
  blocked: keyof UsageCounts | null;
}): Promise<{ isError: true; content: { type: "text"; text: string }[] }> {
  const tenant = requireTenant();
  const metric = verdict.blocked ?? "tool_calls";

  // A member cannot upgrade, so the link is offered to an admin only; for a
  // member the message says who to ask instead.
  const upgrade =
    tenant.role === "admin" && upgradeLinksShown()
      ? await ensureCheckoutUrl(tenant, "pro")
      : null;

  const text = limitMessage({
    plan: verdict.plan,
    metric,
    used: verdict.used[metric] ?? 0,
    limit: verdict.plan.limits[metric],
    period: verdict.period,
    upgradeUrl: upgrade?.url ?? null,
  });

  return { isError: true, content: [{ type: "text", text }] };
}

type ToolConfig = object;

export type ToolCallback = (
  args: Record<string, unknown>,
  ctx: unknown,
) => Promise<unknown>;

type Register = (
  name: string,
  config: ToolConfig,
  callback: ToolCallback,
) => unknown;

/**
 * Wraps one tool callback with the plan check.
 *
 * Exported so the check can be tested without speaking MCP: the test calls the
 * wrapped callback directly, inside a tenant, and watches the meter refuse.
 */
export function gatedCallback(
  name: string,
  callback: ToolCallback,
): ToolCallback {
  if (EXEMPT.has(name)) return callback;

  return async (args, ctx) => {
    const tenant = requireTenant();
    const verdict = await reserveUsage(tenant, costOf(name, args ?? {}));

    if (!verdict.allowed) {
      return overLimit(verdict);
    }

    return callback(args, ctx);
  };
}

/**
 * Replaces `server.registerTool` with one that checks the plan first.
 *
 * The cast is needed because the SDK's method is generic over each tool's input
 * and output schemas, while the wrapper treats every tool the same: it checks
 * the plan, then calls the original callback with its own arguments unchanged.
 * The original method is still what registers, so schemas, annotations and
 * `_meta` reach the client exactly as written.
 */
export function installPlanGate(server: McpServer): void {
  const register = server.registerTool.bind(server) as unknown as Register;

  const gated: Register = (name, config, callback) =>
    register(name, config, gatedCallback(name, callback));

  (server as unknown as { registerTool: Register }).registerTool = gated;
}
