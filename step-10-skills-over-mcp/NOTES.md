# Step 10 notes

Live server: https://learn-mcp-step-10.amna-build-mcp.workers.dev/mcp

## Practice

Practice: 1 B, 2 C, 3 B, 4 D, 5 C, 6 A, 7 D, 8 B, 9 C, 10 A, 11 C, 12 A, 13 A, 14 D, 15 D

## What I did myself

I did the setup, deploy, testing in Claude and ChatGPT, screenshots, and the project defence video myself; Claude wrote the code and I read and reviewed it before deploying.

1. **What Skills over MCP adds** — I saw that a skill is packaged know-how (instructions + optional files) the client can load on demand, so the server can ship "how to do the job" next to its tools instead of stuffing long procedures into every tool description.
2. **Defining and serving a skill** — I added a shared `monthly-sales-review` skill in a versioned folder (`skills/monthly-sales-review/SKILL.md`) and served it through the MCP SDK's Skills extension (`skills/list`, `skills/get`, `resources/read`) instead of hand-rolling the handlers.
3. **Writing effective skill instructions** — the skill guides the model to pick the month, call `get_sales_summary` (month), `list_orders` (date range), and `answer_business_question` (best customers), compare with the previous month, and write a short narrative using numbers that came from tools (not guessed).
4. **Per-company skills from an authenticated server** — I added a `company-playbook` skill built from the signed-in company's saved settings in Neon (sales target, product terms, sign-off steps). It uses the verified tenant (never a company ID from input), and the per-company list/content is returned with `cacheScope: "private"` so one company never sees another's playbook.
5. **Approval, and keeping company text as data** — the admin-only `update_company_playbook` tool stores the playbook as plain data with tight limits; the skill renders it as quoted data under a fixed heading (not as instructions), and the file digest changes when settings change so the client sees new content and can ask for approval again.
6. **Skills that drive generative UI** — the monthly sales review skill points the model at the right tools and widgets (`get_sales_summary` opens the chart, `list_orders` opens the table) so the numbers show up on screen while the text explains them.
7. **Testing skills** — I deployed, tested in Claude and ChatGPT, checked the skill/resource behavior, and saved screenshots (`claude.png`, `chatgpt.png`). I also recorded the milestone project defence.

## Where it was hard

- **Neon free-plan branch limit.** I could not create a new Neon branch for Step 10, so I reused the Step 09 shared branch/Hyperdrive (and kept the existing enterprise config) and documented it. Step 10 got its own D1 auth DB and KV namespace so it still deploys separately.
- **Per-company skill isolation.** The playbook had to be built from the verified tenant and never from tool input, and the list/read responses had to stay private. I kept the company text as quoted data (not instructions) so an admin's text cannot become model instructions.
- **Fresh Step 10 sign-in and data.** Step 10 uses a new auth database, so I had to sign up again on the Step 10 deployment and seed demo data for my new org before testing.

## Project defence

Video: https://drive.google.com/file/d/174s_VcCZ0Xo8v4iDUK7qQiDkFY2Jd78y/view?usp=sharing

## Reflection

What I learned: a server can ship skills next to tools, so the model gets a reusable procedure (and a per-company playbook) only when needed, while the real numbers still come from tool calls.

What was hard and how I got past it: the Neon branch limit and keeping the playbook tenant-safe; I reused the existing Step 09 branch/Hyperdrive, gave Step 10 its own D1/KV, and made the playbook load from the verified tenant with private cache scope and quoted-as-data rendering.

What I will learn next on my own: try writing a small skill for one of my own workflows from scratch and test how the client shows the approval/change flow when the skill content changes.