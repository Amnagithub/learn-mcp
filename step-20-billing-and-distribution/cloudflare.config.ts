import { bindings, defineConfig, exports, triggers } from "cf/config";

/*
 * One config, three modes, chosen with `--mode` (or CF_MODE):
 *
 *   npx cf deploy --mode staging
 *   npx cf deploy --mode production
 *
 * Each mode has its own Worker name, its own public URL (which is what tokens
 * are issued for), and its own Workflow. Its KV namespace and queues can be
 * given per mode through the environment; this bootcamp account's free plan
 * holds one set, so the defaults below are shared until a mode has its own
 * resource IDs. A real production setup gives each mode its own D1, Neon
 * branch, KV and queues, and the same code runs in all of them.
 */
type Mode = "dev" | "staging" | "production";

const MODES: Record<
  Mode,
  { workerName: string; publicUrl: string; suffix: string }
> = {
  dev: {
    workerName: "learn-mcp-step-20-dev",
    publicUrl: "https://learn-mcp-step-20-dev.amna-build-mcp.workers.dev",
    suffix: "-dev",
  },
  staging: {
    workerName: "learn-mcp-step-20-staging",
    publicUrl: "https://learn-mcp-step-20-staging.amna-build-mcp.workers.dev",
    suffix: "-staging",
  },
  production: {
    workerName: "learn-mcp-step-20",
    publicUrl: "https://learn-mcp-step-20.amna-build-mcp.workers.dev",
    suffix: "",
  },
};

// The mode comes from CF_MODE or from `--mode` on the command line, so a
// `cf deploy --mode staging` can never silently deploy production's config.
const argvMode = process.argv.find(
  (_arg, index) =>
    process.argv[index - 1] === "--mode" || process.argv[index - 1] === "-m",
);
const mode = (process.env.CF_MODE ?? argvMode ?? "production") as Mode;
const profile = MODES[mode] ?? MODES.production;

/**
 * This step's Worker. The typed config replaces `wrangler.jsonc`, and Vite
 * builds the code (see vite.config.ts).
 *
 * Resources created once for this step (production's names; a mode adds its
 * suffix):
 *   npx cf kv namespaces create --title learn-mcp-step-20-cache
 *   npx cf queues create --queue-name learn-mcp-step-20-order-imports
 *   npx cf queues create --queue-name learn-mcp-step-20-order-imports-dlq
 *   npx cf queues create --queue-name learn-mcp-step-20-events
 *   npx cf queues create --queue-name learn-mcp-step-20-events-dlq
 *
 * The Workflow (`learn-mcp-step-20-sales-report`) is declared in `exports`
 * below and created by the first deploy, not by a separate command.
 *
 * Two resources are shared with earlier steps, because the free plan is full:
 *   - Hyperdrive (and so the Neon branch): Neon allows ten branches and this
 *     project has all ten, so this step keeps step 09's branch and its two
 *     Hyperdrive configs.
 *   - The auth D1 database: Cloudflare allows ten D1 databases on the free
 *     plan and steps 04 to 13 have them all. This step reuses step 13's
 *     (`learn-mcp-step-13-auth`), which means both deployments accept the same
 *     accounts and company. Nothing else is shared: the KV namespace, the
 *     queues and the Workflow are new, and every row stays scoped by org_id.
 *     To separate them later, free a D1 slot (delete a finished step's
 *     database, see docs/costs-and-cleanup.md), create a new one and change
 *     the id below.
 */
