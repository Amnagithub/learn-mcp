import { env } from "cloudflare:workers";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type ListResourcesCallback,
} from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth";
import { forwardAuth } from "./auth-service";
import { mcpResourceUrl, tokenIssuer } from "./auth-options";
import { consentPage, signInPage } from "./pages";
import { resolveTenant, runWithTenant, TenantError, requireTenant, tenantKeyPrefix } from "./tenant";

const SERVER_NAME = "learn-mcp-step-04";
const SERVER_VERSION = "1.0.0";

// Notes live in Workers KV, not in this Worker's memory. Cloudflare may run
// several copies of this Worker, so a note kept in memory would exist on only
// one copy and vanish when that copy shuts down. KV is shared by every copy.
//
// `env` comes from cloudflare:workers, which gives each request its bindings
// without keeping anything in module scope. That lets the handler stay at
// module level while the tools still reach the same shared store.
//
// Every key starts with the company and the user from the verified token, so
// one big namespace can hold every company's notes without one caller seeing
// another's. The prefix is read from the request, never from a tool argument.
function notePrefix(): string {
  return `${tenantKeyPrefix(requireTenant())}note:`;
}

const NoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
});

type Note = z.infer<typeof NoteSchema>;

const CompanyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]),
  joinedAt: z.string(),
});

type CompanyMember = z.infer<typeof CompanyMemberSchema>;

function noteKey(id: string): string {
  return `${notePrefix()}${id}`;
}

async function readNote(id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(noteKey(id), "json");
}

async function listNotes(limit: number): Promise<Note[]> {
  // KV lists keys in key order, so fetch the values and sort by time.
  // A production app with many notes would keep a separate time index.
  //
  // The prefix is the caller's own, so the list cannot include another user's
  // notes even though every user shares this namespace.
  const listed = await env.NOTES.list({ prefix: notePrefix(), limit });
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
 * A refusal the caller may not work around: the model reads it out instead of
 * retrying. The 403 is stated plainly because the reason is not a secret: the
 * user can ask an admin, and hiding it would only make the agent guess.
 */
function forbidden(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `Forbidden (403): ${message}` }],
  };
}

/**
 * Lists the caller's notes as concrete resources, so a client can show
 * `note://<uuid>` instead of the raw `note://{id}` template.
 *
 * Resources are application-controlled: this list is what the host offers the
 * user to attach. Nothing here is chosen by the model, and only the caller's
 * own notes are listed.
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

  // Admin-only on purpose: it returns other people's email addresses, so it is
  // a permission check, not just a filter. The role comes from D1 for this
  // request, so a user demoted a moment ago is refused here immediately.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company with their role. Only a company admin can use this; a member gets a clear refusal. Use it when an admin asks who is in the company or who to contact about access.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum members to return, from 1 to 100. Defaults to 50."),
      }),
      outputSchema: z.object({
        members: z.array(CompanyMemberSchema),
        count: z.number(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit }) => {
      const tenant = requireTenant();

      if (tenant.role !== "admin") {
        return forbidden(
          "listing company members needs the admin role. You are signed in as a member of this company. Ask a company admin for the list or for access.",
        );
      }

      // The company comes from the tenant, never from the arguments, so this
      // query can only ever return the caller's own company.
      const rows = await env.AUTH_DB.prepare(
        'SELECT m."userId" AS userId, u.name AS name, u.email AS email, m.role AS role, m."createdAt" AS joinedAt FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ? ORDER BY m."createdAt" ASC LIMIT ?',
      )
        .bind(tenant.organizationId, limit ?? 50)
        .all<{
          userId: string;
          name: string;
          email: string;
          role: string;
          joinedAt: string;
        }>();

      const members: CompanyMember[] = rows.results.map((row) => ({
        userId: row.userId,
        name: row.name,
        email: row.email,
        // Better Auth can store `owner`; this server only ever grants `admin`
        // or `member`, so anything else is read as the weaker role.
        role: row.role === "admin" || row.role === "owner" ? "admin" : "member",
        joinedAt: row.joinedAt,
      }));

      // As with notes, the model sees only this text, so the emails and roles
      // have to be in it or the answer would be an unhelpful count.
      const summary =
        members.length === 0
          ? "This company has no members yet."
          : [
              `${members.length} member(s) of this company:`,
              ...members.map(
                (member) =>
                  `- ${member.name} <${member.email}> — ${member.role} (joined ${member.joinedAt})`,
              ),
            ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { members, count: members.length },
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

/**
 * A refusal that happens before MCP parses the request. It still answers in
 * JSON-RPC shape so the client reports a reason instead of a broken stream.
 */
