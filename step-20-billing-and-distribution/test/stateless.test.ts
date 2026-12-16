import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { mcpResourceUrl, tokenIssuer } from "../src/auth-options";
import { tenantKey } from "../src/tenant";

// Direct SELF.fetch calls bypass the HTTP layer, so no Host header exists.
// The handler enables DNS-rebinding checks for *.workers.dev URLs, which would
// reject these requests. A neutral host skips that edge-only check.
const MCP_URL = "https://learn-mcp-step-20.example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

// Every modern (2026-07-28) request must carry this envelope in params._meta.
// clientInfo is optional (SHOULD, not MUST), so it is added only on tool calls.
const ENVELOPE_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
} as const;

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: string;
  method: string;
  params: {
    name?: string;
    uri?: string;
    [key: string]: unknown;
  };
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: string;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    capabilities?: Record<string, unknown>;
    tools?: Array<{
      name: string;
      _meta?: { ui?: { resourceUri?: string } };
    }>;
    resources?: Array<{ uri: string; name?: string; mimeType?: string }>;
    contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
    prompts?: Array<{
      name: string;
      description?: string;
      arguments?: Array<{ name: string; required?: boolean }>;
    }>;
    messages?: Array<{
      role: string;
      content: { type: string; text?: string };
    }>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

/**
 * The 2026-07-28 spec requires the `Mcp-Name` header on the methods that
 * mirror `params.name` or `params.uri`, and the handler rejects a request
 * whose header disagrees with its body.
 */
function nameHeaderFor(request: JsonRpcRequest): string | undefined {
  if (request.method === "tools/call" || request.method === "prompts/get") {
    return request.params.name;
  }

  if (request.method === "resources/read") {
    return request.params.uri;
  }

  return undefined;
}

/** Posts one JSON-RPC message and returns the parsed response. */
async function rpc(
  request: JsonRpcRequest,
  token: string,
): Promise<JsonRpcResponse> {
  // Modern requests name the method in a header; see nameHeaderFor above.
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": request.method,
    authorization: `Bearer ${token}`,
  };

  const nameHeader = nameHeaderFor(request);
  if (nameHeader !== undefined) {
    headers["Mcp-Name"] = nameHeader;
  }

  const res = await SELF.fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(request),
  });

  expect(res.status).toBe(200);

  const text = await res.text();

  // Streamable HTTP may answer as JSON or as server-sent events. Ask the
  // response which it is: a tool result can contain the text "data:" itself
  // (a widget page does), so looking inside the body would misread it.
  const isEventStream =
    res.headers.get("content-type")?.includes("text/event-stream") ?? false;

  if (isEventStream) {
    const payload = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .join("");
    return JSON.parse(payload) as JsonRpcResponse;
  }

  return JSON.parse(text) as JsonRpcResponse;
}

function callTool(name: string, args: Record<string, unknown>, token: string) {
  return rpc(
    {
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          ...ENVELOPE_META,
          "io.modelcontextprotocol/clientInfo": {
            name: "vitest",
            version: "1.0.0",
          },
        },
      },
    },
    token,
  );
}

/**
 * Creates a real user through Better Auth's own sign-up, then mints an access
 * token with the same signing key and the same audience the OAuth server uses.
 *
 * Signing up also runs the hook that gives the new user a personal company, so
 * this exercises the setup a real first sign-in goes through instead of writing
 * rows by hand.
 */
