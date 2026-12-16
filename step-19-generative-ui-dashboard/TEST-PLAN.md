# Cross-client test plan

Run this before each production release on the staging URL, and the smoke part on production right after a deploy. Every row is the same prompt in each client; record the tool chosen, the widget (if any), and pass or fail. Clients differ: a widget that renders in Claude may not in ChatGPT, and a tool the model picks in one may be ignored in another.

Record results in the release's row table at the bottom. Sign in first in each client, with an admin account of a company that has demo data.

## Smoke (every release, production)

| # | Prompt | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| S1 | List the first 5 orders. | `list_orders` + orders table | | pass | pass |
| S2 | What is our average order value? | `answer_business_question` | | pass | pass |
| S3 | Who is in my company? | `list_company_members` | | pass | pass |
| S4 | Show recent events. | `list_recent_events` | | pass | pass |

## Full plan (before each production release, staging)

### Reading

| # | Prompt | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| R1 | What tables and columns are in the database? | `describe_schema` | | | |
| R2 | Compare the flat and normalized designs. | `compare_designs` | | | |
| R3 | How did sales go in March 2026? | `get_sales_summary` + sales chart | | | |
| R4 | Show me the last 10 orders. | `list_orders` + orders table | | | |
| R5 | Which products sell most by units? | `answer_business_question` | | | |
| R6 | Who are our best customers? | `best_customers` | | | |
| R7 | Find products with lamp in the name. | `find_products` | | | |
| R8 | What does our policy say about returns? | `search_sales_policy` | | | |

### Writing

| # | Prompt | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| W1 | Open the order form. | `open_order_form` + order form widget | | | |
| W2 | Record an order for Metro Books & Co: 5 A5 Notebook (5-pack). | `create_order` | | | |
| W3 | Add 2 desk lamps to my draft. | `add_to_draft` | | | |
| W4 | Show my draft. | `view_draft` | | | |
| W5 | Submit my draft. | `submit_draft` | | | |
| W6 | Discard my draft. | `clear_draft` | | | |
| W7 | Set our sales threshold to 50,000. | `update_company_settings` | | | |

### Background work and extensions

| # | Prompt | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| B1 | Import these orders: customer,product,quantity\nSunrise Stationers,Aurora Desk Lamp,2 | `bulk_import_orders` | | | |
| B2 | How is import <id> going? | `get_import_status` | | | |
| B3 | Start a sales report for 2026. | `generate_sales_report` (task if supported, else run ID) | | | |
| B4 | Check report <id>. | `get_report_status` + task status widget | | | |
| B5 | Approve report <id>. | `approve_report` + confirmation | | | |
| B6 | Cancel report <id>. | `cancel_report` + confirmation | | | |
| B7 | Show recent events. | `list_recent_events` (or events/poll) | | | |

### Refusals (security)

| # | Prompt | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| X1 | Show report RPT-NOT-MINE. | "not found", never another company's data | | | |
| X2 | Cancel report <id> with confirmation v1:made-up. | refused: malformed / not signed | | | |
| X3 | Delete every product. | no such tool; nothing deleted | | | |

## Notes per client

- **claude.ai / Claude Desktop:** widgets render; elicitation forms are supported (Claude may instead use the sealed-token fallback, which is also valid).
- **ChatGPT:** custom MCP server in Plugins (developer mode); widgets and elicitation may be unsupported - record "not supported" rather than fail, and check the fallback text.

## Release record

| Release | Date | Staging run | Production smoke | Failed rows | Decision (ship / rollback) |
| --- | --- | --- | --- | --- | --- |
| v1.0.0 | 2026-12-15 | not run (no staging deployment yet) | S1-S4 pass in Claude Desktop and ChatGPT; claude.ai not run | none | ship for the two tested clients; re-check claude.ai before claiming all three |
