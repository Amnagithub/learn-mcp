import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * This step's Worker. The typed config replaces `wrangler.jsonc`, and Vite
 * builds the code (see vite.config.ts).
 *
 * Resources created once for this step:
 *   npx cf d1 create --name learn-mcp-step-13-auth
 *   npx cf kv namespaces create --title learn-mcp-step-13-cache
 *   npx cf queues create --queue-name learn-mcp-step-13-order-imports
 *   npx cf queues create --queue-name learn-mcp-step-13-order-imports-dlq
 *
 * The Workflow (`learn-mcp-step-13-sales-report`) is declared in `exports`
 * below and created by the first deploy, not by a separate command.
 *
 * The Hyperdrive configs are not new: Neon's free plan allows ten branches per
 * project and this project is at that limit, so this step keeps step 09's branch
 * and its two Hyperdrive configs.
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-13",
    compatibilityDate: "2026-12-15",
    entrypoint: "src/index.ts",
    observability: {
      enabled: true,
    },
    env: {
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-13.amna-build-mcp.workers.dev",
      ),
      BETTER_AUTH_SECRET: bindings.secret(),

      HYPERDRIVE: bindings.hyperdrive({
        id: "5c8a1e366ab04e38a8e25bb52e7bf32f",
        dev: {
          connectionString:
            process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
            "postgres://placeholder:placeholder@127.0.0.1:5432/postgres",
        },
      }),

      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "ce86332cea4f4e6a83b42b3b2d1ff74d",
        dev: {
          connectionString:
            process.env
              .CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??
            "postgres://placeholder:placeholder@127.0.0.1:5432/postgres",
        },
      }),

      TENANT_KV: bindings.kv({
        id: "84188016cfea4db8b5760cebd081a81c",
      }),

      AI: bindings.ai(),

      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-13-auth",
        id: "fc1283c8-3053-472b-9065-cd455feca4e9",
      }),
      AUTH_SERVICE: bindings.durableObject({
        worker: "learn-mcp-step-13",
        exportName: "AuthService",
      }),

      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-13",
        exportName: "UserState",
      }),

      // Step 12: producer binding for the background order import queue.
      ORDER_IMPORTS_QUEUE: bindings.queue({ name: "learn-mcp-step-13-order-imports" }),

      // Step 13: the durable sales-report job. A tool starts an instance and
      // returns its run ID; a second tool checks the run and a third sends the
      // approval event the final step waits for.
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: "learn-mcp-step-13-sales-report",
        worker: "learn-mcp-step-13",
        exportName: "SalesReportWorkflow",
      }),
    },
    // Consumer: the same Worker that serves /mcp processes import batches.
    // maxBatchSize keeps DB work bounded; maxBatchTimeout flushes small
    // imports quickly; retries handle transient Neon failures; deadLetterQueue
    // preserves messages that keep failing for inspection/reporting.
    triggers: [
      triggers.queue({ name: "learn-mcp-step-13-order-imports",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        deadLetterQueue: "learn-mcp-step-13-order-imports-dlq",
      }),
      // DLQ consumer: marks rows failed so an import finishes instead of
      // hanging forever when messages exhaust retries.
      triggers.queue({ name: "learn-mcp-step-13-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 1,
      }),
    ],
    exports: {
      AuthService: exports.durableObject({
        storage: "sqlite",
      }),
      UserState: exports.durableObject({
        storage: "sqlite",
      }),
      // Step 13. The class lives in src/sales-report-workflow.ts and must be
      // exported from the entry module too (see src/index.ts).
      SalesReportWorkflow: exports.workflow({
        name: "learn-mcp-step-13-sales-report",
      }),
    },
  },
});