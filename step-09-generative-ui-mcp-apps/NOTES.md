# Step 09 notes

Live server: https://learn-mcp-step-09.amna-build-mcp.workers.dev/mcp

## Practice

Practice: 1 A, 2 B, 3 C, 4 D, 5 A, 6 B, 7 D, 8 C, 9 B, 10 C, 11 D, 12 A, 13 D, 14 C, 15 A — **15/15**.

## What I did myself

I did the account-side work and all the testing in both clients; Claude wrote the code and I read and reviewed it before deploying.

1. **How MCP Apps works** — I saw that a screen is a tool result plus a `ui://` page, and that the page only appears when the tool's metadata names it.
2. **Setting up React and a bundler for widgets** — the three pages are built into self-contained HTML, so nothing is loaded from a CDN inside the chat.
3. **Registering a UI resource** — `ui://stockroom/orders-table.html`, `sales-chart.html` and `order-form.html`, served as `text/html;profile=mcp-app`.
4. **Linking tools to widgets** — `list_orders` opens the table, `get_sales_summary` opens the chart, and `open_order_form` opens the form, each through its tool metadata.
5. **Two-way communication between widget and server** — the form's Submit calls `create_order` through the host, so the call runs as me and the server's checks still apply.
6. **Letting the model choose the widget** — "show me my recent orders" brought the table, "show my revenue by month" the chart, and "I want to enter a new order" the form.
7. **Portability checklist for Claude and ChatGPT** — the same three pages in both clients, each with a text answer behind it for a client that shows no widget.
8. **Testing in both clients** — I tested the table, chart and form in Claude and in ChatGPT and saved the screenshots (`claude.png`, `chatgpt.png`, plus extra ones).

## Where it was hard

- **Neon's free plan branch limit.** I created the `step-09` branch and then the project refused another one. Instead of paying, I kept the Step 08 enterprise database and its Hyperdrive config, so Step 09 has a new shared branch and reuses the enterprise one.
- **Two connection strings, two jobs.** My first `DATABASE_URL` was the `app_connector` string, and the migration failed with `permission denied for schema public`. Migrations run as the owner, so the fix was to use the `neondb_owner` string in `.dev.vars`.
- **The order form.** Submitting failed twice: first with a schema error on an empty date, then with "the order date is in the future" because the server's UTC day was a day behind the date the form sent. The customer list also would not open, because a suggestion-list input is blocked inside the chat's sandbox. I reported the exact messages, the date rule was relaxed by one day and the customer field became a normal dropdown, and both clients worked after the redeploy.
- **Sign-in.** The connector said "connected" before any account existed; the server still answered 401 until I completed the sign-in page. After that I could seed the demo year into my company.

## Reflection

What I learned: an MCP App is a tool whose metadata points at a self-contained `ui://` page, the page talks to the server through the host as the signed-in user, and the model picks the screen from the tool's name and description.

What was hard and how I got past it: the Neon branch limit and the owner-versus-connector connection strings, then two form bugs (an empty/future date and a dropdown that would not open); I got past them by reporting the exact error text, letting the fix be deployed, and retesting in both Claude and ChatGPT instead of assuming one client spoke for the other.

What I will learn next on my own: build one small widget from scratch without a ready-made bundle — a table of my own data, linked from a tool I write — and read the `ext-apps` API pages for the parts I only watched this time.
