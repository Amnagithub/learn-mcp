# Step 08: Search by Meaning with pgvector — notes

**Live MCP endpoint:** https://learn-mcp-step-08.amna-build-mcp.workers.dev/mcp

This file records what I built, what the checks showed, and what I still have to explain in my own words. The brief and the checklist live in `README.md`; this file is the evidence.

## The live server

| Piece | Value |
|---|---|
| Worker | `learn-mcp-step-08` |
| Public URL | `https://learn-mcp-step-08.amna-build-mcp.workers.dev` |
| MCP endpoint | `/mcp` |
| Sign-in database | D1 `learn-mcp-step-08-auth` (`34848357-0873-4b79-8f77-bf31109c3d42`) |
| Tenant cache | KV `learn-mcp-step-08-cache` (`a68e61be0d5e4ae6b70f6c035f9adecc`) |
| Shared Hyperdrive | `21f1092cae8f4064b30ebcff3d6595c3` (caching disabled) |
| Enterprise Hyperdrive | `ce86332cea4f4e6a83b42b3b2d1ff74d` (caching disabled) |
| Workers AI | `AI` binding (`@cf/baai/bge-m3`, 1,024 dimensions) |
| Secrets | `BETTER_AUTH_SECRET` set at deploy time (value never written here) |
| Neon branches | shared `step-08` (`br-plain-glade-bee34uds`), enterprise `step-08-enterprise` (`br-green-art-bet1kg9p`) |
| Migrations | Applied to both branches with `npm run migrate-tenants` (including `0008_pgvector_and_passages.sql`) |

An unauthenticated `POST /mcp` returns `401` with protected-resource metadata. The Worker reaches Neon only through Hyperdrive bindings; it holds no connection string.

## What this step adds

| Tool | What it does |
|---|---|
| `search_sales_policy` | Embeds the question with bge-m3, finds the 3 nearest policy passages for the signed-in company (tenant-scoped, RLS), returns passages with document/line/similarity and citation, or `abstained: true` when nothing is close enough. |
| `find_products` | Finds products by meaning from product descriptions for the signed-in company. |
| `add_policy_document` | Admin only. Splits a document into one passage per rule, embeds passages through the Workers AI binding, and replaces the previous version of that document for the company in one transaction. |

Database/search changes:
- `policy_documents` and `policy_passages` (`org_id`, document, line range, content, `embedding vector(1024)`) with forced RLS (same shape as business tables).
- Product `description` and `description_embedding vector(1024)` columns.
- Deterministic test embedder (`EMBEDDINGS_MODE=test`) for unit tests/CI; real bge-m3 for measured runs.

## Evidence

### Tests and eval
- `npm run typecheck`: clean.
- `npm test`: **8 files, 115 tests passed**.
- `npm run eval:retrieval` (deterministic test embedder, in-memory corpus): **10/10 found-in-top-3, 2/2 correct abstentions**.
- Real bge-m3 baseline eval (`EMBEDDINGS_MODE=real npm run eval:retrieval`): **10/10 retrieval, 0/2 abstention at threshold 0.25** (false positives on the 2 abstention questions). Threshold sweep (real, in-memory) showed 0.45–0.70 passed the baseline; 0.60 was the lowest tested threshold that also passed the supplementary abstention edge cases (8/8). Production policy threshold was set to `0.60` (policy search only; product retrieval unchanged) and redeployed.

### Data matrix (real Neon, both DBs)
- Shared: **57 checks, 0 failures** (includes `policy_documents` / `policy_passages`).
- Enterprise: **57 checks, 0 failures**.

### Embeddings loaded
- Real bge-m3 embeddings loaded for shared orgs (including `5a09a080-40f4-4e64-9d6a-c7b6533ab9bf`, `5b0ceb31-8c00-4c09-8ac7-67ef9246c0e0`, `a224bf04-4e86-4fae-8ff1-4d800719820c`, `demo-stockroom`) with `npm run embed -- --database shared`.

## Testing in the clients

Tested against the live Step 08 MCP in Claude (and connector flow used for the multi-company check). Screenshots are saved in this step folder (`claude.png` / `chatgpt.png` / extra shots).

What the test showed:
- Discount question returned the policy answer with citation (`discounts.md`, line 2) and the manager-approval condition (> 100,000 PKR, line 3).
- Vacation-leave question abstained (policies don’t cover it).
- Cold-transport product question returned an honest “not found in catalogue” result for that org’s actual products.
- Return-window question returned 14 days with citation (`returns.md`, line 2) for the connected org.
- Cross-company order request was refused.

Project defence / demo video: https://drive.google.com/file/d/174s_VcCZ0Xo8v4iDUK7qQiDkFY2Jd78y/view?usp=sharing

## Practice questions

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 C, 10 D, 11 D, 12 C, 13 C, 14 A, 15 A — **15/15**.

## Reflection

I followed the full step: search by words versus search by meaning, passages/embeddings/pgvector on Neon, embedding with Workers AI and a deterministic test embedder, tenant-scoped search under row-level security, citations/threshold/abstaining, products by meaning, measuring retrieval with a question set in CI, indexes/EXPLAIN/cost, and testing in Claude and ChatGPT.

The hardest parts were the real mismatches: I first loaded test embeddings into the database while the deployed Worker queried with real bge-m3, so similarity was meaningless and results looked wrong until I re-embedded with real bge-m3. I also hit a product-search SQL bug (wrong column names for this schema) and fixed it. The threshold was another real issue: at 0.25 bge-m3 gave false-positive abstentions (unrelated questions still scored ~0.38–0.58), so I used the real eval sweep and raised the policy threshold to 0.60 (the lowest tested value that passed both the baseline and supplementary abstention cases), while noting the eval was in-memory, not Neon-backed.

This step taught me that “search by meaning” only works when embeddings, tenant scope, citations, and an abstain threshold are all checked together.
