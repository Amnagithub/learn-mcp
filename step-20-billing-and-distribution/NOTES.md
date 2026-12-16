# Step 20 notes

Live server: https://learn-mcp-step-20.amna-build-mcp.workers.dev/mcp

## Practice

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 A, 7 C, 8 D, 9 D, 10 A, 11 C, 12 B, 13 D, 14 C, 15 B (all fifteen correct).

## What I did myself

I did the setup, deploy, the Stripe test-mode account and keys, testing in Claude and ChatGPT, and screenshots myself; Opencode wrote the code and I read and reviewed it before deploying.

## What I built

1. **Plans in one file** - `src/plans.ts` holds the three plans (Free, Pro, Team), their monthly limits for tool calls, report runs, imported rows and searches, and the arithmetic every check shares: usage lines for a screen, what a call would go past, and the refusal message (limit, reset date, upgrade link).
2. **The plan record** - `db/migrations/0015_billing.sql` adds `company_plans` (one row per company: plan, status, Stripe customer and subscription, the `created` of the newest event applied), `billing_checkout_sessions` (which company asked for which Checkout session) and `billing_events` (the event-id ledger). All three have forced row-level security; the webhook finds a company through one narrow policy that reveals a row only when the caller already knows the Stripe id. I checked that against the real branch as a throwaway SELECT-only role: right id returns the company, wrong id or no id returns nothing.
3. **Stripe over `fetch`** - `src/stripe.ts` creates the Checkout session on the server (price sent inline from the plan catalog, so there are no price ids to create in the dashboard), verifies the webhook signature over the raw body with a five-minute tolerance, and turns an event into one change. `src/billing.ts` records the session against the company *before* the person can pay, and applies an event once: event id first, then the company row locked, then an older `created` ignored.
4. **The webhook** - `POST /api/stripe/webhook` in `src/billing-webhook.ts`. It verifies, parses, finds the company from the stored session or subscription id (never from metadata), sets the tenant and applies. It answers 500 on a database failure so Stripe retries, and the retry is safe. `/billing/success` and `/billing/cancelled` are the pages Stripe redirects to.
5. **The meter** - `UsageMeter` (`src/usage-meter.ts`) is one Durable Object per company (`org:<orgId>`). It checks every metric and counts them in one request, all or nothing, so a burst cannot pass the limit. A new month replaces the counters.
6. **The gate** - `src/plan-gate.ts` wraps `server.registerTool` before any tool registers, so every tool call checks the plan and counts its cost; `get_my_plan` and `upgrade_plan` are exempt so the way out works when a limit is reached. The refusal is a normal tool result with a message the model can use.
7. **Plan and upgrade tools** - `get_my_plan` returns the plan, usage lines and (for an admin) the next plan's link, drawn by `widgets/plan-usage.tsx`. `upgrade_plan` refuses a member, and for an admin returns a URL-mode elicitation to Stripe Checkout, sealed with step 16's `requestState` (or the plain link when the client cannot show one). A returned "accept" is never a payment: the plan is re-read from the record the webhook wrote.
8. **A cost confirmation** - a report over more than one year asks first, in a form that states how many of the month's report runs it uses, with the sealed state and the token fallback.
9. **Run-time re-checks** - the sales-report Workflow and the import consumer re-read the company's plan before doing the work, so a cancelled subscription stops queued work instead of finishing on a plan the company no longer has.
10. **`UPGRADE_LINKS`** - a deployment setting: `hidden` keeps every limit but drops the upgrade link, which is what a ChatGPT listing requires (OpenAI's guidelines, 5.1). `DISTRIBUTION.md` is the submission pack: the Claude checklist, privacy policy and terms drafts, the reviewer account plan, the screenshots, and what is still missing.

## Where it was hard

- **A webhook has no user, but row-level security wants one.** The answer is one narrow probe policy per table keyed on a Stripe id, then the normal tenant for everything after. Metadata is never a lookup key: it is written by us and echoed by Stripe, but a caller can forge it.
- **Idempotency is three guards, not one.** The event id stops a retry, the row lock stops two events at once, and `last_event_created` stops a late event from undoing a newer one.
- **Counting under a burst.** Two calls at once both read "one left" in a table; a Durable Object answers one request at a time, so the check and the count are one step. The test fires twenty at once and gets exactly the limit.
- **Accept is not paid.** The elicitation's accept only means the page opened, so the tool re-reads the plan and says "pending" until Stripe's webhook says otherwise.

## Status before submission

- **Done:** the plans, the billing tables and their policies, the Stripe module, the webhook and its pages, the usage meter and the gate, `get_my_plan` and `upgrade_plan` with the plan widget, the multi-year cost confirmation, the run-time plan re-checks in the Workflow and import consumer, `UPGRADE_LINKS`, architecture rule 10, `test/billing.test.ts` (31 tests), and `DISTRIBUTION.md`. Typecheck, the full test suite (17 files, 263 tests) and the architecture check pass; the Worker (`learn-mcp-step-20`, latest version `dec3f066-11b4-42a4-b005-dc6f148c8915`) is deployed with `/mcp` answering 401 without a token and `/sign-in` 200. The Stripe test-mode keys are set, and a test-mode purchase was confirmed by the signed webhook: the company plan is now `pro` in the database, with its billing event recorded. The screenshots `claude.png` and `chatgpt.png` are in this folder, the practice questions are answered above and the reflection is written below.
- **Remaining (mine):** commit, tag `step-20-done`, push and submit the form.

## Reflection


What I learned:

1. What to charge for, and plan design: the limits come from what each call costs to run, not from how many tools the server has.
2. Stripe Checkout and subscriptions: payment happens on Stripe's page, and the server only ever receives its URL.
3. Webhooks and keeping the plan in sync (hard): Stripe is the payment system, not the plan store; the webhook is the only writer, it checks the signature on the raw body, records each event id and ignores an older event.
4. Plan and usage checks on every tool call (hard): the check wraps every tool, and the count lives in one Durable Object per company, so a burst cannot pass the limit.
5. Showing usage and upgrades without a checkout in the chat: the widget shows the plan and usage bars, and the upgrade is a link or a URL-mode elicitation, never a form with card fields.
6. Billing attack tests (hard): the wrong company, the wrong person, repeated and late events, races and cancellations each got their own test.
7. Preparing for Claude's and ChatGPT's directories: the checklist, the privacy policy, the terms, a test account and screenshots.
8. Testing in Claude and ChatGPT.

What was hard and how I got past it:

The hardest part was keeping the plan in sync. A webhook has no signed-in user, so I had to find the company from the session id the server stored earlier, and make a repeated or late event harmless. The usage count was close behind: two calls at once with one run left, which the Durable Object fixes by counting them one at a time. Writing the attack tests was slow too, because each one is a different way to be wrong. I got past all three by reading each failure, going back to the step's notes and the book lesson, and running the tests again until they passed.

What I will learn next on my own:

The capstone (step 21): a complete MCP app for a real client, Stockroom Inventory, built from a brief instead of prompts.
