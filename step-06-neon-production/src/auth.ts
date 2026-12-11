import { betterAuth } from "better-auth";
import { buildAuthOptions } from "./auth-options";

/**
 * Builds Better Auth for one request.
 *
 * It must not be created once at module level. On Workers, a long-lived auth
 * instance holds state (and, in Better Auth's own words, a cached instance made
 * every later request hang in the authors' build). D1 itself is safe: the
 * binding is per request and a query opens no connection that outlives it.
 */
export function createAuth(bindings: Env) {
  if (!bindings.BETTER_AUTH_SECRET) {
    // Typed as a required secret, but a missing value is a setup mistake worth
    // naming instead of a confusing 500 on the first sign-in.
    throw new Error(
      "BETTER_AUTH_SECRET is not set. Put it in .dev.vars locally and run `npx cf workers secrets update BETTER_AUTH_SECRET` before deploying.",
    );
  }

  return betterAuth({
    ...buildAuthOptions(bindings.BETTER_AUTH_URL, {
      /**
       * The company a signed-in user belongs to, read from the membership
       * table. Step 4 gives every user exactly one company, so the oldest
       * membership is the answer. Step 7 replaces this with the tenant router.
       */
      async organizationIdForUser(userId) {
        const row = await bindings.AUTH_DB.prepare(
          'SELECT "organizationId" FROM member WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1',
        )
          .bind(userId)
          .first<{ organizationId: string }>();

        return row?.organizationId ?? null;
      },
    }),

    // The D1 database is for sign-in data only, which is why its binding is
    // called AUTH_DB. Business data moves to Neon in step 5.
    database: bindings.AUTH_DB,
    secret: bindings.BETTER_AUTH_SECRET,
  });
}
