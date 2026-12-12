# Step 07: Multi-Tenancy — notes

**Live MCP endpoint:** https://learn-mcp-step-07.amna-build-mcp.workers.dev/mcp

This file records what I built, what the checks showed, and what I still have to explain in my own words. The brief and the checklist live in `README.md`; this file is the evidence, and `TENANCY.md` holds the isolation-model decision.

## The live server

| Piece | Value |
|---|---|
| Worker | `learn-mcp-step-07` |
| Public URL | `https://learn-mcp-step-07.amna-build-mcp.workers.dev` |
| MCP endpoint | `/mcp` |
| Sign-in database | D1 `learn-mcp-step-07-auth` (`44e3a997-6004-4b68-b826-46addc22f6e2`) |
| Tenant cache | KV `learn-mcp-step-07-cache` (`8eef695b43d84d0c811e18d7567c22a2`) |
| Shared Hyperdrive | `f8d2cd8129cd49fcb9174383bada1e13` (caching disabled) |
| Enterprise Hyperdrive | `577abde5bac14953a0853bcb416b6466` (caching disabled) |
| Secrets | `BETTER_AUTH_SECRET` set with `cf deploy --secrets-file`; only its name was listed, never its value |
| Neon branches | shared `step-07` (`br-cool-term-bepfb2ns`), enterprise `step-07-enterprise` (`br-sparkling-sun-beonv37v`) |
| Migrations | Applied to both branches with `npm run migrate-tenants` before the first real request |

An unauthenticated `POST /mcp` answers `401` with the protected-resource metadata, so the sign-in from step 4 is still doing its job. The Worker reaches Neon only through the `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE` bindings; it holds no connection string of its own.

## What this step adds

| Tool | What it does |
|---|---|
| `list_my_companies` | Lists the companies the caller belongs to, the role in each, and which one this connection works in, plus the company-picker URL. |
| `get_company_settings` | Reads the current company's currency, fiscal year start and sales threshold from Neon. |
| `update_company_settings` | Changes those settings (admin only), validated with Zod. |
| `invite_member` | Creates an invitation for an email address and returns the accept link, because this server sends no email (admin only). |
| `remove_member` | Removes a person by email; their token stops working on the next call (admin only). |
| `list_company_members` | The step 4 tool, moved into the tenant-aware company module. |

The server also gains `/accept-invitation` and `/choose-company` pages. Switching company is a browser action, never a tool: no tool takes a company id, so the model cannot move the connection between tenants.

## How the tenant is resolved

`resolveTenant` runs once per request, from the verified token:

1. It reads the user id (`sub`) and company id (`org_id`) from the token.
2. It re-reads the caller's membership and role from the D1 membership table. A removed member or a demoted admin loses access on the next call, not when the token expires.
3. It looks up the company's tier: first the KV registry entry `org:<orgId>:registry`, then the `tenants` table in the shared database on a miss, and it caches the result for five minutes.
4. It returns `{ userId, organizationId, role, tier, databaseBinding }` and the rest of the request runs inside `runWithTenant`.

The registry value is validated before it is trusted: the binding name must match `HYPERDRIVE` or `HYPERDRIVE_*`, so a bad cache entry can never point the router at `AUTH_DB` or another binding. Anything malformed means the shared tier.

## Shared and dedicated tiers

- **Shared** companies keep their rows in the shared database, under forced row-level security, exactly as in step 6.
- **Dedicated** companies get their own Neon database. The registry row names the binding (`HYPERDRIVE_ENTERPRISE`), and `hyperdriveFor` in the tenant router picks it.

Tools never see the tier: they call `forTenant(tenant, work)` and the router chooses the database. Adding an enterprise customer is a registry row (`npm run tenant-tier`), not a code change.

The comparison of isolation models, the decision and its trade-offs are in `TENANCY.md`.

## Company-scoped names and background work

Everything that outlives a request starts with the company: KV keys, Durable Object names and the background-work envelope (`tenantKey`, `tenantObjectName`, `tenantEnvelope`). Later steps (Queues, Workflows, Tasks) reuse these helpers, so a message or task can never be handled for one company with another company's id.

