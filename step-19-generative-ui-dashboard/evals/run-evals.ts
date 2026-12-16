/**
 * The eval set: 30 realistic prompts, run in two parts.
 *
 *   npm run evals            part A, choice only: the tool definitions come
 *                            from the server's tools/list, and each prompt is
 *                            sent to the Claude API to see which tool (and
 *                            arguments) the model chooses. Nothing runs.
 *
 *   npm run evals -- --live  part B, read-only prompts only: the server is
 *                            attached through the Claude API's MCP connector,
 *                            so the tools really run. It returns no widgets,
 *                            so widgets are checked in the manual pass.
 *
 * Both parts need ANTHROPIC_API_KEY (in the environment or in .dev.vars), and
 * part A also needs MCP_EVAL_TOKEN, an access token for the deployment (or a
 * saved evals/tools.json). No key: the manual pass replaces it - see NOTES.md
 * and docs/quratulain-zero-cost-ai-workflow.md.
 *
 * Step 19 adds a second set, the 20 dashboard intents:
 *
 *   npm run evals -- --dataset evals/dashboard-prompts.json
 *
 * It checks that each prompt picks the right intent (and month or limit) and
 * therefore the dashboard or KPI widget. Widgets themselves are checked in the
 * manual pass, because only a real client draws them.
 *
 * The results table is written to evals/results-<date>.md.
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEV_VARS = join(ROOT, ".dev.vars");

/**
 * The prompt set: the step 17 set by default, or another file with
 * `--dataset evals/dashboard-prompts.json`.
 */
function datasetPath(): string {
  const index = process.argv.indexOf("--dataset");
  const chosen = index >= 0 ? process.argv[index + 1] : undefined;
  return chosen ? join(ROOT, chosen) : join(ROOT, "evals", "prompts.json");
}

const SERVER_URL =
  process.env.MCP_EVAL_URL ??
  "https://learn-mcp-step-19.amna-build-mcp.workers.dev/mcp";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";
const MODEL = process.env.EVAL_MODEL ?? "claude-sonnet-4-5";

/** Tools that only read; part B runs nothing else. */
const READ_ONLY = new Set([
  "describe_schema",
  "compare_designs",
  "answer_business_question",
  "list_orders",
  "get_sales_summary",
  "find_products",
  "best_customers",
  "top_products",
  "list_company_members",
  "get_company_settings",
  "list_my_companies",
  "search_sales_policy",
  "get_import_status",
  "get_report_status",
  "list_recent_events",
  "view_draft",
  "open_order_form",
  "open_dashboard",
  "get_kpi_cards",
]);

interface EvalCase {
  id: string;
  prompt: string;
  expect: {
    tool: string;
    arguments?: Record<string, unknown>;
    widget?: string | null;
  };
}

interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  _meta?: { ui?: { resourceUri?: string } };
}

interface ToolUse {
  name: string;
  input: Record<string, unknown>;
}

/** One line of the results table. */
interface Row {
  id: string;
  prompt: string;
  expected: string;
  chosen: string;
  argumentsOk: boolean;
  widget: string;
  widgetOk: boolean;
  result: "pass" | "partial" | "fail" | "not run";
}

/** A setting from the environment or from .dev.vars (never printed). */
async function secret(name: string): Promise<string | undefined> {
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) return fromEnv;

  try {
    const contents = await readFile(DEV_VARS, "utf8");
    for (const line of contents.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const separator = trimmed.indexOf("=");
      if (separator < 1 || trimmed.slice(0, separator).trim() !== name) continue;
      const value = trimmed.slice(separator + 1).trim().replace(/^["']|["']$/g, "");
      if (value) return value;
    }
  } catch {
    // No .dev.vars: the caller says what is missing.
  }

  return undefined;
}

/** The tool list, from the deployment or from a saved copy. */
async function loadTools(): Promise<ToolDefinition[]> {
  const token = process.env.MCP_EVAL_TOKEN?.trim();

  if (token) {
    const response = await fetch(SERVER_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "evals",
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });

    const text = await response.text();
    const payload = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .join("");
    const body = JSON.parse(payload || text) as {
      result?: { tools?: ToolDefinition[] };
    };

    if (!body.result?.tools) {
      throw new Error(`tools/list returned no tools (HTTP ${response.status})`);
    }
    return body.result.tools;
  }

  try {
    return JSON.parse(await readFile(join(ROOT, "evals", "tools.json"), "utf8")) as ToolDefinition[];
  } catch {
    throw new Error(
      "No tool definitions: set MCP_EVAL_TOKEN (an access token for the deployment) or save tools/list as evals/tools.json.",
    );
  }
}

