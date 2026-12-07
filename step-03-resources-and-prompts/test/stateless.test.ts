import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Direct SELF.fetch calls bypass the HTTP layer, so no Host header exists.
// The handler enables DNS-rebinding checks for *.workers.dev URLs, which would
// reject these requests. A neutral host skips that edge-only check.
const MCP_URL = "https://learn-mcp-step-03.example.com/mcp";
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
async function rpc(request: JsonRpcRequest): Promise<JsonRpcResponse> {
  // Modern requests name the method in a header; see nameHeaderFor above.
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": request.method,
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

describe("learn-mcp-step-03", () => {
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

  it("lists notes as resources and reads one", async () => {
    const created = await callTool("create_note", {
      title: "Resource check",
      body: "Attach this note to a chat.",
    });
    const id = (created.result?.structuredContent as Note).id;

    const listed = await rpc({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "resources/list",
      params: { _meta: { ...ENVELOPE_META } },
    });

    expect(listed.error).toBeUndefined();
    const uris = listed.result?.resources?.map((resource) => resource.uri);
    expect(uris).toContain(`note://${id}`);

    const read = await rpc({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "resources/read",
      params: {
        uri: `note://${id}`,
        _meta: { ...ENVELOPE_META },
      },
    });

    expect(read.error).toBeUndefined();
    const contents = read.result?.contents ?? [];
    expect(contents[0]?.uri).toBe(`note://${id}`);
    expect(contents[0]?.text).toContain("Attach this note to a chat.");

    await callTool("delete_note", { id });
  });

  it("answers with a not-found error when a resource does not exist", async () => {
    const read = await rpc({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "resources/read",
      params: {
        uri: "note://missing-note",
        _meta: { ...ENVELOPE_META },
      },
    });

    // A missing resource is a protocol error, not an empty resource.
    expect(read.error).toBeDefined();
    expect(read.result).toBeUndefined();
  });

  it("offers the summarize_notes prompt and builds its message", async () => {
    const listed = await rpc({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "prompts/list",
      params: { _meta: { ...ENVELOPE_META } },
    });

    expect(listed.error).toBeUndefined();
    const summarize = listed.result?.prompts?.find(
      (prompt) => prompt.name === "summarize_notes",
    );
    expect(summarize).toBeDefined();
    expect(summarize?.arguments?.map((arg) => arg.name)).toContain("tag");

    const got = await rpc({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "prompts/get",
      params: {
        name: "summarize_notes",
        arguments: { tag: "Karachi Foods" },
        _meta: { ...ENVELOPE_META },
      },
    });

    expect(got.error).toBeUndefined();
    const text = got.result?.messages?.[0]?.content?.text ?? "";
    expect(text).toContain("Karachi Foods");
    expect(text).toContain("list_notes");
  });
});
