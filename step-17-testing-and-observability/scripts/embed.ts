/**
 * Loads policy documents and product description embeddings for one tenant DB.
 *
 * Usage:
 *   npm run embed -- --database shared
 *   npm run embed -- --database enterprise --org org_xxx
 *
 * Reads the owner connection string from .env / .dev.vars (DATABASE_URL or
 * DATABASE_URL_ENTERPRISE). Embeddings come from Workers AI over HTTPS using
 * WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID from env (kept out of git).
 * Set EMBEDDINGS_MODE=test to use the deterministic local embedder (no network).
 */
import { prepareNodeConnections, readDatabaseUrl, readOptionalDatabaseUrl } from "./env.ts";
import { openClient } from "../src/db.ts";
import { embedDeterministic, EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "../src/embed.ts";
import { splitIntoPassages } from "../src/passages.ts";

type DbName = "shared" | "enterprise";

const PRODUCT_DESCRIPTIONS: Record<string, string> = {
  "NB-A5-005": "A5 notebook five pack for school and office writing and note taking.",
  "PN-BLU-012": "Blue ballpoint pen box for everyday office writing.",
  "WB-MRK-003": "Whiteboard marker set for meetings, classrooms, and office boards.",
  "ST-NT-020": "Sticky notes pack for reminders, labels, and quick office messages.",
  "DSK-LMP-001": "Desk lamp for study tables and office work lighting.",
  "USB-DRV-032": "USB flash drive 32 GB for storing and carrying digital files.",
  "ERGO-MSE-002": "Ergonomic computer mouse for comfortable office and laptop use.",
  "HDMI-CBL-2M": "HDMI cable 2 metres for connecting monitors, TVs, and projectors.",
  "PPR-A4-500": "A4 printer paper ream 500 sheets for office and school printing.",
  "WTR-BTL-750": "Water bottle 750 ml for drinking water at work, school, or travel.",
  "MUG-CER-350": "Ceramic mug 350 ml for tea, coffee, and hot drinks.",
  "LCK-BOX-001": "Lock box for storing cash, documents, and small valuables safely.",
  "BAG-TOTE-001": "Tote bag for carrying books, groceries, and everyday items.",
  "CLD-BOX-006": "Insulated cold storage box for keeping vaccines, medicines, and food cold during transport.",
  "CLN-SAFE-001": "Cleaning supplies set for safe office and shop cleaning.",
};

const POLICIES: Record<string, Record<string, string>> = {
  acme: {
    "discounts.md": [
      "Discounts",
      "1. New customers may receive up to 10% discount on their first order.",
      "2. Orders above 100000 PKR need manager approval before any discount is applied.",
      "3. No discount applies to clearance items.",
    ].join("\n"),
    "returns.md": [
      "Returns",
      "1. Unopened items may be returned within 14 days for a full refund.",
      "2. Opened items are not eligible for return unless the product is faulty.",
      "3. Refunds are issued to the original payment method within 5 business days.",
    ].join("\n"),
    "credit-terms.md": [
      "Credit terms",
      "1. Approved credit customers must pay within 30 days of the invoice date.",
      "2. Late payments may pause new credit orders until the balance is cleared.",
    ].join("\n"),
  },
  bolt: {
    "discounts.md": [
      "Discounts",
      "1. New customers may receive up to 5% discount on their first order.",
      "2. Orders above 100000 PKR need manager approval before any discount is applied.",
      "3. No discount applies to clearance items.",
    ].join("\n"),
    "returns.md": [
      "Returns",
      "1. Unopened items may be returned within 7 days for a full refund.",
      "2. Opened items are not eligible for return unless the product is faulty.",
      "3. Refunds are issued to the original payment method within 5 business days.",
    ].join("\n"),
    "credit-terms.md": [
      "Credit terms",
      "1. Approved credit customers must pay within 15 days of the invoice date.",
      "2. Late payments may pause new credit orders until the balance is cleared.",
    ].join("\n"),
  },
};

// Map logical company names used in evals to DB org ids by matching name.
const NAME_HINTS: Record<string, string[]> = {
  acme: ["acme", "demo", "stockroom"],
  bolt: ["bolt", "enterprise", "second"],
};

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

function toPgvector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

async function embedReal(texts: string[]): Promise<number[][]> {
  const token = process.env.WORKERS_AI_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) {
    throw new Error(
      "Set WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in your environment (git-ignored). " +
        "Or set EMBEDDINGS_MODE=test to use the deterministic local embedder.",
    );
  }
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    },
  );
  if (!response.ok) {
    throw new Error(`Workers AI error ${response.status}: ${await response.text()}`);
  }
  const payload = (await response.json()) as { result?: { data?: number[][]; shape?: number[] } };
  const data = payload.result?.data ?? (payload.result?.shape ? [payload.result.shape] : null);
  if (!data || data.length !== texts.length) {
    throw new Error("Workers AI returned an unexpected embedding shape.");
  }
  for (const vector of data) {
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Expected ${EMBEDDING_DIMENSIONS} dimensions, got ${vector.length}.`);
    }
  }
  return data;
}

async function embedTexts(texts: string[]): Promise<number[][]> {
  if (process.env.EMBEDDINGS_MODE === "test") {
    return texts.map((t) => embedDeterministic(t));
  }
  return embedReal(texts);
}

async function resolveOrgIds(client: import("pg").Client, requestedOrg?: string): Promise<Array<{ orgId: string; key: string }>> {
  if (requestedOrg) {
    // Allow passing logical key.
    if (POLICIES[requestedOrg]) {
      // try to find by hint
      const hints = NAME_HINTS[requestedOrg] ?? [requestedOrg];
      const rows = await client.query<{ org_id: string; name: string }>(
        `select org_id, name from public.company_settings cs right join (select distinct org_id from public.products) p using (org_id) left join (select id as org_id, name from public.tenants) t using (org_id)`,
      ).catch(() => ({ rows: [] as Array<{ org_id: string; name: string }> }));
      // fallback: just use distinct org_ids
    }
    return [{ orgId: requestedOrg, key: requestedOrg }];
  }

  const rows = await client.query<{ org_id: string }>(
    `select distinct org_id from public.products order by org_id`,
  );
  const orgIds = rows.rows.map((r) => r.org_id);
  if (orgIds.length === 0) throw new Error("No orgs found in products table. Seed the database first.");

  // Map by order/hints. First org -> acme, second -> bolt (matches seed convention).
  return orgIds.map((orgId, index) => ({
    orgId,
    key: index === 0 ? "acme" : "bolt",
  }));
}

async function main(): Promise<void> {
  prepareNodeConnections();
  const db = (argValue("--database") ?? "shared") as DbName;
  const orgArg = argValue("--org");

  let url: string;
  if (db === "enterprise") {
    const enterprise = await readOptionalDatabaseUrl("DATABASE_URL_ENTERPRISE");
    if (!enterprise) throw new Error("DATABASE_URL_ENTERPRISE is not set.");
    url = enterprise.url;
  } else {
    url = (await readDatabaseUrl()).url;
  }

  const client = openClient(url);
  await client.connect();
  try {
    const orgs = await resolveOrgIds(client, orgArg);
    console.log(`Embedding for ${orgs.length} org(s) in ${db} database (${process.env.EMBEDDINGS_MODE === "test" ? "test" : "real"} embedder)`);

    for (const { orgId, key } of orgs) {
      const policies = POLICIES[key] ?? POLICIES.acme;
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);

      // Upsert product descriptions + embeddings.
      const productRows = await client.query<{ product_id: string; name: string }>(
        `select product_id, name from public.products where org_id = $1 order by product_id`,
        [orgId],
      );
      for (const row of productRows.rows) {
        const description = PRODUCT_DESCRIPTIONS[row.product_id] ?? `${row.name}.`;
        const [embedding] = await embedTexts([description]);
        await client.query(
          `update public.products set description = $2, description_embedding = $3::vector where org_id = $1 and product_id = $4`,
          [orgId, description, toPgvector(embedding!), row.product_id],
        );
      }
      console.log(`  ${orgId}: updated ${productRows.rows.length} product descriptions`);

      // Replace policy documents.
      for (const [title, content] of Object.entries(policies)) {
        const passages = splitIntoPassages(content);
        const embeddings = await embedTexts(passages.map((p) => p.content));

        const existing = await client.query<{ id: number }>(
          `select id from public.policy_documents where org_id = $1 and title = $2 limit 1`,
          [orgId, title],
        );
        const existingId = existing.rows[0]?.id;
        if (existingId !== undefined) {
          await client.query(`delete from public.policy_passages where org_id = $1 and document_id = $2`, [orgId, existingId]);
          await client.query(`delete from public.policy_documents where org_id = $1 and id = $2`, [orgId, existingId]);
        }
        const inserted = await client.query<{ id: number }>(
          `insert into public.policy_documents (org_id, title) values ($1, $2) returning id`,
          [orgId, title],
        );
        const documentId = inserted.rows[0]!.id;
        for (let i = 0; i < passages.length; i++) {
          const p = passages[i]!;
          await client.query(
            `insert into public.policy_passages (org_id, document_id, line_start, line_end, content, embedding)
             values ($1, $2, $3, $4, $5, $6::vector)`,
            [orgId, documentId, p.lineStart, p.lineEnd, p.content, toPgvector(embeddings[i]!)],
          );
        }
        console.log(`  ${orgId}: loaded ${title} (${passages.length} passages)`);
      }

      await client.query("commit");
    }

    console.log("embed complete");
  } catch (error) {
    try { await client.query("rollback"); } catch { /* ignore */ }
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
