# Step 18 notes

Live server: https://learn-mcp-step-18.amna-build-mcp.workers.dev/mcp

Project defence: (https://drive.google.com/file/d/1UFVWZieKDzRl0_jHhI-0NJybHLNs4e0R/view?usp=sharing)

## Practice

Practice: the 15 answers will be added here as soon as the practice is finished (practised from the step README, then marked).

## What I did myself

I did the setup, deploy, testing in Claude and ChatGPT, and screenshots myself; Opencode wrote the code and I read and reviewed it before deploying.

1. **Environments and custom domains** - `cloudflare.config.ts` now has a `MODES` table for dev, staging and production: each mode has its own Worker name, public URL (which is what tokens are issued for) and Workflow name, picked by `--mode` or `CF_MODE`. The KV namespace and queues can be given per mode; this free-plan account holds one set, so they are shared for now and documented as such. A custom domain would go under `domains` in the config.
2. **Secrets and configuration** - secrets (`BETTER_AUTH_SECRET`, `CONFIRM_SECRET`) are Worker secrets per environment, set with `cf workers secrets update`, never in the config file or git; `.dev.vars` is git-ignored and `.dev.vars.example` holds placeholders.
3. **CI/CD with the step 17 tests** - `.github/workflows/step-18-release.yml` runs typecheck, the full test suite and the architecture check, builds once with `cf build`, deploys that build to staging on every push to main, runs the eval gate when an API key is configured, and deploys production only by manual dispatch after a reviewer approves the `production` environment.
4. **Releases and rollbacks** - `RELEASE.md` is the checklist: changelog and version, expand-then-deploy migrations, staging first, smoke tests, an hour of watching, and a one-step rollback with a practiced run.
5. **Cross-client manual test plan** - `TEST-PLAN.md` lists every tool and widget group with the same prompts in claude.ai, Claude Desktop and ChatGPT, plus the refusal checks and a release record table.
6. **Release checklist** - `CHANGELOG.md` has the v1.0.0 entry, and the rollout/rollback section says how a version moves from 10 percent of traffic to all of it, or back.

## Where it was hard

- **Modes must never deploy the wrong thing.** A config that defaults to production while someone types `--mode staging` is a trap, so the mode is read from both `CF_MODE` and the `--mode` argument, and the Worker name, URL and Workflow all change with it.
- **Environments cost resources.** Truly separate staging and production need their own D1, Neon branch, KV and queues; this account's free plan is full, so the config supports per-mode overrides while the deployment shares them, and that is written down instead of pretended.
- **A rollout is not a deploy.** Versions, a gradual share of traffic and a rollback are what let a bad release reach few users; the checklist makes that a step, not an afterthought.
- **Clients differ.** The same server shows widgets in one app and not another, so the test plan runs the same prompts in each and records the tool, the widget and a screenshot.

## Status before submission

- **Done:** the production deployment (modes for dev/staging/production, per-mode Worker name, URL and Workflow), secrets as Worker secrets per environment, the CI/CD release workflow with tests + architecture check + staging + manual production approval, `RELEASE.md` (with the practised rollback: deployed `bc86f215…`, rolled back to `42571bb3…`), `TEST-PLAN.md` (S1-S4 pass in Claude Desktop and ChatGPT; claude.ai not run), and `CHANGELOG.md` (v1.0.0).
- **Remaining (mine):** the 15 practice questions (practised and added soon), the final screenshots `claude.png` / `chatgpt.png`, and the defence video link on the line above. Then commit, tag `step-18-done`, push and submit the form.

## Reflection


What I learned: shipping is a pipeline and a plan, not a command - tests gate the deploy, staging goes first, a release is watched and reversible, and each client is checked on its own.

What was hard and how I got past it: the hard part was making the environment switch honest, since the free plan cannot hold a second full set of resources; making the mode change the Worker name, URL and Workflow, supporting per-mode overrides, and writing down what is shared is how I got past it.

What I will learn next on my own: I want to run a real gradual rollout (10 percent, then all) and a rollback on the dashboard, and add a custom domain so production has a stable address.
