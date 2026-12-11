/**
 * The three read-only tools Prompt 6 adds: describe_schema,
 * answer_business_question and compare_designs.
 *
 * Each handler does the same three things in the same order: read the company
 * from the verified tenant, run fixed SQL with that company as a parameter, and
 * return a short text answer beside structured content. No handler accepts
 * SQL, a table name or a company id from the model.
 */
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { query, withDatabase } from "./db";
import {
  BUSINESS_QUESTION_IDS,
  COMPARE_QUESTION_IDS,
  COMPARISON_FACTS_SQL,
  FLAT_SQL,
  QUESTION_CHOICES,
  QUESTION_SPECS,
  SCHEMA_COLUMNS_SQL,
  SCHEMA_CONSTRAINTS_SQL,
  SCHEMA_COUNTS_SQL,
  answerText,
  buildComparisonChecks,
  comparisonAnomalies,
  comparisonText,
  describeTables,
  describeText,
  flatParams,
  missingAnswerInput,
  questionParams,
  type ComparisonFacts,
  type SalesRow,
  type SchemaColumnRow,
  type SchemaConstraintRow,
} from "./sales";
import { requireTenant } from "./tenant";

/** A row value after `pg` has parsed it. */
const rowSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);

const tableSchema = z.object({
  name: z.string(),
  columns: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
      nullable: z.boolean(),
      default: z.string().nullable(),
    }),
  ),
  primaryKey: z.array(z.string()),
  uniqueKeys: z.array(z.array(z.string())),
  foreignKeys: z.array(
    z.object({
      columns: z.array(z.string()),
      referencesTable: z.string(),
      referencesColumns: z.array(z.string()),
    }),
  ),
  rowCount: z.number(),
});

/**
 * A database failure is not the model's mistake, so the answer says what to
 * check instead of sending a raw driver message. The detail goes to the log,
 * where it is useful and where nothing is shown to the user.
 */
function databaseFailure(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);

  console.error(`[sales] database query failed: ${detail}`);

  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: "The sales database could not answer that. Check that DATABASE_URL is set for this Worker and that the migrations have run on its branch, then try again.",
      },
    ],
  };
}

export function registerSalesTools(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Explain how this company's sales data is organized: the tables, their columns, primary and foreign keys, and how many rows the company has in each. Use this when the user asks about the database design, what a table holds, or why the normalized design is better than the spreadsheet. It describes the design, not individual records.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(tableSchema),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const tenant = requireTenant();

      try {
        const tables = await withDatabase(env, async (client) => {
          const columns = await client.query<SchemaColumnRow>(SCHEMA_COLUMNS_SQL);
          const constraints = await client.query<SchemaConstraintRow>(
            SCHEMA_CONSTRAINTS_SQL,
          );
          const counts = await client.query<Record<string, number>>(
            SCHEMA_COUNTS_SQL,
            [tenant.organizationId],
          );

          return describeTables(
            columns.rows,
            constraints.rows,
            counts.rows[0] ?? {},
          );
        });

        return {
          content: [
            {
              type: "text" as const,
              text: describeText(tables, tenant.organizationId),
            },
          ],
          structuredContent: {
            tables,
            note: "Row counts are for your company only. The flat spreadsheet the design replaced is staging.flat_sales; compare_designs shows the same question answered both ways.",
          },
        };
      } catch (error) {
        return databaseFailure(error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer a question about this company's sales by running one of the fixed, parameterized questions below. Use it for revenue over time, top products, best customers, category and city breakdowns, average order value, the largest orders, catalog price versus the price charged, or one customer's orders. Never ask for or run arbitrary SQL; pick the closest question.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTION_IDS)
          .describe(`The question to answer. One of: ${QUESTION_CHOICES}.`),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe(
            "How many rows for top_products, top_products_by_units, best_customers, largest_orders and customer_orders. From 1 to 20; defaults to 5. Ignored by the other questions.",
          ),
        customer: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "The customer's name, required only for customer_orders. Use best_customers first to get the exact name.",
          ),
      }),
      outputSchema: z.object({
        question: z.enum(BUSINESS_QUESTION_IDS),
        rows: z.array(rowSchema),
        rowCount: z.number(),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question, limit, customer }) => {
      const tenant = requireTenant();
      const problem = missingAnswerInput(question, customer);

      if (problem) {
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: problem }],
        };
      }

      try {
        const rows = await query<SalesRow>(
          env,
          QUESTION_SPECS[question].sql,
          questionParams(question, tenant.organizationId, {
            limit,
            customer: customer?.trim(),
          }),
        );

        return {
          content: [
            {
              type: "text" as const,
              text: answerText(question, rows, rows.length),
            },
          ],
          structuredContent: {
            question,
            rows,
            rowCount: rows.length,
            note: "Scoped to your company only. Amounts are in PKR.",
          },
        };
      } catch (error) {
        return databaseFailure(error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat sheet with the design",
      description:
        "Answer one sales question twice, once from the old flat spreadsheet (staging.flat_sales) and once from the normalized design, then report the measured differences and the anomalies the flat design causes. Use this when the user asks why normalization matters, why the old sheet disagreed with the database, or what the spreadsheet could not see. The flat side is the sample year; the design side is this company's data.",
      inputSchema: z.object({
        question: z
          .enum(COMPARE_QUESTION_IDS)
          .describe(
            "Which question to answer both ways: monthly_revenue, top_products, revenue_by_category, revenue_by_city or best_customers.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe(
            "How many rows for top_products and best_customers. From 1 to 20; defaults to 5.",
          ),
      }),
      outputSchema: z.object({
        question: z.enum(COMPARE_QUESTION_IDS),
        flat: z.array(rowSchema),
        normalized: z.array(rowSchema),
        checks: z.array(
          z.object({
            check: z.string(),
            flat: z.string(),
            normalized: z.string(),
            meaning: z.string(),
          }),
        ),
        anomalies: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question, limit }) => {
      const tenant = requireTenant();

      try {
        const result = await withDatabase(env, async (client) => {
          const flat = await client.query<SalesRow>(
            FLAT_SQL[question],
            flatParams(question, limit),
          );

          const normalized = await client.query<SalesRow>(
            QUESTION_SPECS[question].sql,
            questionParams(question, tenant.organizationId, { limit }),
          );

          const facts = await client.query<ComparisonFacts>(
            COMPARISON_FACTS_SQL,
            [tenant.organizationId],
          );

          return {
            flat: flat.rows,
            normalized: normalized.rows,
            facts: facts.rows[0],
          };
        });

        if (!result.facts) {
          throw new Error("the comparison query returned no row");
        }

        const checks = buildComparisonChecks(result.facts);
        const anomalies = comparisonAnomalies(question, result.facts);

        return {
          content: [
            {
              type: "text" as const,
              text: comparisonText(
                question,
                result.flat,
                result.normalized,
                checks,
                anomalies,
              ),
            },
          ],
          structuredContent: {
            question,
            flat: result.flat,
            normalized: result.normalized,
            checks,
            anomalies,
          },
        };
      } catch (error) {
        return databaseFailure(error);
      }
    },
  );
}
