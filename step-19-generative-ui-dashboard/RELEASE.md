# Release checklist

Every release, in this order. A release is one version of one Worker; the entries below are what turns "I deployed" into "I can undo it".

## Before

- [ ] `npm run typecheck`, `npm test` and `bash scripts/check-architecture.sh` pass locally, and CI is green on the commit.
- [ ] The cross-tenant suite passed against staging (it is part of `npm test`).
- [ ] The cross-client test plan (`TEST-PLAN.md`) was run against staging, and no row fails.
- [ ] `CHANGELOG.md` has an entry under the new version, with anything a client could notice (a renamed field, a new tool, a changed description).
- [ ] A breaking change to a tool's output keeps the old field for a release and is announced there.
- [ ] Every migration is backward compatible and runs **before** the code that needs it (expand, deploy, contract).
- [ ] The version in `package.json` and the changelog match.

## Build and deploy

- [ ] Build once, deploy that build: `npx cf build`, then `npx cf deploy --prebuilt` (CI does the same).
- [ ] Deploy to staging first, with staging's own secrets and resources.
- [ ] Run the smoke rows of `TEST-PLAN.md` against staging.
- [ ] Deploy to production only after staging passes.
- [ ] Right after: the smoke rows against production's `/mcp`.

## After: watch for one hour

- [ ] `npx cf observability tail` (or Workers Logs): no `outcome: "threw"` spikes, no `[events] delivery failed`.
- [ ] Traces: tool-call durations are normal (a sudden 8 s wait is usually a Neon connection, not the query).
- [ ] Metrics: error rate flat, CPU time under the plan's limit.
- [ ] Queues: no growing backlog, no new messages in the dead-letter queues.
- [ ] Workflows: `npx cf workflows instances list --workflow-name learn-mcp-step-19-sales-report` shows runs finishing, not failing.

If any of these is bad, **roll back first**, then investigate.

## Rollback (practised, not just written)

Cloudflare keeps every deployed version, so a rollback is one step in the dashboard:
Workers & Pages → learn-mcp-step-19 → Deployments → the previous version → Rollback.
(`cf` 1.1.0 has no rollback command; check `npx cf --help` if a later version adds one.)
4. Only then fix the bug, through the pipeline, and release again.

**Practice run:** after deploying step 18, note the current version ID, deploy once more with no code change, then roll back to the noted version and check the dashboard shows it. Record both version IDs here:

- Deployed: `bc86f215-f2b7-4bb3-9d59-9b8fa76c10f9` (the second version, for the practice)
- Rolled back to: `42571bb3-f141-4ee8-a323-48cd34793f32` (active again after the rollback)

A rollback does not undo a database migration on its own: that is why migrations are backward compatible first.

## Gradual rollout

A version can be deployed beside the current one and given a share of traffic, then raised or rolled back:

- `npx cf deployments` shows the versions and what share each has.
- Upload the new version without sending it all the traffic, raise its percentage when the error rate and latency stay flat, and roll it back if not.

(If the CLI on your machine lacks a gradual command, the dashboard's Deployments tab offers the same split, and this checklist still applies.)
