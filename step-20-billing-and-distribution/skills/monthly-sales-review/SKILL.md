---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in company. Use when someone asks how a month went, for a sales review or a sales report, or for the story behind this company's numbers. Opens the month's screen with open_dashboard, then writes a short narrative with recommendations.
---

# Monthly sales review

A review answers three questions in one screenful: how much the company sold,
who bought, and what to do next. Everything here is per company: you see only
the signed-in company's rows, and every number comes from a tool.

## Steps

1. **Pick the month.** Use the month the user named. If they named none, use
   the last complete calendar month before today, and say which month you
   chose. Never review two months at once.
2. **Open the month's screen.** Call `open_dashboard` with
   `intent: "month_review"` and `month` set to the chosen month (`YYYY-MM`).
   One call draws the month's KPI cards, its top products and its orders, so the
   user sees the review while you write about it. Do not call the table and chart
   tools as well; the screen already holds them.
3. **The trend.** If the user asked how the month compares, call
   `get_sales_summary` with `groupBy: "month"` for the same period and read the
   months around it. Do not add a second screen for this.
4. **The people in it.** The month's screen does not rank customers. If the
   review needs them, call `answer_business_question` with
   `question: "best_customers"` and `limit: 5`, or `open_dashboard` with
   `intent: "best_customers"`; pick one, not both.
5. **Compare, then narrate.** Compare the month's revenue with the month
   before it, from the month-by-month result. Then write four to six sentences:
   what happened, the biggest driver, one risk, and one recommendation that uses
   a tool this server actually offers.

## Rules

- Quote amounts exactly as the tools return them. Do not add, average, round
  or re-derive a total yourself: a number in the summary must be a number a
  tool returned.
- One screen per review. `open_dashboard` picks the layout; you cannot add,
  reorder or restyle a part, and you never send HTML.
- A month with no rows is a real answer. Say the month has no orders instead
  of describing an empty chart as a loss.
- The widgets show the numbers; your text says what they mean. Never repeat a
  whole table or every chart row in prose.
- Keep company-specific rules out of this file. If the company has its own
  playbook, the `company-playbook` skill carries its target, terms and
  sign-off steps; read that one before you write recommendations.

## Tools this skill uses

`open_dashboard`, `get_kpi_cards`, `get_sales_summary`, `list_orders`,
`answer_business_question`
