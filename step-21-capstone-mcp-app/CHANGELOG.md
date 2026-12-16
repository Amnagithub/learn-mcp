# Changelog: Stockroom Inventory

## 1.0.0

The capstone: Stockroom's inventory and purchasing app, built on the platform of
the previous steps.

- **Data**: suppliers, products with stock levels and reorder rules, an
  append-only stock movement log, purchase orders and their lines, and bulk
  stock imports. Normalized to 3NF, with forced row-level security on every
  table.
- **Tools**: list and search products, record a stock movement (received, sold,
  count, damaged, returned, adjustment), list suppliers, create and read
  purchase orders, approve one as a manager, receive a delivery, a reorder
  draft in a Durable Object, bulk import, and events.
- **Screens**: stock table, reorder form, purchase-order card, KPI cards, an
  intent-driven inventory dashboard and a plan screen. All drawn by the widget
  library from approved parts; the server never sends markup.
- **Background work**: a Queue applies stock imports row by row; a Workflow
  handles a purchase order's approval wait and delivery wait; events announce
  low stock, approvals and deliveries.
- **Product**: per-company plans with a usage meter checked on every call, and
  Stripe test-mode Checkout with a signed webhook, plus a directory submission
  pack.
- **Proof**: the unit, integration and cross-tenant tests, the 25-prompt eval
  set, an architecture check and a threat model.