/** One Messages API call; returns the tool uses in the answer. */
async function ask(input: {
  apiKey: string;
  prompt: string;
  tools?: ToolDefinition[];
  withServer?: boolean;
  token?: string;
}): Promise<ToolUse[]> {
  const body: Record<string, unknown> = {
    model: MODEL,
    max_tokens: 500,
    messages: [{ role: "user", content: input.prompt }],
  };

  if (input.tools) {
    body.tools = input.tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      input_schema: tool.inputSchema ?? { type: "object", properties: {} },
    }));
  }

  if (input.withServer) {
    // The MCP connector: the server's own tools arrive from the connector,
    // so no tools are sent, and only read-only prompts are used.
    body.mcp_servers = [
      {
        type: "url",
        url: SERVER_URL,
        name: "stockroom",
        authorization_token: input.token,
      },
    ];
  }

  const response = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": input.apiKey,
      "anthropic-version": API_VERSION,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(
      `Claude API answered ${response.status}: ${(await response.text()).slice(0, 300)}`,
    );
  }

  const answer = (await response.json()) as {
    content?: Array<{ type: string; name?: string; input?: Record<string, unknown> }>;
  };

  // Tool calls are structured content blocks; never parse them out of text.
  return (answer.content ?? [])
    .filter((block) => block.type === "tool_use")
    .map((block) => ({ name: block.name ?? "", input: block.input ?? {} }));
}

/** Whether every expected argument is present with the expected value. */
function argumentsMatch(
  expected: Record<string, unknown> | undefined,
  actual: Record<string, unknown>,
): boolean {
  if (!expected) return true;
  return Object.entries(expected).every(
    ([key, value]) => JSON.stringify(actual[key]) === JSON.stringify(value),
  );
}

/** The widget a tool result would open, from the tool's own metadata. */
function widgetFor(tools: ToolDefinition[], tool: string): string {
  return tools.find((entry) => entry.name === tool)?._meta?.ui?.resourceUri ?? "";
}

function table(rows: Row[]): string {
  const lines = [
    "| Case | Prompt | Expected tool | Chosen tool | Args | Widget | Result |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const row of rows) {
    const prompt = row.prompt.replace(/\|/g, "\\|").slice(0, 60);
    lines.push(
      `| ${row.id} | ${prompt} | ${row.expected} | ${row.chosen || "-"} | ${row.argumentsOk ? "ok" : "no"} | ${row.widgetOk ? "ok" : row.widget || "-"} | ${row.result} |`,
    );
  }

  const passed = rows.filter((row) => row.result === "pass").length;
  const counted = rows.filter((row) => row.result !== "not run").length;
  lines.push("", `**${passed} of ${counted} passed.**`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const apiKey = await secret("ANTHROPIC_API_KEY");
  if (!apiKey) {
    console.error(
      [
        "No ANTHROPIC_API_KEY in the environment or .dev.vars.",
        "Without API credits, do the manual pass instead: run the 30 prompts in claude.ai and ChatGPT,",
        "record pass or fail for each in evals/, and say so in NOTES.md.",
      ].join("\n"),
    );
    process.exitCode = 2;
    return;
  }

  const dataset = datasetPath();
  const cases = JSON.parse(await readFile(dataset, "utf8")) as EvalCase[];
  const live = process.argv.includes("--live");
  const token = process.env.MCP_EVAL_TOKEN?.trim();
  const tools = live ? [] : await loadTools();
  const rows: Row[] = [];

  for (const testCase of cases) {
    if (live && !READ_ONLY.has(testCase.expect.tool)) {
      rows.push({
        id: testCase.id,
        prompt: testCase.prompt,
        expected: testCase.expect.tool,
        chosen: "",
        argumentsOk: false,
        widget: "",
        widgetOk: false,
        result: "not run",
      });
      continue;
    }

    const uses = await ask({
      apiKey,
      prompt: testCase.prompt,
      tools: live ? undefined : tools,
      withServer: live,
      token,
    });

    const chosen = uses[0];
    const argumentsOk = chosen
      ? argumentsMatch(testCase.expect.arguments, chosen.input)
      : false;
    const widget = chosen ? widgetFor(tools, chosen.name) : "";
    // Widgets are only visible in a real client, so part B records them as
    // unchecked instead of claiming they passed.
    const widgetOk = live
      ? false
      : (testCase.expect.widget ?? "") === widget;
    const toolOk = chosen?.name === testCase.expect.tool;

    rows.push({
      id: testCase.id,
      prompt: testCase.prompt,
      expected: testCase.expect.tool,
      chosen: chosen?.name ?? "",
      argumentsOk,
      widget,
      widgetOk,
      result: toolOk && argumentsOk ? (widgetOk || live ? "pass" : "partial") : "fail",
    });
  }

  const report = table(rows);
  const name = dataset.includes("dashboard") ? "dashboard-results" : "results";
  const file = join(
    ROOT,
    "evals",
    `${name}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.md`,
  );
  await writeFile(file, `# Eval results (${live ? "live" : "choice only"})\n\n${report}\n`);
  console.log(report);
  console.log(`\nSaved to ${file}`);
}

await main();
