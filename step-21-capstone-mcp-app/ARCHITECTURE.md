# Architecture: Stockroom Inventory

This is the shape of the server, written down so a change can be judged before anyone reads it. It is enforced by `scripts/check-architecture.sh`, which CI runs on every push. **An agent may propose a change to a rule, but a rule and the code it governs never change in the same commit.**

## Layers

```
client (model + host)
   │  MCP over HTTP, bearer token
   ▼
src/index.ts            the Worker entry: routes /mcp, the pages, the Stripe webhook, the queues
   │  requires a token, resolves the tenant once per request
   ▼
src/tenant.ts           the tenant: company, user, role, tier, database binding
   │
   ├─ tools            src/inventory-tools.ts, src/inventory-dashboard.ts, src/billing-tools.ts
   │                   one job each, read the tenant, never a company id from input
   ├─ screens          src/inventory-dashboard.ts  the intent map (approved parts only)
   ├─ resources        src/skills.ts, src/widgets.ts
   └─ widgets          widgets/*.tsx → ui:// resources (React, drawn from widgets/parts.tsx)
   │
   ├─ plan check       src/plan-gate.ts wraps every tool; src/billing.ts reads the plan,
   │                   src/usage-meter.ts counts (a Durable Object per company)
   │
   ▼
src/db.ts               the only place a Neon connection is opened and a transaction run
   │
   ▼
Neon Postgres           forced row-level security on every business table

background:  src/stock-import.ts, src/event-consumer.ts, src/po-workflow.ts
             every message and run carries the tenant envelope and re-checks the user
```

## Boundaries and rules

| # | Rule | Why |
| --- | --- | --- |
| 1 | Only `src/db.ts` imports the Postgres driver (`pg`). | One place opens, sets the company, commits, rolls back and closes. A tool that imports the driver can forget one of those. |
| 2 | Only `src/db.ts` calls `set_config('app.tenant_id', …)`. | The company a query runs as is set in exactly one place, from the verified tenant. |
| 3 | KV keys and Durable Object names are built with the tenant helpers (`tenantKey`, `tenantObjectName`, `userStateObjectName`), never by string concatenation elsewhere. | A key without the company prefix is a cross-company read waiting to happen. |
| 4 | No tool input schema has an `orgId`, `organizationId`, `userId` or `tenantId` field. | The model writes arguments; identity comes from the token. |
| 5 | Widgets never call `fetch` or use `innerHTML`; they talk to the host through `@modelcontextprotocol/ext-apps` and render text as text. | A widget is untrusted UI in a sandbox: it must not hold its own network access or inject markup. |
| 6 | Secrets (`BETTER_AUTH_SECRET`, `CONFIRM_SECRET`, `DATABASE_URL`) are read from `env` only where they are used, and never logged. | A secret in a log line outlives every fix. |
| 7 | Queue consumers and Workflow steps re-check membership and role in D1 before acting for a user. | Background work runs after the request, when the person may have been removed. |
| 8 | Every tenant-scoped SQL statement takes the company as a parameter (`org_id = $1`). | Row-level security is the second guard; the first is writing the filter. |
| 9 | Nothing in `src/` builds markup for a screen: no `innerHTML`, no HTML strings. A screen is data plus an approved part name, and the widget library draws it. | Generated UI is a prompt-injection target: if the server could emit markup, a clever prompt could become the interface. |
| 10 | A plan is read through `src/billing.ts` and changed only by the Stripe webhook (`applyBillingChange`). No tool writes `company_plans`, and every tool call passes the plan gate (`src/plan-gate.ts`, installed in `src/index.ts`). | The server, not the model or the widget, decides what a company may use; one place decides and one place changes it. |

## What the check cannot see

`scripts/check-architecture.sh` searches text. It cannot see:

- whether a SQL statement's `$1` is really the company (a reviewer reads the query);
- whether a tool that checks a role checks the *right* role, or checks it before rather than after a write;
- whether a widget's data comes from a trusted tool;
- whether a secret is logged by a library rather than by our code;
- whether a consumer's membership check happens before or after the write that matters;
- whether a plan check's metric really matches the work the tool does;
- anything about the deployed configuration (bindings, routes, secrets) - `cloudflare.config.ts` is read by a person.

It also cannot see a violation hidden behind an alias (`import { Client as C } from "pg"` is caught, `const m = await import("pg")` is not), so rule 1 is worded as "imports the driver" and the review still matters. What it can do is fail a change that crosses a boundary in the obvious way, on every push, without anyone remembering to look.
