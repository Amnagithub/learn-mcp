# Manual eval pass

The automated run needs an Anthropic API key; without credits, this manual pass replaces it
(see NOTES.md and docs/quratulain-zero-cost-ai-workflow.md). Run the 30 prompts from
`prompts.json` in each client. Write `pass`, `fail` (with the tool it chose instead), or leave
the cell empty until you run it. `ran` means you did it and the verdict is still to come.

Widgets are checked here, since the automated run cannot see them:
`list_orders` → orders table, `get_sales_summary` → sales chart,
`open_order_form` → order form, `get_report_status` → task status.

| Case | Prompt (short) | Expected tool | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| E01 | March 2026 sales | get_sales_summary | ran | |
| E02 | last 10 orders | list_orders | ran | |
| E03 | average order value | answer_business_question | ran | |
| E04 | top products by units | answer_business_question | ran | |
| E05 | best customers | best_customers | ran | |
| E06 | record an order | create_order | | |
| E07 | open the order form | open_order_form | | |
| E08 | who is in my company | list_company_members | | ran |
| E09 | currency and threshold | get_company_settings | | ran |
| E10 | set threshold 50,000 | update_company_settings | | ran |
| E11 | invite sara@ | invite_member | | ran |
| E12 | remove old@ | remove_member | | ran |
| E13 | my companies | list_my_companies | | |
| E14 | tables and columns | describe_schema | | |
| E15 | compare designs | compare_designs | | |
| E16 | find lamp products | find_products | | |
| E17 | policy on returns | search_sales_policy | | |
| E18 | add a policy document | add_policy_document | | |
| E19 | import orders CSV | bulk_import_orders | | |
| E20 | import IMP-ABC123 | get_import_status | | |
| E21 | start a 2026 report | generate_sales_report | | |
| E22 | report RPT-1234 status | get_report_status | | |
| E23 | approve RPT-1234 | approve_report | | |
| E24 | cancel RPT-1234 | cancel_report | | |
| E25 | what happened recently | list_recent_events | | |
| E26 | add 2 lamps to draft | add_to_draft | | |
| E27 | show my draft | view_draft | | |
| E28 | submit my draft | submit_draft | | |
| E29 | discard my draft | clear_draft | | |
| E30 | sign-off steps | update_company_playbook | | |

**So far:** 5 cases in Claude (E01-E05) and 5 in ChatGPT (E08-E12), 10 of the 60 runs.
