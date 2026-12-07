import { env } from "cloudflare:workers";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type ListResourcesCallback,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const SERVER_NAME = "learn-mcp-step-03";
const SERVER_VERSION = "1.0.0";

// Notes live in Workers KV, not in this Worker's memory. Cloudflare may run
// several copies of this Worker, so a note kept in memory would exist on only
// one copy and vanish when that copy shuts down. KV is shared by every copy.
//
// `env` comes from cloudflare:workers, which gives each request its bindings
// without keeping anything in module scope. That lets the handler stay at
// module level while the tools still reach the same shared store.
const NOTE_PREFIX = "note:";

const NoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
});

type Note = z.infer<typeof NoteSchema>;

function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

async function readNote(id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(noteKey(id), "json");
}

async function listNotes(limit: number): Promise<Note[]> {
  // KV lists keys in key order, so fetch the values and sort by time.
  // A production app with many notes would keep a separate time index.
  const listed = await env.NOTES.list({ prefix: NOTE_PREFIX, limit });
  const notes = (
    await Promise.all(
      listed.keys.map((key) => env.NOTES.get<Note>(key.name, "json")),
    )
  ).filter((note): note is Note => note !== null);

  notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return notes;
}

/** A recoverable error: the model can read it, explain it and try again. */
function notFound(id: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: `No note with id "${id}". Use list_notes to see the available notes.`,
      },
    ],
  };
}

/**
 * Lists every note as a concrete resource, so a client can show
 * `note://<uuid>` instead of the raw `note://{id}` template.
 *
 * Resources are application-controlled: this list is what the host offers the
 * user to attach. Nothing here is chosen by the model.
 */
const listNoteResources: ListResourcesCallback = async () => {
  const notes = await listNotes(100);

  return {
    resources: notes.map((note) => ({
      uri: `note://${note.id}`,
      name: note.title,
      description: `Account note created ${note.createdAt}`,
      mimeType: "text/markdown",
    })),
  };
};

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

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List the account notes, newest first. Use this when the user asks to see their notes, wants an overview, or needs a note id before opening or deleting a note.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum notes to return, from 1 to 50. Defaults to 20."),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSchema),
        count: z.number(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit }) => {
      const notes = await listNotes(limit ?? 20);

      // The text summary must carry the ids and titles: clients such as Claude
      // pass only this text to the model, so "Found 3 note(s)" would leave the
      // model unable to open or delete any of them.
      const summary =
        notes.length === 0
          ? "No notes found."
          : [
              `${notes.length} note(s), newest first. Use the id with get_note or delete_note:`,
              ...notes.map(
                (note) =>
                  `- ${note.id} — "${note.title}" (created ${note.createdAt})`,
              ),
            ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { notes, count: notes.length },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get one note",
      description:
        "Open one account note by its id. Use this when the user asks to read a specific note or gives a note id.",
      inputSchema: z.object({
        id: z
          .string()
          .min(1)
          .max(100)
          .describe("The note id, as returned by list_notes or create_note."),
      }),
      outputSchema: NoteSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const note = await readNote(id);

      if (note === null) {
        return notFound(id);
      }

      return {
        content: [{ type: "text", text: `${note.title}: ${note.body}` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Create a new account note with a short title and the note body. Use this when the user wants to record something, such as a call summary or a follow-up.",
      inputSchema: z.object({
        title: z
          .string()
          .min(1)
          .max(100)
          .describe("A short title for the note, up to 100 characters."),
        body: z
          .string()
          .min(1)
          .max(2000)
          .describe("The note text, up to 2000 characters."),
      }),
      outputSchema: NoteSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        title,
        body,
        createdAt: new Date().toISOString(),
      };

      await env.NOTES.put(noteKey(note.id), JSON.stringify(note));

      // Tell clients that are listening on this handler's subscriptions stream
      // that the resource list changed. The bus lives inside this Worker copy,
      // so a client on another copy will not hear it and simply re-lists; see
      // NOTES.md for why that is acceptable here.
      handler.notify.resourcesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Created note "${note.title}" (${note.id}).`,
          },
        ],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one account note by its id. Use this only when the user explicitly asks to delete a note; it cannot be undone.",
      inputSchema: z.object({
        id: z.string().min(1).max(100).describe("The id of the note to delete."),
      }),
      outputSchema: z.object({ deleted: z.boolean(), id: z.string() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await readNote(id);

      if (note === null) {
        return notFound(id);
      }

      await env.NOTES.delete(noteKey(id));

      handler.notify.resourcesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Deleted note "${note.title}" (${id}).`,
          },
        ],
        structuredContent: { deleted: true, id },
      };
    },
  );

  // The same notes, reachable the third way. A resource is read by the host or
  // attached by the user; the model never browses this list on its own, which
  // is why the tools above stay.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", { list: listNoteResources }),
    {
      title: "Account note",
      description:
        "One account note as Markdown: its title, body and creation time.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const note = await readNote(String(variables.id));

      if (note === null) {
        // A URI is an address, not a permission, so a note that is missing
        // looks the same as one the caller may not read. Answer with the
        // protocol's not-found error rather than an empty resource.
        throw new ResourceNotFoundError(
          uri.href,
          `No note at ${uri.href}. Use resources/list to see the available notes.`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: `# ${note.title}\n\n${note.body}\n\n_Created ${note.createdAt}_`,
          },
        ],
      };
    },
  );

  // Prompts are user-controlled: a person picks this from a menu and supplies
  // the argument. It only builds a message; the work happens through the tools
  // and resources above. Step 10 shows the modern alternative, a skill.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Summarize the account's notes, optionally only the notes that mention one word, such as a customer name.",
      argsSchema: z.object({
        tag: z
          .string()
          .max(50)
          .optional()
          .describe(
            "A word to narrow the notes, such as a customer name. Notes have no stored tags yet, so match this against titles and bodies. Leave empty for all notes.",
          ),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              tag
                ? `Summarize the account notes that mention "${tag}".`
                : "Summarize this week's account notes.",
              "Start with list_notes to see the notes and their ids, then open the ones you need with get_note, or read their note:// resources if the host lets you attach them.",
              "Group the result by customer, give the decisions and next steps, and list anything still open.",
            ].join("\n\n"),
          },
        },
      ],
    }),
  );

  return server;
}

// Created once, when the Worker starts. It holds no request data: every call
// runs the factory above, so concurrent requests never share a server.
//
// The tool callbacks above call `handler.notify`, which is safe because they
// only run while a request is being served, long after this line has run.
const handler = createMcpHandler(createServer);

export default {
  fetch(request, _env, ctx) {
    return handler(request, _env, ctx);
  },
} satisfies ExportedHandler;
