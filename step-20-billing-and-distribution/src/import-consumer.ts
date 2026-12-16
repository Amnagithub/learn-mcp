import { env } from "cloudflare:workers";
import { forTenant, readTenantRecord } from "./db";
import { readPlanRecord } from "./billing";
import { untrustedText } from "./untrusted";
import { type TenantEnvelope, registryEntry, tenantKey, type TenantContext } from "./tenant";
import {
  CUSTOMER_LOOKUP_SQL,
  INSERT_ORDER_SQL,
  PRODUCT_LOOKUP_SQL,
  insertOrderItemsSql,
  type ProductLookupRow,
} from "./orders";
import type { ImportRowInput } from "./imports";

export interface ImportQueueMessage extends TenantEnvelope {
  importId: string;
  rows: ImportRowInput[];
}

interface TenantRow {
  tier: "shared" | "dedicated";
  databaseBinding: string;
}

async function resolveTenantForMessage(msg: TenantEnvelope) {
  // Re-check membership at write time (authority can change after the request).
  const membership = await env.AUTH_DB.prepare(
    'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
  )
    .bind(msg.orgId, msg.userId)
    .first<{ role: string }>();

  if (!membership) {
    return { ok: false as const, reason: "user is no longer a member of this company" };
  }
  const role = membership.role === "admin" || membership.role === "owner" ? "admin" : "member";
  // Any member may import orders in this demo; the check is the important part.
  if (role !== "admin" && role !== "member") {
    return { ok: false as const, reason: "user role is not allowed to import orders" };
  }

  // Resolve tier/binding (same fail-closed default as request path).
  const key = tenantKey({ organizationId: msg.orgId }, "registry");
  let reg: unknown = null;
  try {
    reg = await env.TENANT_KV.get(key, "json");
  } catch {
    reg = null;
  }
  let parsed = registryEntry(reg);
  if (reg === null || reg === undefined) {
    try {
      const row = await readTenantRecord(msg.orgId);
      parsed = registryEntry(row);
    } catch {
      parsed = registryEntry(null);
    }
  }
  return {
    ok: true as const,
    tenant: {
      userId: msg.userId,
      organizationId: msg.orgId,
      role: role as "admin" | "member",
      ...parsed,
    },
  };
}

async function markRow(
  tenant: { organizationId: string; userId: string; role: "admin" | "member"; tier: "shared" | "dedicated"; databaseBinding: string },
  importId: string,
  rowNumber: number,
  status: "done" | "failed",
  orderId: string | null,
  error: string | null,
) {
  return forTenant(tenant as any, async (query) => {
    const inserted = await query<{ row_number: number }>(
      `insert into public.order_import_rows (org_id, import_id, row_number, status, order_id, error)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (org_id, import_id, row_number) do nothing
       returning row_number`,
      [tenant.organizationId, importId, rowNumber, status, orderId, error],
    );
    if (inserted.length === 0) {
      // Already processed (idempotent retry) - don't double-count.
      return false;
    }
    if (status === "done") {
      await query(
        `update public.order_imports
            set done_rows = done_rows + 1, status = 'processing', updated_at = now()
          where org_id = $1 and import_id = $2`,
        [tenant.organizationId, importId],
      );
    } else {
      await query(
        `update public.order_imports
            set failed_rows = failed_rows + 1, status = 'processing', updated_at = now()
          where org_id = $1 and import_id = $2`,
        [tenant.organizationId, importId],
      );
    }
    return true;
  });
}

async function finalizeImport(tenant: any, importId: string) {
  await forTenant(tenant, async (query) => {
    await query(
      `update public.order_imports
          set status = case
                when done_rows + failed_rows >= total_rows and failed_rows > 0 then 'completed_with_errors'
                when done_rows + failed_rows >= total_rows then 'completed'
                else status end,
              updated_at = now()
        where org_id = $1 and import_id = $2`,
      [tenant.organizationId, importId],
    );
  });
}

async function refuseImport(tenant: any, importId: string, reason: string) {
  await forTenant(tenant, async (query) => {
    await query(
      `update public.order_imports set status='refused', updated_at=now() where org_id=$1 and import_id=$2`,
      [tenant.organizationId, importId],
    );
    // record a single row-level reason if no rows recorded
    await query(
      `insert into public.order_import_rows (org_id, import_id, row_number, status, error)
       values ($1,$2,0,'failed',$3)
       on conflict (org_id, import_id, row_number) do nothing`,
      [tenant.organizationId, importId, reason],
    ).catch(() => null);
  });
}

function isRetryable(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  // Transient DB/network errors should retry; validation/logic errors should not.
  return /timeout|connection|temporar|ECONN|socket|unavailable|deadlock|too many/i.test(msg);
}

