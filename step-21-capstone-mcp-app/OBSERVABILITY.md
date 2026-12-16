# Observability: where to look when something breaks

The server is deployed at https://learn-mcp-step-21.amna-build-mcp.workers.dev.
Its observability is Workers Logs, traces and metrics, all switched on by
`observability: { enabled: true }` in `cloudflare.config.ts`.

## What is recorded, and what never is

Every audited tool call writes one JSON line and one `audit_log` row:

```json
{"audit":"tool_call","tool":"record_stock_movement","org":"<company id>","user":"<user id>","outcome":"ok","ms":412}
```

- Recorded: tool name, company ID, user ID, outcome (`ok` / `error` / `threw`), duration, and for a throw the error's *name*.
- Never recorded: arguments, results, tokens, connection strings, customer names, emails or phone numbers. `src/secrets.ts` redacts credential-shaped text from any message that is logged, and the audit table grants only insert and select.

## Logs: follow one request

Live logs while you reproduce:

```bash
npx cf observability tail
# or only this Worker's lines:
npx cf tail learn-mcp-step-21
```

Past logs are in Workers Logs (dashboard: Workers & Pages → learn-mcp-step-21 → Logs), searchable by the JSON fields above - for example `tool = "bulk_import_orders"` or one `user` ID. The worker also logs one line per database failure (`[orders] database query failed: …`), one per queue delivery failure (`[events] delivery failed …`), and one per refused background job (`[events] skipped …`).

## Traces: follow one call across services

A tool call is one request span. Cloudflare adds spans for bindings and subrequests (Hyperdrive, Queues, Workflows, Durable Objects), so one trace shows:

1. the `tools/call` request,
2. the Hyperdrive connection and the SQL round trips,
3. the queue `send` (and the consumer's own trace, started from the message),
4. the Workflow instance `create` / `sendEvent`.

`src/spans.ts` wraps the database, queue and Workflow calls in named spans when the OpenTelemetry API is available, so a trace reads `forTenant`, `queue.send` and `workflow.create` instead of anonymous waits. Open the traces view in the dashboard (Workers & Pages → learn-mcp-step-21 → Observability → Traces) and search by the request's trace ID.

## Metrics

The dashboard's Metrics tab shows requests, errors, CPU time and duration per Worker, and Workers → Queues shows backlog and consumer errors. Watch these three:

- **errors rising with `outcome: "threw"` in the logs** - a code bug or a database outage;
- **queue backlog growing** - a consumer is retrying (look for `[events] delivery failed` lines and the DLQ);
- **CPU time near the free plan's limit** - the password hash on sign-in is the known heavy path, which is why auth runs in its own Durable Object.

## A quick diagnosis

1. Find the failing call: search the logs for the user or the tool, and read its `outcome` and `ms`.
2. Open its trace: is the time in the database, the queue, the Workflow or the Worker itself?
3. If the database: check Hyperdrive config and whether the Neon branch is asleep.
4. If the queue: check the consumer's retries and the DLQ for the message.
5. If the Workflow: `npx cf workflows instances list --workflow-name learn-mcp-step-21-po-approval`, then `npx cf workflows instances get <run id> --workflow-name …` shows each step's attempts, output and errors.
