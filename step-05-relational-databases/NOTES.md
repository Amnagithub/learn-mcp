# Step 05: Relational Databases — notes

**Live MCP endpoint:** https://learn-mcp-step-05.amna-build-mcp.workers.dev/mcp

What I built, what the queries showed, and what I still have to explain in my own
words. The prompts and the checklist live in `README.md`; this file is the
evidence.

## The live server

| Piece | Value |
|---|---|
| Worker | `learn-mcp-step-05` |
| Deployed version | `b0b7fdf1-f159-49f1-8941-de9c630a97b8` |
| Neon branch behind it | `step-05` (`br-rapid-rice-be2bma29`) |
| Sign-in database | D1 `learn-mcp-step-05-auth`, migrations applied before the first sign-in |
| Secrets | `DATABASE_URL` and `BETTER_AUTH_SECRET`, set with `wrangler secret put`; only their names were listed, never their values |
| Migrations | `0001` to `0004` applied to `step-05`; a second run reported nothing to apply |

An unauthenticated `POST /mcp` still answers `401` with the protected-resource
metadata, so the sign-in from step 4 is still doing its job. The whole path was
re-checked live: metadata, the authorization-server document, `/sign-in`,
`/api/auth/ok` and `/jwks`.

### Seeded once, then read

The first sign-in created a company with no rows, so `describe_schema` honestly
answered "five tables, zero rows" (that is the first Claude screenshot). Then the
demo year was copied into that company:

```bash
npm run seed -- --org <the company id from the first sign-in>
```

| Table | Rows after the seed |
|---|---|
| `customers` | 8 |
| `categories` | 5 |
| `products` | 12 |
| `orders` | 48 |
| `order_items` | 101 |
| Total value | 1,545,720.00 PKR |

The seed is idempotent: it copies the demo rows into the company and leaves them
alone on a second run. `demo-stockroom` and the seeded company hold the same
counts and the same total, which is the check that nothing was halved or doubled.

After the seed the live tools answered from that company:

| Check | Result |
|---|---|
| `describe_schema` | 5 tables; 8 customers, 5 categories, 12 products, 48 orders, 101 lines |
| `top_products` | Aurora Desk Lamp, 59 units, 252,300.00 PKR |
| `best_customers` | Karahi Hardware, Multan, 7 orders, 330,300.00 PKR |
| `monthly_revenue` | 12 months, 4 orders each, 1,545,720.00 PKR in total |

Those are the same numbers the fixed SQL in `src/sales.ts` returns when run
directly against the branch, which is how the screenshots were checked rather
than trusted.

## Testing in the clients

Both clients were connected to the live server, and all four tools were called —
`describe_schema`, `answer_business_question`, `compare_designs` and step 4's
`list_company_members` — with every answer correct: the schema split into tables
with their keys, and the company's name and id, its orders and the line items of
each order reported separately rather than as one flat list. The files are in this
folder; the two the checklist asks for are `claude.png` and `chatgpt.png`, and the
rest show the other tool calls.

| File | Client | What it shows |
|---|---|---|
| `claude.png` | Claude | the visible prompt "Explain the sales schema this server exposes: the tables, their keys and how many rows my company has in each" answered before the seed, so every count is 0 |
| `claude-1.png` | Claude | `top_products`, with the lamp at 59 units and 252,300.00 PKR |
| `claude-2.png` | Claude | `monthly_revenue` as a chart and a table, totalling 1,545,720.00 PKR |
| `chatgpt.png` | ChatGPT | the same schema question after the seed: 5 tables, 174 rows, with the keys |
| `chatgpt-1.png` | ChatGPT | the same schema answer drawn as the table relationships |
| `chatgpt-2.png` | ChatGPT | `best_customers`, Karahi Hardware first at 330,300.00 PKR |
| `chagpt-2.png` | ChatGPT | `top_products`, the same ten products in the same order |

`claude.png` is kept on purpose: it is the honest first answer, with the prompt
visible above it, and it is the same question that `chatgpt.png` answers with 174
rows once the company has data. Read together they show the counts are live and
per company, not a fixed description of the schema.