async function signedIn(
  role: "admin" | "member" = "admin",
  // The issuer the authorization server publishes and stamps on real access
  // tokens. A test can pass a different one to check that it is refused.
  issuer: string = tokenIssuer(env.BETTER_AUTH_URL),
  // The audience names the server the token is for. A test can pass
  // another server's URL to check that it is refused.
  audience: string = mcpResourceUrl(env.BETTER_AUTH_URL),
): Promise<{
  token: string;
  userId: string;
  organizationId: string;
  email: string;
}> {
  const auth = createAuth(env);
  const email = `${crypto.randomUUID()}@example.com`;

  const created = await auth.api.signUpEmail({
    body: { email, password: "password-1234", name: "Test User" },
  });

  const userId = created.user.id;

  const membership = await env.AUTH_DB.prepare(
    'SELECT "organizationId" FROM member WHERE "userId" = ? LIMIT 1',
  )
    .bind(userId)
    .first<{ organizationId: string }>();

  if (!membership) {
    throw new Error("sign-up did not create a personal company");
  }

  if (role === "member") {
    await env.AUTH_DB.prepare('UPDATE member SET role = ? WHERE "userId" = ?')
      .bind("member", userId)
      .run();
  }

  // The test runtime has no Neon. The step-07 migration gives a real branch
  // this same shared registry row; writing it here keeps the request from
  // waiting on a database connection that cannot exist.
  await env.TENANT_KV.put(
    tenantKey({ organizationId: membership.organizationId }, "registry"),
    JSON.stringify({ tier: "shared", databaseBinding: "HYPERDRIVE" }),
  );

  const issued = await (
    auth.api as unknown as {
      // `signJWT` is a server-only endpoint: callable from trusted server code
      // through `auth.api`, but deliberately absent from the typed client API
      // and from the HTTP router. It signs with the same key the OAuth server
      // uses, which is exactly what the server will verify.
      signJWT: (input: {
        body: {
          payload: Record<string, unknown>;
          overrideOptions?: Record<string, unknown>;
        };
      }) => Promise<{ token: string }>;
    }
  ).signJWT({
    body: {
      // `signJWT` defaults to the bare origin as `iss`, which is not what the
      // authorization server (or a real client) uses. Pin the real issuer so
      // the test exercises the same rule the live server enforces.
      overrideOptions: { jwt: { issuer } },
      payload: {
        sub: userId,
        org_id: membership.organizationId,
        azp: "vitest",
        // The audience the server checks: a token minted for another server
        // must be refused, so this has to be the exact resource URL.
        aud: audience,
      },
    },
  });

  return {
    token: issued.token,
    userId,
    organizationId: membership.organizationId,
    email,
  };
}

