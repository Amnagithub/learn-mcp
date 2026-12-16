# CLIENT.md: Stockroom Inventory

The client-facing document for this capstone. The discovery notes are from the brief and the demo conversations; the feedback and the acceptance test results are filled in after the client tries the app.

## Discovery notes (30-minute interview)

**Who:** the owner of a small distributor (a few hundred SKUs, 3 staff, one stockroom) and their manager.

**How they track stock today:** a spreadsheet, one tab per supplier, plus WhatsApp messages ("we're out of A4"). The count is trusted until a customer asks for something and it is not there.

**What they said, in their words:**

- "We only find out when someone asks for it." Stockouts are discovered by the customer.
- "Ordering takes a whole afternoon." The owner decides what to reorder by walking the shelves.
- "Two people count the same shelf and get two numbers." There is no record of who changed what.
- "I need to approve big orders." Anything over a few tens of thousands is the owner's decision.
- "Don't make me learn a new system." They already use Claude for emails and ChatGPT for drafts.

**What they need, ranked:** (1) know what is low, (2) reorder in a few minutes, (3) a record of every change, (4) approval for big orders, (5) a way to import the supplier price list they get every month.

## Proposal

**Scope**

- Stockroom Inventory: a remote MCP app for Claude and ChatGPT.
- Products, stock levels and movements, suppliers, purchase orders (request, approve, send, receive).
- Screens chosen from intent: stock table, reorder form, purchase-order card, KPI cards, a dashboard.
- A weekly reorder review skill, and a per-company playbook for the company's own rules.
- Bulk import of a supplier price list or a stock count (CSV).
- Events for low stock, approved orders and deliveries.
- Plans with monthly limits and Stripe test-mode checkout.

**Out of scope**

- Accounting or invoicing, barcode scanning hardware, shipping labels.
- Migrating their old spreadsheet automatically (a CSV import is offered).
- Single sign-on (no identity provider at this client yet).

**What they give us:** a sign-in account, a list of suppliers and products (or a spreadsheet), and one hour for the demo.

## Price, and the costs behind it

| Item | Monthly estimate |
| --- | --- |
| Cloudflare Workers (requests, Durable Objects, Queues, Workflows) | $2-5 |
| Neon (one branch, a few hundred MB) | $0-5 |
| Stripe | per payment, about 2.9% + a fixed fee |
| **Suggested price** | **PKR 18,000 per company** (Pro PKR 8,000, Team PKR 28,000; Free has 1,000 tool calls, 3 purchase orders and 500 imported rows) |

The reasoning is in `NOTES.md`: the limits are set from the cost per call, and the price from the value of a stockout avoided.

## Demo feedback

Filled in after the live demo. What they tried, what surprised them, what they asked for:

- To record.

## Acceptance tests, in the client's words

Each one is run with the client watching, and marked after they try it.

| # | The client says | Passed? |
| --- | --- | --- |
| 1 | "Show me what is low and let me reorder it in one go." | to test |
| 2 | "When I count a shelf, two people counting at once must not lose one count." | to test |
| 3 | "A big order must wait for me before it is sent." | to test |
| 4 | "Import my supplier's price list and tell me which rows failed." | to test |
| 5 | "I want to see what happened lately without asking you each time." | to test |
