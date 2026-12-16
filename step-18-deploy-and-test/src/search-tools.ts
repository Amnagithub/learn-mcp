import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { requireTenant, TenantError } from "./tenant";
import { checkWriteRateLimit } from "./rate-limit";
import { forTenant } from "./db";
import { embedText, embedTexts, toPgvector, EmbeddingError } from "./embed";
import type { EmbeddingEnv } from "./embed";
import { splitIntoPassages } from "./passages";
export { splitIntoPassages } from "./passages";

/**
 * Search by meaning for one company's documents and products.
 *
 * Every query runs inside `forTenant`, which sets `app.tenant_id` for the
 * transaction before any SQL. Row-level security is the second guard: even a
 * query that forgot its `org_id` filter could not read another company's rows.
 * The company comes from the verified token, never from tool input.
 */

const MAX_DOCUMENT_CHARS = 12_000;
const MAX_QUESTION_CHARS = 500;
const MAX_PASSAGES = 3;
// Cosine similarity is 1 - cosine distance. Below this, the closest passage is
// still not close enough to answer from, so the tool abstains.
// 0.60 is the lowest tested threshold passing baseline (10/10 retrieval, 2/2
// abstention) and supplementary abstention edge cases (8/8) on real bge-m3
// in-memory eval; product retrieval is not covered by that eval.
const SIMILARITY_THRESHOLD = 0.6;

const searchSalesPolicyInput = z.object({
  question: z
    .string()
    .trim()
    .min(1, "question is required")
    .max(MAX_QUESTION_CHARS),
});

const findProductsInput = z.object({
  query: z.string().trim().min(1, "query is required").max(MAX_QUESTION_CHARS),
  limit: z.number().int().min(1).max(10).optional().default(3),
});

const addPolicyDocumentInput = z.object({
  title: z.string().trim().min(1, "title is required").max(120),
  content: z.string().trim().min(1, "content is required").max(MAX_DOCUMENT_CHARS),
});

type PassageRow = {
  document_title: string;
  line_start: number;
  line_end: number;
  content: string;
  distance: number;
};

type ProductRow = {
  product_id: string;
  name: string;
  description: string | null;
  category: string;
  unit_price: string;
  distance: number;
};

export const SEARCH_POLICY_SQL = `
select
  d.title as document_title,
  p.line_start,
  p.line_end,
  p.content,
  (p.embedding <=> $2::vector) as distance
from public.policy_passages p
join public.policy_documents d on d.id = p.document_id and d.org_id = p.org_id
where p.org_id = $1
order by p.embedding <=> $2::vector
limit $3
`;

export const FIND_PRODUCTS_SQL = `
select
  p.product_id,
  p.name,
  p.description,
  c.name as category,
  p.unit_price::text as unit_price,
  (p.description_embedding <=> $2::vector) as distance
from public.products p
join public.categories c on c.category_id = p.category_id and c.org_id = p.org_id
where p.org_id = $1
  and p.description_embedding is not null
order by p.description_embedding <=> $2::vector
limit $3
`;

export const FIND_POLICY_DOC_SQL = `select id from public.policy_documents where org_id = $1 and title = $2 limit 1`;
export const DELETE_POLICY_PASSAGES_SQL = `delete from public.policy_passages where org_id = $1 and document_id = $2`;
export const DELETE_POLICY_DOC_SQL = `delete from public.policy_documents where org_id = $1 and id = $2`;
export const INSERT_POLICY_DOC_SQL = `
insert into public.policy_documents (org_id, title)
values ($1, $2)
returning id
`;
export const INSERT_POLICY_PASSAGE_SQL = `
insert into public.policy_passages
  (org_id, document_id, line_start, line_end, content, embedding)
values ($1, $2, $3, $4, $5, $6::vector)
`;



function similarityFromDistance(distance: number): number {
  // pgvector cosine distance is in [0, 2] for normalized vectors (usually [0,1]).
  const similarity = 1 - distance;
  return Math.round(similarity * 1000) / 1000;
}

