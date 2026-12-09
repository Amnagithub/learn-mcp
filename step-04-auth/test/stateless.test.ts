import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { mcpResourceUrl, tokenIssuer } from "../src/auth-options";

// Direct SELF.fetch calls bypass the HTTP layer, so no Host header exists.
// The handler enables DNS-rebinding checks for *.workers.dev URLs, which would
// reject these requests. A neutral host skips that edge-only check.
const MCP_URL = "https://learn-mcp-step-04.example.com/mcp";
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
    tools?: Array<{ name: string }>;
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

  // Streamable HTTP may answer as JSON or as server-sent events. Handle both
  // so the test does not depend on which shape the handler picks.
  if (text.includes("data:")) {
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
        aud: mcpResourceUrl(env.BETTER_AUTH_URL),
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

// The list-changed notification is not tested here on purpose. A
// `subscriptions/listen` response is a stream that belongs to the request that
// opened it, and the Workers runtime refuses to read one request's stream from
// another request's context:
//
//   Cannot perform I/O on behalf of a different request. I/O objects (such as
//   streams, request/response bodies) created in the context of one request
//   handler cannot be accessed from a different request's handler.
//
// Two `curl` processes against `npm run dev` do work, because each one reads
// its own connection. See NOTES.md for those two commands.

type Note = { id: string; title: string; body: string };

describe("learn-mcp-step-04", () => {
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

  it("lists the notes tools", async () => {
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
        "list_notes",
        "get_note",
        "create_note",
        "delete_note",
        "list_company_members",
      ]),
    );
  });

  it("creates, reads, lists and deletes a note", async () => {
    const { token } = await signedIn();

    const created = await callTool(
      "create_note",
      {
        title: "Karachi Foods call",
        body: "Ali wants a price list on Friday.",
      },
      token,
    );

    expect(created.error).toBeUndefined();
    const note = created.result?.structuredContent as Note | undefined;
    expect(note?.title).toBe("Karachi Foods call");
    expect(typeof note?.id).toBe("string");

    const id = note!.id;

    const fetched = await callTool("get_note", { id }, token);
    expect(fetched.error).toBeUndefined();
    expect(fetched.result?.structuredContent).toMatchObject({
      id,
      title: "Karachi Foods call",
      body: "Ali wants a price list on Friday.",
    });

    const listed = await callTool("list_notes", { limit: 50 }, token);
    expect(listed.error).toBeUndefined();
    const notes = listed.result?.structuredContent?.notes as
      | Note[]
      | undefined;
    expect(notes?.map((entry) => entry.id)).toContain(id);

    const deleted = await callTool("delete_note", { id }, token);
    expect(deleted.error).toBeUndefined();
    expect(deleted.result?.structuredContent).toEqual({ deleted: true, id });

    const gone = await callTool("get_note", { id }, token);
    expect(gone.error).toBeUndefined();
    expect(gone.result?.isError).toBe(true);
  });

  it("returns a recoverable error for a missing note", async () => {
    const { token } = await signedIn();

    const response = await callTool("get_note", { id: "missing-note" }, token);

    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBe(true);
  });

  it("keeps no state between concurrent requests", async () => {
    // Twenty notes created at once. The Worker may answer these on different
    // copies, and the notes live in shared KV, so every reply must carry its
    // own title. A module-level McpServer would instead be rejected by the
    // SDK's assertNotServing guard and those calls would fail with HTTP 500.
    const titles = Array.from({ length: 20 }, (_, i) => `Rep-${i}`);
    const { token } = await signedIn();

    const responses = await Promise.all(
      titles.map((title) =>
        callTool("create_note", { title, body: "concurrency test" }, token),
      ),
    );

    const ids: string[] = [];

    responses.forEach((response, index) => {
      expect(response.error).toBeUndefined();
      const note = response.result?.structuredContent as Note | undefined;
      expect(note?.title).toBe(titles[index]);
      ids.push(note!.id);
    });

    // Clean up so the notes used by this test do not linger in local KV.
    await Promise.all(ids.map((id) => callTool("delete_note", { id }, token)));
  });

  it("lists notes as resources and reads one", async () => {
    const { token } = await signedIn();

    const created = await callTool(
      "create_note",
      {
        title: "Resource check",
        body: "Attach this note to a chat.",
      },
      token,
    );
    const id = (created.result?.structuredContent as Note).id;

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
    const uris = listed.result?.resources?.map((resource) => resource.uri);
    expect(uris).toContain(`note://${id}`);

    const read = await rpc(
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "resources/read",
        params: {
          uri: `note://${id}`,
          _meta: { ...ENVELOPE_META },
        },
      },
      token,
    );

    expect(read.error).toBeUndefined();
    const contents = read.result?.contents ?? [];
    expect(contents[0]?.uri).toBe(`note://${id}`);
    expect(contents[0]?.text).toContain("Attach this note to a chat.");

    await callTool("delete_note", { id }, token);
  });

  it("answers with a not-found error when a resource does not exist", async () => {
    const { token } = await signedIn();

    const read = await rpc(
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "resources/read",
        params: {
          uri: "note://missing-note",
          _meta: { ...ENVELOPE_META },
        },
      },
      token,
    );

    // A missing resource is a protocol error, not an empty resource.
    expect(read.error).toBeDefined();
    expect(read.result).toBeUndefined();
  });

  it("offers the summarize_notes prompt and builds its message", async () => {
    const { token } = await signedIn();

    const listed = await rpc(
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "prompts/list",
        params: { _meta: { ...ENVELOPE_META } },
      },
      token,
    );

    expect(listed.error).toBeUndefined();
    const summarize = listed.result?.prompts?.find(
      (prompt) => prompt.name === "summarize_notes",
    );
    expect(summarize).toBeDefined();
    expect(summarize?.arguments?.map((arg) => arg.name)).toContain("tag");

    const got = await rpc(
      {
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "prompts/get",
        params: {
          name: "summarize_notes",
          arguments: { tag: "Karachi Foods" },
          _meta: { ...ENVELOPE_META },
        },
      },
      token,
    );

    expect(got.error).toBeUndefined();
    const text = got.result?.messages?.[0]?.content?.text ?? "";
    expect(text).toContain("Karachi Foods");
    expect(text).toContain("list_notes");
  });

  it("keeps one user's notes out of another user's list and reach", async () => {
    const owner = await signedIn();
    const other = await signedIn();

    const created = await callTool(
      "create_note",
      { title: "Owner only", body: "Not for anyone else." },
      owner.token,
    );
    const id = (created.result?.structuredContent as Note).id;

    // The stored key carries the company and the user from the token, so the
    // namespace can hold every tenant's notes without mixing them.
    const stored = await env.NOTES.get(
      `org:${owner.organizationId}:user:${owner.userId}:note:${id}`,
      "json",
    );
    expect(stored).not.toBeNull();

    // The other user lists the same namespace under their own prefix, so the
    // note is absent rather than filtered out after the fact.
    const listed = await callTool("list_notes", { limit: 50 }, other.token);
    const notes = listed.result?.structuredContent?.notes as Note[] | undefined;
    expect(notes?.map((note) => note.id) ?? []).not.toContain(id);

    // Reading it directly gives the same answer as a note that never existed:
    // a URI is an address, not a permission.
    const read = await callTool("get_note", { id }, other.token);
    expect(read.result?.isError).toBe(true);

    await callTool("delete_note", { id }, owner.token);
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
  const ORIGIN = "https://learn-mcp-step-04.example.com";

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
