/**
 * Who a user is in a company, read fresh from the auth database.
 *
 * A background job runs after the request that started it, and a person may
 * have been removed or demoted since. So a job never trusts the role it was
 * given in its params: it reads the row again right before a consequential
 * action. `null` means the user is no longer a member, which stops the job.
 */
export async function memberRole(
  db: D1Database,
  organizationId: string,
  userId: string,
): Promise<"admin" | "member" | null> {
  const row = await db
    .prepare(
      'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
    )
    .bind(organizationId, userId)
    .first<{ role: string }>();

  if (!row) return null;
  return row.role === "admin" || row.role === "owner" ? "admin" : "member";
}
