import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth";
import { forwardAuth } from "./auth-service";
import { mcpResourceUrl, tokenIssuer } from "./auth-options";
import { registerCompanyTools } from "./company-tools";
import {
  acceptInvitation,
  acceptInvitationPage,
  chooseCompany,
  chooseCompanyPage,
  invitationInfo,
  listMyCompanies,
} from "./invitations";
import { registerOrderTools } from "./order-tools";
import { consentPage, signInPage } from "./pages";
import { registerPlaybookTools } from "./playbook-tools";
import { registerDraftTools } from "./draft-tools";
import { registerSalesTools } from "./sales-tools";
import { registerSearchTools } from "./search-tools";
import { registerSkills } from "./skills";
import { registerImportTools } from "./import-tools";
import { registerReportTools } from "./report-tools";
import { registerTaskMethods } from "./task-tools";
import { registerEventMethods, registerEventTools } from "./event-tools";
import {
  handleEventBatch,
  handleEventDlq,
  type EventQueueMessage,
} from "./event-consumer";
import { handleImportBatch, handleImportDlq, type ImportQueueMessage } from "./import-consumer";
import { resolveTenant, runWithTenant, TenantError } from "./tenant";
import { registerWidgetTools } from "./widget-tools";
import { registerWidgets } from "./widgets";
import { registerDashboardTools } from "./dashboard-tools";
import { installPlanGate } from "./plan-gate";
import { registerBillingTools } from "./billing-tools";
import {
  billingCancelledPage,
  billingSuccessPage,
  stripeWebhook,
} from "./billing-webhook";

const SERVER_NAME = "learn-mcp-step-20";
const SERVER_VERSION = "1.0.0";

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

  // Step 20: the plan check wraps every tool registered after this line, so a
  // tool cannot forget it. get_my_plan and upgrade_plan stay usable when a
  // limit is reached, because they are the way to see it and leave it.
  installPlanGate(server);

  registerSalesTools(server);
  registerOrderTools(server);
  registerCompanyTools(server);
  registerSearchTools(server);

  // Step 9: the widgets (screens a host renders) and the form tool that opens
  // one. They are registered last so a missing widget build is easy to spot.
  registerWidgets(server);
  registerWidgetTools(server);

  // Step 10: the skills, attached before the server connects, and the admin
  // tool that writes the company playbook they quote. Each request builds its
  // own extension over the tenant this request already proved.
  registerPlaybookTools(server);
  registerSkills(server);

  // Step 11: per-user draft order tools backed by a Durable Object.
  registerDraftTools(server);

  // Step 12: background bulk import tools (queue producer).
  registerImportTools(server);

  // Step 13: start, follow and approve the durable sales-report Workflow.
  registerReportTools(server);

  // Step 14: the MCP Tasks extension, a standard face over the same Workflow.
  // It advertises the extension and serves tasks/get, tasks/update and
  // tasks/cancel; the tools above stay as the fallback.
  registerTaskMethods(server);

  // Step 15: the MCP Events extension (poll) and its plain-tool fallback.
  registerEventMethods(server);
  registerEventTools(server);

  // Step 19: the intent-driven dashboard. The model picks an intent from the
  // approved list, and the server composes the screen from the widget library.
  // It is registered after the widgets so the parts are known first.
  registerDashboardTools(server);

  // Step 20: the company's plan and usage, and the upgrade link (payment
  // happens on Stripe's page, never here).
  registerBillingTools(server);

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
  async queue(batch: MessageBatch<unknown>, _env: Env, _ctx: ExecutionContext) {
    if (batch.queue === "learn-mcp-step-20-order-imports-dlq") {
      await handleImportDlq(batch as MessageBatch<ImportQueueMessage>);
      return;
    }
    if (batch.queue === "learn-mcp-step-20-events-dlq") {
      await handleEventDlq(batch as MessageBatch<EventQueueMessage>);
      return;
    }
    if (batch.queue === "learn-mcp-step-20-events") {
      await handleEventBatch(batch as MessageBatch<EventQueueMessage>);
      return;
    }
    await handleImportBatch(batch as MessageBatch<ImportQueueMessage>);
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // A preflight is answered before any auth: it carries no token, and the
    // browser will not send the real request until this comes back.
    if (request.method === "OPTIONS" && needsCors(url.pathname)) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // The pages come first: they are cheap, and creating the auth instance per
    // request costs a little work that a static page does not need.
    if (url.pathname === "/sign-in") {
      return signInPage();
    }

    if (url.pathname === "/consent") {
      return consentPage();
    }

    // Step 20: Stripe's webhook and the two pages it redirects to. The webhook
    // is not an MCP request and has no bearer token: its proof is the Stripe
    // signature, checked inside the handler.
    if (url.pathname === "/api/stripe/webhook") {
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { allow: "POST" } });
      }
      return stripeWebhook(request);
    }

    if (url.pathname === "/billing/success") {
      return billingSuccessPage();
    }

    if (url.pathname === "/billing/cancelled") {
      return billingCancelledPage();
    }

    // Company membership is a browser action, never a tool: a tool may not
    // change which company a token speaks for.
    if (url.pathname === "/accept-invitation") {
      if (request.method === "GET") {
        return acceptInvitationPage();
      }

      if (request.method === "POST") {
        return acceptInvitation(request);
      }
    }

    if (url.pathname === "/accept-invitation/info") {
      return invitationInfo(request);
    }

    if (url.pathname === "/choose-company") {
      if (request.method === "GET") {
        return chooseCompanyPage();
      }

      if (request.method === "POST") {
        return chooseCompany(request);
      }

      return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
    }

    if (url.pathname === "/choose-company/list") {
      return listMyCompanies(request);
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

// The classes the Durable Object bindings start. Wrangler needs them exported
// from the entry module, not only defined in their files.
export { AuthService } from "./auth-service";
export { UserState } from "./user-state";
export { UsageMeter } from "./usage-meter";
export { SalesReportWorkflow } from "./sales-report-workflow";
