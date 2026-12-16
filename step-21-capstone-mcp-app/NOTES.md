# Step 21 notes: Stockroom Inventory

Live server: https://learn-mcp-step-21.amna-build-mcp.workers.dev/mcp

Product: **Stockroom Inventory**, the next product for the same fictional client, Stockroom: an AI-native inventory and purchasing app for small distributors and retailers. Its staff run the stockroom by asking Claude or ChatGPT, and the right screen appears in the chat.

## Practice

Practice: 1 B, 2 C, 3 A, 4 D, 5 A, 6 B, 7 C, 8 D, 9 D, 10 A, 11 B, 12 A, 13 D, 14 C, 15 B (all fifteen correct).

## What I did myself

I did the setup, deploy, testing in Claude and ChatGPT, screenshots, the client interview and the demo and defence videos (uploading soon) myself; Opencode wrote the code and I read and reviewed it before deploying.

## Architecture

```mermaid
flowchart LR
  U[Stockroom staff and manager] -->|chat| C[Claude / ChatGPT]
  C -->|MCP over HTTP, bearer token| W[Worker: learn-mcp-step-21]
  W --> T[Tenant from the verified token]
  T --> P[Plan gate: plan + usage per company]
  P --> DO[(UsageMeter Durable Object<br/>org:orgId)]
  P --> Q[(UserState Durable Object<br/>org:orgId:user:userId)]
  T --> DB[(Neon Postgres<br/>forced row-level security)]
  W -->|Checkout on Stripe's page| S[Stripe]
  S -->|signed webhook| W
  W --> KQ[[Queues: stock imports, events]]
  KQ --> W
  W --> WF[[Workflow: PO approval, delivery]]
  WF --> W
  C -->|ui:// resources| WI[Widgets: stock table, reorder form,<br/>PO card, KPI, dashboard, plan]
```

Each company's data is one `org_id` in shared tables, guarded by row-level security; the Durable Object names start with the company; queue messages, Workflow runs and events carry the company and user envelope and are re-checked at run time.

## The extras, and why

The Core rows are all built (tools, multi-tenancy, data, screens, security, tests, production, price). The Extras this client needs:

| Extra | The need | Why something simpler isn't enough | What it costs to run |
| --- | --- | --- | --- |
| Skills over MCP | A worker should not have to remember the reorder procedure, and each company's rules differ | A long tool description is always loaded and cannot hold a company's own rules; a skill is chosen only when relevant and the playbook skill is built per company | Nothing extra: skills are a few KB in the bundle; the playbook is one row read when listed |
| Durable Objects | A purchase-order draft built over several messages must not lose a line, and write limits must be exact | KV is eventually consistent (two messages could read the same draft), and Neon is the wrong store for small per-user coordination state | A few requests a day per user, inside the free plan's Durable Object allowance |
| Queues | A supplier price list or a stock count has hundreds of rows and must not be applied inside one tool call | A loop in the tool call times out and half-applies; a queue retries a failed row and records why each one failed | One message per 25 rows; far inside the free plan |
| Workflows | A large order waits days for a manager's approval, then days more for the delivery | A queue is for many independent messages, not one job waiting for a decision; a Durable Object holding a wait in memory is the wrong tool | One run per purchase order, hibernating while it waits |
| Events | A manager wants to know when stock goes low, an order is approved or a delivery arrives | Tool results are only seen by the person who called the tool; an event reaches every subscribed user, and the poll fallback works in every client | A few queue messages and rows per event |
| Self-serve billing | Stockroom sells this to many companies, so each needs a plan and a limit | Invoicing by hand does not scale to a sign-up, and limits must be enforced by the server, not the model | Stripe's fee per payment; the meter is one Durable Object per company |
| Directory listing | New customers should find it in Claude's and ChatGPT's directories | A custom URL works for a known client only; a listing needs the pack in `DISTRIBUTION.md` | Nothing to run; it is review work |

Left out, with one line each:

- **Resources and prompts**: the skills already carry the procedures, and the supplier terms are short enough to return whole from a tool.
- **Company SSO**: no client in this brief asks for it, and there is no identity provider to test it against.
- **Enterprise tier**: no customer requires a dedicated database yet; the tenant router can add one without changing a tool.
- **Search by meaning**: the product answers from structured stock data, not documents, so a supplier-terms search would be a vector database looking for a job.
- **Tasks**: ChatGPT does not support the extension, so every long job has plain tools anyway; the approval flow is the Workflow's own tools.
- **Fast, slightly stale KV data**: used for the plan cache already, but the catalog is small enough to read from Neon.

## Evaluation

`evals/inventory-prompts.json` has 25 realistic prompts from a stockroom worker and a manager, each with the expected tool, arguments and screen. `npm run evals:inventory` runs them against the deployed server (it needs `ANTHROPIC_API_KEY`), and the results are recorded here:

| Client | Passed | Notes |
| --- | --- | --- |
| Claude | to run | |
| ChatGPT | to run | |

Before running it, replace `PO-REPLACE-ME` with one of your purchase order IDs.

## Setup for a new client

1. Deploy the Worker (`npx cf deploy --secrets-file .dev.vars.deploy`) and apply the migrations (`npm run migrate`).
2. Add a Stripe webhook endpoint for `https://<worker>/api/stripe/webhook` (events `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`) and set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` with `npx cf workers secrets update`.
3. The client signs in at `https://<worker>/sign-in`; their first sign-in creates their company.
4. Seed or import their catalog: `npm run seed -- --org <org id>` for demo data, or `bulk_import_stock` with their price list.
5. Set their playbook (`update_company_playbook`) and invite their staff (`invite_member`).
6. Connect `https://<worker>/mcp` as a custom connector in Claude or ChatGPT, and try the weekly review.

