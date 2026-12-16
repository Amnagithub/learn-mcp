# Security model: Stockroom sales MCP server

This is the threat model for the server in this step, the controls that answer
each risk, and the test that proves each control. It is written for the client's
security questionnaire: every claim here names something the code does, and the
last column names where a test (or a command) shows it.

## What the server is

A remote MCP server on Cloudflare Workers. It holds a company's sales data in
Neon (customers, orders, products), runs background work (queues, a Workflow,
tasks, events), and renders small HTML widgets in the client. It acts for a
signed-in person, and the model decides which tools to call.

## What is protected

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| One company's business rows | Neon Postgres, one database or schema per tenant, row-level security forced | A leak is a competitor's customer list |
| People's identity and roles | Cloudflare D1 (Better Auth tables) | Wrong roles mean wrong access |
| Access tokens and sessions | Issued by this server's auth (Better Auth + JWT) | A stolen token is the caller |
| Per-user state (drafts, rate counters, subscriptions) | Durable Objects, named from the verified tenant | Mixing users would mix their work |
| Secrets (auth key, confirmation key, database URL) | Worker secrets and git-ignored `.dev.vars` | A leaked secret outlives any bug fix |
| Reports, imports and events in flight | Neon, Queues, Workflows | Background work can outlive the request that started it |

## Who can call it

- **Anonymous** - no token. Can read the discovery documents and the sign-in
  pages, and nothing else.
- **A signed-in user of a company** - a token from this server's authorization
  server, carrying `sub` (user) and `org_id` (company).
- **An admin** of that company - the same token, a role read from D1.
- **Background work** - a queue consumer or Workflow step, carrying the tenant
  envelope of the request that started it, or a service identity of its own.
- **An attacker** - anyone who can send HTTP, guess or steal a token, write a
  customer name, import a CSV, or deliver a queue message twice.

## Entry points

`/mcp` (all tools, resources, and the Tasks and Events extension methods),
`/sign-in`, `/consent`, `/choose-company`, `/accept-invitation`,
`/.well-known/*` discovery, the queue consumers, and the Workflow.

## Trust boundaries

1. **Client to server.** The model and the client are outside. Anything they
   send is a request: tool arguments, `requestState`, task and event IDs.
2. **Outsider text to model.** Customer names, product names, imported rows,
   event payloads and widget text are written by people outside the server.
   They are data, even when they look like instructions.
3. **Server to database.** The Worker reaches Neon only through Hyperdrive, with
   the company set per transaction. Only migration and seed scripts use the
   owner's connection string, from a git-ignored file.
4. **Request to background work.** A queue message or a Workflow step runs later,
   when the user may have been removed or demoted.

## Risks, controls and proof

Ranked by how much damage a mistake would do.

