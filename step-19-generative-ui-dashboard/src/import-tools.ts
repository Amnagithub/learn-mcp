import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "./db";
import { requireTenant, tenantEnvelope } from "./tenant";
import { checkWriteRateLimit } from "./rate-limit";
import {
  IMPORT_BATCH_SIZE,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
  chunk,
  newImportId,
  parseImportCsv,
} from "./imports";
import type { ImportQueueMessage } from "./import-consumer";
import { audited } from "./audit";

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) };
}

export function registerImportTools(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders (CSV)",
      description:
        "Import orders from small CSV text in the background. CSV must have a header row with columns: customer,product,quantity,orderDate,status (orderDate/status optional). " +
        "The tool validates the header/size, records an import, queues rows in batches, and returns an import ID immediately. " +
        "Use get_import_status to check progress. Keep CSV small (max 200 rows / 100 KB) because the CSV travels in the tool call.",
      inputSchema: z.object({
        csv: z.string().min(1).max(MAX_IMPORT_BYTES).describe(
          "CSV text with header: customer,product,quantity,orderDate,status",
        ),
      }),
      outputSchema: z.object({
        importId: z.string(),
        queuedRows: z.number(),
        invalidRows: z.number(),
        note: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    audited("bulk_import_orders", async ({ csv }) => {
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      if (Buffer.byteLength(csv, "utf8") > MAX_IMPORT_BYTES) {
        return textResult(`CSV is too large (max ${MAX_IMPORT_BYTES} bytes). Split the file into smaller imports.`, true);
      }

      const parsed = parseImportCsv(csv);
      if (parsed.rows.length === 0 && parsed.errors.length > 0) {
        return textResult(
          "Import was not started. Fix these CSV problems and try again:\n" +
            parsed.errors.slice(0, 20).map((e) => `- row ${e.rowNumber}: ${e.message}`).join("\n"),
          true,
        );
      }
      if (parsed.rows.length > MAX_IMPORT_ROWS) {
        return textResult(`CSV has ${parsed.rows.length} valid rows; max is ${MAX_IMPORT_ROWS}. Split the file.`, true);
      }

      const importId = newImportId();
      const totalRows = parsed.rows.length + parsed.errors.length;

      // Record the import and pre-failed rows in Neon (scoped to tenant).
      await forTenant(tenant, async (query) => {
        await query(
          `insert into public.order_imports (org_id, import_id, requested_by, status, total_rows, done_rows, failed_rows)
           values ($1,$2,$3,'queued',$4,0,$5)`,
          [tenant.organizationId, importId, tenant.userId, totalRows, parsed.errors.length],
        );
        for (const err of parsed.errors) {
          await query(
            `insert into public.order_import_rows (org_id, import_id, row_number, status, error)
             values ($1,$2,$3,'failed',$4)
             on conflict (org_id, import_id, row_number) do nothing`,
            [tenant.organizationId, importId, err.rowNumber, err.message],
          );
        }
      });

      // Enqueue valid rows in batches; each message carries the tenant envelope.
      const batches = chunk(parsed.rows, IMPORT_BATCH_SIZE);
      for (const rows of batches) {
        const msg: ImportQueueMessage = {
          ...tenantEnvelope(tenant, crypto.randomUUID()),
          importId,
          rows,
        };
        await env.ORDER_IMPORTS_QUEUE.send(msg);
      }

      const note = parsed.errors.length > 0
        ? `Queued ${parsed.rows.length} row(s). ${parsed.errors.length} row(s) failed validation and were recorded. Check get_import_status.`
        : `Queued ${parsed.rows.length} row(s) for background import. Check get_import_status.`;
      return {
        content: [{ type: "text" as const, text: `Import ${importId} started.\n${note}` }],
        structuredContent: { importId, queuedRows: parsed.rows.length, invalidRows: parsed.errors.length, note },
      };
    }),
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get import status",
      description:
        "Show status for a bulk order import started by bulk_import_orders: rows done, rows failed (with reasons), and whether it is finished. " +
        "Scoped to the signed-in user's company only.",
      inputSchema: z.object({
        importId: z.string().min(1).max(100).describe("The import ID returned by bulk_import_orders."),
        limitFailures: z.number().int().min(1).max(50).optional().describe("Max failed rows to return (default 20)."),
      }),
      outputSchema: z.object({
        importId: z.string(),
        status: z.string(),
        totalRows: z.number(),
        doneRows: z.number(),
        failedRows: z.number(),
        finished: z.boolean(),
        failures: z.array(z.object({ rowNumber: z.number(), error: z.string() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ importId, limitFailures }) => {
      const tenant = requireTenant();
      const limit = limitFailures ?? 20;

      const result = await forTenant(tenant, async (query) => {
        const [imp] = await query<any>(
          `select import_id, status, total_rows, done_rows, failed_rows
             from public.order_imports where org_id=$1 and import_id=$2`,
          [tenant.organizationId, importId],
        );
        if (!imp) return null;
        const failures = await query<any>(
          `select row_number, error from public.order_import_rows
            where org_id=$1 and import_id=$2 and status='failed'
            order by row_number asc limit $3`,
          [tenant.organizationId, importId, limit],
        );
        return { imp, failures };
      });

      if (!result) {
        return textResult(`No import found with ID "${importId}" for this company.`, true);
      }
      const { imp, failures } = result;
      const finished = imp.done_rows + imp.failed_rows >= imp.total_rows && imp.total_rows > 0;
      const lines = [
        `Import ${imp.import_id}: ${imp.status}`,
        `Rows: ${imp.done_rows}/${imp.total_rows} done, ${imp.failed_rows} failed${finished ? " (finished)" : " (in progress)"}.`,
      ];
      if (failures.length > 0) {
        lines.push("Failures:");
        for (const f of failures) lines.push(`- row ${f.row_number}: ${f.error}`);
        if (imp.failed_rows > failures.length) lines.push(`- ... and ${imp.failed_rows - failures.length} more failed row(s).`);
      }
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: {
          importId: imp.import_id,
          status: imp.status,
          totalRows: imp.total_rows,
          doneRows: imp.done_rows,
          failedRows: imp.failed_rows,
          finished,
          failures: failures.map((f: any) => ({ rowNumber: f.row_number, error: f.error ?? "" })),
        },
      };
    },
  );
}