describe("learn-mcp-step-20", () => {
  it("refuses a request with no access token, and says where to get one", async () => {
    const res = await SELF.fetch(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "1",
        method: "tools/list",
        params: { _meta: { ...ENVELOPE_META } },
      }),
    });

    expect(res.status).toBe(401);

    // The challenge is the hand-off: the client reads the resource metadata
    // URL from it, discovers the authorization server, and starts sign-in.
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge.toLowerCase()).toContain("bearer");
    expect(challenge).toContain("resource_metadata");

    // A page-based client can read neither the status nor the challenge unless
    // the answer is exposed to its origin.
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("refuses a token issued for a different issuer", async () => {
    // `signJWT` defaults `iss` to the bare origin. That is not the identifier
    // the authorization server publishes (`.../api/auth`), so a token carrying
    // it was not issued by this server and must be refused, exactly as the
    // live server refused every real token while it expected the wrong value.
    const { token } = await signedIn("admin", env.BETTER_AUTH_URL);

    const res = await SELF.fetch(MCP_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "1",
        method: "tools/list",
        params: { _meta: { ...ENVELOPE_META } },
      }),
    });

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate") ?? "").toContain(
      "resource_metadata",
    );
  });

  it("refuses a token issued for another server", async () => {
    // A token for a different MCP server is a valid token, signed by the same
    // key, but it was not made for this door, so this server must refuse it.
    const { token } = await signedIn(
      "admin",
      tokenIssuer(env.BETTER_AUTH_URL),
      "https://another-server.example.com/mcp",
    );

    const res = await SELF.fetch(MCP_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "1",
        method: "tools/list",
        params: { _meta: { ...ENVELOPE_META } },
      }),
    });

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate") ?? "").toContain(
      "resource_metadata",
    );
  });

  it("lists the read-only sales tools and the company tool", async () => {
    const { token } = await signedIn();

    const response = await rpc(
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/list",
        params: {
          _meta: { ...ENVELOPE_META },
        },
      },
      token,
    );

    expect(response.error).toBeUndefined();
    const names = response.result?.tools?.map((tool) => tool.name) ?? [];
    expect(names).toEqual(
      expect.arrayContaining([
        "describe_schema",
        "answer_business_question",
        "compare_designs",
        "list_company_members",
        "update_company_playbook",
        "bulk_import_orders",
        "get_import_status",
        "start_sales_report",
        "get_report_status",
        "approve_report",
        "generate_sales_report",
        "cancel_report",
        "list_recent_events",
      ]),
    );

    // Step 4's notes are gone: their data was KV, and the tools that read it
    // would answer from the wrong store even if the tables existed.
    expect(names).not.toContain("list_notes");
    expect(names).not.toContain("get_note");
    expect(names).not.toContain("create_note");
    expect(names).not.toContain("delete_note");
  });

  it("advertises the Tasks and Events extensions in its discovery capabilities", async () => {
    const { token } = await signedIn();

    const response = await rpc(
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "server/discover",
        params: { _meta: { ...ENVELOPE_META } },
      },
      token,
    );

    expect(response.error).toBeUndefined();
    const extensions = (
      response.result?.capabilities as
        | { extensions?: Record<string, unknown> }
        | undefined
    )?.extensions;

    // A client decides whether to call task or event methods by reading this.
    expect(extensions?.["io.modelcontextprotocol/tasks"]).toBeDefined();
    expect(extensions?.["io.modelcontextprotocol/events"]).toBeDefined();
  });

  it("refuses a task method to a client that did not declare the Tasks extension", async () => {
    const { token } = await signedIn();

    const res = await SELF.fetch(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tasks/get",
        // The spec asks for Mcp-Name to carry the task id on task methods.
        "Mcp-Name": "RPT-does-not-exist",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tasks/get",
        // The empty capability object is the point: no tasks extension.
        params: { taskId: "RPT-does-not-exist", _meta: { ...ENVELOPE_META } },
      }),
    });

    const data = JSON.parse(await res.text()) as {
      error?: { code: number; data?: { requiredCapabilities?: unknown } };
    };

    // -32021 Missing Required Client Capability, with the extension named, so
    // a client is told what it would have to declare instead of a bare error.
    expect(data.error?.code).toBe(-32021);
    expect(data.error?.data?.requiredCapabilities).toMatchObject({
      extensions: { "io.modelcontextprotocol/tasks": {} },
    });
  });

  it("serves the widget pages and the shared skills, and no prompts", async () => {
    const { token } = await signedIn();

    const listed = await rpc(
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "resources/list",
        params: { _meta: { ...ENVELOPE_META } },
      },
      token,
    );

    expect(listed.error).toBeUndefined();
    const resources = listed.result?.resources ?? [];
    const uris = resources.map((resource) => resource.uri);

    // Step 9's three fixed widget screens are still here, step 14 adds the
    // TaskStatus one and step 19 adds the KPI cards and the dashboard. Step 12
    // adds the shared monthly-sales-review skill as a resource, step 19 the
    // sales-dashboard skill; the per-company playbook may also appear when the
    // database answers, but never a notes resource.
    expect(uris).toEqual(
      expect.arrayContaining([
        "ui://stockroom/orders-table.html",
        "ui://stockroom/sales-chart.html",
        "ui://stockroom/order-form.html",
        "ui://stockroom/task-status.html",
        "ui://stockroom/kpi-card.html",
        "ui://stockroom/dashboard.html",
        "ui://stockroom/plan-usage.html",
        "skill://monthly-sales-review/SKILL.md",
        "skill://sales-dashboard/SKILL.md",
      ]),
    );
    expect(uris).not.toContain("skill://notes");
    for (const uri of uris) {
      expect([
        "ui://stockroom/orders-table.html",
        "ui://stockroom/sales-chart.html",
        "ui://stockroom/order-form.html",
        "ui://stockroom/task-status.html",
        "ui://stockroom/kpi-card.html",
        "ui://stockroom/dashboard.html",
        "ui://stockroom/plan-usage.html",
        "skill://monthly-sales-review/SKILL.md",
        "skill://sales-dashboard/SKILL.md",
        "skill://company-playbook/SKILL.md",
      ]).toContain(uri);
    }

    for (const resource of resources) {
      if (resource.uri.startsWith("ui://")) {
        expect(resource.mimeType).toBe("text/html;profile=mcp-app");
      }
      if (resource.uri.startsWith("skill://")) {
        expect(resource.mimeType).toBe("text/markdown");
      }
    }

    // Reading one returns a whole page with the App client inlined: a host
    // renders it in a sandbox that cannot fetch a CDN.
    const read = await rpc(
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "resources/read",
        params: {
          uri: "ui://stockroom/orders-table.html",
          _meta: { ...ENVELOPE_META },
        },
      },
      token,
    );

    expect(read.error).toBeUndefined();
    const page = read.result?.contents?.[0];
    expect(page?.mimeType).toBe("text/html;profile=mcp-app");
    expect(page?.text).toContain('<div id="root"></div>');
    expect(page?.text).toContain("StockroomOrdersTable");

    // Prompts are still not registered, so the handler advertises no such
    // capability and answers 404 rather than an empty list.
    const prompts = await SELF.fetch(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "prompts/list",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "prompts/list",
        params: { _meta: { ...ENVELOPE_META } },
      }),
    });

    expect(prompts.status).toBe(404);
  });

  it("links each screen tool to its widget and leaves the writing tools alone", async () => {
    const { token } = await signedIn();

    const response = await rpc(
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/list",
        params: { _meta: { ...ENVELOPE_META } },
      },
      token,
    );

    const tools = response.result?.tools ?? [];
    const resourceUri = (name: string) =>
      tools.find((tool) => tool.name === name)?._meta?.ui?.resourceUri;

    expect(resourceUri("list_orders")).toBe(
      "ui://stockroom/orders-table.html",
    );
    expect(resourceUri("get_sales_summary")).toBe(
      "ui://stockroom/sales-chart.html",
    );
    expect(resourceUri("open_order_form")).toBe(
      "ui://stockroom/order-form.html",
    );
    expect(resourceUri("open_dashboard")).toBe(
      "ui://stockroom/dashboard.html",
    );
    expect(resourceUri("get_kpi_cards")).toBe(
      "ui://stockroom/kpi-card.html",
    );
    expect(resourceUri("get_my_plan")).toBe(
      "ui://stockroom/plan-usage.html",
    );

    // create_order has no screen of its own: the form calls it, and the model
    // can still call it directly. Losing that would break clients without apps.
    expect(resourceUri("create_order")).toBeUndefined();
  });

  it("asks for a customer before answering customer_orders", async () => {
    const { token } = await signedIn();

    // This check runs before the database, so it works without Neon and gives
    // the model a next step instead of an empty table.
    const response = await callTool(
      "answer_business_question",
      { question: "customer_orders" },
      token,
    );

    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBe(true);

    const text = response.result?.content?.[0]?.text ?? "";
    expect(text.toLowerCase()).toContain("customer");
  });

  it("keeps no state between concurrent requests", async () => {
    // Twenty tool lists at once. A module-level McpServer would be rejected by
    // the SDK's assertNotServing guard and the calls would fail with 500. Each
    // request must get its own server from the factory.
    const { token } = await signedIn();

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        rpc(
          {
            jsonrpc: "2.0",
            id: crypto.randomUUID(),
            method: "tools/list",
            params: { _meta: { ...ENVELOPE_META } },
          },
          token,
        ),
      ),
    );

    for (const response of responses) {
      expect(response.error).toBeUndefined();
      const names = response.result?.tools?.map((tool) => tool.name) ?? [];
      expect(names).toContain("describe_schema");
    }
  });

  it("refuses the company member list to a member and allows it to an admin", async () => {
    const admin = await signedIn("admin");
    const member = await signedIn("member");

    const refused = await callTool("list_company_members", {}, member.token);
    expect(refused.error).toBeUndefined();
    expect(refused.result?.isError).toBe(true);
    const refusal = refused.result?.content?.[0]?.text ?? "";
    expect(refusal).toContain("403");
    expect(refusal.toLowerCase()).toContain("admin");

    const allowed = await callTool("list_company_members", {}, admin.token);
    expect(allowed.error).toBeUndefined();
    expect(allowed.result?.isError ?? false).toBe(false);

    const members = allowed.result?.structuredContent?.members as
      | Array<{ userId: string; email: string; role: string }>
      | undefined;
    expect(members?.map((entry) => entry.userId)).toContain(admin.userId);

    // Only the caller's company: the member signed in above has their own
    // company and must not appear in the admin's list.
    expect(members?.map((entry) => entry.email)).not.toContain(member.email);
  });
});