| # | Risk | Control | Proof |
| --- | --- | --- | --- |
| 1 | **Cross-tenant read or write**: a guessed run ID, an injected company name, a shared cache, or a tool that takes an `orgId` argument | The company comes only from the verified token; every query takes it as `$1`; forced row-level security on every business table; KV, DO and cache names start with `org:<orgId>`; no tool schema accepts a company or user field | `test/tenancy/isolation.test.ts`: "refuses a token that names another company", "ignores a company or user id written into a tool's arguments", "names none of those fields in any tool's schema", "keeps two companies' settings under different keys". RLS itself: `npm run matrix` |
| 2 | **Token confusion**: a token from another app or server is replayed here | The token is checked for signature, issuer (`<origin>/api/auth`), audience (`<origin>/mcp`) and expiry; the user's token is never passed on - the server reaches Neon through its own Hyperdrive credentials | `test/stateless.test.ts`: "refuses a token issued for a different issuer", "refuses a token issued for another server", "refuses a request with no access token" |
| 3 | **Prompt injection** through a customer name, an imported row or an event payload, turning a read into a write | Outsider text is escaped and bounded inside `<untrusted label="...">`; catalog names are matched as SQL parameters, never SQL; every write validates its input, takes identity from the token, and destructive ones confirm | `test/security.test.ts`: "escapes a name that tries to close its tag and add markup", "keeps an injected customer name inside the event's data envelope", "stays one literal CSV field, not a new row or SQL", "is matched against the catalog as a parameter, never as SQL", "still enforces the row rules on an injected row" |
| 4 | **A destructive action without consent**, or a confirmation replayed, edited, expired or used by someone else | `approve_report` and `cancel_report` return `input_required` with a form that makes the person type the run ID; `requestState` is HMAC-sealed and binds company, user, tool, arguments hash, expiry and a nonce; a client without elicitation gets a sealed token for a second call | `test/security.test.ts`: the "sealed confirmation state" and "the confirmation gate" groups (changed arguments, another tool, another company, another user, expired, edited, wrong key, missing, wrong typed word) |
| 5 | **Stale authority in background work**: a removed or demoted user's job keeps running | Every consumer and Workflow step re-reads membership and role from D1 right before acting; a lost right stops the work and records why | `test/tenancy/isolation.test.ts`: "refuses the remaining batches instead of writing them" (import), "refuses to publish after the approver is demoted" (Workflow). `test/security.test.ts`: "acknowledges an event whose sender was removed instead of delivering it" |
| 6 | **Resource exhaustion**: an oversized or malformed input, a huge page, a tight poll | Every schema is bounded (lengths, ranges, enums, `max()` page sizes); the CSV import is capped at 100 KB and 200 rows; polls carry a cursor and a `nextPollMs`; a per-user write limit (20 calls a minute) runs in a Durable Object | `test/security.test.ts`: "caps the CSV at the byte and row limits", "rejects a header without the required columns", "rejects bad quantities and dates with a reason". `test/durable-objects.test.ts`: "returns a clear rate-limit error when write limit is exceeded" |
| 7 | **Secret leakage** into logs, errors, audit rows or tool results | Secrets come from Worker secrets or `.dev.vars` (git-ignored); connection strings are never logged; log text is redacted; the audit log stores who/tool/outcome/duration and never arguments or results; tool errors say what to check, not the driver message | `test/security.test.ts`: "redacts a connection string with its password", "redacts bearer tokens, webhook secrets and key assignments", "keeps an error's message but not its credentials", "writes an audit line with who and what, never the arguments" |
| 8 | **Abuse and cost**: one caller hammering the server | Per-user write limit in the Durable Object; the import and event queues have retry limits and dead-letter queues; Workflow steps have retries and timeouts | `test/durable-objects.test.ts` rate-limit test; the queue and Workflow settings in `cloudflare.config.ts` |
| 9 | **Over-powerful tools**: a read-only need gets a tool that can delete | Tools are split by job (`list_orders` reads, `create_order` writes one order, `cancel_report` needs owner-or-admin), write tools are rate-limited, admin tools check the role from D1, and every destructive annotation is honest (`destructiveHint`) | `test/stateless.test.ts` tool list; `test/tenancy/isolation.test.ts` role tests; `test/tasks.test.ts` "lets an admin cancel, but not answer, another user's task" |

## The riskiest detail: confirmation state

`requestState` is client-held and comes back as attacker-controlled input. The
seal is HMAC-SHA256 with `CONFIRM_SECRET`; the payload holds the company, the
user, the tool, a SHA-256 of the canonical arguments, an expiry (ten minutes)
and a nonce. Verification checks the signature in constant time, then the
expiry, then each binding, and each failure has its own reason. What the seal
does **not** do is prove the client showed the person the form: the server can
only check that the state it gets back is the one it made for this exact
request by this exact user. That is why the database checks (role, membership)
still run after the confirmation, not instead of it.

## What is deliberately not done

- **Per-tool OAuth scopes** (`requireScopes`). The SDK helper checks the token's
  scopes before a request is dispatched and answers with a scope challenge (a
  403 with `WWW-Authenticate`). It leaves authorization that depends on data to
  the server - here, the role check in D1, which every admin tool does. The
  authorization server in this stack issues the standard OIDC scopes
  (`openid`, `profile`, `email`, `offline_access`) and no per-tool ones, so
  wiring `requireScopes` today would challenge every client for a scope it
  cannot get. The role checks stay the enforcement, and per-tool scopes are the
  next step once the auth server issues them.
- **Webhook event delivery.** Events are delivered by poll only (see step 15).
  Webhook delivery would need URL validation (https, no private address, no
  redirects), Standard Webhooks signatures and TTL-scoped subscription state.
- **Email verification.** There is no mail provider in this stack (noted in
  `src/auth-options.ts`), so an address is not proven; the invitation flow is
  what ties a person to a company.

## Secrets and rotation

| Secret | Where | How to rotate |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret | Set a new value with `cf workers secrets update BETTER_AUTH_SECRET`; every session and token stops validating, so users sign in again. |
| `CONFIRM_SECRET` | Worker secret | Set a new value the same way; pending confirmations stop verifying (they expire in ten minutes anyway), nothing else changes. |
| `DATABASE_URL` (owner) | `.dev.vars` only, git-ignored | Rotate the role's password in Neon and update the file; the Worker never holds it. |
| Hyperdrive connection | Cloudflare Hyperdrive config | Rotate in the Cloudflare dashboard; the Worker holds only the binding. |

Never commit `.dev.vars`: `.gitignore` covers it and `.dev.vars.example` holds
placeholders only.

## How to run the proof

```bash
npm test            # the unit, request and tenant suites
npm run matrix      # row-level security across two tenants (needs the database)
```

The tests above are named as they appear in the files, so a reviewer can open
one and read the attack it performs.
