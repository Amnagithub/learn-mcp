# Changelog

All notable changes to the Stockroom sales MCP server. The format follows
[Keep a Changelog](https://keepachangelog.com/), and the project uses semantic
versioning: a patch fixes behaviour, a minor adds a tool or a field, and a major
changes or removes something a client already depends on.

## [Unreleased]

Nothing yet.

## [1.0.0] - 2026-12-15

The first production release: every capability from steps 1 to 18, deployed.

### Added

- Remote MCP server on Cloudflare Workers with OAuth sign-in (Better Auth), one
  company per signed-in user, and forced row-level security on every business
  table.
- Sales tools: `describe_schema`, `answer_business_question`, `compare_designs`,
  `list_orders`, `get_sales_summary`, `find_products`, `best_customers`,
  `top_products`, `create_order`, and the draft tools (`add_to_draft`,
  `view_draft`, `submit_draft`, `clear_draft`).
- Company tools: `list_my_companies`, `list_company_members`,
  `get_company_settings`, `update_company_settings`, `invite_member`,
  `remove_member`.
- Semantic search with pgvector and the policy tools (`search_sales_policy`,
  `add_policy_document`), skills over MCP, MCP Apps widgets (orders table, sales
  chart, order form, task status), per-user Durable Objects, background order
  imports through Queues, durable sales reports through Workflows, the Tasks
  extension, the Events extension with a transactional outbox, and
  `list_recent_events` as the fallback.
- Security hardening: sealed confirmation state, untrusted-text marking,
  redaction, an audit log, and the architecture check.

### Changed

- The sign-in page now explains the connector flow, recognises an existing
  session, and turns "user already exists" into a sign-in instruction.

[Unreleased]: https://github.com/Amnagithub/learn-mcp/compare/step-18-done...HEAD
[1.0.0]: https://github.com/Amnagithub/learn-mcp/releases/tag/step-18-done
