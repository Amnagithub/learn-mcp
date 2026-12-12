# Tenancy decision record

Stockroom serves many small distributors from one deployment and one large
retailer that insists on its own database. This record compares the three ways
to keep their data apart, states the choice this step makes, and lists the
evidence that the choice holds.

Written while building step 7. Every choice here is carried by code in
`src/tenant.ts`, `src/tenant-routing.ts` and `src/db.ts`.

## The three isolation models

| | Shared tables with row-level security | A schema per tenant | A database (or Neon project) per tenant |
| --- | --- | --- | --- |
| **How it separates rows** | Every business table carries `org_id`, and a policy compares it with the company set for the transaction. | Each company gets its own Postgres schema (`tenant_abc.orders`), and the search path chooses it. | Each company gets its own database, so nothing is shared but the code. |
| **Isolation strength** | Strong when every table forces RLS and no role bypasses it. One missing policy is a leak. | Strong at the table level, but the schema name is another thing every connection must get right. | Strongest: a connection can only ever see one company's database. |
| **Cost** | One database for everyone, so the cheapest per company. | One database, more objects and a growing catalog. | One database per company: the highest fixed cost, on Neon billed by project and storage. |
| **Migrations** | Run once, for everyone. | Run once per company's schema (800 companies means 800 runs). | Run once per database, so the count grows with customers. |
| **Noisy neighbours** | Shared CPU, connections and I/O. Limits and caching contain it, but a huge import can still be felt. | Shared server, separate tables; still shared CPU and connections. | Isolated by construction: one company's load cannot slow another. |
| **Backups and compliance** | One backup covers everyone, which makes a single-company restore harder and a compliance story weaker. | One backup, per-schema restore possible with more work. | A company's backup and restore are its own, which is what a compliance review usually asks for. |
| **When it fits** | Many small customers on a shared plan. | A middle ground, rarely worth the extra moving parts. | A few large customers with a contractual or regulatory reason. |

## The decision

**Shared tables with forced row-level security for most companies, and a
dedicated Neon database for an enterprise tier.**

- **Small distributors share one Neon database.** Step 6 already put `org_id`
  on every business row, forced RLS on every table, and made `app_connector`
  run without `BYPASSRLS`. A company therefore sees its own rows and nothing
  else even if a query forgets its `where org_id = …`. This is the cheapest
  model and the easiest to migrate, which matters when most customers are
  small.
- **The large retailer can have its own database.** Its rows never enter the
  shared database. The same numbered migrations run against its database, and
  its Hyperdrive config is a second binding in `cloudflare.config.ts`.
- **One router hides the choice.** `forTenant()` asks the tenant router which
  Hyperdrive binding belongs to the company. A tool receives a scoped
  transaction and never sees the tier, so shared and dedicated companies run
  the exact same tool code. A tier check copied into each tool is the bug this
  design removes.

### How the tier is decided

1. The company comes from the verified access token's `org_id` claim. It is
   never a tool argument and never a value the model can write.
2. `public.tenants` holds one row per company: `org_id`, `tier` and
   `database_binding`. Its RLS policy uses the same `app.tenant_id` setting as
   every other table.
3. `readRegistry()` reads `org:<orgId>:registry` from Workers KV. On a miss it
   reads the `tenants` row from the shared database, sets the company for that
   one transaction, and caches the result for five minutes.
4. A missing or malformed entry means **shared**. That fails closed: a
   dedicated company's rows are not in the shared database, so a wrong answer
   is an empty result, never another company's data.
5. The binding name must look like a Hyperdrive binding
   (`HYPERDRIVE[_SUFFIX]`). A cache entry cannot point the server at some other
   property of `env`, such as `AUTH_DB`.

### Adding a second enterprise customer

No tool changes. The work is:

1. Create its Neon database (or branch) and apply the migrations.
2. Create a Hyperdrive config for it and add one binding to
   `cloudflare.config.ts` (`HYPERDRIVE_<NAME>`).
3. Insert its registry row:
   `npm run tenant-tier -- --org <org id> --tier dedicated --binding HYPERDRIVE_<NAME>`.
4. Run `npm run migrate-tenants` so every tenant database has the same schema.

## Where the server touches company data

| Place | How the company is carried | What stops a cross-company answer |
| --- | --- | --- |
| The request | `resolveTenant(claims)` reads `org_id` and `sub` from the verified token, then re-reads membership and role from D1 | A token naming a company the user no longer belongs to is refused before any tool runs |
| Business tables in Neon | `forTenant()` sets `app.tenant_id` for one transaction | Forced RLS on every table, and `app_connector` cannot bypass it |
| The tenant registry | `tenants.org_id`, cached under `org:<orgId>:registry` | RLS on `tenants`; a bad cache entry falls back to the safe shared tier |
| Company settings | `company_settings.org_id`, cached under `org:<orgId>:settings` | RLS on `company_settings`; the cache key starts with the company |
| Company membership | D1 `member` rows, filtered by the token's company and user | Every request re-checks membership; tools never take an id |
| Tools, resources, prompts | `requireTenant()` reads the request-scoped context | No tool input schema has an `org`, `tenant`, or `user` id field |
| Background work (later steps) | `TenantEnvelope { orgId, userId, requestId }` | A handler re-checks membership and role before each consequential action |
| Logs | No connection strings or tokens are logged | Error messages name the action, not the credential |