## Demo script (3 minutes)

1. **0:00** Sign in as the manager, ask "what is low?" → the stock table with the low products first.
2. **0:30** Ask for the dashboard → KPI cards, a chart and the table in one screen.
3. **1:00** Add lines to the reorder draft, view it, place it with a supplier → a purchase order is created.
4. **1:30** It is over the approval threshold → approve it → the Workflow sends it.
5. **2:00** Receive the delivery → stock goes up, a delivery event is recorded, `get_purchase_order` shows it.
6. **2:30** Ask the plan → the plan widget; hit a limit → the message with the reset date and the upgrade link.
7. **2:50** Show the events list and close with the price.

## Price

**PKR 18,000 a month per company** (about $64), with a free plan limited to 1,000 tool calls, 3 purchase orders and 500 imported rows a month, Pro at PKR 8,000 and Team at PKR 28,000.

Why: one company's month costs roughly $2-6 of Cloudflare (Worker requests, Durable Objects, Queues, Workflows) and Neon (one branch, a few hundred MB), plus Stripe's fee on the payment. The limits are set from those costs, and the price is set from the value: a stockout avoided is worth far more than the fee to a distributor with a few hundred SKUs.

## Selling the work, not the software (required reading)

The reading is [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/) and the three pages after it. The first service I would sell is **"the weekly reorder done for you"**: I run the review for a distributor each week, place the approved purchase orders, and report what was ordered and what it saved. I would sell it first to the small distributors Stockroom already serves (10 to 200 SKUs, one or two people doing the stockroom by hand), because they feel a stockout immediately and have no system. The price per result would be **PKR 2,500 per weekly review** (four a month), or a share of the stockout cost avoided for a bigger client - not a per-seat software fee, because the result, a week of stock that did not run out, is what the client is paying for.

## Known limits and fallbacks

- If the client does not support MCP Apps, every tool still answers with text; the form falls back to `list_products` + `create_purchase_order`.
- If the client does not support Events, `list_recent_events` returns the same events as a tool.
- If Stripe is not configured, every other tool works; `get_my_plan` says so and upgrade tools explain what an admin can set.
- A delivery can always be received with `receive_delivery` even if the Workflow instance is gone.
- WhatsApp-style bulk CSV is limited to 500 rows per import and 100 KB; split a bigger file.

## Defence and demo

- Project defence video: to record (up to ten minutes: it works, one tool end to end, one tenant-isolation decision, one change I made).
- Demo video (up to three minutes): to record.

## Status before submission

- **Done:** the inventory schema and RLS (`0016_inventory.sql`), the product/stock/supplier/purchase-order tools, the reorder draft, stock import with Queues, the PO approval Workflow, inventory events, the intent-driven dashboard and its widgets, the `weekly-reorder-review` and `inventory-dashboard` skills, the plan gate and Stripe billing carried from step 20, `ARCHITECTURE.md` with rule 10, `DISTRIBUTION.md`, and `CLIENT.md`. Typecheck, the full test suite (8 files, 135 tests) and the architecture check pass; the Worker (`learn-mcp-step-21`, latest version `62f2e09b-cad0-4494-b6dd-1e370645f342`) is deployed with `/mcp` answering 401 without a token and `/sign-in` answering 200, and the company is seeded with 3 suppliers, 12 products and 4 low-stock items. The screenshots `claude.png` and `chatgpt.png` are in this folder, the practice questions are answered above and the reflection is written below.
- **Remaining (mine):** upload the demo and defence videos and add their links here, run the eval set in both clients if there is time, fill in `CLIENT.md`'s demo feedback and acceptance results, then commit, tag `step-21-done`, push and submit the form.

## Reflection


What I learned:

1. The client brief and choosing a product: the extras earn their place only when the client needs them.
2. Architecture: mapping requirements to technologies, core first and extras only with a reason.
3. A fresh project, tenants and sign-in (hard): the same auth and tenant rules as before, but a new product's tables.
4. Data model and core tools (hard): products, stock movements, suppliers and purchase orders, with every read scoped to the company.
5. Screens and generative UI: the model picks an intent, the server composes the screen from approved parts.
6. The extras the client needs, and why (hard): skills, Durable Objects, Queues, Workflows, Events and billing, each justified by a need and left out when it has none.
7. Production deploy, evaluation and fallbacks: the eval set, the environments, and what a client gets when an extension is missing.
8. Demo, documentation and pricing: the demo script, the architecture diagram and the price with its costs.
9. Validating with a client: the discovery interview, the proposal and the acceptance tests.

What was hard and how I got past it:

The hardest part was building a whole product rather than one feature: deciding what the client really needs, keeping every tool scoped to the company, and making the extras (an approval Workflow, imports, events) fit together without adding any that had no need. I also spent time on the cross-tenant tests and on the screens, because each widget is another place a mistake could leak one company's rows. I got past it by keeping one question in front of every choice - whose data is this, and who is allowed to see it - and by running the tests and the app in both clients after each change.

What I will learn next on my own:

How to price and sell this as a service: per-result pricing and client discovery, which is what the FDE work is about.
