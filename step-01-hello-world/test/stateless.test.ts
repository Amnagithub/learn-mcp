import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Direct SELF.fetch calls bypass the HTTP layer, so no Host header exists.
// The handler enables DNS-rebinding checks for *.workers.dev URLs, which would
// reject these requests. A neutral host skips that edge-only check.
const MCP_URL = "https://learn-mcp-step-01.example.com/mcp";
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
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

/** Posts one JSON-RPC message and returns the parsed response. */
async function rpc(request: JsonRpcRequest): Promise<JsonRpcResponse> {
  // Modern requests name the method in a header; tool calls also name the tool.
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": request.method,
  };

  if (request.method === "tools/call" && request.params.name !== undefined) {
    headers["Mcp-Name"] = request.params.name;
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

function callTool(name: string, args: Record<string, unknown>) {
  return rpc({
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
  });
}

describe("learn-mcp-step-01", () => {
  it("lists the greet and get_time tools", async () => {
    const response = await rpc({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/list",
      params: {
        _meta: { ...ENVELOPE_META },
      },
    });

    expect(response.error).toBeUndefined();
    const names = response.result?.tools?.map((tool) => tool.name) ?? [];
    expect(names).toContain("greet");
    expect(names).toContain("get_time");
  });

  it("greets the name it was given", async () => {
    const response = await callTool("greet", { name: "Ayesha" });

    expect(response.error).toBeUndefined();
    expect(response.result?.structuredContent?.greeting).toBe(
      "Hello, Ayesha! Welcome to Stockroom.",
    );
  });

  it("returns an error for an unknown time zone instead of crashing", async () => {
    const response = await callTool("get_time", {
      timezone: "Mars/Olympus_Mons",
    });

    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBe(true);
  });

  it("keeps no state between concurrent requests", async () => {
    // Twenty different names, all in flight at once. If the McpServer were
    // created once at module scope, all requests would share it. The SDK's
    // assertNotServing guard rejects a server that is already serving another
    // request, so overlapping requests would fail with HTTP 500 and a JSON-RPC
    // "Internal server error" instead of returning their greetings.
    const names = Array.from({ length: 20 }, (_, i) => `Rep-${i}`);

    const responses = await Promise.all(
      names.map((name) => callTool("greet", { name })),
    );

    responses.forEach((response, index) => {
      expect(response.error).toBeUndefined();
      expect(response.result?.structuredContent?.greeting).toBe(
        `Hello, ${names[index]}! Welcome to Stockroom.`,
      );
    });
  });
});
