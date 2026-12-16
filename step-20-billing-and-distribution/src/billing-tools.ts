import { env } from "cloudflare:workers";
import { acceptedContent, inputRequired } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  ensureCheckoutUrl,
  effectivePlanId,
  forgetPlan,
  readPlanRecord,
  readUsage,
  upgradeLinksShown,
} from "./billing";
import {
  PLANS,
  USAGE_METRICS,
  mayManageBilling,
  periodLabel,
  planFor,
  resetAt,
  usageLines,
  type PlanId,
} from "./plans";
import { verifyConfirmation } from "./confirmations";
import { sealConfirmation } from "./confirmations";
import { clientSupportsElicitation } from "./confirmations";
import { requireTenant } from "./tenant";
import { stripeConfig, canStartCheckout } from "./stripe";
import { WIDGET_URIS } from "./widgets";

/**
 * `get_my_plan` and `upgrade_plan`: the two tools about the company's plan.
 *
 * Neither one changes a plan. `get_my_plan` reports what Stripe has already
 * confirmed, and `upgrade_plan` only opens Stripe's Checkout page (URL-mode
 * elicitation) or returns its link. The webhook is the only writer of a plan,
 * so a client that says "the user accepted" cannot upgrade anything.
 */

const planSchema = z.object({
  id: z.enum(["free", "pro", "team"]),
  name: z.string(),
  priceUsd: z.number(),
  status: z.enum(["active", "past_due", "canceled"]),
  periodEnd: z.string().nullable(),
});

const usageLineSchema = z.object({
  metric: z.enum(USAGE_METRICS),
  label: z.string(),
  used: z.number(),
  limit: z.number(),
  remaining: z.number(),
  percent: z.number(),
});

/** The next plan up, or null on the top plan. */
export function nextPlan(plan: PlanId): Exclude<PlanId, "free"> | null {
  if (plan === "free") return "pro";
  if (plan === "pro") return "team";
  return null;
}

