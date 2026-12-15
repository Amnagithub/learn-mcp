# Step 17 notes

Live server: https://learn-mcp-step-17.amna-build-mcp.workers.dev/mcp

Evals: the automated run needs an Anthropic API key, and this bootcamp runs with zero new spending ([The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md)), so the manual pass replaces it: all 30 prompts in `evals/prompts.json` run in Claude and ChatGPT, recorded in `evals/manual-results.md`. `npm run evals` is written and works when a key is provided (`ANTHROPIC_API_KEY` in `.dev.vars`, and `MCP_EVAL_TOKEN` for the staging server or a saved `evals/tools.json`).

## Practice

Practice: 1 B, 2 C, 3 B, 4 D, 5 A, 6 D, 7 C, 8 A, 9 B, 10 D, 11 C, 12 A, 13 D, 14 B, 15 C

## What I did myself

I did the setup, deploy, testing in Claude and ChatGPT, and screenshots myself; Claude wrote the code and I read and reviewed it before deploying.

1. **What to test in an MCP server** - the plan covers every tool, resource, widget, Durable Object, queue consumer, Workflow, task and event, plus auth and per-user isolation, in three layers: unit tests for logic, integration tests over MCP for the request path, and evals for what the model chooses.
2. **Unit tests in the Workers runtime** - Vitest with Cloudflare's Vitest plugin runs inside workerd with the real bindings (KV, D1, Durable Objects, Queues), so a test uses the same runtime as the deployment instead of hand-written mocks.
3. **Integration and isolation tests over MCP** - the tenancy suite signs in real users and calls the server over JSON-RPC as them, including attempts to read another company's data with a token that names it, and a removed or demoted user's next call.
4. **Evals for tool and widget selection** - 30 realistic prompts with the expected tool, key arguments and widget, a choice-only runner through the Claude API, a read-only run through the MCP connector, and a manual results table for both clients.
5. **Structured logs, traces and metrics** - every audited tool call writes one JSON line and an audit row; `withSpan` wraps the Neon transaction, the queue send and the Workflow calls with OpenTelemetry spans; Workers Logs, traces and metrics are enabled in the config, and `OBSERVABILITY.md` says where to look.
6. **Architecture rules as checks** - `ARCHITECTURE.md` lists eight boundaries and what a text check cannot see, and `scripts/check-architecture.sh` enforces them, failing closed when a folder or a search is missing.
7. **CI on every push** - `.github/workflows/step-17-checks.yml` runs install, typecheck, the full test suite (including the cross-tenant suite) and the architecture check on every push and pull request.

## The architecture check failing on purpose

I added `import { Client } from "pg";` to `src/report-tools.ts` without committing it, ran the check, and undid the edit. It printed:

```text
FAIL [rule 1 driver import] src/report-tools.ts:2:import { Client } from "pg";

Architecture check failed: 1 violation(s). See ARCHITECTURE.md.
```

So the rule is enforced, not just written down.

## Where it was hard

- **A test that catches behaviour, not just code.** Echoing my own assumptions in a test proves nothing; the tenancy tests exist to prove a company cannot see another's rows, even with a token that names one, and the evals check the model's choices, which no unit test can.
- **Mocks hide what the deployment does.** Hand-written KV/D1 mocks pass while the real bindings fail; Cloudflare's Vitest plugin runs the same code in the Workers runtime, so the tests meet the real thing.
- **A text check is easy to fool.** My first version of rule 4 flagged a legitimate `userId` in an *output* schema. Splitting the rule into a real parse of the inputSchema blocks (and documenting what the check cannot see) is what made it trustworthy instead of noisy.
- **Observability without noise.** The rule is to log who did what and how long it took, never the arguments or the result - and to redact anything credential-shaped before it reaches a line. Spans carry names and tiers, not company or user IDs.
- **No API credits.** The eval script is written, but it cannot run without a key, so the manual pass is the evidence and the reason is recorded here rather than pretending there is an automated result.

## Reflection

What I learned: tests prove the code, evals prove the model's behaviour, and logs and traces prove what happened in production - and an architecture check is what keeps all of that true when an agent writes most of the change.

What was hard and how I got past it: the hardest part was making the checks trustworthy rather than decorative - a real parse for the input-schema rule, a deliberate violation to see the check fail, and the suite running in the Workers runtime - because a check that quietly passes is worse than no check; the manual eval table was the same lesson from the other side, since a cell only means something when it records what actually happened.

What I will learn next on my own: I want to run the eval set with an API key and compare the first-pass and final results, and pass a trace context through queue messages so a consumer's spans link to the request that produced them.