One thing worth keeping from the Claude thread: after the seed, Claude compared
its two answers and said outright that its earlier "0 rows" answer had been wrong
while the data clearly existed. That is the honest failure mode of a tool that
reports what it is asked for — and the reason `describe_schema` returns the
caller's counts on every call rather than a cached schema.

The sign-in page is `concent-stockroom-sales.png`; it is the auth screen from step
4, not a tool call.

## Branches

| Branch | Neon branch id | What lives there |
|---|---|---|
| `step-05` | `br-rapid-rice-be2bma29` | this step's branch — created empty, then migrated (`0001`–`0004`) and seeded with the demo year |
| `step-05-dev` | `br-royal-poetry-be5egdja` | child of `step-05`; migrations and experiments run here first |

Neon branch ids are recorded because a connection string names an endpoint, not a
branch: the only trustworthy way to know which branch a run touched is
`select current_setting('neon.branch_id')`. Renaming a branch does not change its
id or its endpoint.

## The flat spreadsheet (`0001_flat_sales.sql`)

The first migration creates `staging.flat_sales`: one row per order line, with the
customer's name, email, city and phone and the product's name, category and price
repeated on every row. `staging` marks it as raw imported data, not part of the
business design.

What the migration loaded:

| Measure | Value |
|---|---|
| Order lines | 98 |
| Orders | 48, spread across twelve months of 2026 |
| Customers | 8 |
| Distinct values in `product_name` | 16 — but only 12 real products |
| Value | 1,545,720.00 PKR |
| Date range | 2026-01-06 to 2026-12-05 |

The rows were written out one per line rather than generated, so the year's total
can be recomputed by hand and compared with a query.

## The anomalies it produces

Everything below ran inside `BEGIN … ROLLBACK`, so the table is unchanged
afterwards (checked: 98 lines and the same total on both sides of the
transaction).

### 1NF: one cell, two products

Four rows carry a second product inside `product_name`:

```
Aurora Desk Lamp, Linen Shade                      | Lighting, Home         | 1 line
Canvas Storage Bin, Bamboo Drawer Organiser        | Storage                | 1 line
Cedar Task Chair, Steel Shelving Unit              | Furniture              | 1 line
Thermal Label Roll, Gel Pen (12-pack)              | Packaging, Stationery  | 1 line
```

The cost is visible in a per-product total: `Aurora Desk Lamp` shows 58 units,
which is short by the lamp hidden in the combined cell. Nothing can sum, sort or
match a cell that holds two values.

### Update anomaly: one customer, two cities

```
before:  Karachi 11 lines (2026-01-06 to 2026-07-23) | Lahore 7 lines (2026-09-09 to 2026-12-05)
after updating one order's lines:  Karachi 9 | Lahore 9
"Where is Sunrise Stationers?" still has 2 answers: Karachi and Lahore
```

Fixing the address means finding and changing every row that mentions it. A
partial fix changes one answer and leaves the other, which is how the two cities
arose in the first place.

### Update anomaly: one product, two prices

```
4200.00 PKR | 6 lines | from 2026-01-06
4650.00 PKR | 2 lines | from 2026-12-03
```

`Aurora Desk Lamp` is the only product with more than one price. There is no
column recording when the price changed, so "the price of the lamp" is a question
with two answers, and revenue for the year mixes both.

### Insert anomaly: a customer without an order cannot exist

```
refused: 23502 null value in column "order_id" of relation "flat_sales" violates not-null constraint
```

A prospect who has been quoted but has not ordered yet has no row shape here,
because the row *is* the order line. The only way to record them is to invent an
order.

### Delete anomaly: deleting the last order deletes the customer

```
Blue Nile Traders appears on 1 line — its only trace in the database
after deleting SO-1015: 0 rows anywhere still name that customer
```

Cancelling the order throws away the email, city and phone, because that was the
only place they were stored.

## Normalizing: one form at a time

