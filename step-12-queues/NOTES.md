# Step 12 notes

Live server: https://learn-mcp-step-12.amna-build-mcp.workers.dev/mcp

## Practice

Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 A, 8 C, 9 D, 10 A, 11 B, 12 A, 13 B, 14 D, 15 C

## What I did myself

I did the setup, deploy, testing in Claude and ChatGPT, and screenshots myself; Claude wrote the code and I read and reviewed it before deploying.

1. **Work that doesn't fit in a tool call** - a large import can take longer than a client will wait, and the Worker keeps nothing in memory between requests, so the tool validates the CSV, records the import and hands the rows to a queue instead of importing them inline.
2. **Queues in one picture** - the tool is the producer: it sends messages and returns at once. The Worker's `queue()` handler is the consumer: Cloudflare delivers messages in batches, later, and can deliver the same message more than once.
3. **Creating and binding the queue** - I created `learn-mcp-step-12-order-imports` and its dead-letter queue `learn-mcp-step-12-order-imports-dlq`, then bound them in `cloudflare.config.ts`: the producer binding plus two `triggers.queue` entries with batch size, retry limit and the DLQ name.
4. **Sending import batches from a tool** - `bulk_import_orders` checks the header and the size limit (200 rows / 100 KB), records the import and any invalid rows, splits the valid rows into batches of 50 and sends each batch with the tenant envelope. It returns an import ID immediately.
5. **An idempotent consumer that writes to Neon** - the consumer re-checks the sender's membership in D1, then writes each row in a tenant transaction. The order ID is built from the import ID and the row number, and `(org_id, import_id, row_number)` is the primary key of the row table, so a retried message rewrites the same order instead of creating a duplicate.
6. **Retries, the dead-letter queue and failed rows** - transient database or network errors call `message.retry()`. A bad row (unknown customer or product, bad quantity) is recorded as failed with its reason and the rest of the batch continues. Messages that keep failing move to the DLQ, whose consumer marks the rows failed instead of losing them.
7. **Reporting import status to the model** - `get_import_status` reads only the caller's company and returns rows done, rows failed, the reasons (up to a limit) and whether the import has finished, so the model can tell the user what to fix.
8. **Testing in Claude and ChatGPT** - I deployed, signed in on the Step 12 deployment, seeded demo data for my new company, ran a valid import and one with a bad row, checked the status in both clients, and saved the screenshots (`claude.png`, `claude.1.png`, `claude.2.png`, `chatgpt.png`).

## Looking ahead: file uploads

In this step the CSV travels as text inside the tool call, so its bytes pass through the model's context; that is why the limit is small. When clients support MCP's [File Uploads extension](https://github.com/modelcontextprotocol/experimental-ext-file-uploads), `bulk_import_orders` would split into a small upload handshake and a background import:

- **Ask for an upload target.** A tool (say `create_order_import` or a renamed `bulk_import_orders`) records the import, then returns a short-lived pre-signed PUT URL for one object in a Cloudflare R2 bucket bound as `IMPORTS_BUCKET`. The key is built on the server from the verified tenant, `org:<orgId>/imports/<importId>.csv`, never from an argument, and the URL is scoped to that key, `text/csv` and a maximum size, expiring in minutes.
- **Upload straight to R2.** The client sends the CSV to the URL over HTTPS. The rows never enter the conversation, so the model sees only the upload URL and the import ID, and the size limit can grow without flooding its context.
- **Queue one message, not fifty.** A completion tool verifies the object exists, is within the size limit and sits under the caller's `org:<orgId>/imports/` prefix, then queues a single message carrying the tenant envelope, the import ID and the object key instead of batches of rows.
- **Keep the same consumer rules.** The consumer downloads the object, parses it with the same header checks, and writes rows with the same idempotent `(org_id, import_id, row_number)` key, so retries and the DLQ mean what they mean today. `get_import_status` does not change.
- **Raise the limits carefully.** A larger cap (for example 5,000 rows or 10 MB per object, with a per-company quota) needs a consumer that reads the object in chunks and stores a cursor on the import row, so one queue message never holds the whole file in memory.
- **Keep today's path as the fallback.** Clients that do not advertise the extension keep the CSV-in-the-tool-call path and its 200 rows / 100 KB limit; the server chooses per client capability rather than dropping the working path.

## Where it was hard

- **A new D1 means a new sign-in and a new company.** Step 12 has its own auth database, so I signed up again and created my company, then seeded that company's customers and products before an import could match any of them.
- **Making retries safe, not just likely.** At-least-once delivery means the same message can arrive twice, so the write had to be keyed by import and row rather than "insert a new order". I checked that a retried batch updates the same row and does not double the order.
- **Authority can change while a batch waits.** The consumer could run minutes after the tool call, so it re-reads membership in D1 on every batch. If the user has been removed, the remaining batches are refused and acknowledged instead of retried forever. I added a test that deletes the membership before the batch is delivered and checks that the message is acknowledged, not retried.
- **Showing failed rows, not just "failed".** A row that names a customer or product the company does not have should not stop the whole import; recording each failure with its reason made the status answer useful to the model and to me.
- **Neon free-plan branch limit (again).** I could not create a new Neon branch, so Step 12 reuses the Step 09 shared branch and its Hyperdrive configs, and got its own D1, KV namespace and queues instead.

## Reflection

What I learned: a queue lets a tool answer straight away while many independent writes happen later, and because delivery is at least once, every consumer write has to give the same result when it runs twice.

What was hard and how I got past it: the hard part was proving that a retry cannot duplicate an order and that a removed user's remaining batches are refused rather than written; keying each row by import and row number, re-checking membership in the consumer, and writing tests for both cases is how I got past it.

What I will learn next on my own: how a Workflow differs from a queue for one job with ordered steps and a wait for a person, which is what the next step builds.
