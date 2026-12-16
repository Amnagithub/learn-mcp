/**
 * The shared harness for the cross-tenant suite.
 *
 * It signs in real users through Better Auth, so the company each one gets is
 * made by the same hook a first sign-in uses, and it mints access tokens with
 * the same key and audience the OAuth server uses. A test can mint a token that
 * names a company the user does not belong to, which is the attack the suite
 * exists to refuse.
 */
import { env, SELF } from "cloudflare:test";
import { expect } from "vitest";
import { createAuth } from "../../src/auth";
import { mcpResourceUrl, tokenIssuer } from "../../src/auth-options";
import { tenantKey } from "../../src/tenant";

export const MCP_URL = "https://learn-mcp-step-18.example.com/mcp";
export const ORIGIN = "https://learn-mcp-step-18.example.com";
export const PROTOCOL_VERSION = "2026-07-28";

export const ENVELOPE_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
} as const;

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | null;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    tools?: Array<{
      name: string;
      inputSchema?: {
        type?: string;
        properties?: Record<string, unknown>;
      };
    }>;
    resources?: Array<{ uri: string; name?: string }>;
    contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
    prompts?: Array<{ name: string }>;
    isError?: boolean;
    skills?: Array<{
      uri: string;
      frontmatter: { name: string; description: string };
      resources: Array<{ uri: string; digest: string; size: number }>;
    }>;
    skill?: {
      uri: string;
      frontmatter: { name: string; description: string };
      resources: Array<{ uri: string; digest: string; size: number }>;
    };
    ttlMs?: number;
    cacheScope?: string;
  };
  error?: { code: number; message: string };
}

export interface Session {
  token: string;
  userId: string;
  organizationId: string;
  email: string;
  /** Mint a token with any company claim, for the "wrong company" tests. */
  mint: (organizationId: string) => Promise<string>;
}

function nameHeaderFor(method: string, params: { name?: string; uri?: string }) {
  if (method === "tools/call" || method === "prompts/get") {
    return params.name;
  }
  if (method === "resources/read") {
    return params.uri;
  }
  return undefined;
}

export async function rawRpc(
  method: string,
  params: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; body: JsonRpcResponse | null; text: string }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  if (token) {
    headers.authorization = `Bearer ${token}`;
  }

  const nameHeader = nameHeaderFor(method, params as { name?: string; uri?: string });
  if (nameHeader !== undefined) {
    headers["Mcp-Name"] = nameHeader;
  }

  const res = await SELF.fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params: { ...params, _meta: { ...ENVELOPE_META } },
    }),
  });

  const text = await res.text();

  const isEventStream =
    res.headers.get("content-type")?.includes("text/event-stream") ?? false;

  if (isEventStream) {
    const payload = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .join("");
    return { status: res.status, body: JSON.parse(payload) as JsonRpcResponse, text };
  }

  try {
    return { status: res.status, body: JSON.parse(text) as JsonRpcResponse, text };
  } catch {
    return { status: res.status, body: null, text };
  }
}

export async function rpc(
  method: string,
  params: Record<string, unknown>,
  token: string,
): Promise<JsonRpcResponse> {
  const response = await rawRpc(method, params, token);
  expect(response.status).toBe(200);
  if (!response.body) {
    throw new Error(`No JSON-RPC body in: ${response.text}`);
  }
  return response.body;
}

export function callTool(
  name: string,
  args: Record<string, unknown>,
  token: string,
) {
  return rpc(
    "tools/call",
    {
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
    token,
  );
}

/** Signs up a real user and returns a token for their new personal company. */
export async function signedIn(
  role: "admin" | "member" = "admin",
): Promise<Session> {
  const auth = createAuth(env);
  const email = `${crypto.randomUUID()}@example.com`;

  const created = await auth.api.signUpEmail({
    body: { email, password: "password-1234", name: "Tenant Test" },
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

  // The test runtime has no Neon, so a company with no cache entry would make
  // `resolveTenant` attempt a registry read and wait for a connection that
  // cannot exist. Writing the shared entry that the step-07 migration also
  // writes keeps tests on the same path a migrated branch takes.
  await env.TENANT_KV.put(
    tenantKey({ organizationId: membership.organizationId }, "registry"),
    JSON.stringify({ tier: "shared", databaseBinding: "HYPERDRIVE" }),
  );

  const mint = async (organizationId: string): Promise<string> => {
    const issued = await (
      auth.api as unknown as {
        signJWT: (input: {
          body: {
            payload: Record<string, unknown>;
            overrideOptions?: Record<string, unknown>;
          };
        }) => Promise<{ token: string }>;
      }
    ).signJWT({
      body: {
        overrideOptions: { jwt: { issuer: tokenIssuer(env.BETTER_AUTH_URL) } },
        payload: {
          sub: userId,
          org_id: organizationId,
          azp: "vitest",
          aud: mcpResourceUrl(env.BETTER_AUTH_URL),
        },
      },
    });
    return issued.token;
  };

  return {
    token: await mint(membership.organizationId),
    userId,
    organizationId: membership.organizationId,
    email,
    mint,
  };
}