function asText(result: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    structuredContent: result as Record<string, unknown>,
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

export function registerSearchTools(server: McpServer) {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policy",
      description:
        "Search this company's sales policies by meaning (discounts, returns, credit terms). " +
        "Returns up to three passages with the document title, line range and similarity. " +
        "If the result says abstained=true, no policy was close enough; tell the user the " +
        "company's policies do not cover the question and do not guess. Cite the document and line for any passage you use.",
      inputSchema: searchSalesPolicyInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const { question } = searchSalesPolicyInput.parse(args);
      const tenant = requireTenant();

      let queryEmbedding: number[];
      try {
        queryEmbedding = await embedText(question, env as unknown as EmbeddingEnv);
      } catch (error) {
        if (error instanceof EmbeddingError) return errorResult(error.message);
        throw error;
      }

      try {
        const rows = await forTenant(tenant, (query) =>
          query<PassageRow>(SEARCH_POLICY_SQL, [
            tenant.organizationId,
            toPgvector(queryEmbedding),
            MAX_PASSAGES,
          ]),
        );

        const matches = rows
          .map((row) => ({
            document: row.document_title,
            line_start: row.line_start,
            line_end: row.line_end,
            citation: `${row.document_title} lines ${row.line_start}-${row.line_end}`,
            content: row.content,
            similarity: similarityFromDistance(Number(row.distance)),
          }))
          .filter((row) => row.similarity >= SIMILARITY_THRESHOLD);

        if (matches.length === 0) {
          return asText({
            question,
            abstained: true,
            message:
              "No policy passage was close enough to answer this question. " +
              "Tell the user the company's policies do not cover it, and do not guess.",
            matches: [],
          });
        }

        return asText({
          question,
          abstained: false,
          matches,
          note: "Use only these passages. Cite the document and line for any answer.",
        });
      } catch (error) {
        if (error instanceof TenantError) return errorResult(error.message);
        throw error;
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Find products in this company's catalogue by meaning, using the product description. " +
        "Use this when the user describes what they need (for example 'something for keeping vaccines cold') " +
        "rather than an exact name or SKU. Returns matching products with a similarity score.",
      inputSchema: findProductsInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const { query, limit } = findProductsInput.parse(args);
      const tenant = requireTenant();

      let queryEmbedding: number[];
      try {
        queryEmbedding = await embedText(query, env as unknown as EmbeddingEnv);
      } catch (error) {
        if (error instanceof EmbeddingError) return errorResult(error.message);
        throw error;
      }

      try {
        const rows = await forTenant(tenant, (q) =>
          q<ProductRow>(FIND_PRODUCTS_SQL, [
            tenant.organizationId,
            toPgvector(queryEmbedding),
            limit,
          ]),
        );

        const matches = rows.map((row) => ({
          product_id: row.product_id,
          name: row.name,
          description: row.description,
          category: row.category,
          unit_price: row.unit_price,
          similarity: similarityFromDistance(Number(row.distance)),
        }));

        return asText({ query, matches });
      } catch (error) {
        if (error instanceof TenantError) return errorResult(error.message);
        throw error;
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add policy document",
      description:
        "Admin only. Add or replace a sales policy document for this company. " +
        "The document is split into one passage per numbered rule, each passage is embedded, " +
        "and the previous version of the same document title is replaced. " +
        "Use this when a company policy changes so search returns the current rules.",
      inputSchema: addPolicyDocumentInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      const { title, content } = addPolicyDocumentInput.parse(args);
      const tenant = requireTenant();
      const limited = await checkWriteRateLimit(tenant);
      if (limited) return limited;

      if (tenant.role !== "admin") {
        return errorResult(
          "Only an admin can add or replace policy documents. Ask a company admin to do this.",
        );
      }

      const passages = splitIntoPassages(content);
      if (passages.length === 0) {
        return errorResult("The document has no passages to store. Add at least one rule.");
      }
      if (passages.length > 100) {
        return errorResult("The document is too large (more than 100 passages). Split it into smaller documents.");
      }

      let embeddings: number[][];
      try {
        embeddings = await embedTexts(passages.map((p) => p.content), env as unknown as EmbeddingEnv);
      } catch (error) {
        if (error instanceof EmbeddingError) return errorResult(error.message);
        throw error;
      }

      try {
        const result = await forTenant(tenant, async (query) => {
          const existing = await query<{ id: number }>(FIND_POLICY_DOC_SQL, [
            tenant.organizationId,
            title,
          ]);
          const existingId = existing[0]?.id;

          if (existingId !== undefined) {
            await query(DELETE_POLICY_PASSAGES_SQL, [tenant.organizationId, existingId]);
            await query(DELETE_POLICY_DOC_SQL, [tenant.organizationId, existingId]);
          }

          const inserted = await query<{ id: number }>(INSERT_POLICY_DOC_SQL, [
            tenant.organizationId,
            title,
          ]);
          const documentId = inserted[0]?.id;
          if (documentId === undefined) {
            throw new Error("Document insert returned no id.");
          }

          for (let index = 0; index < passages.length; index += 1) {
            const passage = passages[index]!;
            const embedding = embeddings[index]!;
            await query(INSERT_POLICY_PASSAGE_SQL, [
              tenant.organizationId,
              documentId,
              passage.lineStart,
              passage.lineEnd,
              passage.content,
              toPgvector(embedding),
            ]);
          }

          return { documentId, replaced: existingId !== undefined };
        });

        return asText({
          ok: true,
          title,
          document_id: result.documentId,
          passages_stored: passages.length,
          replaced_previous_version: result.replaced,
          note: "Each passage was embedded with the same model used for search.",
        });
      } catch (error) {
        if (error instanceof TenantError) return errorResult(error.message);
        throw error;
      }
    },
  );
}