## A company's life

- **Sign-up.** Better Auth creates the user and the organization plugin gives
  them a personal company, as in step 4.
- **Invitation.** `invite_member` (admin only) writes an `invitation` row with
  the invited email and role. The server sends no email: the tool returns a
  link to the server's `/accept-invitation` page, and the admin shares it.
  **Limitation:** because there is no mail provider in this stack, the link is
  the only proof of invitation. It is therefore accepted only for a signed-in
  user whose verified email matches the invited address, and it expires after
  seven days. Someone with the link but a different email is refused.
- **Switching.** No tool changes the company a token speaks for.
  `list_my_companies` explains which company the connection uses and points at
  `/choose-company`. The page writes `session.activeOrganizationId` after
  re-checking membership; the person then reconnects the connector, and the
  next token names the chosen company.
- **Removal and demotion.** Membership and role are read on every request, so a
  removed member is refused on their next call and a demoted admin loses admin
  tools immediately, even though the old token's signature is still valid.
- **Closing a company.** This step does not ship a close-company tool, but the
  checklist is clear: stop sign-ins, delete rows in every store that carries
  the company's prefix (Neon rows, KV `org:<orgId>:*`, Durable Objects, and the
  company's own database if it has one), then record the closure. Deleting only
  the organization row in D1 would leave the business data behind.

## Optional per-company single sign-on

Not built in this step. If a company needs it, Better Auth's SSO plugin links
an OIDC provider to that company's organization, so a sign-in through that
provider lands the person in the right company with the invited role. It is
different from reading an email domain: the company's own identity provider is
the authority. A person who belongs to two companies and signs in through one
provider still lands in the company that provider is linked to; the company
picker remains the way to reach the other one.

## Tests and evidence

### The cross-tenant suite (`test/tenancy/`)

Run with `npm test`. No Neon connection is needed.

Latest run: **7 test files, 105 tests passed**, including 27 tests in
`test/tenancy/` (`keys.test.ts` 17, `isolation.test.ts` 10).

| File | What it proves |
| --- | --- |
| `keys.test.ts` | KV keys, Durable Object names and the tenant envelope always start with the company; the request-scoped context does not leak between concurrent requests; the router picks the binding the registry names and refuses a missing one; membership and role are re-read, a forged company is refused, and a dedicated registry entry is read per company. |
| `isolation.test.ts` | A token naming another company gets `403`; a removed member is refused on the next call; a demoted admin loses admin tools without a new token; extra `orgId`/`userId` arguments are ignored; no tool schema accepts a company or user id; resources and prompts are absent (HTTP 404), so there is no URI to guess; two companies' settings cache keys differ; `list_my_companies` returns only the caller's companies; the company picker is closed to a signed-out browser. |

The suite names a dedicated-tier company by writing its registry cache entry
and asserting the router returns `HYPERDRIVE_ENTERPRISE`. The Workers test
runtime has no real Neon connections, so the actual database-level proof is the
matrix below.

### The data matrix (`npm run matrix`)

It connects as the owner, drops to `app_connector`, acts as a probe company and
tries every business table and every tool query against another company's
rows. Everything runs in a transaction that is rolled back.

Results on the step-07 branch:

- Shared database (`npm run matrix`): **49 checks, 0 failures**.
- Dedicated database (`npm run matrix -- --database enterprise`): **49
  checks, 0 failures**. Every tenant database carries the same migrations, so
  the guard is proved in both.

Planted bugs, each caught by the matrix:

- `--plant with-check`: an order policy with `WITH CHECK (true)`; the probe can
  insert an order for another company, and the matrix fails.
- `--plant outside-tenant`: a query that escaped `forTenant`; on Neon the owner
  connection bypasses RLS, and the matrix fails.
- `--plant no-org-filter`: a tool query without its `where org_id = …`; RLS
  still hides the rows, so the matrix stays green and the SQL check in
  `test/queries.test.ts` is what catches this one. That is the point of keeping
  both checks.

Observed results:

- `--plant with-check`: **CAUGHT**, 7 of 49 checks failed (inserts for another
  company succeeded).
- `--plant outside-tenant`: **CAUGHT**, 1 of 50 checks failed (48 rows of
  another company visible to an unscoped owner query).
- `--plant no-org-filter`: the matrix stayed green with a NOTE, as expected:
  RLS still hid the other company, and `npm test` is the check that catches the
  missing filter.

### What these tests do not prove

- They do not replace a review of every SQL statement. `test/queries.test.ts`
  checks that each business statement binds the company as `$1`, and the
  matrix checks behaviour; neither reads a query a future step might add.
- The dedicated database's isolation is structural (it is a different
  database), not proved by a cross-tenant query in the test runtime. Its
  migrations and its registry row are what the suite can check.
- Rate limits and per-company quotas are not in this step. They belong with the
  queue and billing steps, where load per company can be counted.
