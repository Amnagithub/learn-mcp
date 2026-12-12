# Step 06: Production Data Tools on Neon — notes

**Live MCP endpoint:** https://learn-mcp-step-06.amna-build-mcp.workers.dev/mcp

This file records what I built, what the checks showed, and what I still have to explain in my own words. The brief and the checklist live in `README.md`; this file is the evidence.

## The live server

| Piece | Value |
|---|---|
| Worker | `learn-mcp-step-06` |
| Public URL | `https://learn-mcp-step-06.amna-build-mcp.workers.dev` |
| MCP endpoint | `/mcp` |
| Sign-in database | D1 `learn-mcp-step-06-auth` (`51672fcc-3418-4ea5-a6ab-db50d5bb684d`) |
| Hyperdrive config | `8f342afa6c3140a2a4a4052739c9236f` |
| Secrets | `BETTER_AUTH_SECRET` set with `cf deploy --secrets-file`; only its name was listed, never its value |
| Neon branch | `step-06`, the production branch for this step |
| Migrations | Applied to the production branch before the first real request |

An unauthenticated `POST /mcp` still answers `401` with the protected-resource metadata, so the sign-in from step 4 is still doing its job. The Worker reaches Neon only through the `HYPERDRIVE` binding; it holds no connection string of its own.

## What this step adds

The step 5 read-only sales server now also has:

| Tool | What it does |
|---|---|
| `list_orders` | Pages through this company's orders, newest first, with optional date, customer and product filters. Each page is small and returns a cursor for the next page. |
| `get_sales_summary` | Totals by month, product or customer, reusing the step 5 questions instead of copying their SQL. |
| `create_order` | Validates one order, looks up the customer and products inside the tenant transaction, and inserts the order and its lines in one transaction. Unit prices are copied from the catalog. |
| `describe_schema`, `answer_business_question`, `compare_designs` | The step 5 read-only tools, now running through Hyperdrive with forced row-level security. |
| `list_company_members` | The step 4 company tool, unchanged. |

The notes tools and the `NOTES` KV binding are gone. No tool takes a company or user id as an argument.

## Hyperdrive and the least-privilege role

Cloudflare Hyperdrive pools connections to Neon, so a burst of short Worker requests does not become a burst of database connections. The Worker opens a client through `env.HYPERDRIVE.connectionString` inside `forTenant`; the migration and seed scripts are the only code that connects directly, using the owner's string from `.dev.vars`.

The server uses two database roles:

- the **owner** role runs migrations and seeds;
- the **`app_connector`** role, which the Worker uses, can read and write business rows but cannot change the schema and has `NOBYPASSRLS`.

`app_connector` was created in a SQL migration, not in the Neon console, because a role made in the console or API joins `neon_superuser` and gets `BYPASSRLS`, which skips every policy. The same migration reads `rolbypassrls` for the role and fails if it is true.

Hyperdrive query caching is off for this database. A cache keyed on the query text does not see `app.tenant_id`, so it could hand one company another company's answer.

## Row-level security and the tenant

