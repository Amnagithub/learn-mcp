# Distribution: listing Stockroom Inventory

Two ways people meet this server:

- **A custom connector** (today): a company adds the URL
  `https://learn-mcp-step-21.amna-build-mcp.workers.dev/mcp` in Claude or
  ChatGPT, signs in, and uses it. Nothing is reviewed, and nothing is public.
- **A directory listing** (the goal): Claude's Connectors Directory or
  ChatGPT's plugin directory lists it, so a stranger can find it, read what it
  does, and connect it.

This file is the submission pack: the checklist each directory runs, the
policies and test account a reviewer needs, the screenshots to take, and what is
still missing. **Nothing here is submitted yet**, and nothing is legal advice:
the policy and terms drafts need a lawyer's read before a real listing.

## Claude Connectors Directory: the checklist

Each row is a hard review criterion (from the `build-mcp-app` skill's
`directory-checklist.md` reference).

| Area | Requirement | This server |
| --- | --- | --- |
| **Auth** | OAuth (DCR or CIMD) or `none`. Static bearer tokens block listing. | ✅ OAuth through Better Auth, with CIMD preferred over DCR. Sign-in is `/sign-in`; tokens are issued for `/mcp`. |
| **Tool annotations** | Every tool sets a title plus the relevant hints. | ✅ Every tool passes `title` and `annotations`; reads set `readOnlyHint`, writes set `destructiveHint`/`idempotentHint`, Stripe-facing tools set `openWorldHint`. |
| **Tool names** | ≤ 64 characters, snake or kebab case. | ✅ All names are short snake case (`get_my_plan`, `open_dashboard`). |
| **Widget layout** | Inline height ≤ 500px, no nested scroll containers, 44pt touch targets, WCAG-AA contrast in both themes. | ⚠️ Check each widget in Claude and ChatGPT. The plan widget is a short card, the tables scroll horizontally in one container. |
| **Theming** | Transparent background, `color-scheme` meta, host CSS tokens. | ✅ `widgets/styles.ts` uses the host's CSS variables with fallbacks and a transparent page background. |
| **External links** | Use `app.openLink`; declare each origin in *Allowed link URIs*. | ✅ No widget opens a link. The upgrade link is text in the chat. If a widget ever opens it, use `app.openLink` and declare `https://checkout.stripe.com`. |
| **Helper tools** | Widget-only tools carry `_meta.ui.visibility: ["app"]`. | ✅ None are widget-only: every screen tool is useful to the model too. |
| **Screenshots** | 3–5 PNGs, ≥ 1000px wide, cropped to the app response only. | ❌ To take (see below). |

## Privacy policy (draft)

> **Stockroom Inventory connector: privacy policy**
>
> **Who runs it.** Panaversity's Stockroom bootcamp deployment, operated by the
> developer named on the listing page ("we"). Contact:
> `privacy@example.com` (replace before submitting).
>
> **What we collect.** When you connect, we receive your name, email address
> and company from your sign-in provider, and the company's inventory records you
> ask us to read (products, stock movements, suppliers, purchase orders). We store
> usage counts per company per month (tool calls, report runs, imported rows,
> searches) and an audit record of tool calls (tool, company, user, time,
> outcome), never the arguments or results.
>
> **Why.** To run the connector, keep each company's data separate, enforce
> plan limits, and support you when something fails.
>
> **Where.** Cloudflare (the Worker, KV, Durable Objects, Queues, Workflows)
> and Neon (the Postgres database). Stripe processes payments if you buy a plan;
> card details never reach us.
>
> **How long.** Usage counts reset each month; audit rows and inventory data stay
> until your company asks for deletion. You can ask for deletion at the contact
> above, and we remove the company's rows within 30 days.
>
> **Sharing.** We do not sell data or share it with other companies. Each
> company's rows are isolated by database row-level security.
>
> **Your choices.** You can revoke the connector in Claude or ChatGPT at any
> time, ask for a copy of your company's data, or ask for deletion.
>
> **AI.** Your data is used to answer your requests. It is not used to train
> models.