export function registerBillingTools(server: McpServer): void {
  server.registerTool(
    "get_my_plan",
    {
      title: "Show my company's plan and usage",
      description:
        "Show the signed-in company's plan (Free, Pro or Team), its monthly limits and how much of each has been used this month, and when the counts reset. " +
        "An admin also gets the next plan's upgrade link, which opens Stripe's Checkout page outside the chat. Use it when the user asks what they can do, why something was refused, or what they are paying for.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        plan: planSchema,
        period: z.string(),
        periodLabel: z.string(),
        resetsOn: z.string(),
        usage: z.array(usageLineSchema),
        upgrade: z
          .object({
            plan: z.enum(["pro", "team"]),
            url: z.string(),
          })
          .nullable(),
        billingConfigured: z.boolean(),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.planUsage } },
    },
    async () => {
      const tenant = requireTenant();
      const record = await readPlanRecord(tenant);
      const plan = planFor(effectivePlanId(record));
      const { period, counts } = await readUsage(tenant);
      const lines = usageLines(plan, counts);

      const configured = canStartCheckout(stripeConfig(env));
      const next = nextPlan(plan.id);
      const upgrade =
        configured && upgradeLinksShown() && next && mayManageBilling(tenant)
          ? await ensureCheckoutUrl(tenant, next)
          : null;

      const note = !configured
        ? "This deployment has no Stripe keys yet, so no upgrade link is shown. An admin can set them with `cf workers secrets update`."
        : !upgradeLinksShown()
          ? "Upgrade links are hidden in this listing. An admin can upgrade from the server's own page outside the chat."
          : !mayManageBilling(tenant)
            ? "Only an admin of the company can change the plan. An admin can open the upgrade link."
            : upgrade
              ? "The upgrade link opens Stripe's Checkout page outside this chat. The plan changes only after Stripe confirms the payment."
              : "The upgrade page could not be created just now. Try again in a moment.";

      return {
        content: [
          {
            type: "text" as const,
            text: [
              `${plan.name} plan (${record.status}) for this company: ${
                plan.priceUsd === 0 ? "no charge" : `$${plan.priceUsd} a month`
              }.`,
              ...lines.map(
                (line) =>
                  `- ${line.label}: ${line.used.toLocaleString("en")} of ${line.limit.toLocaleString("en")} used this month`,
              ),
              `The counts reset on ${resetAt(period)}.`,
              upgrade ? `Upgrade to ${PLANS[upgrade.plan].name}: ${upgrade.url}` : "",
              note,
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
        structuredContent: {
          plan: {
            id: plan.id,
            name: plan.name,
            priceUsd: plan.priceUsd,
            status: record.status,
            periodEnd: record.periodEnd,
          },
          period,
          periodLabel: periodLabel(period),
          resetsOn: resetAt(period),
          usage: lines,
          upgrade: upgrade ? { plan: upgrade.plan, url: upgrade.url } : null,
          billingConfigured: configured,
          note,
        },
      };
    },
  );

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Start an upgrade for the signed-in company by opening Stripe's Checkout page. " +
        "Only an admin of the company may do this. Card details are never collected in the chat: the page opens outside it (URL-mode elicitation), and the plan changes only when Stripe's webhook confirms the payment. " +
        "If the client cannot show a link, the tool returns the link to open in a browser.",
      inputSchema: z.object({
        plan: z
          .enum(["pro", "team"])
          .describe("The plan to buy: pro or team."),
      }),
      outputSchema: z.object({
        status: z.enum(["link", "pending_payment", "changed", "refused"]),
        plan: z.enum(["free", "pro", "team"]),
        url: z.string().nullable(),
        note: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ plan }, ctx) => {
      const tenant = requireTenant();

      if (!mayManageBilling(tenant)) {
        const note =
          "Only an admin of this company can change its plan. Ask an admin to run the upgrade.";
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: note }],
        };
      }

      // A listing that may not promote a plan (ChatGPT) hides the link; the
      // tool refuses rather than handing out a checkout URL the listing is not
      // allowed to show.
      if (!upgradeLinksShown()) {
        const note =
          "Upgrade links are hidden in this listing. An admin can upgrade from the server's own sign-in page outside the chat, and get_my_plan still shows limits and usage.";
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: note }],
        };
      }

      // A returned answer: the person visited the page (or declined it). The
      // sealed state proves it was this company, user, tool and plan; the plan
      // itself is re-read from the webhook-written record, never from the
      // answer.
      const answered = acceptedContent(
        ctx.mcpReq.inputResponses,
        "upgrade",
        z.object({ action: z.enum(["accept", "decline", "cancel"]) }),
      );

      if (answered) {
        const sealed = ctx.mcpReq.requestState<string>() ?? "";
        const check = await verifyConfirmation(env.CONFIRM_SECRET, sealed, {
          organizationId: tenant.organizationId,
          userId: tenant.userId,
          tool: "upgrade_plan",
          arguments: { plan },
        });

        if (!check.ok) {
          const note = `Nothing changed: ${check.reason}. Ask for the upgrade again to get a fresh link.`;
          return {
            isError: true as const,
            content: [{ type: "text" as const, text: note }],
          };
        }

        // The cache may still hold the pre-payment plan, so it is dropped
        // before the read: the database is the record the webhook wrote.
        await forgetPlan(tenant.organizationId);
        const record = await readPlanRecord(tenant);
        const current = effectivePlanId(record);

        if (current === plan || (current === "team" && plan === "pro")) {
          const note = `Your company is now on the ${PLANS[current].name} plan. Nothing more to pay here.`;
          return {
            content: [{ type: "text" as const, text: note }],
            structuredContent: {
              status: "changed" as const,
              plan: current,
              url: null,
              note,
            },
          };
        }

        const note =
          answered.action === "accept"
            ? "The Checkout page was opened, but Stripe has not confirmed a payment yet. If you paid, the plan updates when Stripe's webhook arrives; check get_my_plan in a moment. Nothing changed if you did not pay."
            : "The upgrade was not completed, so the plan is unchanged.";
        return {
          content: [{ type: "text" as const, text: note }],
          structuredContent: {
            status: "pending_payment" as const,
            plan: current,
            url: null,
            note,
          },
        };
      }

      const link = await ensureCheckoutUrl(tenant, plan);

      if (!link) {
        const note = canStartCheckout(stripeConfig(env))
          ? "Stripe's Checkout page could not be created just now. Try again in a moment."
          : "This deployment has no Stripe keys yet, so checkout cannot start. An admin can set them with `cf workers secrets update`, then try again.";
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: note }],
        };
      }

      if (clientSupportsElicitation(ctx.mcpReq.envelope)) {
        const sealed = await sealConfirmation(env.CONFIRM_SECRET, {
          organizationId: tenant.organizationId,
          userId: tenant.userId,
          tool: "upgrade_plan",
          arguments: { plan },
        });

        // URL mode: the client opens the page in a browser. The elicitation
        // carries a link, never a card field, so payment details stay between
        // the person and Stripe.
        return inputRequired({
          inputRequests: {
            upgrade: inputRequired.elicitUrl({
              message: `Open Stripe's Checkout page to upgrade this company to ${PLANS[plan].name} ($${PLANS[plan].priceUsd} a month)? Paying there is the only way the plan changes.`,
              url: link.url,
            }),
          },
          requestState: sealed,
        });
      }

      const note = `This client cannot open a link, so open it yourself to upgrade to ${PLANS[plan].name}: ${link.url}\nThe plan changes only after Stripe confirms the payment, and get_my_plan shows when it has.`;
      return {
        content: [{ type: "text" as const, text: note }],
        structuredContent: {
          status: "link" as const,
          plan,
          url: link.url,
          note,
        },
      };
    },
  );
}