Each form gets its own migration, and each migration checks its own result before
it commits. If a split lost a product, the money would not match and the
migration would stop with an error instead of leaving a plausible wrong answer.

### First normal form

**The rule.** Each cell holds one value, and there are no repeating groups.

**What breaks it.** Exactly four rows of `staging.flat_sales`, all in the last
quarter, where `product_name` holds two products and `category` holds two
categories:

```
Aurora Desk Lamp, Linen Shade              | Lighting, Home
Cedar Task Chair, Steel Shelving Unit      | Furniture
Canvas Storage Bin, Bamboo Drawer Organiser| Storage
Thermal Label Roll, Gel Pen (12-pack)      | Packaging, Stationery
```

The category cell is wrong as well as plural: `Lighting, Home` calls the shade
"Home". So the split takes both the price and the category from the rows where
the same product appears on its own, rather than trusting the cell.

**The migration.** `0002_first_normal_form.sql` creates `staging.flat_sales_1nf`
and splits those four rows on the comma.

| Before | After |
|---|---|
| 98 rows | 102 rows |
| 1,545,720.00 PKR | 1,545,720.00 PKR (unchanged) |
| 945 units | 949 units |

The units go **up** by four, and that is not an error: `one Aurora Desk Lamp,
Linen Shade` recorded a single unit for two products. A cell holding two things
cannot even say how many of them were sold.

The first attempt at this migration failed, and that is worth keeping: the price
lookup matched both of the lamp's prices (it rose in December), charged the
November order the December price, and made the year 4,650.00 PKR too large. The
check at the end of the migration compared the money before and after and refused
to commit. That is the point of a migration checking its own result — the mistake
was found by the database, not by reading the numbers weeks later.

### Second normal form

**The rule.** In a table with a composite key, every other column depends on the
whole key, not part of it.

**What breaks it.** With the key `(order_id, product_name)`:

| Column | Depends on | Why that is a 2NF problem |
|---|---|---|
| `category`, `unit_price` (catalog) | the product | they never change with the order |
| `order_date` | the order | it never changes with the product |
| `customer_name`, `customer_email`, `customer_city`, `customer_phone` | the order | they describe who bought, not what |

**The migration.** `0003_second_normal_form.sql` creates `staging.products_2nf`
(12 products), `staging.orders_2nf` (48 orders, still carrying the customer) and
`staging.order_items_2nf` (101 lines). Money is checked to be unchanged.

Choosing the key did something to the data: SO-1045 recorded **Canvas Storage Bin
twice**, once inside the bundle with the bamboo organiser and once on its own
line, both at 950.00. Under the key `(order_id, product_name)` those two rows are
the same fact, so they become one row of 11 units — exactly the same money. The
migration first checks that no order sells one product at two different prices,
because that would be two different facts and this key could not represent it.

This is also where the deliberate copy appears: `order_items_2nf.unit_price` is
the **price charged**. `products_2nf.unit_price` is the **catalog price**, taken
from the most recent sale — which is why the lamp's catalog price becomes 4,650.00
while the older lines stay at 4,200.00. Both are correct, and they are different
facts.

### Third normal form

**The rule.** No column depends on another non-key column; each fact is stored
once, in the table for the thing it describes.

**What breaks it.** `orders_2nf.customer_name`, `customer_email`, `customer_city`
and `customer_phone` depend on the customer, not on the order; and
`products_2nf.category` depends on the category, not on the product.

**The migration.** `0004_third_normal_form.sql` builds the real design in
`public` and drops the 1NF and 2NF scaffolding. Every table carries `org_id` as
the first column of its primary key, and every foreign key includes it, so a row
cannot reference another company's row even if someone passes the wrong id.

The sample data lands under the demo company `demo-stockroom`. The seed script
copies it into a real company:

```
npm run seed -- --org <your organization id>
```

It is idempotent, runs in one transaction, and checks that the target's total
matches the demo total before committing. It is written but not yet run: there is
no company to copy into until the step 5 server is deployed and I have signed in
once (step 7).

## What the design does when it is asked to misbehave