## Terms of service (draft)

> **Terms for the Stockroom Inventory connector**
>
> 1. **Use.** You may use the connector for your company's own business data.
>    You must have the right to connect the data you connect.
> 2. **Accounts.** You are responsible for who in your company has access and
>    for their roles. An admin can change the company's plan.
> 3. **Plans and payment.** Paid plans are billed monthly by Stripe. Limits are
>    counted per company per calendar month and reset on the first day of the
>    next month. Upgrades take effect when Stripe confirms the payment. You can
>    cancel in Stripe's customer portal; cancellation ends the paid limits at
>    the end of the paid period.
> 4. **Acceptable use.** No attempt to reach another company's data, to bypass
>    limits, or to overload the service.
> 5. **Availability.** The service is provided as is, without a warranty. Do
>    not rely on it as the only copy of your data.
> 6. **Liability.** To the extent the law allows, we are not liable for indirect
>    losses, and our total liability is what you paid in the last three months.
> 7. **Changes.** We tell you before a material change, and continuing after it
>    means you accept it.
> 8. **Contact.** `legal@example.com` (replace before submitting).

## Test account for reviewers

A reviewer must be able to see every tool without paying and without your
production sign-in.

| Need | Plan |
| --- | --- |
| An account | A dedicated reviewer company (e.g. `reviewer@stockroom.example`) in the auth database, with a known password shared through the listing form only. Never a real customer's account. |
| Data | Seeded demo data: a year of orders, customers, products and one policy document, so search and reports return something real. |
| Plan state | Start it on **Free**, so a reviewer can see the limit message. A second account (or a Stripe test-mode coupon) shows the paid plan and the plan widget. |
| Stripe | Test mode only. The reviewer can complete Checkout with `4242 4242 4242 4242`. |
| Cleanup | Revoke the reviewer account after review, and rotate its password. |
| What to say in the form | The URL, that sign-in is OAuth with the reviewer account, and that payment is test mode. |

## Screenshots

Take them cropped to the app answer, 3 to 5 per directory, at least 1000px wide:

1. `get_my_plan` in Claude: the plan widget with usage bars, on Free.
2. A refused call in Claude: the limit message with the upgrade link.
3. Stripe Checkout in a browser (test mode), after the URL-mode elicitation.
4. `get_my_plan` after the test-mode purchase: the plan is Pro.
5. The same limit-and-plan pair in ChatGPT (one screenshot is enough there).

The step's own `claude.png` and `chatgpt.png` can be two of these.

## The ChatGPT listing, and what it may not say

OpenAI's plugin guidelines (Commerce and monetization, section 5.1) say a
listed plugin may not sell, show plans, or promote upgrades, and may not link to
checkout. The limits must still hold.

So the server has one setting for it: `UPGRADE_LINKS`. It is `shown` by
default, and a ChatGPT listing is deployed with it hidden:

```bash
UPGRADE_LINKS=hidden npx cf deploy
```

With it hidden, the plan check and the limit message stay exactly the same; only
the upgrade link is left out, and the message says an admin can upgrade outside
the chat. Checkout is still available at the server's own URL, where the company
signed in, not from inside the listing.

## What is still missing before submitting

- [ ] A real domain and email addresses in the policy and terms (now `example.com` placeholders), and a lawyer's read of both.
- [ ] Screenshots (the five above), at least 1000px wide, with nothing private in frame.
- [ ] The reviewer account, its seeded data, and a password-shared-in-the-form plan.
- [ ] Stripe moved from test mode to live mode for real customers (the listing itself can be reviewed in test mode).
- [ ] The widget layout check in both clients (height, contrast, touch targets).
- [ ] A support page or email a reviewer can actually reach.
- [ ] A decision on whether to list in one directory first (Claude has the mature process) and add ChatGPT after.