Every business table has `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, with a policy for all roles that uses:

```sql
using (org_id = current_setting('app.tenant_id', true))
```

and the same expression for `with check`. With no company set, `current_setting(..., true)` returns null, so the comparison is never true and the query fails closed: it sees no rows, and writes are refused.

Every data tool calls `forTenant(tenant, work)`. That helper:

1. begins a transaction;
2. calls `set_config('app.tenant_id', $1, true)` with the company from the verified token, passed as a parameter;
3. runs the tool's queries;
4. commits, or rolls back on any error.

The setting lasts only for that transaction, so a pooled connection never carries one request's company into the next one (book lesson 19.9). Tools receive a `TenantQuery` function, not a database client, so they cannot open their own connection or choose their own company.

`resolveTenant` reads the company from the token's `org_id` claim and then re-reads the caller's membership and role from the D1 membership table on every request. A removed member or a demoted admin loses access on their next call, not when the token expires.

The gaps outside row-level security are closed in the same step:

- `create_order` returns the same "not found" answer whether the customer or product is missing or belongs to another company;
- the connector role cannot reach a `SECURITY DEFINER` function, a view that is not `security_invoker`, or a materialized view;
- neither role may `TRUNCATE` a table, because row-level security does not apply to `TRUNCATE`;
- connection strings and row data are kept out of logs and error messages.

## The data matrix and the query check

The data matrix (`npm run matrix`) proves one company cannot reach another company's rows through any table or tool route. It connects as the owner, drops to `app_connector`, acts as a probe company (`matrix-probe`), and tries to read and write every business table and every tool route as the other company (`demo-stockroom`). Everything runs in one transaction that is rolled back, so the branch is unchanged afterwards.

The query check (`npm test`) reads the SQL itself. Row-level security hides another company's rows even when a query forgets its `where org_id = $1`, so the matrix cannot see that mistake; the query check can. It fails any business statement whose company filter is not `org_id = $1`.

The planted bugs show which check catches which mistake:

| Plant | Command | What should happen |
|---|---|---|
| An order policy with `WITH CHECK (true)` | `npm run matrix -- --plant with-check` | The matrix fails, because the probe can insert an order for another company. |
| A query that escaped `forTenant` | `npm run matrix -- --plant outside-tenant` | The matrix fails, because the owner connection sees the other company's rows. |
| A tool query with no `org_id` filter | `npm run matrix -- --plant no-org-filter` | The matrix passes, because row-level security still hides the rows; `npm test` catches it by reading the SQL. |

### Results

- `npm test`: **5 files, 77 tests passed** (`queries.test.ts` 29, `sales.test.ts` 14, `stateless.test.ts` 12, `migrations.test.ts` 9, `cimd-fetch.test.ts` 13).
- `npm run matrix`: **37 checks, 0 failures** — the probe company could not reach another company's data by any table or route.
- `npm run matrix -- --plant with-check`: **CAUGHT** — the matrix failed 5 of 37 checks, because the probe could insert rows for another company.
- `npm run matrix -- --plant outside-tenant`: **CAUGHT** — the matrix failed 1 of 38 checks; the owner query saw 48 of the other company's orders.
- `npm run matrix -- --plant no-org-filter`: the matrix passed, as expected; only the query check (`npm test`) can catch a missing `org_id` filter.

The RLS migrations also assert their own result: `0006_row_level_security.sql` fails unless all five business tables have both `relrowsecurity` and `relforcerowsecurity`, and `0005_connector_role.sql` fails if `app_connector` has `BYPASSRLS` or belongs to `neon_superuser`.

## Testing in the clients

Both clients were connected to the live server. The checks the checklist asks for are paging through orders and creating an order in **Claude** and **ChatGPT**.

Prompts that exercise the tools:

- `List my first five orders, then show me the next five.`
- `Show my sales summary by month for this year.`
- `Create an order for Sunrise Stationers today with 2 A5 Notebook (5-pack).`
- `Try to show me an order that belongs to another company.` (The answer must be the same "not found" as a missing order.)

| File | Client | What it shows |
|---|---|---|
| `claude.png` | Claude | paging through orders: the first five and then the next five |
| `claude.1.png` | Claude | monthly sales summary for 2026 |
| `claude.2.png` | Claude | creating order SO-C1171671 and asking for another company's order |
| `chatgpt.png` | ChatGPT | database counts after seeding: 48 orders, 101 order items, 1,545,720 PKR |
| `chatgpt.1.png` | ChatGPT | monthly sales summary for 2026 |
| `chatgpt.2.png` | ChatGPT | creating order SO-5F3D85D9 and asking for another company's order |

One screenshot is still needed: `chatgpt-paging.png`, showing the first five and next five orders in ChatGPT. The other ChatGPT screenshots show the summary, the seeded counts and creating an order.

## Practice questions

`Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 D, 13 D, 14 B, 15 C` — **15 of 15**, marked against the step README after answering all fifteen with no code open and no AI.

## Reflection

This task took much more time than the earlier steps, and it was the most technical part to learn. I worked through all eight parts: from "it works" to production data access, Hyperdrive and pooled connections, branches per environment and a least-privilege role, list tools with pagination, summary tools, a transactional write tool, row-level security, and testing in Claude and ChatGPT. I learned how the pieces fit together: Hyperdrive pools connections, the connector role cannot change the schema or bypass RLS, `forTenant` sets the company for one transaction, and the tools return pages and summaries rather than whole tables.

The hardest part was seeding and migrating the right Neon branch. I got past it by checking which branch `DATABASE_URL` pointed at, running the seed against the production branch behind Hyperdrive, and confirming the company id and row counts. I also tested each tool in Claude and ChatGPT and deployed manually.

Next I want to learn multi-tenancy: how one deployment serves many companies, how the tenant context comes from the verified token, and how to prove isolation with cross-tenant tests.
