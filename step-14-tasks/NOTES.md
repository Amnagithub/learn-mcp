# Step 14 notes

Live server: https://learn-mcp-step-14.amna-build-mcp.workers.dev/mcp

Client support (from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)): Claude supports the Tasks extension; ChatGPT may not yet, and then the plain tools still work there.

## Practice

Practice: 1 B, 2 D, 3 A, 4 B, 5 C, 6 A, 7 D, 8 C, 9 D, 10 A, 11 D, 12 C, 13 C, 14 B, 15 B

## What I did myself

I did the setup, deploy, testing in Claude and ChatGPT, and screenshots myself; Claude wrote the code and I read and reviewed it before deploying.

1. **Why synchronous tools fall short** - a report that reads a year of orders and then waits for an approval can outlive any single request. Step 13 answered with a run ID and its own status tools; the standard way is a task handle the client tracks itself.
2. **The Tasks extension** - `io.modelcontextprotocol/tasks` lets a `tools/call` answer with a task instead of a result. The client polls `tasks/get`, answers a question with `tasks/update`, and stops the work with `tasks/cancel`. Capabilities are per request, so the server only returns a task to a client that declared the extension on that call.
3. **Implementing a task on Cloudflare** - the task ID *is* the Workflow instance ID. `tasks/get` reads the saved report row (company-scoped) and the Workflow's status, so any copy of the stateless Worker can answer and nothing lives in memory. The SDK has the extension's wire types but no runtime, so I registered the three methods with explicit schemas and advertised the extension in the server's capabilities.
4. **Progress, cancellation and errors** - progress comes from the run's real steps: the task shows `working` with the current stage, `input_required` while it waits, and `completed` with the report. `tasks/cancel` terminates the Workflow first and records the cancellation after, so a cancelled task cannot publish later. An errored Workflow maps to `failed` with its message; a business refusal is `completed` with an error result, as the spec requires.
5. **A task-status widget** - the `TaskStatus` MCP Apps widget (linked to `get_report_status`) draws the run's stage progress and then the monthly totals, top products and top customers.
6. **The size confirmation** - a report covering more than one year first counts its orders, moves to `input_required` with an elicitation form stating the real count, and waits on `step.waitForEvent`. `tasks/update` sends the answer; the Workflow re-checks that it came from the same company and user and that the user is still a member before it reads anything, and cancels with a clear reason otherwise.
7. **Keeping the fallback** - `start_sales_report`, `get_report_status`, `approve_report` and the new `cancel_report` stay as plain tools for clients without Tasks.
8. **Testing in Claude and ChatGPT** - I deployed, signed in, ran a report as a task, followed it to the finished report in Claude, repeated it in ChatGPT, and saved the screenshots (`claude.png`, `claude.1.png`, `claude.2.png`, `chatgpt.png`, `chatgpt.1.png`, `chatgpt.2.png`).

## Where it was hard

- **The SDK does not implement the extension for you.** The Tasks types ship, but the methods have no runtime, so the server had to register `tasks/get`, `tasks/update` and `tasks/cancel` itself and check the per-request capability before answering. The spec's rule that a task must never go to a client that did not ask for one is the part that is easy to get wrong.
- **A shared resource is a constraint, not a bug.** The account is at the free plan's limit of ten D1 databases and ten Neon branches, so this step reuses step 13's D1 and step 09's Neon branch, and gets its own KV, queues and Workflow. The same sign-in and company therefore work across both deployments.
- **Authority at answer time.** The person who started a multi-year report can be removed while the task waits in `input_required`. The answer is checked against the run's company and user, and the user's membership is read again when it arrives, so a removed user's task is cancelled instead of continuing.
- **Cancelling must stop the work.** Marking the task cancelled while the Workflow kept running would still publish an hour later; terminating the instance before the status write is what makes the cancel real.
- **What counts as "failed".** A JSON-RPC error is a `failed` task, but a tool result with `isError: true` is a `completed` task. Mixing those up hides a finished run from the client.

## Reflection

What I learned: a task is not a second job system - it is a standard handle over the Workflow I already had, and the widget and the status mapping are what make that handle usable; the hard part is the authority and lifecycle rules around it, not the work itself.

What was hard and how I got past it: my sign-ins looked broken when they were working, and a report looked stuck when it was correctly waiting for approval; checking the database and the Workflow instance with the Cloudflare CLI showed that both were fine, and the page, the status words and the cancel path were what needed fixing.

What I will learn next on my own: I want to see how the Events extension (step 15) lets a client subscribe to a task's status instead of polling, and how a widget could show live progress from those notifications.