function jsonRpcError(status: 401 | 403, message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    },
  );
}

/**
 * Cross-origin access for the two things a browser client reads: `/mcp` and the
 * discovery documents that point at it.
 *
 * An MCP client running in a page (a web app, or an app's own sign-in window)
 * fetches these from another origin. Without these headers the browser hides
 * the answer, and the client reports a network error instead of a sign-in
 * prompt. The token travels in the `Authorization` header, never in a cookie,
 * so a wildcard origin gives nothing away.
 */
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, last-event-id, mcp-method, mcp-name, mcp-protocol-version, mcp-session-id",
  // The challenge is the hand-off to sign-in; the client has to be able to read
  // it. The session id is echoed so client-side transports can keep it.
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
  "access-control-max-age": "86400",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function needsCors(pathname: string): boolean {
  return pathname === "/mcp" || pathname.startsWith("/.well-known/");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // A preflight is answered before any auth: it carries no token, and the
    // browser will not send the real request until this comes back.
    if (request.method === "OPTIONS" && needsCors(url.pathname)) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // The two pages come first: they are static, and creating the auth
    // instance per request costs a little work that they do not need.
    if (url.pathname === "/sign-in") {
      return signInPage();
    }

    if (url.pathname === "/consent") {
      return consentPage();
    }

    if (url.pathname === "/mcp") {
      // Better Auth is built per request, not once at module level. A long-lived
      // instance holds state that later requests must not share.
      const auth = createAuth(env);

      // `requireMcpAuth` checks the bearer token against this server's own
      // signing keys: signature, issuer, audience (`/mcp`) and expiry. With no
      // usable token it answers 401 and a `WWW-Authenticate` challenge pointing
      // at the protected-resource metadata, which is how a client finds the
      // sign-in flow instead of giving up.
      const protect = requireMcpAuth(
        auth,
        async (mcpRequest, claims) => {
          // The company comes from the verified token. Membership and role are
          // re-read from D1 here, so a removed or demoted user is refused on
          // their next call, not when their token happens to expire.
          let tenant;
          try {
            tenant = await resolveTenant(claims);
          } catch (error) {
            if (error instanceof TenantError) {
              return jsonRpcError(error.status, error.message);
            }
            throw error;
          }

          // The context travels with this request only. Tools, resources and
          // prompts read it with `requireTenant()` instead of taking a user or
          // company id from their arguments.
          return runWithTenant(tenant, () => handler(mcpRequest, env, ctx));
        },
        {
          resource: mcpResourceUrl(env.BETTER_AUTH_URL),
          // The issuer is the authorization server's own identifier, which is
          // `<origin>/api/auth` because Better Auth mounts its routes there.
          // Without this the check falls back to a value no real token carries
          // and every call is refused *after* a successful sign-in, which the
          // client reports as "connected, but no tools".
          issuer: tokenIssuer(env.BETTER_AUTH_URL),
        },
      );

      return withCors(await protect(request));
    }

    // Everything else belongs to Better Auth: `/api/auth/*` (sign-in, token,
    // JWKS, client metadata) and the OAuth and OIDC discovery documents, which
    // its plugins answer through an onRequest hook rather than a route of
    // their own.
    //
    // It is handed to the Durable Object because Workers Free allows 10 ms of
    // CPU per request and one sign-in needs about 140 ms, mostly the
    // deliberately slow password hash. See src/auth-service.ts.
    const response = await forwardAuth(env, request);
    return needsCors(url.pathname) ? withCors(response) : response;
  },
} satisfies ExportedHandler<Env>;

// The class the `AUTH_SERVICE` binding starts. Wrangler needs it exported from
// the entry module, not only defined in its file.
export { AuthService } from "./auth-service";
