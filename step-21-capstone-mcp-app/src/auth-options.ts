import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { organization, jwt } from "better-auth/plugins";
import type { BetterAuthOptions } from "better-auth/types";
import {
  fetchClientMetadataResource,
  isAllowedClientMetadataUrl,
} from "./cimd-fetch";

/**
 * What auth still needs from the database once the options are built: the
 * company a user belongs to. It is passed in rather than imported so the
 * Better Auth CLI can reuse this file with no D1 binding. The Worker answers
 * it from D1 in `auth.ts`; the schema generator returns null because it only
 * reads the plugin list.
 */
export interface AuthHooks {
  organizationIdForUser(userId: string): Promise<string | null>;
}

/**
 * The audience an access token is bound to: this server's `/mcp` URL.
 *
 * It is one function so the token issuer, the token verifier and the tests
 * cannot drift apart. A token minted for another server is refused, even when
 * our own keys signed it (step 16 checks the same rule again from the
 * resource-server side).
 */
export function mcpResourceUrl(baseURL: string): string {
  return new URL("/mcp", baseURL).toString();
}

/**
 * The issuer an access token carries, and the one `/mcp` must expect.
 *
 * Better Auth mounts its routes under `/api/auth` by default, so the
 * authorization server publishes `<origin>/api/auth` as its `issuer` in
 * `.well-known/oauth-authorization-server`, and every access token it issues
 * carries that same `iss`. The bare origin is a *different* value, and a token
 * carrying it was not issued by this server: the JWT plugin's `signJWT` helper
 * defaults to the origin, which is why the tests pass this issuer explicitly.
 */
export function tokenIssuer(baseURL: string): string {
  return new URL("/api/auth", baseURL).toString();
}

/**
 * Builds every Better Auth option both the Worker and the schema generator
 * need. The caller adds the two that differ: the database handle and the
 * signing secret.
 */
export function buildAuthOptions(
  baseURL: string,
  hooks: AuthHooks,
): BetterAuthOptions {
  const resource = mcpResourceUrl(baseURL);

  return {
    appName: "Stockroom Inventory",
    baseURL,

    // Email and password only. There is no mail provider in this stack, so
    // there is nothing to verify an address with; step 16 revisits that.
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },

    // jwt() also serves `/token`, a route for getting a session JWT. A
    // resource server must not accept a session token as an access token, so
    // it is off. The JWKS key `mcp()` uses stays.
    disabledPaths: ["/token"],

    // A Worker does not receive the client address in X-Forwarded-For, which
    // Better Auth reads by default. Without this, every request shares one
    // rate-limit bucket.
    advanced: {
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },

    // Every user belongs to a company from their first sign-in. A user with no
    // membership could sign in and then see no company's data, so the company is made
    // as the user row is created, before any session exists.
    databaseHooks: {
      user: {
        create: {
          after: async (user, context) => {
            // The context is null only when Better Auth is used outside a
            // request; then there is no adapter to write with.
            if (!context) {
              return;
            }

            const adapter = context.context.adapter;
            const organizationId = crypto.randomUUID();
            const now = new Date();

            await adapter.create({
              model: "organization",
              data: {
                id: organizationId,
                name: personalCompanyName(user),
                // Unique by construction: the id is a random UUID.
                slug: `personal-${organizationId}`,
                createdAt: now,
              },
              // Without this, Better Auth replaces the id we chose with its
              // own, and the member row below would point at nothing.
              forceAllowId: true,
            });

            await adapter.create({
              model: "member",
              data: {
                id: crypto.randomUUID(),
                organizationId,
                userId: user.id,
                role: "admin",
                createdAt: now,
              },
              forceAllowId: true,
            });
          },
        },
      },
    },

    plugins: [
      // Signs access tokens and publishes the public keys at /api/auth/jwks.
      // Tokens are checked against those keys, so the checking side needs no
      // database read and no call back to us.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), memberships and roles. Users cannot create extra
      // companies in this step: one personal company keeps "the company comes
      // from the token" simple. Step 7 adds the rest of the multi-tenancy.
      organization({
        creatorRole: "admin",
        allowUserToCreateOrganization: false,
      }),

      // The OAuth 2.1 authorization server for MCP clients. It is also the
      // protected resource: it serves the RFC 9728 metadata the clients look
      // for. Do not add oauthProvider() beside it.
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource,

        // The token carries the company as `org_id`, so a tool never has to
        // trust a company ID the model sends. It is recomputed on every token
        // issue and refresh: a removed member's next refresh has no claim.
        customAccessTokenClaims: async ({ user }) => {
          if (!user) {
            return {};
          }
          const organizationId = await hooks.organizationIdForUser(user.id);
          return organizationId ? { org_id: organizationId } : {};
        },
      }),

      // Client ID Metadata Documents, the way the 2026-07-28 spec prefers a
      // client to identify itself. Dynamic Client Registration is deliberately
      // not enabled: anyone could register a client, and nothing proves who
      // runs it. The allowlist in ./cimd-fetch.ts is the boundary instead.
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
        isMetadataDocumentUrlAllowed: (clientIdUrl) =>
          isAllowedClientMetadataUrl(clientIdUrl),
      }),
    ],
  };
}

/** A readable company name for a new user, built only from what they typed. */
function personalCompanyName(user: { email: string; name: string }): string {
  const fallback = user.email.split("@")[0] ?? "personal";
  const label = user.name.trim() || fallback;
  return `${label}'s company`;
}
