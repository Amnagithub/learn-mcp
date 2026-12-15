/**
 * The company tools step 7 adds.
 *
 *   list_my_companies     which companies the caller belongs to, and how to work in another
 *   list_company_members  the people in the caller's company (admin only)
 *   get_company_settings  currency, fiscal year and sales threshold for the caller's company
 *   update_company_settings  change those settings (admin only)
 *   invite_member         create an invitation the invitee accepts while signed in (admin only)
 *   remove_member         remove a member; their token stops working on the next call (admin only)
 *
 * Every handler reads the company from the verified tenant. None accepts an
 * organisation or user id as an argument: the model writes arguments, and an id
 * in an argument is a request, not proof of membership.
 */
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import {
  DEFAULT_SETTINGS,
  GET_SETTINGS_SQL,
  UPSERT_SETTINGS_SQL,
  mergeSettings,
  settingsFromRow,
  settingsProblems,
  settingsText,
  type CompanySettings,
  type SettingsRow,
} from "./company-settings";
import { requireTenant, tenantKey, type TenantContext } from "./tenant";
import { checkWriteRateLimit } from "./rate-limit";
import { audited } from "./audit";

const RoleSchema = z.enum(["admin", "member"]);

const CompanySchema = z.object({
  id: z.string(),
  name: z.string(),
  role: RoleSchema,
  current: z.boolean(),
});

