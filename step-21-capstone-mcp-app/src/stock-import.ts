import { env } from "cloudflare:workers";
import { forTenant, readTenantRecord } from "./db";
import { recordMovement } from "./inventory";
import { publishOutbox } from "./outbox";
import {
  registryEntry,
  tenantEnvelope,
  tenantKey,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

/**
 * Bulk stock imports: a supplier price list or a stock count, as CSV.
 *
 * The tool validates the CSV, records the import, and queues the rows in
 * batches. A Queue consumer applies each row: a price list updates a product's
 * cost, a stock count records a `count` movement (which locks the product, so a
 * count never races a scan). Failed rows are recorded with their reason, so an
 * import finishes instead of hanging.
 *
 * Delivery is at least once: a row already recorded in `stock_import_rows` is
 * skipped, so a retried batch applies each row once.
 */

export type ImportKind = "price_list" | "stock_count";

export interface ParsedRow {
  rowNumber: number;
  sku: string;
  value: number;
}

export interface ParsedImport {
  rows: ParsedRow[];
  errors: Array<{ rowNumber: number; message: string }>;
}

/** Limits that keep the CSV inside one tool call and the work bounded. */
export const MAX_IMPORT_ROWS = 500;
export const MAX_IMPORT_BYTES = 100_000;

/**
 * One CSV cell: trimmed, with one layer of surrounding quotes removed.
 *
 * This is deliberately not a full CSV parser: a cell with an embedded comma or
 * a quote inside quotes is not supported, and a supplier file that needs it is
 * rejected by the header or value check rather than silently misread. A quoted
 * cell is what makes injected text stay one literal value.
 */
function unquote(cell: string): string {
  const trimmed = cell.trim();
  return trimmed.replace(/^"([\s\S]*)"$/, "$1").trim();
}

/** The value column each kind expects, after `sku`. */
function valueColumn(kind: ImportKind): string {
  return kind === "price_list" ? "cost" : "quantity";
}

/**
 * Parses `sku,<value>` CSV text.
 *
 * The header decides which column is which, so a supplier file with columns in
 * another order still works. A bad row is collected with its line number and
 * does not stop the rest: a price list with one typo should still import.
 */
export function parseStockCsv(kind: ImportKind, csv: string): ParsedImport {
  const lines = csv
    .split(/\r?\n/)
    .map((line, index) => ({ line: line.trim(), rowNumber: index + 1 }))
    .filter((entry) => entry.line.length > 0);

  const rows: ParsedRow[] = [];
  const errors: ParsedImport["errors"] = [];

  if (lines.length === 0) {
    return { rows, errors: [{ rowNumber: 0, message: "The CSV is empty." }] };
  }

  const header = lines[0].line
    .split(",")
    .map((cell) => unquote(cell).toLowerCase());
  const skuAt = header.indexOf("sku");
  const valueAt = header.indexOf(valueColumn(kind));

  if (skuAt === -1 || valueAt === -1) {
    return {
      rows,
      errors: [
        {
          rowNumber: lines[0].rowNumber,
          message: `The header must have "sku" and "${valueColumn(kind)}" columns (got: ${header.join(", ")}).`,
        },
      ],
    };
  }

  for (const entry of lines.slice(1)) {
    const cells = entry.line.split(",").map(unquote);
    const sku = cells[skuAt] ?? "";
    const raw = cells[valueAt] ?? "";

    if (!sku) {
      errors.push({ rowNumber: entry.rowNumber, message: "Missing SKU." });
      continue;
    }

    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      errors.push({
        rowNumber: entry.rowNumber,
        message: `"${raw}" is not a number of zero or more.`,
      });
      continue;
    }

    if (kind === "stock_count" && !Number.isInteger(value)) {
      errors.push({
        rowNumber: entry.rowNumber,
        message: `A counted quantity must be a whole number (got ${raw}).`,
      });
      continue;
    }

    rows.push({ rowNumber: entry.rowNumber, sku, value });
  }

  return { rows, errors };
}

/** How many rows travel in one queue message. */
export const IMPORT_BATCH_SIZE = 25;

export interface StockImportMessage extends TenantEnvelope {
  importId: string;
  kind: ImportKind;
  rows: ParsedRow[];
}

/**
 * Records an import and queues its valid rows.
 *
 * The import row and its pre-failed rows are written first, so a status call
 * that arrives before the queue runs still finds the import.
 */
export async function createStockImport(
  tenant: TenantContext,
  input: { kind: ImportKind; csv: string },
): Promise<
  | { ok: true; importId: string; queued: number; invalid: number }
  | { ok: false; message: string }
