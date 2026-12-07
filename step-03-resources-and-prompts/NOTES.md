# Step 03 notes

**Live MCP endpoint:** https://learn-mcp-step-03.amna-build-mcp.workers.dev/mcp

The step 2 notes server, now offering the same notes three ways: four tools, each note as a resource at `note://{id}`, and one prompt, `summarize_notes`.

## The three primitives and who controls each

| Primitive | Chosen by | Shape | Here |
| --- | --- | --- | --- |
| Tool | the **model** | a function with arguments the model picks | `list_notes`, `get_note`, `create_note`, `delete_note` |
| Resource | the **host app or the user** | read-only data at a URI | `note://{id}`, listed as `note://<uuid>` |
| Prompt | the **user** | a message template with arguments | `summarize_notes`, optional `tag` |

The important consequence: the model does not browse resources by itself. A resource is something the user attaches, so `get_note` is still needed for "the model needs a note now", while `note://{id}` serves "put this note in the chat".

## Notes as resources

- One registration covers every note: `new ResourceTemplate("note://{id}", { list: listNoteResources })`.
- `resources/list` calls the list callback, which reads KV and returns one concrete entry per note with `uri`, `name` (the title), `description` (the creation time) and `mimeType: "text/markdown"`.
- `resources/read` returns the note as Markdown: title, body and creation time.
- A missing note throws `ResourceNotFoundError`, so the client gets a protocol-level not-found error instead of an empty resource. This is the resource-layer version of the lesson from `get_note`: a URI is an address, not a permission, and a missing note should look the same as one the caller may not read.

## List-changed notifications, and how far they reach

`create_note` and `delete_note` call `handler.notify.resourcesChanged()`. That publishes `notifications/resources/list_changed` onto the `subscriptions/listen` bus that `createMcpHandler` owns.

**Why it only reaches clients on the same handler:** the bus lives in memory, inside one copy of the Worker. A client listening on a different copy, or on a different Worker, has a different bus, so it never sees the notification. That is fine here for two reasons:

1. A stateless server promises nothing about which copy answers the next request, so a cross-copy push is not something the protocol offers.
2. The list is cheap to re-read, and the server tells clients how long a list may be reused, so a client that misses the notice still refreshes.

The ack frame also matters: the client says which change types it wants, and the server replies with the subset it will honour, so nothing arrives unrequested.

### Watch it arrive with two terminals

Terminal 1 holds the subscription stream open:

```bash
curl -N -sS -X POST http://localhost:8788/mcp \
  -H 'content-type: application/json' \
  -H 'accept: text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: subscriptions/listen' \
  -d '{"jsonrpc":"2.0","id":"listen-1","method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

Terminal 2 creates a note while terminal 1 is still open:

```bash
curl -sS -X POST http://localhost:8788/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' \
  -H 'Mcp-Name: create_note' \
  -d '{"jsonrpc":"2.0","id":"2","method":"tools/call","params":{"name":"create_note","arguments":{"title":"Notification demo","body":"Created while a listener was open."},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1.0.0"}}}}'
```

Terminal 1 then prints, in order:

```text
event: message
data: {"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/subscriptionId":"listen-1"}}}

event: message
data: {"jsonrpc":"2.0","method":"notifications/resources/list_changed","params":{"_meta":{"io.modelcontextprotocol/subscriptionId":"listen-1"}}}
```

Two separate `curl` processes work because each one reads its own connection. A single test process cannot do this: the Workers runtime refuses to read one request's stream from another request's context, so the notification is covered by this demo rather than by an automated test.

## The prompt, and why skills have taken over

`summarize_notes` has one optional argument, `tag`, and returns one user message. The handler builds text only; it has no side effects. The message tells the model to call `list_notes` first, then open the notes it needs with `get_note` or their `note://` resources.

Notes have no stored tags yet, so `tag` is a word to narrow the notes, matched by the model against titles and bodies. That is stated in the argument's description rather than being implied.

**Why prompts are rarely used today:**

- A prompt only helps if the user can find it. Clients surface them differently, and some show none at all, so a prompt can silently not exist for half the audience.
- The user has to choose it before the model knows the task, so it cannot adapt to what is already in the conversation.
- It is a template, not knowledge: it cannot be versioned, discovered or loaded on demand while the conversation is running.

**How a skill served over MCP differs (step 10):**

| | Prompt | Skill over MCP |
| --- | --- | --- |
| Who picks it | the user, up front | the model, when the task needs it |
| When it loads | only when a person runs it | on demand, mid-task |
| Where it lives | a message template in the server | a `skill://` resource the client reads |
| Across clients | inconsistent menus and support | one read path, the same as any resource |

The conclusion for this server: keep the prompt small because the step teaches the primitive, but put reusable know-how in a skill when step 10 arrives.