## Tests and evidence

### The cross-tenant suite

`npm test`: **7 files, 105 tests passed**, including 27 in `test/tenancy/` (`keys.test.ts` 17, `isolation.test.ts` 10).

It covers: KV keys, Durable Object names and the envelope always start with the company; the request-scoped context does not leak between requests; the router picks the binding the registry names and refuses an unconfigured one; a token naming another company gets `403`; a removed member is refused on the next call; a demoted admin loses admin tools without a new token; extra `orgId`/`userId` arguments are ignored; no tool schema accepts a company or user id; two companies' settings cache keys differ; `list_my_companies` returns only the caller's companies.

### The data matrix

`npm run matrix`: **49 checks, 0 failures** on the shared branch.
`npm run matrix -- --database enterprise`: **49 checks, 0 failures** on the dedicated branch.

The matrix connects as the owner, drops to `app_connector`, acts as a probe company, and tries every business table and tool route against another company's rows. Everything runs in a transaction that is rolled back.

Planted bugs:

- `--plant with-check`: **CAUGHT** — 7 of 49 checks failed, because the probe could insert rows for another company.
- `--plant outside-tenant`: **CAUGHT** — 1 of 50 checks failed; the owner query saw 48 rows of the other company.
- `--plant no-org-filter`: the matrix stayed green with a NOTE, as expected: row-level security still hides the rows, and `npm test` (the SQL check) is what catches a missing `org_id` filter.

## Testing in the clients

Both clients are connected to the live server. The checklist asks for screenshots showing two users in different companies each seeing only their own data, and a cross-company request being refused, in **Claude** and **ChatGPT**.

Prompts that exercise the step:

- `Which company am I connected to? List my companies and their roles.`
- `Show my company's settings.`
- `Change the sales threshold to 250000.` (admin only; the demo company has admin)
- `Invite teammate@example.com as a member.` (returns the accept link; no email is sent)
- `List the members of my company.`
- `Remove teammate@example.com.`
- `Show me an order that belongs to another company.` (The answer must be the same "not found" as a missing order.)

The second user joins through the returned accept link, signs in with the invited email, and reconnects the connector.

| File | Client | What it shows |
|---|---|---|
| `claude.png` | Claude | testing this step's tools in Claude (1 of 3) |
| `claude.1.png` | Claude | testing this step's tools in Claude (2 of 3) |
| `claude.2.png` | Claude | testing this step's tools in Claude (3 of 3) |
| `chatgpt.png` | ChatGPT | testing this step's tools in ChatGPT (1 of 4) |
| `chatgpt.1.png` | ChatGPT | testing this step's tools in ChatGPT (2 of 4) |
| `chatgpt.2.png` | ChatGPT | testing this step's tools in ChatGPT (3 of 4) |
| `chatgpt.3.png` | ChatGPT | testing this step's tools in ChatGPT (4 of 4) |

## Practice questions

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C, 11 A, 12 B, 13 D, 14 A, 15 D — **15 of 15**, marked against the step README after answering all fifteen with no code open and no AI.

## Reflection

I followed all nine parts of the step: the three ways to keep tenants apart, choosing an isolation model per kind of customer, one tenant context per request, the tenant router for shared and dedicated databases, per-company settings and sign-in, tenant-scoped helpers for keys, objects, messages, runs and events, a company's life (invite, switch, remove, close), proving isolation with cross-tenant tests, and testing in Claude and ChatGPT. I learned how a single company gets an isolated environment: its data, its details, its own sign-in authority, and an invitation link that decides which company another person joins.

The hardest part was the setup around the code: creating the second Neon branch and its Hyperdrive configs without ever putting a connection string or password into a chat, and making the tests run reliably on Windows. I got past it by keeping secrets in `.dev.vars` and temporary files, passing only resource ids between steps, and running every command inside WSL where the Linux toolchain lives.

Next I want to learn search by meaning with pgvector: how embeddings live next to the same tenant-scoped rows, and how a search tool cites what it found or abstains.