// Two things now stand between a person and a working sign-in: the auth routes
// run in a Durable Object (for room to hash a password), and a browser on
// another origin has to be allowed to read the answers. If either breaks, the
// client shows a network error with nothing to act on.
describe("sign-in for a browser client", () => {
  const ORIGIN = "https://learn-mcp-step-20.example.com";

  it("answers an auth route through the Durable Object", async () => {
    const res = await SELF.fetch(`${ORIGIN}/api/auth/ok`);
    expect(res.status).toBe(200);
  });

  it("carries the session cookie back out of the Durable Object", async () => {
    const email = `${crypto.randomUUID()}@example.com`;
    const res = await SELF.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email,
        password: "password-1234",
        name: "Cookie Test",
      }),
    });

    expect(res.status).toBe(200);

    // The session is set as one or more separate cookies. A single joined
    // header would be rejected by the browser and the next request would arrive
    // signed out.
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie.toLowerCase()).toContain("session_token");
  });

  it("hands the connector's signed query to the sign-in call", async () => {
    const res = await SELF.fetch(`${ORIGIN}/sign-in?state=abc&sig=def`);
    const html = await res.text();

    // The query must travel with the password so Better Auth can finish the
    // client's authorize request in the same call.
    expect(html).toContain("oauth_query");

    // The old flow signed in first and asked for the redirect afterwards, which
    // left the connector unlinked.
    expect(html).not.toContain("/api/auth/oauth2/continue");
  });

  it("answers the preflight a browser sends before /mcp", async () => {
    const res = await SELF.fetch(MCP_URL, {
      method: "OPTIONS",
      headers: {
        origin: "https://claude.ai",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
    expect(
      res.headers.get("access-control-allow-headers")?.toLowerCase(),
    ).toContain("authorization");
  });

  it("lets another origin read the protected-resource document", async () => {
    const res = await SELF.fetch(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});
