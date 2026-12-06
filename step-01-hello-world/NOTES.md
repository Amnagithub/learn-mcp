# Step 01 notes

**Live MCP endpoint:** https://learn-mcp-step-01.amna-build-mcp.workers.dev/mcp

## Statelessness: the handler is shared, the server is not

**"Stateless" means the server does not remember anything between requests.** Every request must carry everything needed to answer it: the tool name, the arguments, the protocol version and the client capabilities. The server answers that one request and keeps nothing for the next one.

A simple analogy is a help desk where each customer fills out a fresh form. The clerk answers the form in front of them and does not keep a running notepad from the previous customer. Two customers at once get two separate forms, so one person's details cannot end up on the other person's answer.

### Why `createMcpHandler` can live at module level

`const handler = createMcpHandler(createServer)` is created once, when the Worker starts. It is safe to share because it holds no request data. Think of it as the reception desk: it knows how to build a server for a request, but it does not remember the request itself.

The 2026-07-28 MCP spec removed sessions and the `initialize` handshake, so any copy of the Worker can answer any request; nothing needs to stick to one instance. Anything that must persist between requests belongs in a store such as KV, D1, Neon or a Durable Object, never in module-level memory.

### Why `createServer` must return a fresh `McpServer` for every request

`createServer()` builds a new `McpServer`, registers the `greet` and `get_time` tools, and returns it. The handler uses that server for one request and then discards it.

A fresh server means each request gets its own tool registrations and its own request and response bookkeeping. Two overlapping requests never share the same object, so one request cannot overwrite or leak into another.

### What happens if a module-level `McpServer` singleton is reused

If `createServer()` returned the same `McpServer` every time, all concurrent requests would share one object. The MCP SDK guards against this: while a server is serving a request it has a transport attached, and `assertNotServing(server)` throws:

> The factory returned an instance that is still serving another request. Return a new instance for each request.

The handler catches that error and returns an HTTP **500** response with a JSON-RPC **"Internal server error"** (code `-32603`). It does not quietly mix up replies: the overlapping requests fail.

In the 20-concurrent-request test, those requests would fail at `expect(res.status).toBe(200)` instead of returning their greetings. That is why the test uses a different name for every request and checks each greeting against its own name.

**In short:**

- `createMcpHandler(...)` at module level: **safe**, because it holds no request data.
- `createServer()` per request: **required**, because each request needs its own `McpServer`.
- A shared `McpServer`: **rejected** by `assertNotServing` with HTTP 500 / JSON-RPC internal server error.

## Run it locally

From the step folder in WSL Ubuntu:

```bash
npm install
npm run dev
```

Wrangler starts the local Worker at `http://localhost:8787`. The MCP endpoint is:

`http://localhost:8787/mcp`

Test it with the MCP Inspector: connect to that URL, list the tools, then call `greet` and `get_time`.

## Run the tests

```bash
npm test
```

The tests run in the Workers runtime through `@cloudflare/vitest-plugin`. The suite has four tests. The statelessness test sends 20 concurrent `tools/call` requests to `greet`, each with a different name, and checks that every reply carries its own name.

Type-check the project with:

```bash
npm run typecheck
```

## Deploy to Cloudflare

Wrangler is logged in to the bootcamp account. From the step folder:

```bash
npm run deploy
```

This runs `wrangler deploy` and publishes the Worker named `learn-mcp-step-01` to:

`https://learn-mcp-step-01.amna-build-mcp.workers.dev`

The live MCP endpoint is:

`https://learn-mcp-step-01.amna-build-mcp.workers.dev/mcp`

The `amna-build-mcp` workers.dev subdomain is registered on the account, so later steps can reuse it.

## Connect and test in Claude

Add the server to your Claude account under **Customize → Connectors**, using the live `/mcp` URL. It can then be used in supported Claude apps, including claude.ai, Claude Desktop and mobile apps.

In a new chat with the connector enabled, ask:

> Use the greet tool to say hello to Amna.

A successful test shows Claude calling `greet` with the name and returning the greeting.

**Test status:** Claude connected successfully, and `greet` and `get_time` were tested.

**Screenshot:** `claude.png` is currently unavailable and still needs to be added if required for the submission.

## Connect and test in ChatGPT

In ChatGPT, add the same URL as a custom MCP server. Give it a clear name, such as **Stockroom Step 01**. In a chat, select the server or ask ChatGPT to use its `greet` tool:

> Use the Stockroom Step 01 greet tool to say hello to Amna.

A successful test shows ChatGPT calling `greet` and returning the greeting.

**Test status:** ChatGPT connected successfully, and `greet` and `get_time` were tested.

**Screenshot:** `chatgpt.png` is saved in the step folder.

## Reflection

1. I learned how to build and deploy a stateless remote MCP server using TypeScript and Cloudflare Workers.
2. I learned why each request needs a fresh MCP server instance and how to test concurrent requests.
3. I successfully connected my deployed MCP server to Claude and ChatGPT and tested its tools.
