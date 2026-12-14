import { bindings, defineConfig, exports } from "cf/config";

/**
 * This step's Worker. The typed config replaces `wrangler.jsonc`, and Vite
 * builds the code (see vite.config.ts).
 *
 * The D1, KV and Hyperdrive ids below are created once, in your own
 * Cloudflare account, when you set this step up:
 *
 *   npx cf d1 create --name learn-mcp-step-09-auth
 *   npx cf kv namespaces create --title learn-mcp-step-09-cache
 *   npx cf hyperdrive create --name learn-mcp-step-09-shared \
 *     --origin-host <pooled host> --origin-database neondb \
 *     --origin-user app_connector --origin-password <password> \
 *     --origin-scheme postgres
 *   npx cf hyperdrive create --name learn-mcp-step-09-enterprise \
 *     --origin-host <enterprise pooled host> ...
 *
 * Never paste a connection string or password into this file or into a chat:
 * it carries a credential. The Hyperdrive command is run by the learner, and
 * only its id is copied here.
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-09",
    // The day this step was created, in UTC.
    compatibilityDate: "2026-12-14",
    entrypoint: "src/index.ts",
    observability: {
      enabled: true,
    },
    env: {
      // The public address of this Worker. Better Auth uses it as the OAuth
      // issuer and builds the token audience from it. `.dev.vars` overrides it
      // locally.
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-09.amna-build-mcp.workers.dev",
      ),
      BETTER_AUTH_SECRET: bindings.secret(),

      // The shared database. Most companies keep their rows here, under forced
      // row-level security. Query caching is off on the config itself: a cache
      // that does not see `app.tenant_id` could hand one company another's
      // answer (book lesson 19.9).
      HYPERDRIVE: bindings.hyperdrive({
        id: "5c8a1e366ab04e38a8e25bb52e7bf32f",
        // Local development connects straight to the step-09 branch, never
        // through the deployed config. The string comes from the environment
        // (`.env`, which is git-ignored), so no password is written in this
        // file. The fallback keeps `npm test` working: the local runtime
        // insists every Hyperdrive binding has a connection string, and the
        // tests never open a database connection.
        dev: {
          connectionString:
            process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
            "postgres://placeholder:placeholder@127.0.0.1:5432/postgres",
        },
      }),

      // The dedicated database an enterprise company uses. It has the same
      // migrations as the shared one; the tenant router is the only place that
      // knows which binding a company uses. A deployment with no enterprise
      // customer still declares the binding, so adding one is a registry row,
      // not a code change.
      //
      // This reuses the step 08 enterprise database: Neon's free plan allows
      // ten branches per project and this project is at that limit, so step 09
      // has no enterprise branch of its own. No company is on the dedicated
      // tier in this step's (new, empty) registry, so nothing writes here until
      // you set one; if you do, its rows are shared with step 08. Create a
      // separate database or branch and swap this id when you want them apart.
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "ce86332cea4f4e6a83b42b3b2d1ff74d",
        dev: {
          connectionString:
            process.env
              .CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??
            "postgres://placeholder:placeholder@127.0.0.1:5432/postgres",
        },
      }),

      // Company settings and the tenant registry cache. One namespace shared by
      // every company; the only thing that separates entries is the
      // company-first key every read and write builds with `tenantKey()`.
      TENANT_KV: bindings.kv({
        id: "735cd1724ef1458d8604881cae9af6d1",
      }),

      // Embeddings for search by meaning. The same bge-m3 model embeds passages
      // at load time and questions at search time (1,024 dimensions). No API key.
      AI: bindings.ai(),

      // Sign-in runs in a Durable Object because Workers Free allows only 10 ms
      // of CPU per request and password hashing needs about 140 ms. The object
      // gets 30 s per request on the same plan. See src/auth-service.ts.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-09-auth",
        // Created for this step with `npx cf d1 create`; never an earlier
        // step's database, so their sign-ins keep working while they are
        // graded.
        id: "605ecd9a-54ff-4002-bf98-a8d5e46cd30f",
      }),
      AUTH_SERVICE: bindings.durableObject({
        worker: "learn-mcp-step-09",
        exportName: "AuthService",
      }),
    },
    // SQLite-backed classes are the ones the free plan allows.
    exports: {
      AuthService: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
});