async function processRow(tenant: any, importId: string, row: ImportRowInput): Promise<{ ok: true; orderId: string } | { ok: false; error: string; retryable: boolean }> {
  const wanted = [row.product.trim().toLowerCase()];
  try {
    return await forTenant(tenant, async (query) => {
      // Idempotency: if this row already recorded, skip.
      const existing = await query<{ status: string; order_id: string | null }>(
        `select status, order_id from public.order_import_rows where org_id=$1 and import_id=$2 and row_number=$3`,
        [tenant.organizationId, importId, row.rowNumber],
      );
      if (existing.length > 0) {
        return { ok: true as const, orderId: existing[0].order_id ?? "already-done" };
      }

      const [customer] = await query<{ customer_id: string; name: string }>(
        CUSTOMER_LOOKUP_SQL,
        [tenant.organizationId, row.customer.trim()],
      );
      if (!customer) {
        return { ok: false as const, error: `customer ${untrustedText("customer name", row.customer)} not found`, retryable: false };
      }
      const products = await query<ProductLookupRow>(PRODUCT_LOOKUP_SQL, [tenant.organizationId, wanted]);
      const product = products.find((p) => p.name.toLowerCase() === wanted[0]);
      if (!product) {
        return { ok: false as const, error: `product ${untrustedText("product name", row.product)} not found`, retryable: false };
      }

      const orderId = `IMP-${importId.slice(-8)}-R${row.rowNumber}`;
      const orderDate = row.orderDate?.trim() || new Date().toISOString().slice(0, 10);
      const status = row.status ?? "placed";

      await query(INSERT_ORDER_SQL, [tenant.organizationId, orderId, customer.customer_id, orderDate, status]);
      const lineTotal = (Number(product.unit_price) * row.quantity).toFixed(2);
      const values = [tenant.organizationId, orderId, 1, product.product_id, row.quantity, product.unit_price];
      await query(insertOrderItemsSql(1), values);

      await markRow(tenant, importId, row.rowNumber, "done", orderId, null);
      return { ok: true as const, orderId };
    });
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : String(error), retryable: isRetryable(error) };
  }
}

export async function handleImportBatch(batch: MessageBatch<ImportQueueMessage>) {
  for (const message of batch.messages) {
    const msg = message.body;
    try {
      const resolved = await resolveTenantForMessage(msg);
      if (!resolved.ok) {
        // Can't act as this user anymore; mark import refused. Ack the message.
        // We need a tenant-like context to write; but we don't have registry. Use shared default.
        const tenant = { userId: msg.userId, organizationId: msg.orgId, role: "member" as const, tier: "shared" as const, databaseBinding: "HYPERDRIVE" };
        await refuseImport(tenant, msg.importId, `Import refused: ${resolved.reason}.`).catch(() => null);
        message.ack();
        continue;
      }
      const tenant = resolved.tenant;

      // Verify import belongs to this company and was requested by this user context.
      const imp = await forTenant(tenant as any, (query) =>
        query<{ import_id: string }>(
          `select import_id from public.order_imports where org_id=$1 and import_id=$2`,
          [msg.orgId, msg.importId],
        ),
      );
      if (imp.length === 0) {
        // wrong company / missing import - ack to drop
        message.ack();
        continue;
      }

      // Step 20: the plan is checked at run time, not only when the import was
      // accepted. A company whose subscription ended while the batch waited
      // stops here, and the import is marked refused rather than half done.
      const planRecord = await readPlanRecord(tenant);
      if (planRecord.status === "canceled") {
        await refuseImport(
          tenant,
          msg.importId,
          "The company's subscription is cancelled, so this import was stopped. Upgrade the plan and start a new import.",
        ).catch(() => null);
        message.ack();
        continue;
      }

      let hadRetryable = false;
      for (const row of msg.rows) {
        const result = await processRow(tenant, msg.importId, row);
        if (!result.ok) {
          if (result.retryable) {
            hadRetryable = true;
          } else {
            await markRow(tenant as any, msg.importId, row.rowNumber, "failed", null, result.error).catch(() => null);
          }
        }
      }

      await finalizeImport(tenant as any, msg.importId);

      if (hadRetryable) {
        message.retry();
      } else {
        message.ack();
      }
    } catch (error) {
      // Transient batch-level failure: retry.
      if (isRetryable(error)) {
        message.retry();
      } else {
        // Non-retryable at batch level: ack to avoid poison loop; row-level failures recorded where possible.
        console.error(`[import-consumer] non-retryable batch failure: ${error instanceof Error ? error.message : String(error)}`);
        message.ack();
      }
    }
  }
}

async function tenantForOrg(orgId: string, userId: string): Promise<TenantContext> {
  const key = tenantKey({ organizationId: orgId }, "registry");
  let reg: unknown = null;
  try { reg = await env.TENANT_KV.get(key, "json"); } catch { reg = null; }
  let parsed = registryEntry(reg);
  if (reg === null || reg === undefined) {
    try { parsed = registryEntry(await readTenantRecord(orgId)); } catch { parsed = registryEntry(null); }
  }
  return { userId, organizationId: orgId, role: "member", ...parsed } as TenantContext;
}

export async function handleImportDlq(batch: MessageBatch<ImportQueueMessage>) {
  for (const message of batch.messages) {
    const msg = message.body;
    try {
      const tenant = await tenantForOrg(msg.orgId, msg.userId);
      for (const row of msg.rows) {
        await markRow(tenant, msg.importId, row.rowNumber, "failed", null, "Message exhausted retries and was moved to the dead-letter queue.").catch(() => null);
      }
      await finalizeImport(tenant, msg.importId).catch(() => null);
    } catch (e) {
      console.error(`[import-dlq] ${e instanceof Error ? e.message : String(e)}`);
    }
    message.ack();
  }
}
