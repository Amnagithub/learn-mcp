import { bindings, defineConfig, exports } from "cf/config";

/**
 * This step's Worker. The typed config replaces `wrangler.jsonc`, and Vite
 * builds the code (see vite.config.ts).
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-06",
    compatibilityDate: "2026-12-11",
    entrypoint: "src/index.ts",
    observability: {
      enabled: true,
    },
    env: {
      // The public address of this Worker. Better Auth uses it as the OAuth
      // issuer and builds the token audience from it. `.dev.vars` overrides it
      // locally.
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-06.amna-build-mcp.workers.dev",
      ),
      BETTER_AUTH_SECRET: bindings.secret(),
      // The Worker reaches Neon only through this binding. Hyperdrive pools the
      // connections, so a burst of short Worker requests does not become a
      // burst of database connections, and the Worker never holds a connection
      // string of its own. Query caching is off on the config itself: a cache
      // that does not see `app.tenant_id` could hand one company another's
      // answer (book lesson 19.9).
      //
      // Created with `npx cf hyperdrive create --body …` in your own terminal,
      // because the request carries the connector role's password.
      HYPERDRIVE: bindings.hyperdrive({
        id: "8f342afa6c3140a2a4a4052739c9236f",
        // Local development connects straight to the dev branch, never through
        // the deployed config. The string comes from the environment (`.env`,
        // which is git-ignored), so no password is written in this file.
        //
        // The fallback exists for `npm test`: the local runtime insists every
        // Hyperdrive binding has a connection string, and the tests never open
        // a database connection. It points at nothing real.
        dev: {
          connectionString:
            process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
            "postgres://placeholder:placeholder@127.0.0.1:5432/postgres",
        },
      }),
      // Sign-in runs in a Durable Object because Workers Free allows only 10 ms
      // of CPU per request and password hashing needs about 140 ms. The object
      // gets 30 s per request on the same plan. See src/auth-service.ts.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-06-auth",
        // Created for this step with `npx cf d1 create`; never an earlier
        // step's database, so their sign-ins keep working while they are graded.
        id: "51672fcc-3418-4ea5-a6ab-db50d5bb684d",
      }),
      AUTH_SERVICE: bindings.durableObject({
        worker: "learn-mcp-step-06",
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