Checked against the live branch, inside a transaction that was rolled back:

| Check | Result |
|---|---|
| A product in company B pointing at company A's category | refused, `23503` (foreign key) |
| An order line in company B pointing at company A's order | refused, `23503` |
| The same email twice inside one company | refused, `23505` (unique) |
| The same email in a different company | accepted — email is unique per company |
| Orders whose line numbers are not 1..n | 0 |
| Orders, lines or products with a missing parent | 0 |
| Rows with no company | 0 |

The first two are the point of putting `org_id` in every key and every foreign
key: a mismatch is not a rule someone has to remember, it is a row the database
will not accept.

## Two things the normalized design now shows

**The lamp is finally counted whole.** In the flat table `Aurora Desk Lamp` came
to 58 units, because the lamp inside the combined cell was invisible. In the
design it is 59 units and 252,300.00 PKR — the best-selling product of the year,
which the spreadsheet could not say.

**An invoice shows today's address, not the address at the time.** `SO-1001`
shipped in January when Sunrise Stationers was in Karachi, and it now prints
Lahore, because `customers` stores the current address once. That is correct for
"where do we ship now" and wrong for "where did this go in January". Keeping the
shipping address per order is a deliberate copy like `unit_price`, and it is out
of scope for this step — worth knowing before a client asks for it.

## The read-only tools

The notes tools and the `NOTES` KV binding are gone. The server now exposes
three read-only tools over Neon, plus step 4's `list_company_members`. None of
them takes SQL, a table name or a company id as input.

| Tool | What it returns | How it is scoped |
|---|---|---|
| `describe_schema` | The five business tables, their columns, primary, unique and foreign keys, and the caller's row count for each. No sample rows. | Reads the shared catalog; counts are for the caller's company. |
| `answer_business_question` | One of ten named questions, answered from the normalized tables. | The company is always `$1`, from the verified tenant. |
| `compare_designs` | One question answered from `staging.flat_sales` and from the design, with measured checks and anomalies. | The design side is the caller's company; the flat side is the sample year. |

The ten questions are `monthly_revenue`, `top_products`,
`top_products_by_units`, `best_customers`, `revenue_by_category`,
`revenue_by_city`, `average_order_value`, `largest_orders`,
`catalog_vs_sold_price` and `customer_orders`. Only `customer_orders` takes a
customer name, and it travels as `$2`, never as text in the query. Only the
top-N questions take a `limit`; the schema checks it is 1 to 20.

The SQL lives in `src/sales.ts` as data, so one test can check every question:
each must contain `org_id = $1`, and none may contain `${…}` or a value built
into the text. `src/sales-tools.ts` only chooses a question, runs it and formats
the rows. The model cannot ask for a table, a column or a query it invents.

The `NOTES` binding is removed from `wrangler.jsonc`. Removing the binding does
not delete the namespace itself: it still exists in the Cloudflare account and
nothing reads it, so it can be deleted from the dashboard whenever convenient.
Step 4's namespace is separate and untouched.

### Checked against the dev branch

The exact SQL from `src/sales.ts` ran against `br-royal-poetry-be5egdja` with
`demo-stockroom`, read-only:

| Check | Result |
|---|---|
| Monthly revenue adds up to | 1,545,720.00 PKR, the same as the flat table |
| Best product | Aurora Desk Lamp, 59 units, 252,300.00 PKR |
| Schema | 5 tables: 8 customers, 5 categories, 12 products, 48 orders, 101 lines |
| Keys | `orders` primary key `(org_id, order_id)`; `order_items` has both foreign keys, each including `org_id` |
| Money across designs | flat 1,545,720.00 = design 1,545,720.00 |
| Order lines | flat 98 rows, design 101 lines |
| Units | flat 945, design 949 |
| Product names | flat 16 distinct values, design 12 products |
| Combined cells | 4 flat rows |
| Customers in two cities | Sunrise Stationers (Karachi and Lahore); 0 in the design |

Two results are worth keeping:

