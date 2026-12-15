---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in company. Use when someone asks how a month went, for a sales review or a sales report, or for the story behind this company's numbers. Pulls the totals, the month's orders and the best customers, shows the chart and table, then writes a short narrative with recommendations.
---

# Monthly sales review

A review answers three questions in one screenful: how much the company sold,
who bought, and what to do next. Everything here is per company: you see only
the signed-in company's rows, and every number comes from a tool.

## Steps

1. **Pick the month.** Use the month the user named. If they named none, use
   the last complete calendar month before today, and say which month you
   chose. Never review two months at once.
2. **Totals by month.** Call `get_sales_summary` with `groupBy: "month"`.
   Read the row for the chosen month: revenue, orders and units. The sales
   chart opens with this call, so the user sees the trend next to your words.
3. **The month's orders.** Call `list_orders` with `from` the first day and
   `to` the last day of the month. The orders table opens with this call. Do
   not page beyond the first page unless the user asks.
4. **The people in it.** Call `answer_business_question` with
   `question: "best_customers"` and `limit: 5`. Name the customers that
   carried the month.
5. **Compare, then narrate.** Compare the month's revenue with the month
   before it, using the same month-by-month result you already have. Then
   write four to six sentences: what happened, the biggest driver, one risk,
   and one recommendation that uses a tool this server actually offers.

## Rules

- Quote amounts exactly as the tools return them. Do not add, average, round
  or re-derive a total yourself: a number in the summary must be a number a
  tool returned.
- A month with no rows is a real answer. Say the month has no orders instead
  of describing an empty chart as a loss.
- The widgets show the numbers; your text says what they mean. Never repeat a
  whole table or every chart row in prose.
- Keep company-specific rules out of this file. If the company has its own
  playbook, the `company-playbook` skill carries its target, terms and
  sign-off steps; read that one before you write recommendations.

## Tools this skill uses

`get_sales_summary`, `list_orders`, `answer_business_question`
