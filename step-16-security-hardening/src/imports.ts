/**
 * Pure helpers for bulk order imports (no DB, no queue).
 *
 * The CSV travels as text in the tool call (small files only). Each row becomes
 * a message processed by the queue consumer. Validation here gives fast,
 * actionable errors before anything is queued.
 */

export const IMPORT_CSV_HEADERS = [
  "customer",
  "product",
  "quantity",
  "orderDate",
  "status",
] as const;

export type ImportCsvHeader = (typeof IMPORT_CSV_HEADERS)[number];

export interface ImportRowInput {
  rowNumber: number; // 1-based data row number (excluding header)
  customer: string;
  product: string;
  quantity: number;
  orderDate?: string;
  status?: "draft" | "placed";
}

export interface ParsedImport {
  rows: ImportRowInput[];
  errors: { rowNumber: number; message: string }[];
}

export const MAX_IMPORT_ROWS = 200;
export const MAX_IMPORT_BYTES = 100_000; // 100 KB guard for tool-arg size
export const IMPORT_BATCH_SIZE = 50;

export function newImportId(): string {
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();
  return `IMP-${random}`;
}

// Very small CSV parser (comma-separated, optional quotes). Good enough for the
// controlled template we document; not a full RFC 4180 parser.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    // skip completely empty trailing line
    if (row.length === 1 && row[0].trim() === "" && rows.length > 0) {
      row = [];
      return;
    }
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        pushField();
      } else if (ch === "\n") {
        pushField();
        pushRow();
      } else if (ch === "\r") {
        // ignore, handle \n
      } else {
        field += ch;
      }
    }
  }
  // last field/row
  if (field.length > 0 || row.length > 0) {
    pushField();
    pushRow();
  }
  // drop final empty row
  if (rows.length > 0) {
    const last = rows[rows.length - 1];
    if (last.length === 1 && last[0].trim() === "") rows.pop();
  }
  return rows;
}

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

const HEADER_ALIASES: Record<string, ImportCsvHeader> = {
  customer: "customer",
  customername: "customer",
  product: "product",
  productname: "product",
  quantity: "quantity",
  qty: "quantity",
  orderdate: "orderDate",
  date: "orderDate",
  status: "status",
};

export function parseImportCsv(csvText: string): ParsedImport {
  const errors: { rowNumber: number; message: string }[] = [];
  const rows = parseCsv(csvText);
  if (rows.length === 0) {
    return { rows: [], errors: [{ rowNumber: 0, message: "CSV is empty." }] };
  }

  const header = rows[0].map(normalizeHeader);
  const index = new Map<ImportCsvHeader, number>();
  for (let i = 0; i < header.length; i++) {
    const mapped = HEADER_ALIASES[header[i]];
    if (mapped) index.set(mapped, i);
  }

  const missing = (["customer", "product", "quantity"] as ImportCsvHeader[]).filter(
    (h) => !index.has(h),
  );
  if (missing.length > 0) {
    return {
      rows: [],
      errors: [
        {
          rowNumber: 0,
          message:
            `Missing required header column(s): ${missing.join(", ")}. ` +
            `Expected headers: ${IMPORT_CSV_HEADERS.join(", ")}.`,
        },
      ],
    };
  }

  const out: ImportRowInput[] = [];
  for (let r = 1; r < rows.length; r++) {
    const raw = rows[r];
    const rowNumber = r; // data row number
    if (raw.every((c) => c.trim() === "")) continue;

    const customer = (raw[index.get("customer")!] ?? "").trim();
    const product = (raw[index.get("product")!] ?? "").trim();
    const qtyRaw = (raw[index.get("quantity")!] ?? "").trim();
    const dateRaw = index.has("orderDate") ? (raw[index.get("orderDate")!] ?? "").trim() : "";
    const statusRaw = index.has("status") ? (raw[index.get("status")!] ?? "").trim().toLowerCase() : "";

    const rowErrors: string[] = [];
    if (!customer) rowErrors.push("customer is required");
    if (!product) rowErrors.push("product is required");
    const quantity = Number(qtyRaw);
    if (!qtyRaw || !Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
      rowErrors.push("quantity must be a whole number from 1 to 1000");
    }
    let orderDate: string | undefined;
    if (dateRaw) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateRaw) || Number.isNaN(new Date(`${dateRaw}T00:00:00Z`).getTime())) {
        rowErrors.push("orderDate must be a real date in YYYY-MM-DD form");
      } else {
        orderDate = dateRaw;
      }
    }
    let status: "draft" | "placed" | undefined;
    if (statusRaw) {
      if (statusRaw === "draft" || statusRaw === "placed") status = statusRaw;
      else rowErrors.push("status must be draft or placed");
    }

    if (rowErrors.length > 0) {
      errors.push({ rowNumber, message: rowErrors.join("; ") });
      continue;
    }

    out.push({ rowNumber, customer, product, quantity, orderDate, status });
  }

  return { rows: out, errors };
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
