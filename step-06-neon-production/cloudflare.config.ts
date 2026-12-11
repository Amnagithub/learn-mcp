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
      // Step 5's direct connection. Step 6 replaces this with the HYPERDRIVE
      // binding, so the Worker never holds a connection string.
      DATABASE_URL: bindings.secret(),
      // Sign-in runs in a Durable Object because Workers Free allows only 10 ms
      // of CPU per request and password hashing needs about 140 ms. The object
      // gets 30 s per request on the same plan. See src/auth-service.ts.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-06-auth",
        // Created for this step with `npx cf d1 create`; never an earlier
        // step's database, so their sign-ins keep working while they are graded.
        id: "PASTE_STEP_06_D1_ID",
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
