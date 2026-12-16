---
name: inventory-dashboard
description: Choose the right inventory dashboard intent (stock overview, low stock, suppliers, purchase-order status, key numbers) and what to do after the screen appears.
---

# Inventory dashboard

Use this when the question is about the stockroom as a whole and a screen
answers better than a sentence.

## Pick the intent

| The person asks | Call `open_inventory_dashboard` with |
| --- | --- |
| "How is the stockroom doing?" / "Give me an overview" | `stock_overview` |
| "What is low?" / "What should we reorder?" | `low_stock` |
| "Who do we buy from?" / "Which suppliers do we have?" | `suppliers` |
| "What is on order?" / "Where are our purchase orders?" | `po_status` |
| "Just the numbers" / "How many products?" | `kpis` |

For one product or one order, do not open the dashboard: use `list_products` or
`get_purchase_order`, which show one record.

## After the screen

- The screen shows the company's own data only. Never add rows from memory.
- If the person wants to act on what they see ("order the low ones"), follow the
  weekly-reorder-review procedure: propose, explain, ask, then place.
- If the screen has nothing (a new company), say that and suggest a bulk import
  (`bulk_import_stock`) or adding products.
