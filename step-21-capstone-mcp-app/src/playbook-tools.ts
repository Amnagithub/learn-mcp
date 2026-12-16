/**
 * The admin tool step 10 adds.
 *
 *   update_company_playbook  the signed-in company's purchasing budget, product
 *                            terms and sign-off steps (admin only)
 *
 * It writes company data that the server renders into the `company-playbook`
 * skill. That is why the limits are tight and checked twice: in the schema for
 * a model that writes the call, and in `playbookProblems` for anything that
 * arrives another way.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import {
  MAX_PLAYBOOK_TEXT,
  MAX_PURCHASE_BUDGET,
  UPSERT_PLAYBOOK_SQL,
  loadPlaybook,
  mergePlaybook,
  playbookProblems,
  playbookText,
} from "./playbook";
import { requireTenant } from "./tenant";
import { checkWriteRateLimit } from "./rate-limit";

const PlaybookSchema = z.object({
  purchaseBudget: z.number(),
  productTerms: z.string(),
  signoffSteps: z.string(),
  updatedAt: z.string().nullable(),
});

function forbidden(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `Forbidden (403): ${message}` }],
  };
}

function failed(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

export function registerPlaybookTools(server: McpServer): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update the company playbook",
      description:
        "Change the signed-in user's company playbook: the monthly purchasing budget in PKR, the product terms (discounts, minimums, payment terms) and the sign-off steps an order follows. Only a company admin can run this. Supply only the fields to change; the rest are kept. The playbook is company data that the company-playbook skill quotes, and it never changes the server's own checks.",
      inputSchema: z.object({
        purchaseBudget: z
          .number()
          .min(0)
          .max(MAX_PURCHASE_BUDGET)
          .optional()
          .describe(
            "The monthly revenue the company plans for, in PKR. 0 or more.",
          ),
        productTerms: z
          .string()
          .max(MAX_PLAYBOOK_TEXT)
          .optional()
          .describe(
            `How the company sells: discounts, minimums and payment terms, as a few sentences. Up to ${MAX_PLAYBOOK_TEXT} characters.`,
          ),
        signoffSteps: z
          .string()
          .max(MAX_PLAYBOOK_TEXT)
          .optional()
          .describe(
            `Who must approve an order before it counts as placed, as a few sentences. Up to ${MAX_PLAYBOOK_TEXT} characters.`,
          ),
      }),
      outputSchema: z.object({
        playbook: PlaybookSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ purchaseBudget, productTerms, signoffSteps }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      if (tenant.role !== "admin") {
        return forbidden(
          "changing the company playbook needs the admin role. Ask a company admin to make the change.",
        );
      }

      if (
        purchaseBudget === undefined &&
        productTerms === undefined &&
        signoffSteps === undefined
      ) {
        return failed(
          "Nothing to change. Supply purchaseBudget, productTerms or signoffSteps.",
        );
      }

      // A partial change is merged with the saved playbook, never treated as a
      // full replacement: a missing field means "keep it", not "erase it".
      const current = await loadPlaybook(tenant);
      const next = mergePlaybook(current, {
        purchaseBudget,
        productTerms,
        signoffSteps,
      });

      const problems = playbookProblems(next);

      if (problems.length > 0) {
        return failed(
          `The playbook was not saved:\n- ${problems.join("\n- ")}`,
        );
      }

      const rows = await forTenant(tenant, (query) =>
        query<{ updated_at: string }>(
          `${UPSERT_PLAYBOOK_SQL} returning updated_at::text as updated_at`,
          [
            tenant.organizationId,
            next.purchaseBudget,
            next.productTerms,
            next.signoffSteps,
          ],
        ),
      );

      const saved = { ...next, updatedAt: rows[0]?.updated_at ?? null };

      // No cache to clear: the playbook is read through `forTenant()` on every
      // skills request, and the skill's file digests are hashes of the text,
      // so a client sees a new digest the next time it asks.
      return {
        content: [
          {
            type: "text",
            text: `Saved the company playbook.\n${playbookText(saved)}`,
          },
        ],
        structuredContent: { playbook: saved },
      };
    },
  );
}