- **The lamp is visibly split in the flat answer.** `top_products` returns the
  lamp at 58 units and 248,100.00 PKR from the flat table, and 59 units and
  252,300.00 PKR from the design. The combined cell hid one lamp and 4,200.00
  PKR.
- **The city answer changes shape, not only numbers.** The flat table returns
  eight city rows, with Sunrise in both Karachi and Lahore. The design returns
  seven, with Sunrise in its current city, Lahore. That moves 150,090.00 PKR of
  Karachi revenue into Lahore; the normalized answer is right for "where is this
  customer now", and a per-order shipping address is the deliberate copy this
  step does not add.

If the signed-in company has no rows yet, `compare_designs` says so and points
at `npm run seed` instead of comparing the sample year with an empty company.

### What the tests cover

`test/sales.test.ts` covers the rules that need no database: every question is
scoped by `$1`, no SQL is built from a value, parameter order is right, the
customer question refuses without a name, and catalog rows are grouped into
tables, keys and counts correctly. The Workers-runtime tests check that the
notes tools, resources and prompt are gone and the three sales tools are listed.

The SQL itself was proved against the dev branch with the read-only script above,
not a mock. Step 17 is where the suite gets a database of its own and runs the
queries in CI; a mock here would only prove that the mock agrees with itself.

## The design

```mermaid
erDiagram
    customers {
        text org_id PK
        text customer_id PK
        text name
        text email UK
        text city
        text phone
    }
    categories {
        text org_id PK
        text category_id PK
        text name UK
    }
    products {
        text org_id PK
        text product_id PK
        text category_id FK
        text name UK
        numeric unit_price "catalog price"
    }
    orders {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        text status
    }
    order_items {
        text org_id PK
        text order_id PK,FK
        int line_no PK
        text product_id FK
        int quantity
        numeric unit_price "price charged"
    }

    customers ||--o{ orders : places
    categories ||--o{ products : groups
    products ||--o{ order_items : "sold as"
    orders ||--o{ order_items : contains
```

Reading it:

- **One customer, many orders.** The customer's details exist once, so a move is
  one `UPDATE` on one row.
- **One category, many products.** A category name is stored once, so renaming
  it cannot leave half the products in the old category.
- **One order, many lines; one product, many lines.** That is the many-to-many
  between orders and products, resolved by `order_items`, which carries the
  quantity and the price charged.
- **`org_id` in every key** means `(org_id, customer_id)` identifies a customer.
  Two companies can both have `c01`, and a lookup that forgets `org_id` fails
  rather than returning someone else's row.

## What I take from this (my own words)

The most costly fault would have been keeping customer and sales information in a
flat spreadsheet without proper relationships and constraints. A customer's
details, such as their city, could become inconsistent across orders, leading to
incorrect sales reports and business decisions. Normalizing the database and
using keys helps keep the information accurate and reliable.

## Practice questions

`Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C` — **10 of 10**,
marked against the step README after answering all ten with no code open and no
AI.

## Reflection

1. I learned what "relational" is actually for. The five tables each hold one
   kind of fact, and the keys — every one of them starting with `org_id` — are
   what let the same lamp be one product row and four order lines without the
   catalogue price and the price charged ever being confused. Turning the flat
   file into that was the real work: 1NF split the four cells that held two
   products, 2NF gave `order_items` a key of `(order_id, product_name)` so the
   duplicate Canvas Storage Bin lines could merge, and 3NF moved the customer and
   product facts out to where they are stored once.
2. The hard part was Neon branches. One project holds several branches, the
   connection string names an endpoint rather than a branch, and a migration that
   looks like it worked can quietly land somewhere else. What got me past it was
   making every check report `select current_setting('neon.branch_id')` and its
   row counts before it did anything, and running each change on `step-05-dev`
   first, then again on `step-05` and reading the id back each time. Needing a
   read-only script to prove which database a query touched was itself the
   lesson.
3. Next I want to learn how row-level security and Hyperdrive work together in
   step 6: how the company gets set per transaction, and what a connection pool
   does to that.

