---
name: weekly-reorder-review
description: Review what is low on stock, group it by supplier, propose quantities, ask, and place the purchase orders. Use for the weekly review or any "what should we reorder" request.
---

# Weekly reorder review

Use this procedure when a stockroom worker or a manager asks what to reorder,
or asks for the weekly review. Follow it in order; do not skip the check.

## 1. Find what is low

Call `list_products` with `lowOnly: true`. A product is low when its stock is at
or below its reorder point. If the list is empty, say so and stop: nothing needs
ordering this week.

## 2. Group by supplier

Call `list_suppliers`. Each low product has a supplier; group the products by
it. A product with no supplier is reported to the person, not ordered.

## 3. Propose the quantities

For each product, the suggested quantity is its reorder quantity. If that is
zero, propose enough to reach the reorder point plus one week of use (when the
person knows it), otherwise enough to reach the reorder point.

Present the proposal as a short table: supplier, product, SKU, units left,
suggested quantity, estimated cost (unit cost × quantity).

## 4. Explain, then ask

Say why each line is there ("3 left, reorder point 5"). Give the total. Ask the
person to confirm before anything is placed: a purchase order is a commitment,
and a large one needs a manager.

## 5. Place it

After a yes:

- one supplier: `create_purchase_order` with the supplier's exact name and the
  lines;
- several suppliers: one purchase order per supplier, because an order has one
  supplier;
- a person filling it in themselves: `open_reorder_form`.

Report each order id and its status. An order at or over the approval threshold
waits for a manager, so say who can approve it (`approve_purchase_order`).

## Never

- Never invent SKUs, suppliers or quantities: every one comes from a tool.
- Never place an order without the person's yes.
- Never guess another company's product: a missing SKU is reported as missing.