## Tool, resource or prompt?

The test for each feature: **who decides that it happens?** The model (tool), the host app or the user attaching data (resource), or the user starting a task from a menu (prompt).

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | tool | The model decides it needs an overview, and it needs the ids to act next. The list is filtered by a `limit` and sorted newest first, which is a model-shaped question, not a fixed address. |
| `get_note` | tool | "The model needs this note while answering." The model supplies the id after reading the list, and gets a short summary plus structured content it can reason over. |
| `create_note` | tool | It writes. Only a tool has arguments and a side effect, and its annotations tell the host it is not read-only. |
| `delete_note` | tool | Same reason, and `destructiveHint: true` lets the host ask first. A resource is read-only by design. |
| `note://{id}` | resource | The user or the host decides to attach one note to the conversation, and reading it changes nothing. It also gives MCP Apps (`ui://`) and skills (`skill://`) the same footing in later steps. |
| `resources/list` entries | resource | The host browses this list to offer something to attach. The model never sees it unless the host chooses to show it. |
| `summarize_notes` | prompt | The user starts the task by picking it and optionally typing a word to narrow it. Nothing about the data depends on it: the work still happens through the tools and resources. |

### What should move

- **`summarize_notes` should move to a skill in step 10.** It is a canned procedure that only works when a person finds it, and clients surface prompts inconsistently. A `skill://` resource loads when the model needs the procedure, on demand and mid-task, and reads the same in every client.
- **The note list could lean on the resource list more.** The resource list already returns every note with its title and creation time, so a future version could keep `list_notes` only for its paging and sorting behaviour rather than as the only way to see what exists.
- **Nothing else should move.** The three write or read-by-id tools have to stay tools, because only the model can decide mid-answer that it needs a note, and a resource can never create or delete one.
- **A tag filter would be a tool, not a prompt argument.** `summarize_notes` takes `tag` as a hint because notes have no stored tags. Once notes carry tags, searching them belongs in a tool such as `search_notes`, where the model can call it whenever it needs it.

## Live check after deploying

Deployed as `learn-mcp-step-03` (version `7106439e-9dd6-495b-a229-f68198ae049a`). Against the live URL:

- `tools/list` returns the four notes tools.
- `prompts/list` returns `summarize_notes` with one optional `tag` argument.
- `resources/list` returns one entry per note (`note://<uuid>`, `text/markdown`), with `ttlMs` of 0 and `cacheScope: "private"`, so a client re-reads rather than sharing a cached list.
- `resources/read` on a note returns Markdown: title, body, creation time.
- `resources/read` on `note://does-not-exist` returns a protocol error (code `-32602`) with the note's URI in `data`, not an empty resource.
- `prompts/get` with `tag` returns a user message naming the tag and telling the model to start with `list_notes`.

**One behaviour to expect while testing:** Workers KV can be up to about a minute stale. A note created seconds earlier can be readable at its own URI (`resources/read`) while the new `resources/list` still shows the older set. It is not a bug, and it is the reason the list is cheap to re-read. Give it a minute before deciding a client is hiding a resource.

## Tests

`npm test` runs 7 tests in the Workers runtime:

1. lists the notes tools
2. creates, reads, lists and deletes a note
3. returns a recoverable error for a missing note
4. keeps no state between concurrent requests
5. lists notes as resources and reads one
6. answers with a not-found error when a resource does not exist
7. offers the `summarize_notes` prompt and builds its message

## Testing in the clients

**Claude (claude.ai):** the connector answers `create_note`, and `summarize_notes` appears in the composer's **+** menu, listed under the connector as **Summarize notes**, so a person can start the task from there. See `claude.png`.

**ChatGPT (custom MCP server):** the server is connected as a connector and `create_note` runs from a chat. ChatGPT renders the returned note as a card with its title, body and note id (`785fef66-…`), not as plain text. See `chatgpt.png`.

Both screenshots show a note created through the connector. The note as an *attached resource* is shown through `resources/list` and `resources/read` in the live check above, and can be seen in the Inspector's **Resources** tab: list resources, pick a `note://` entry, read it.

## Practice questions

Answered all ten without AI and marked them against the answers: the difference between the three primitives, who chooses each one, `listChanged` on the subscription stream, treating resource text as data rather than instructions, and testing a resource through the protocol rather than through its handler function.

## Reflection

1. I learned the difference between MCP tools, resources, and prompts, and how each one gives the AI client a different way to interact with information.
2. The challenging part was understanding how resources and prompts work across different MCP clients. I worked through it by studying the concepts and testing the server with MCP clients and the Inspector.
3. Next, I want to learn how MCP resources can be used to build interactive widgets and deliver reusable AI skills.
