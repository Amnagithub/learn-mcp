import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth";
import { forwardAuth } from "./auth-service";
import { mcpResourceUrl, tokenIssuer } from "./auth-options";
import { consentPage, signInPage } from "./pages";
import { registerOrderTools } from "./order-tools";
import { registerSalesTools } from "./sales-tools";
import { resolveTenant, runWithTenant, TenantError, requireTenant } from "./tenant";

const SERVER_NAME = "learn-mcp-step-06";
const SERVER_VERSION = "1.0.0";

const CompanyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]),
  joinedAt: z.string(),
});

type CompanyMember = z.infer<typeof CompanyMemberSchema>;

/**
 * A refusal the caller may not work around: the model reads it out instead of
 * retrying. The 403 is stated plainly because the reason is not a secret: the
 * user can ask an admin, and hiding it would only make the agent guess.
 */
function forbidden(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `Forbidden (403): ${message}` }],
  };
}

/**
 * Builds a fresh MCP server for one request.
 *
 * This is a factory, not a singleton on purpose: the 2026-07-28 spec has no
 * sessions, so two requests can be answered at the same time by different
 * copies of this Worker. A shared server object would let one request see
 * another request's data.
 */
function createServer() {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerSalesTools(server);
  registerOrderTools(server);

  // Admin-only on purpose: it returns other people's email addresses, so it is
  // a permission check, not just a filter. The role comes from D1 for this
  // request, so a user demoted a moment ago is refused here immediately.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company with their role. Only a company admin can use this; a member gets a clear refusal. Use it when an admin asks who is in the company or who to contact about access.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum members to return, from 1 to 100. Defaults to 50."),
      }),
      outputSchema: z.object({
        members: z.array(CompanyMemberSchema),
        count: z.number(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit }) => {
      const tenant = requireTenant();

      if (tenant.role !== "admin") {
        return forbidden(
          "listing company members needs the admin role. You are signed in as a member of this company. Ask a company admin for the list or for access.",
        );
      }

      // The company comes from the tenant, never from the arguments, so this
      // query can only ever return the caller's own company.
      const rows = await env.AUTH_DB.prepare(
        'SELECT m."userId" AS userId, u.name AS name, u.email AS email, m.role AS role, m."createdAt" AS joinedAt FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ? ORDER BY m."createdAt" ASC LIMIT ?',
      )
        .bind(tenant.organizationId, limit ?? 50)
        .all<{
          userId: string;
          name: string;
          email: string;
          role: string;
          joinedAt: string;
        }>();

      const members: CompanyMember[] = rows.results.map((row) => ({
        userId: row.userId,
        name: row.name,
        email: row.email,
        // Better Auth can store `owner`; this server only ever grants `admin`
        // or `member`, so anything else is read as the weaker role.
        role: row.role === "admin" || row.role === "owner" ? "admin" : "member",
        joinedAt: row.joinedAt,
      }));

      // Some clients pass only this text to the model, so the emails and roles
      // have to be in it or the answer would be an unhelpful count.
      const summary =
        members.length === 0
          ? "This company has no members yet."
          : [
              `${members.length} member(s) of this company:`,
              ...members.map(
                (member) =>
                  `- ${member.name} <${member.email}> — ${member.role} (joined ${member.joinedAt})`,
              ),
            ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { members, count: members.length },
      };
    },
  );

  return server;
}

// Created once, when the Worker starts. It holds no request data: every call
// runs the factory above, so concurrent requests never share a server.
const handler = createMcpHandler(createServer);

/**
 * A refusal that happens before MCP parses the request. It still answers in
 * JSON-RPC shape so the client reports a reason instead of a broken stream.
 */
function jsonRpcError(status: 401 | 403, message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    },
  );
}

/**
 * Cross-origin access for the two things a browser client reads: `/mcp` and the
 * discovery documents that point at it.
 *
 * An MCP client running in a page (a web app, or an app's own sign-in window)
 * fetches these from another origin. Without these headers the browser hides
 * the answer, and the client reports a network error instead of a sign-in
 * prompt. The token travels in the `Authorization` header, never in a cookie,
 * so a wildcard origin gives nothing away.
 */
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, last-event-id, mcp-method, mcp-name, mcp-protocol-version, mcp-session-id",
  // The challenge is the hand-off to sign-in; the client has to be able to read
  // it. The session id is echoed so client-side transports can keep it.
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
  "access-control-max-age": "86400",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function needsCors(pathname: string): boolean {
  return pathname === "/mcp" || pathname.startsWith("/.well-known/");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // A preflight is answered before any auth: it carries no token, and the
    // browser will not send the real request until this comes back.
    if (request.method === "OPTIONS" && needsCors(url.pathname)) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // The two pages come first: they are static, and creating the auth
    // instance per request costs a little work that they do not need.
    if (url.pathname === "/sign-in") {
      return signInPage();
    }

    if (url.pathname === "/consent") {
      return consentPage();
    }

    if (url.pathname === "/mcp") {
      // Better Auth is built per request, not once at module level. A long-lived
      // instance holds state that later requests must not share.
      const auth = createAuth(env);

      // `requireMcpAuth` checks the bearer token against this server's own
      // signing keys: signature, issuer, audience (`/mcp`) and expiry. With no
      // usable token it answers 401 and a `WWW-Authenticate` challenge pointing
      // at the protected-resource metadata, which is how a client finds the
      // sign-in flow instead of giving up.
      const protect = requireMcpAuth(
        auth,
        async (mcpRequest, claims) => {
          // The company comes from the verified token. Membership and role are
          // re-read from D1 here, so a removed or demoted user is refused on
          // their next call, not when their token happens to expire.
          let tenant;
          try {
            tenant = await resolveTenant(claims);
          } catch (error) {
            if (error instanceof TenantError) {
              return jsonRpcError(error.status, error.message);
            }
            throw error;
          }

          // The context travels with this request only. Tools, resources and
          // prompts read it with `requireTenant()` instead of taking a user or
          // company id from their arguments.
          return runWithTenant(tenant, () => handler(mcpRequest, env, ctx));
        },
        {
          resource: mcpResourceUrl(env.BETTER_AUTH_URL),
          // The issuer is the authorization server's own identifier, which is
          // `<origin>/api/auth` because Better Auth mounts its routes there.
          // Without this the check falls back to a value no real token carries
          // and every call is refused *after* a successful sign-in, which the
          // client reports as "connected, but no tools".
          issuer: tokenIssuer(env.BETTER_AUTH_URL),
        },
      );

      return withCors(await protect(request));
    }

    // Everything else belongs to Better Auth: `/api/auth/*` (sign-in, token,
    // JWKS, client metadata) and the OAuth and OIDC discovery documents, which
    // its plugins answer through an onRequest hook rather than a route of
    // their own.
    //
    // It is handed to the Durable Object because Workers Free allows 10 ms of
    // CPU per request and one sign-in needs about 140 ms, mostly the
    // deliberately slow password hash. See src/auth-service.ts.
    const response = await forwardAuth(env, request);
    return needsCors(url.pathname) ? withCors(response) : response;
  },
} satisfies ExportedHandler<Env>;

// The class the `AUTH_SERVICE` binding starts. Wrangler needs it exported from
// the entry module, not only defined in its file.
export { AuthService } from "./auth-service";
