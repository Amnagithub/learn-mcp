# Step 02 notes

**Live MCP endpoint:** https://learn-mcp-step-02.amna-build-mcp.workers.dev/mcp

Four notes tools on Cloudflare Workers, with the notes stored in Workers KV (binding `NOTES`, keys `note:<uuid>`) so they survive between requests and across copies of the Worker.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Lists the account's notes, newest first, with each note's id and title | read-only |
| `get_note` | Opens one note by id | read-only |
| `create_note` | Creates a note with a title and a body | not read-only, not destructive, not idempotent |
| `delete_note` | Permanently deletes one note by id | destructive, idempotent |

## Bad vs good tool design

The bad version is in `src/bad-tool-example.ts` (not imported by the Worker). It is a note-creation tool called `save`, with no description, a schema that accepts anything, and no output schema or annotations. The good version is `create_note` in `src/index.ts`.

| Design choice | Bad: `save` | Good: `create_note` |
| --- | --- | --- |
| Name | `save` could mean save anything | `create_note` names the object and the action |
| Description | none | says when to use it: recording a call summary or follow-up |
| Input schema | `data: any`, no shape or limits | `title` 1–100 and `body` 1–2000, both required |
| Output | raw text | `id`, `title`, `body`, `createdAt` plus a short text summary |
| Annotations | none | read-only false, destructive false, idempotent false |
| Errors | none | a missing note returns a recoverable `isError` message |

Why the good version is chosen correctly more often:

1. **Names are search keys.** Clients such as claude.ai search a connector's tools using the words in the user's request. A request about a "note" matches `create_note`; `save` shares no words with the request, so the tool may never be shortlisted.
2. **Descriptions are prompts.** `create_note` tells the model when to use it. `save` has no description, so the model has nothing to compare with requests such as "record that Ali wants a price list".
3. **Schemas are guardrails.** The good schema tells the model exactly which fields to supply and rejects empty or oversized input early. `data: any` gives no guidance and lets a bad call through.
4. **Structured output and annotations.** The host can render `create_note`'s structured result and knows it does not delete anything, so it can call it without a destructive confirmation. The bad tool returns untyped text and carries no safety hints.
5. **Granularity.** `create_note` does one job. `save` overlaps with every other "save" action, so the model cannot tell it apart from saving a draft, a settings change or an edit.

A concrete prompt such as "Save a note that Ali at Karachi Foods wants a price list on Friday" points at `create_note` through the repeated words *note* and the description's *record something*. Nothing in `save` gives the model that signal.

## Testing tool selection

The five prompts below never name a tool. I ran them in Claude and ChatGPT against the live server.

| # | Prompt | Tool called | Result |
| --- | --- | --- | --- |
| 1 | Note that Ali from Karachi Foods wants the price list by Friday. | `create_note` | Note saved, with an id |
| 2 | What notes do I have right now? | `list_notes` | See the defect below |
| 3 | Open the note about Karachi Foods and read it back to me. | `get_note` | The full note came back, including the body |
| 4 | Write down that the Lahore warehouse audit moved to the 14th. | `create_note` | Second note saved |
| 5 | Delete the note about the Lahore warehouse audit, it was a mistake. | `delete_note` | Note deleted, and the reply confirmed it cannot be undone |

Screenshots: `claude-1.png`, `claude-2.png` and `claude-3.png` (Claude), `chatgpt-1.png` and `chatgpt-2.png` (ChatGPT), and `create-note-tool.png` (MCP Inspector).

## The defect the screenshots caught

In Claude, `list_notes` answered:

> You have 3 notes, but the connector only gave me the count, not a list of titles or ids.

ChatGPT showed the same reply correctly, as a card with the title, id and deadline. The difference is what each host gives the model:

- ChatGPT renders the tool's **structured content** as a card, so the model and the user both see the details.
- Claude passes only the tool's **text content** to the model. That text said `Found 3 note(s), newest first.` and nothing else, so the model had no id and could not move on to `get_note` or `delete_note`.

The fix was to build the text summary from the notes themselves, with the id, title and creation time of each one, while leaving the bodies out to keep the reply small. The structured content stayed the same. After redeploying, `list_notes` returns:

```text
3 note(s), newest first. Use the id with get_note or delete_note:
- bbd72540-… — "Karachi Foods - price list for Ali (due THU Dec 10)" (created 2026-12-07T04:17:22.236Z)
- b803854b-… — "Karachi Foods - price list for Ali (due Fri Dec 11)" (created 2026-12-07T04:05:21.424Z)
- 7c22aa50-… — "Karachi Foods — Price List" (created 2026-12-07T03:50:58.548Z)
```

The lesson: structured content is for the host to render, not a promise that the model can read it. A tool's text summary has to stand on its own.

## Run, test and deploy it

From the step folder in WSL Ubuntu:

```bash
npm install
npm run dev      # local Worker on http://localhost:8787/mcp
npm test         # four tests in the Workers runtime
npm run typecheck
npm run deploy   # publishes learn-mcp-step-02
```

The local Inspector needed the WSL address rather than `localhost`, because the Inspector runs on Windows and the dev server runs in WSL:

```bash
npm run dev -- --port 8788 --ip 0.0.0.0
```

Then connect Streamable HTTP to `http://<wsl-ip>:8788/mcp`.

## Reflection

1. I learned that a tool's name, description and schema are the whole interface the model sees, and that structured output alone is not enough because Claude only reads a tool's text summary.
2. What was hard was connecting the MCP Inspector: it kept saying "fetch failed" and I kept changing the URL, when the real problem was that no dev server was running on that port and the Inspector on Windows had to reach the WSL server by its IP. Checking the listening ports first got me past it.
3. Next I want to learn how resources and prompts differ from tools, and how other clients decide what to pass from a tool result to the model.