export default defineConfig({
  worker: {
    name: profile.workerName,
    compatibilityDate: "2026-12-15",
    entrypoint: "src/index.ts",
    observability: {
      enabled: true,
    },
    env: {
      BETTER_AUTH_URL: bindings.text(profile.publicUrl),
      BETTER_AUTH_SECRET: bindings.secret(),

      // Step 16: the HMAC key that seals a confirmation's request state. It is
      // its own secret, so rotating it invalidates pending confirmations
      // without signing anyone out.
      CONFIRM_SECRET: bindings.secret(),

      // Step 20: Stripe, in test mode. Both are declared as secrets so the
      // Worker deploys before they exist; the code treats an unset or
      // placeholder value as "billing is not configured" and every other tool
      // still works. The learner sets them in their own terminal:
      //   npx cf workers secrets update STRIPE_SECRET_KEY
      //   npx cf workers secrets update STRIPE_WEBHOOK_SECRET
      STRIPE_SECRET_KEY: bindings.secret(),
      STRIPE_WEBHOOK_SECRET: bindings.secret(),

      // Step 20: whether the server shows an upgrade link. A ChatGPT listing
      // may not promote a plan or link to checkout (OpenAI's plugin
      // guidelines, 5.1), so that deployment hides the link while keeping
      // every limit:
      //   UPGRADE_LINKS=hidden npx cf deploy
      UPGRADE_LINKS: bindings.text(process.env.UPGRADE_LINKS ?? "shown"),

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
        id: "2356d5ccb12c4bc88f0e0b3e1dfb1ec5",
      }),

      AI: bindings.ai(),

      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-13-auth",
        id: "fc1283c8-3053-472b-9065-cd455feca4e9",
      }),
      AUTH_SERVICE: bindings.durableObject({
        worker: profile.workerName,
        exportName: "AuthService",
      }),

      USER_STATE: bindings.durableObject({
        worker: profile.workerName,
        exportName: "UserState",
      }),

      // Step 20: the company's usage meter. One object per company
      // (`org:<orgId>`), so the plan check and the count are one atomic step.
      USAGE_METER: bindings.durableObject({
        worker: profile.workerName,
        exportName: "UsageMeter",
      }),

      // Step 12: producer binding for the background order import queue.
      ORDER_IMPORTS_QUEUE: bindings.queue({ name: "learn-mcp-step-20-order-imports" }),

      // Step 15: the event outbox's publisher. A tool writes the event in the
      // same transaction as the change; this queue carries it to delivery, so
      // a slow subscriber never slows the tool call.
      EVENTS_QUEUE: bindings.queue({ name: "learn-mcp-step-20-events" }),

      // Step 13: the durable sales-report job. A tool starts an instance and
      // returns its run ID; a second tool checks the run and a third sends the
      // approval event the final step waits for.
      SALES_REPORT_WORKFLOW: bindings.workflow({
        name: `learn-mcp-step-20-sales-report${profile.suffix}`,
        worker: profile.workerName,
        exportName: "SalesReportWorkflow",
      }),
    },
    // Consumer: the same Worker that serves /mcp processes import batches.
    // maxBatchSize keeps DB work bounded; maxBatchTimeout flushes small
    // imports quickly; retries handle transient Neon failures; deadLetterQueue
    // preserves messages that keep failing for inspection/reporting.
    triggers: [
      triggers.queue({ name: "learn-mcp-step-20-order-imports",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        deadLetterQueue: "learn-mcp-step-20-order-imports-dlq",
      }),
      // DLQ consumer: marks rows failed so an import finishes instead of
      // hanging forever when messages exhaust retries.
      triggers.queue({ name: "learn-mcp-step-20-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 1,
      }),
      // Step 15: event delivery. The consumer marks outbox rows published,
      // stores each event once (deduplicated by event id) and hands it to the
      // subscribers in the same company.
      triggers.queue({ name: "learn-mcp-step-20-events",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        deadLetterQueue: "learn-mcp-step-20-events-dlq",
      }),
      triggers.queue({ name: "learn-mcp-step-20-events-dlq",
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
      // Step 20: the per-company usage meter, exported from src/index.ts.
      UsageMeter: exports.durableObject({
        storage: "sqlite",
      }),
      // Step 13. The class lives in src/sales-report-workflow.ts and must be
      // exported from the entry module too (see src/index.ts).
      SalesReportWorkflow: exports.workflow({
        name: `learn-mcp-step-20-sales-report${profile.suffix}`,
      }),
    },
  },
});