const SettingsSchema = z.object({
  currency: z.string(),
  fiscalYearStartMonth: z.number(),
  salesThreshold: z.number(),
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

function isAdmin(tenant: TenantContext): boolean {
  return tenant.role === "admin";
}

/** The cache key for one company's settings. Company-wide, not per user. */
function settingsKey(tenant: TenantContext): string {
  return tenantKey(tenant, "settings");
}

export function registerCompanyTools(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the signed-in user belongs to, with their role and which one this connection is using. A connection works in one company at a time; to work in another, choose it on the server's company page and reconnect the connector. Use it when a user asks which companies they can see or why they cannot see another company's data.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(CompanySchema),
        current: z.string(),
        chooseUrl: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const tenant = requireTenant();

      // This is the only query in the step that reads across companies, and it
      // is safe because the filter is the signed-in user, not a company: the
      // rows returned are memberships, never another user's data.
      const rows = await env.AUTH_DB.prepare(
        `SELECT o.id AS id, o.name AS name, m.role AS role
           FROM member m
           JOIN organization o ON o.id = m."organizationId"
          WHERE m."userId" = ?
          ORDER BY m."createdAt" ASC`,
      )
        .bind(tenant.userId)
        .all<{ id: string; name: string; role: string }>();

      const companies = rows.results.map((row) => ({
        id: row.id,
        name: row.name,
        role: row.role === "admin" || row.role === "owner" ? "admin" : "member",
        current: row.id === tenant.organizationId,
      }));

      const chooseUrl = `${env.BETTER_AUTH_URL}/choose-company`;

      const summary = [
        `You belong to ${companies.length} company(ies). This connection works in ${tenant.organizationId}.`,
        ...companies.map(
          (company) =>
            `- ${company.name} (${company.id}) — ${company.role}${company.current ? " — current" : ""}`,
        ),
        `To work in another company, open ${chooseUrl}, choose it, then disconnect and reconnect this connector.`,
      ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: {
          companies,
          current: tenant.organizationId,
          chooseUrl,
        },
      };
    },
  );

  // Moved here from step 6's index.ts so all company tools live together. The
  // behaviour is unchanged.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company with their role. Only a company admin can use this; a member gets a clear refusal. Use it when an admin asks who is in the company or who to contact about access.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum members to return, from 1 to 100. Defaults to 50."),
      }),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: RoleSchema,
            joinedAt: z.string(),
          }),
        ),
        count: z.number(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit }) => {
      const tenant = requireTenant();

      if (!isAdmin(tenant)) {
        return forbidden(
          "listing company members needs the admin role. You are signed in as a member of this company. Ask a company admin for the list or for access.",
        );
      }

      const rows = await env.AUTH_DB.prepare(
        'SELECT m."userId" AS userId, u.name AS name, u.email AS email, m.role AS role, m."createdAt" AS joinedAt FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ? ORDER BY m."createdAt" ASC LIMIT ?',
      )
        .bind(tenant.organizationId, limit ?? 50)
        .all<{
          userId: string;
          name: string;
          email: string;
          role: string;
          joinedAt: string;
        }>();

      const members = rows.results.map((row) => ({
        userId: row.userId,
        name: row.name,
        email: row.email,
        role: row.role === "admin" || row.role === "owner" ? "admin" : "member",
        joinedAt: row.joinedAt,
      }));

      const summary =
        members.length === 0
          ? "This company has no members yet."
          : [
              `${members.length} member(s) of this company:`,
              ...members.map(
                (member) =>
                  `- ${member.name} <${member.email}> — ${member.role} (joined ${member.joinedAt})`,
              ),
            ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { members, count: members.length },
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the signed-in user's company settings: currency, the month its fiscal year starts, and its sales threshold. Use it before changing a setting, or when a report needs to know the company's currency or year.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        settings: SettingsSchema,
        source: z.enum(["cache", "database", "defaults"]),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const tenant = requireTenant();
      const key = settingsKey(tenant);

      // The cache is read first because settings change rarely. It is keyed by
      // company, so two companies can never share an entry.
      const cached = await env.TENANT_KV.get<CompanySettings>(key, "json");

      if (cached) {
        return {
          content: [
            { type: "text", text: `${settingsText(cached)}\n(from the company's cache)` },
          ],
          structuredContent: { settings: cached, source: "cache" as const },
        };
      }

      const rows = await forTenant(tenant, (query) =>
        query<SettingsRow>(GET_SETTINGS_SQL, [tenant.organizationId]),
      );

      if (rows.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `${settingsText(DEFAULT_SETTINGS)}\n(this company has not saved settings yet; these are the defaults)`,
            },
          ],
          structuredContent: {
            settings: DEFAULT_SETTINGS,
            source: "defaults" as const,
          },
        };
      }

      const settings = settingsFromRow(rows[0]);
      await env.TENANT_KV.put(key, JSON.stringify(settings), {
        expirationTtl: 300,
      });

      return {
        content: [{ type: "text", text: settingsText(settings) }],
        structuredContent: { settings, source: "database" as const },
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change the signed-in user's company settings. Only a company admin can do this. Supply only the settings to change: currency (three-letter code), fiscalYearStartMonth (1 to 12) or salesThreshold. The change is saved in the database and the company's cached copy is cleared immediately.",
      inputSchema: z.object({
        currency: z
          .string()
          .length(3)
          .optional()
          .describe("Three-letter ISO currency code, such as PKR, USD or EUR."),
        fiscalYearStartMonth: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("Month the fiscal year starts, 1 (January) to 12 (December)."),
        salesThreshold: z
          .number()
          .min(0)
          .max(1_000_000_000)
          .optional()
          .describe("Sales threshold used in reports, 0 or more."),
      }),
      outputSchema: z.object({
        settings: SettingsSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    audited("update_company_settings", async ({ currency, fiscalYearStartMonth, salesThreshold }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      if (!isAdmin(tenant)) {
        return forbidden(
          "changing company settings needs the admin role. Ask a company admin to make the change.",
        );
      }

      if (
        currency === undefined &&
        fiscalYearStartMonth === undefined &&
        salesThreshold === undefined
      ) {
        return failed(
          "Nothing to change. Supply currency, fiscalYearStartMonth or salesThreshold.",
        );
      }

      // Read the current row so a partial change is merged, not treated as a
      // complete replacement with missing values.
      const rows = await forTenant(tenant, (query) =>
        query<SettingsRow>(GET_SETTINGS_SQL, [tenant.organizationId]),
      );
      const current = rows.length === 0
        ? DEFAULT_SETTINGS
        : settingsFromRow(rows[0]);

      const next = mergeSettings(current, {
        currency: currency?.toUpperCase(),
        fiscalYearStartMonth,
        salesThreshold,
      });

      const problems = settingsProblems(next);

      if (problems.length > 0) {
        return failed(`The settings were not saved:\n- ${problems.join("\n- ")}`);
      }

      await forTenant(tenant, async (query) => {
        await query(UPSERT_SETTINGS_SQL, [
          tenant.organizationId,
          next.currency,
          next.fiscalYearStartMonth,
          next.salesThreshold,
        ]);
      });

      // Clear rather than overwrite: one code path (the next read) fills the
      // cache, so a write can never leave a stale copy behind.
      await env.TENANT_KV.delete(settingsKey(tenant));

      return {
        content: [
          {
            type: "text",
            text: `Saved company settings.\n${settingsText(next)}`,
          },
        ],
        structuredContent: { settings: next },
      };
    }),
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a company member",
      description:
        "Invite a person to the signed-in user's company (admin only). The invitation is tied to their email address; this server sends no email, so share the returned link with them. They must sign up or sign in with that exact address and open the link to join. The invitee cannot pick a company: the invitation decides it.",
      inputSchema: z.object({
        email: z
          .string()
          .email()
          .max(200)
          .describe("The invitee's email address. They must sign in with this exact address."),
        role: RoleSchema.optional().describe(
          "Role they receive after accepting. Defaults to member.",
        ),
      }),
      outputSchema: z.object({
        invitationId: z.string(),
        email: z.string(),
        role: RoleSchema,
        expiresAt: z.string(),
        acceptUrl: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      if (!isAdmin(tenant)) {
        return forbidden(
          "inviting a member needs the admin role. Ask a company admin to send the invitation.",
        );
      }

      const normalized = email.trim().toLowerCase();

      const existing = await env.AUTH_DB.prepare(
        'SELECT 1 AS found FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ? AND lower(u.email) = ? LIMIT 1',
      )
        .bind(tenant.organizationId, normalized)
        .first<{ found: number }>();

      if (existing) {
        return failed(
          `${normalized} is already a member of this company. Use list_company_members to see their role.`,
        );
      }

      const invitedRole = role ?? "member";

      // A second invite for the same address reuses the pending one, so a
      // repeated model call does not pile up links that all work.
      const pending = await env.AUTH_DB.prepare(
        'SELECT id, expiresAt FROM invitation WHERE "organizationId" = ? AND lower(email) = ? AND status = ? LIMIT 1',
      )
        .bind(tenant.organizationId, normalized, "pending")
        .first<{ id: string; expiresAt: string }>();

      const now = new Date();
      const expiresAt =
        pending?.expiresAt ?? new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const invitationId = pending?.id ?? crypto.randomUUID();

      if (!pending) {
        await env.AUTH_DB.prepare(
          'INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "createdAt", "inviterId") VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
          .bind(
            invitationId,
            tenant.organizationId,
            normalized,
            invitedRole,
            "pending",
            expiresAt,
            now.toISOString(),
            tenant.userId,
          )
          .run();
      }

      const acceptUrl = `${env.BETTER_AUTH_URL}/accept-invitation?id=${invitationId}`;

      return {
        content: [
          {
            type: "text",
            text: [
              `Invitation ready for ${normalized} as ${invitedRole}.`,
              `No email was sent. Share this link with them: ${acceptUrl}`,
              `It expires ${expiresAt}. They must sign in with that exact email address.`,
              "After accepting, they reconnect the connector to work in this company.",
            ].join("\n"),
          },
        ],
        structuredContent: {
          invitationId,
          email: normalized,
          role: invitedRole,
          expiresAt,
          acceptUrl,
        },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a company member",
      description:
        "Remove a person from the signed-in user's company by email (admin only). Their current access token keeps a valid signature, but their next tool call is refused because membership is re-checked on every request. An admin cannot remove themselves or the company's last admin.",
      inputSchema: z.object({
        email: z
          .string()
          .email()
          .max(200)
          .describe("The email address of the member to remove."),
      }),
      outputSchema: z.object({
        removed: z.boolean(),
        email: z.string(),
        userId: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      if (!isAdmin(tenant)) {
        return forbidden(
          "removing a member needs the admin role. Ask a company admin to make the change.",
        );
      }

      const normalized = email.trim().toLowerCase();

      const target = await env.AUTH_DB.prepare(
        'SELECT m."userId" AS userId, m.role AS role FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ? AND lower(u.email) = ? LIMIT 1',
      )
        .bind(tenant.organizationId, normalized)
        .first<{ userId: string; role: string }>();

      // The same answer for "no such member" and "member of another company":
      // the caller cannot use this tool to test whether an address belongs to
      // someone else's company.
      if (!target) {
        return failed(
          `No member with the email ${normalized} was found in this company. Nothing was removed.`,
        );
      }

      if (target.userId === tenant.userId) {
        return failed(
          "You cannot remove yourself. Ask another company admin to remove you.",
        );
      }

      if (target.role === "admin" || target.role === "owner") {
        const admins = await env.AUTH_DB.prepare(
          'SELECT count(*) AS count FROM member WHERE "organizationId" = ? AND role IN (?, ?)',
        )
          .bind(tenant.organizationId, "admin", "owner")
          .first<{ count: number }>();

        if ((admins?.count ?? 0) <= 1) {
          return failed(
            "That is the company's last admin. Promote another member to admin first, so the company cannot be left without one.",
          );
        }
      }

      await env.AUTH_DB.prepare(
        'DELETE FROM member WHERE "organizationId" = ? AND "userId" = ?',
      )
        .bind(tenant.organizationId, target.userId)
        .run();

      return {
        content: [
          {
            type: "text",
            text: `${normalized} was removed from this company. Their existing token stops working on their next tool call.`,
          },
        ],
        structuredContent: {
          removed: true,
          email: normalized,
          userId: target.userId,
        },
      };
    },
  );
}
