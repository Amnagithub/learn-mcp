---
name: sales-dashboard
description: Choose the right sales screen for what the user asked. Use it when someone asks for a dashboard, an overview, a review of a month or a quarter, a ranking with totals, "how are we doing", or when a question needs more than one view at once. Maps the request to one open_dashboard intent (or get_kpi_cards for a single number) so the same intent always produces the same kind of screen.
---

# Sales dashboard

This server draws its sales screens from a small, approved library: KPI cards, a
bar chart, a data table, the order form and a report block. The model does not
build a layout. It picks one **intent**, and `open_dashboard` composes the parts
for it from the signed-in company's data.

## Pick the intent

| What the user asked | Intent | Screen you get |
| --- | --- | --- |
| "How are we doing?", last quarter, the big picture | `sales_overview` | KPI cards, revenue by month, newest orders |
| One month in detail ("How did March go?") | `month_review` with `month: "YYYY-MM"` | that month's KPIs, its top products, its orders |
| The products that earned the most | `top_products` | KPIs, product chart, product table |
| The customers who spent the most | `best_customers` | customer chart, customer table |
| The newest orders | `recent_orders` | this month's KPIs, the newest orders |
| Where revenue comes from by category | `category_breakdown` | category chart with shares, category table |
| A person wants to enter an order themselves | `order_entry` | the order form, which calls `create_order` |
| How the bulk imports are going | `pending_imports` | import KPIs, import table |
| "My draft and the imports" | `draft_and_imports` | draft KPIs, the user's draft, company imports |
| The sales-report runs | `report_status` | the newest run's progress, all recent runs |

One number instead of a screen: call `get_kpi_cards` with `period` set to
`this_month`, `this_year` or `all_time`. A single question with one answer (one
product's price, one customer's orders) keeps its own tool; do not wrap it in a
dashboard.

## Rules

- **One intent per screen.** If the user asks for two unrelated things, answer
  the first with its tool, then the second. A screen with everything on it tells
  nobody anything.
- **Never describe a layout.** You cannot add a part, reorder parts or send
  HTML. If an intent is missing, say which existing screen is closest and offer
  it; do not improvise.
- **The numbers come from the tool.** Read the KPI cards and tables back from the
  result, and quote them as the tool returned them. Do not add, average or round
  them yourself.
- **The company is never a parameter.** Every call is scoped to the signed-in
  company by the token. Do not ask the user which company, and never pass one.
- **Charts show, text explains.** Two or three sentences on what stands out,
  then stop; do not repeat a whole table in prose.
- **A month with no rows is an answer.** Say the month has no orders instead of
  describing an empty chart as a loss.
- **Money is PKR** and comes from the tool already formatted.

## What each part tells you

- A KPI card is one number with a period in its label, so "revenue (March 2026)"
  and "revenue (all time)" cannot be confused.
- The chart is ranked by revenue; its rows carry orders or units as a second
  number, so you can say which product or customer led and by how much.
- The table is the evidence behind the chart: the same rows, with the columns a
  person needs to check one.
- The report block is a Workflow run: its stage, and its tables once it has
  finished reading.

## Tools this skill uses

`open_dashboard`, `get_kpi_cards`, `get_sales_summary`, `list_orders`,
`answer_business_question`, `get_import_status`, `get_report_status`,
`view_draft`, `create_order`
