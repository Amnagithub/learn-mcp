# Step 13 notes

Live server: https://learn-mcp-step-13.amna-build-mcp.workers.dev/mcp

## Practice

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 D, 10 C, 11 C, 12 A, 13 D, 14 B, 15 D

## What I did myself

I did the setup, deploy, testing in Claude and ChatGPT, and screenshots myself; Claude wrote the code and I read and reviewed it before deploying.

1. **Why long jobs don't fit in a tool call** - a report over a whole year, followed by a wait of days for one person's approval, cannot live inside a single request. A client gives up, and the Worker must keep nothing in memory between requests, so the tool starts the job and answers with an ID instead of doing the work.
2. **Durable execution and the Workflows model** - a Workflow is a named run made of steps, and each `step.do` saves its return value. When the Worker is redeployed, a step throws, or a machine restarts, the run resumes at the next step with the saved answers instead of starting the report again. Step names are fixed strings, because results are matched by name: a name built from a timestamp would look like a new step after a redeploy.
3. **Writing the report Workflow** - I wrote `SalesReportWorkflow` in `src/sales-report-workflow.ts` and bound it in `cloudflare.config.ts` as `SALES_REPORT_WORKFLOW` (`exports.workflow` for the class, `bindings.workflow` for the Worker), exported from `src/index.ts`. Its steps are: check the starter is still a member, mark the run as reading, `step.sleep("pause before reading", "2 seconds")`, read the year's orders 200 at a time inside tenant transactions, save the report, wait for approval, re-check who may publish, then publish.
4. **Starting it from a tool and checking its status** - `start_sales_report` records the run in the `sales_reports` table and creates one Workflow instance named with the run ID (`RPT-...`), then returns that ID immediately, so no client timeout is in play. `get_report_status` reads only the caller's company row and returns the current step, any error, and the finished report: twelve months, top products and top customers. Another company's run ID comes back as not found.
5. **Waiting for approval with `step.waitForEvent`** - the final part of the run parks on `step.waitForEvent` with the event type `report-approval` and a 7-day timeout. The instance hibernates while it waits and uses no CPU, and `approve_report` wakes that one run by sending the matching event with the tenant envelope and who approved. A timeout marks the run expired rather than leaving it stuck.
6. **Retries, idempotency and per-user scoping** - steps carry retries (3, exponential backoff) and timeouts, so every write has to give the same result when it runs twice. The report is an upsert keyed by `(org_id, run_id)`, and the approval is a single conditional update that only claims the run while nobody else has approved it, so two admins cannot both publish. Every run carries the tenant envelope (`orgId`, `userId`, `requestId`) taken from the verified token, and just before publishing the run re-reads D1: the approver must still be an admin and the starter still a member, or the run is marked refused and nothing is published.
7. **Limits, pricing and watching runs with `cf`** - Workflows is included in the Workers free plan; the limits that matter for a client's workload are steps per run, total run duration and how many instances run at once, which is why the report reads in pages instead of one huge step. I watched runs with `npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report`, and `npx cf workflows instances get <run id> --workflow-name ...` showed each step's attempts, output and errors - that is how I saw the run paused at the approval wait rather than failed.
8. **Testing in Claude and ChatGPT** - I signed in on the Step 13 deployment, added `https://learn-mcp-step-13.amna-build-mcp.workers.dev/mcp` as a custom connector, started a 2026 report, checked it until it said *waiting for an admin's approval*, approved it as the admin, and checked again until it said **published** with the year's total. I repeated the same three prompts in ChatGPT and saved `claude.png` / `claude.1.png` / `claude.2.png` and `chatgpt.png` / `chatgpt.1.png` / `chatgpt.2.png`.

## Where it was hard

- **The sign-in page looked broken when it was working.** My sign-ups all succeeded, but the page then said "return to your AI app", and pressing **Create an account** again answered "User already exists". I checked the Step 13 database and the accounts and companies were all there. The fix was in the page: it now says which server to add, detects an existing session and shows **Signed in as ...** with *Continue to connect* and *Not you? Sign out*, and turns "already exists" into "enter your password and press Sign in" instead of a raw error.
- **The approval is a request, not a right.** The easy version trusts the admin's role from the moment they press approve. The correct version re-reads it days later, in the publish step, so a manager demoted in between cannot still publish. There is a test that demotes the approver between the two moments and checks the run is refused.
- **"Waiting for approval" is the design, not a stall.** The run sat at `waitForEvent` and the status tool kept saying it was waiting. `cf workflows instances get` showed the other steps succeeded (48 orders, PKR 1,545,720) and this one simply had not finished. Saying "approve it" in chat did not always make the model call the tool; naming `approve_report` and the run ID did.
- **A new D1 means a new sign-in and a new company.** Step 13 has its own auth database, so the company only existed after I signed up, and the demo year had to be copied into that new company before a report had anything to total.
- **Neon free-plan branch limit.** I could not create another Neon branch, so Step 13 reuses the Step 09 branch and its two Hyperdrive configs, and got its own D1, KV namespace, queues and Workflow instead.

## Reflection

What I learned: durable execution means writing a long job as named steps whose results are saved, so it can pause, retry, survive a redeploy and wait days for a person without holding any request open.

What was hard and how I got past it: the hard part was proving that approval is a permission checked at the moment of action, not a message that grants one; demoting the approver in a test between approval and publish forced the publish step to re-read the role from D1, and watching the run with `cf workflows instances get` finally made the difference between "stuck" and "waiting" obvious.

What I will learn next on my own: I want to try a Workflow that fans out over the twelve months in parallel steps and compare its duration and cost with the page-by-page version here, and then see how step 14 exposes a run like this to the model as a Task.