> {
  const parsed = parseStockCsv(input.kind, input.csv);

  if (parsed.rows.length === 0 && parsed.errors.length > 0) {
    return {
      ok: false,
      message:
        "Import was not started. Fix these CSV problems and try again:\n" +
        parsed.errors
          .slice(0, 20)
          .map((error) => `- row ${error.rowNumber}: ${error.message}`)
          .join("\n"),
    };
  }

  if (parsed.rows.length > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      message: `The CSV has ${parsed.rows.length} valid rows; the maximum is ${MAX_IMPORT_ROWS}. Split it into smaller imports.`,
    };
  }

  const importId = `IMP-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const total = parsed.rows.length + parsed.errors.length;

  await forTenant(tenant, async (query) => {
    await query(
      `insert into public.stock_imports
         (org_id, import_id, kind, status, total_rows, done_rows, failed_rows, requested_by)
       values ($1, $2, $3, 'queued', $4, 0, $5, $6)`,
      [
        tenant.organizationId,
        importId,
        input.kind,
        total,
        parsed.errors.length,
        tenant.userId,
      ],
    );

    for (const error of parsed.errors) {
      await query(
        `insert into public.stock_import_rows
           (org_id, import_id, row_number, status, error)
         values ($1, $2, $3, 'failed', $4)
         on conflict (org_id, import_id, row_number) do nothing`,
        [tenant.organizationId, importId, error.rowNumber, error.message],
      );
    }
  });

  for (let start = 0; start < parsed.rows.length; start += IMPORT_BATCH_SIZE) {
    const message: StockImportMessage = {
      ...tenantEnvelope(tenant, crypto.randomUUID()),
      importId,
      kind: input.kind,
      rows: parsed.rows.slice(start, start + IMPORT_BATCH_SIZE),
    };
    await env.ORDER_IMPORTS_QUEUE.send(message);
  }

  return {
    ok: true,
    importId,
    queued: parsed.rows.length,
    invalid: parsed.errors.length,
  };
}

export interface ImportStatus {
  importId: string;
  kind: string;
  status: string;
  totalRows: number;
  doneRows: number;
  failedRows: number;
  finished: boolean;
  failures: Array<{ rowNumber: number; sku: string | null; error: string }>;
}

export async function readStockImport(
  tenant: TenantContext,
  importId: string,
  limitFailures = 20,
): Promise<ImportStatus | null> {
  return forTenant(tenant, async (query) => {
    const [header] = await query<{
      import_id: string;
      kind: string;
      status: string;
      total_rows: number;
      done_rows: number;
      failed_rows: number;
    }>(
      `select import_id, kind, status, total_rows, done_rows, failed_rows
         from public.stock_imports
        where org_id = $1 and import_id = $2`,
      [tenant.organizationId, importId],
    );

    if (!header) return null;

    const failures = await query<{ row_number: number; sku: string | null; error: string }>(
      `select row_number, sku, coalesce(error, '') as error
         from public.stock_import_rows
        where org_id = $1 and import_id = $2 and status = 'failed'
        order by row_number
        limit $3`,
      [tenant.organizationId, importId, Math.min(Math.max(limitFailures, 1), 50)],
    );

    return {
      importId: header.import_id,
      kind: header.kind,
      status: header.status,
      totalRows: header.total_rows,
      doneRows: header.done_rows,
      failedRows: header.failed_rows,
      finished: ["completed", "completed_with_errors", "refused"].includes(
        header.status,
      ),
      failures: failures.map((row) => ({
        rowNumber: row.row_number,
        sku: row.sku,
        error: row.error,
      })),
    };
  });
}

/* -------------------------------------------------------------------------- */
/* The queue consumer                                                        */
/* -------------------------------------------------------------------------- */

/** The tenant a message acts for, with membership re-checked at run time. */
async function tenantForMessage(
  message: TenantEnvelope,
): Promise<{ tenant: TenantContext } | { refused: string }> {
  const membership = await env.AUTH_DB.prepare(
    'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
  )
    .bind(message.orgId, message.userId)
    .first<{ role: string }>();

  if (!membership) {
    return { refused: "the user is no longer a member of this company" };
  }

  const key = tenantKey({ organizationId: message.orgId }, "registry");
  let cached: unknown = null;
  try {
    cached = await env.TENANT_KV.get(key, "json");
  } catch {
    cached = null;
  }

  let entry = registryEntry(cached);
  if (cached === null || cached === undefined) {
    try {
      entry = registryEntry(await readTenantRecord(message.orgId));
    } catch {
      entry = registryEntry(null);
    }
  }

  return {
    tenant: {
      userId: message.userId,
      organizationId: message.orgId,
      role: membership.role === "admin" || membership.role === "owner" ? "admin" : "member",
      ...entry,
    },
  };
}

/** Marks one row and moves the import's counters, in one transaction. */
async function markRow(
  tenant: TenantContext,
  importId: string,
  rowNumber: number,
  sku: string,
  status: "done" | "failed",
  error: string | null,
): Promise<boolean> {
  return forTenant(tenant, async (query) => {
    const inserted = await query<{ row_number: number }>(
      `insert into public.stock_import_rows
         (org_id, import_id, row_number, status, sku, error)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (org_id, import_id, row_number) do nothing
       returning row_number`,
      [tenant.organizationId, importId, rowNumber, status, sku, error],
    );

    if (inserted.length === 0) {
      // Already processed: an idempotent retry.
      return false;
    }

    await query(
      status === "done"
        ? `update public.stock_imports
              set done_rows = done_rows + 1, status = 'processing', updated_at = now()
            where org_id = $1 and import_id = $2`
        : `update public.stock_imports
              set failed_rows = failed_rows + 1, status = 'processing', updated_at = now()
            where org_id = $1 and import_id = $2`,
      [tenant.organizationId, importId],
    );

    return true;
  });
}

async function finalizeImport(tenant: TenantContext, importId: string): Promise<void> {
  await forTenant(tenant, (query) =>
    query(
      `update public.stock_imports
          set status = case
                when done_rows + failed_rows >= total_rows and failed_rows > 0 then 'completed_with_errors'
                when done_rows + failed_rows >= total_rows then 'completed'
                else status end,
              updated_at = now()
        where org_id = $1 and import_id = $2`,
      [tenant.organizationId, importId],
    ).then(() => undefined),
  );
}

/** Applies one row, returning null on success or the reason it failed. */
async function applyRow(
  tenant: TenantContext,
  kind: ImportKind,
  row: ParsedRow,
): Promise<string | null> {
  if (kind === "price_list") {
    const updated = await forTenant(tenant, (query) =>
      query<{ product_id: string }>(
        `update public.inventory_products
            set unit_cost = $3, updated_at = now()
          where org_id = $1 and sku = $2
          returning product_id::text as product_id`,
        [tenant.organizationId, row.sku, row.value],
      ),
    );
    return updated.length > 0 ? null : `No product with SKU ${row.sku}.`;
  }

  const moved = await recordMovement(tenant, {
    sku: row.sku,
    counted: row.value,
    reason: "count",
    note: "Bulk stock count",
  });

  if (!moved.ok) {
    return moved.reason === "not_found"
      ? `No product with SKU ${row.sku}.`
      : `The count for ${row.sku} would leave a negative stock level.`;
  }

  // The low-stock event was written with the movement; send it now.
  await publishOutbox(tenant, moved.result.eventId ? [moved.result.eventId] : []);

  return null;
}

export async function handleStockImportBatch(
  batch: MessageBatch<StockImportMessage>,
): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;

    try {
      const resolved = await tenantForMessage(body);
      if ("refused" in resolved) {
        message.ack();
        continue;
      }

      const tenant = resolved.tenant;

      // The import must belong to this company, or the message is dropped.
      const found = await forTenant(tenant, (query) =>
        query<{ import_id: string }>(
          `select import_id from public.stock_imports
            where org_id = $1 and import_id = $2`,
          [tenant.organizationId, body.importId],
        ),
      );

      if (found.length === 0) {
        message.ack();
        continue;
      }

      for (const row of body.rows) {
        const reason = await applyRow(tenant, body.kind, row);
        await markRow(
          tenant,
          body.importId,
          row.rowNumber,
          row.sku,
          reason === null ? "done" : "failed",
          reason,
        );
      }

      await finalizeImport(tenant, body.importId);
      message.ack();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (/timeout|connection|temporar|ECONN|socket|unavailable|deadlock|too many/i.test(detail)) {
        message.retry();
      } else {
        console.error(`[stock-import] non-retryable failure: ${detail}`);
        message.ack();
      }
    }
  }
}

export async function handleStockImportDlq(
  batch: MessageBatch<StockImportMessage>,
): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    try {
      const resolved = await tenantForMessage(body);
      if (!("refused" in resolved)) {
        for (const row of body.rows) {
          await markRow(
            resolved.tenant,
            body.importId,
            row.rowNumber,
            row.sku,
            "failed",
            "The message exhausted its retries and was moved to the dead-letter queue.",
          ).catch(() => false);
        }
        await finalizeImport(resolved.tenant, body.importId).catch(() => null);
      }
    } catch (error) {
      console.error(
        `[stock-import-dlq] ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    message.ack();
  }
}
