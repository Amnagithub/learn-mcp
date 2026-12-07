import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Direct SELF.fetch calls bypass the HTTP layer, so no Host header exists.
// The handler enables DNS-rebinding checks for *.workers.dev URLs, which would
// reject these requests. A neutral host skips that edge-only check.
const MCP_URL = "https://learn-mcp-step-02.example.com/mcp";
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

type Note = { id: string; title: string; body: string };

describe("learn-mcp-step-02", () => {
  it("lists the notes tools", async () => {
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
    expect(names).toEqual(
      expect.arrayContaining([
        "list_notes",
        "get_note",
        "create_note",
        "delete_note",
      ]),
    );
  });

  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", {
      title: "Karachi Foods call",
      body: "Ali wants a price list on Friday.",
    });

    expect(created.error).toBeUndefined();
    const note = created.result?.structuredContent as Note | undefined;
    expect(note?.title).toBe("Karachi Foods call");
    expect(typeof note?.id).toBe("string");

    const id = note!.id;

    const fetched = await callTool("get_note", { id });
    expect(fetched.error).toBeUndefined();
    expect(fetched.result?.structuredContent).toMatchObject({
      id,
      title: "Karachi Foods call",
      body: "Ali wants a price list on Friday.",
    });

    const listed = await callTool("list_notes", { limit: 50 });
    expect(listed.error).toBeUndefined();
    const notes = listed.result?.structuredContent?.notes as
      | Note[]
      | undefined;
    expect(notes?.map((entry) => entry.id)).toContain(id);

    const deleted = await callTool("delete_note", { id });
    expect(deleted.error).toBeUndefined();
    expect(deleted.result?.structuredContent).toEqual({ deleted: true, id });

    const gone = await callTool("get_note", { id });
    expect(gone.error).toBeUndefined();
    expect(gone.result?.isError).toBe(true);
  });

  it("returns a recoverable error for a missing note", async () => {
    const response = await callTool("get_note", { id: "missing-note" });

    expect(response.error).toBeUndefined();
    expect(response.result?.isError).toBe(true);
  });

  it("keeps no state between concurrent requests", async () => {
    // Twenty notes created at once. The Worker may answer these on different
    // copies, and the notes live in shared KV, so every reply must carry its
    // own title. A module-level McpServer would instead be rejected by the
    // SDK's assertNotServing guard and those calls would fail with HTTP 500.
    const titles = Array.from({ length: 20 }, (_, i) => `Rep-${i}`);

    const responses = await Promise.all(
      titles.map((title) =>
        callTool("create_note", { title, body: "concurrency test" }),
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
    await Promise.all(ids.map((id) => callTool("delete_note", { id })));
  });
});
