# Step 19 notes

Live server: https://learn-mcp-step-19.amna-build-mcp.workers.dev/mcp

## Practice

Practice: the 15 answers will be added here as soon as the practice is finished (practised from the step README, then marked).

## What I did myself

I did the setup, deploy, testing in Claude and ChatGPT, and screenshots myself; Opencode wrote the code and I read and reviewed it before deploying.

1. **A widget library instead of four finished screens** - `widgets/parts.tsx` is the library: `Section`, `ErrorBox`, `StatusPill`, `KpiRow`, `BarChart`, `DataTable`, `ProgressStages` and `OrderForm` (plus `money`, which formats a number as PKR). The four screens from steps 9, 11 and 14 were rewritten onto it, so the orders table, the sales chart, the order form and the report task all share one look, one error style and one way of sending an action back through the host.
2. **The intent map** - `src/dashboard.ts` holds the ten approved intents (`sales_overview`, `month_review`, `top_products`, `best_customers`, `recent_orders`, `category_breakdown`, `order_entry`, `pending_imports`, `draft_and_imports`, `report_status`) and the parts each one puts on screen. The model chooses an intent; it never chooses a layout, and a section whose `type` is not one of `kpis`, `chart`, `table`, `report` or `form` fails the schema.
3. **`open_dashboard` and `get_kpi_cards`** - `src/dashboard-tools.ts` composes the screen. Every query runs in one transaction with the company set from the verified token, so a screen that draws from three tables still belongs to one company. `get_kpi_cards` is the one-number answer (this month, this year, all time), and `open_dashboard` is the screen.
4. **A new screen for the north star** - `widgets/dashboard.tsx` draws a list of sections and falls back to text for anything it does not recognise, which is the belt to the server schema's braces. `widgets/kpi-card.tsx` draws the KPI row on its own.
5. **A skill for choosing the screen** - `skills/sales-dashboard/SKILL.md` maps a request to an intent in a table, and the shared `monthly-sales-review` skill now opens the month's screen with one `open_dashboard` call instead of calling the chart and table tools first. Both are served through `skills/list` with `cacheScope: "private"`.
6. **An eval set for the new tools** - `evals/dashboard-prompts.json` holds 20 prompts (one or more per intent, plus the three KPI periods); `evals/run-evals.ts` takes `--dataset`, and `npm run evals:dashboard` runs this set. Each case checks the tool, the arguments (intent, month, limit) and the widget URI.
7. **Architecture rule 9** - the generative-UI boundary is written down in `ARCHITECTURE.md` and checked by `scripts/check-architecture.sh`: nothing in `src/` builds markup, because a screen is data plus an approved part name, and the widget library draws it.

## Where it was hard

- **A generated screen is a safety problem before it is a design problem.** If the model could send HTML, a clever prompt could become the interface. The fix is the intent map: ten named screens, five approved parts, a discriminated union on the server and a text fallback in the widget.
- **The model picks a screen, not a query.** `open_dashboard` takes an `intent` and a `month`, and the SQL lives in the server, so the same intent always produces the same kind of screen and the same numbers as the plain tools.
- **One transaction, many parts.** A screen draws from orders, order items, products, customers, imports and report runs; putting every part in one tenant transaction is what keeps a composed screen from mixing two companies.
- **The draft is not in the database.** One intent shows the user's draft order, which lives in their Durable Object, so it is read outside the transaction by that intent only, and the rest of the screen still comes from Neon.
- **Two clients, one widget.** The parts use the host's CSS variables and the standard Ext Apps bridge, so the same bundle draws in Claude and ChatGPT without a client-specific branch.

## Status before submission

- **Done:** the widget library and the four existing screens rewritten onto it, the two new screens (KPI cards and dashboard), `open_dashboard` with ten intents and `get_kpi_cards`, the `sales-dashboard` skill and the updated `monthly-sales-review` skill, the 20-prompt dashboard eval set with `--dataset`, `test/dashboard.test.ts`, and architecture rule 9. Typecheck, the full test suite (16 files, 232 tests) and the architecture check pass; the Worker (`learn-mcp-step-19`, version `e3021014-4b79-4c60-98fc-06dd8c32946d`) is deployed and `/mcp` answers 401 without a token.
- **Remaining (mine):** sign in and connect the server in Claude and ChatGPT, run two different intents so two different widgets appear, save `claude.png` and `chatgpt.png`, answer the 15 practice questions above, and write the reflection below. Then commit, tag `step-19-done`, push and submit the form.

## Reflection


What I learned:

What was hard and how I got past it:

What I will learn next on my own:
