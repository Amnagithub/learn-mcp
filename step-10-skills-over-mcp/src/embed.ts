/**
 * Embeddings for search by meaning.
 *
 * The same model must embed both the passages (when they are stored) and the
 * question (when it is asked). If they came from different models, "close"
 * would mean nothing and the search would return confident nonsense.
 *
 * Two modes:
 * - real: Workers AI `@cf/baai/bge-m3` through the `AI` binding (1,024 dims).
 * - test: a deterministic, local embedder selected by `EMBEDDINGS_MODE=test`,
 *   so unit tests and CI need no network and no Cloudflare login.
 */

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export type EmbeddingEnv = {
  AI?: {
    run: (model: string, input: unknown) => Promise<unknown>;
  };
  EMBEDDINGS_MODE?: string;
};

type EmbeddingResult = {
  shape?: number[];
  data?: number[][];
};

/** The error the search returns when the embedding cannot be produced. */
export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

function isNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "number" && Number.isFinite(entry))
  );
}

function normalize(vector: number[]): number[] {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const length = Math.sqrt(sum);
  if (length === 0) return vector;
  return vector.map((value) => value / length);
}

/**
 * A tiny deterministic embedder. It hashes word tokens into a fixed-size vector
 * so the same text always produces the same numbers and texts that share words
 * land closer together. It is not a semantic model; it exists so tests and CI
 * can run without network and still prove the search/citation/abstain logic.
 */
export function embedDeterministic(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9%.\s-]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 0);

  for (const token of tokens) {
    let hash = 2166136261;
    for (let index = 0; index < token.length; index += 1) {
      hash ^= token.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    const slot = (hash >>> 0) % EMBEDDING_DIMENSIONS;
    const sign = ((hash >>> 1) & 1) === 0 ? 1 : -1;
    vector[slot] += sign;
  }

  // A small character-ngram signal helps short near-matches (e.g. "cold").
  const compact = tokens.join(" ");
  for (let index = 0; index + 2 < compact.length; index += 1) {
    const gram = compact.slice(index, index + 3);
    let hash = 1;
    for (let g = 0; g < gram.length; g += 1) hash = Math.imul(hash, 31) + gram.charCodeAt(g);
    const slot = (hash >>> 0) % EMBEDDING_DIMENSIONS;
    vector[slot] += 0.25;
  }

  return normalize(vector);
}

function assertDimensions(vector: number[], label: string): number[] {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(
      `${label} has ${vector.length} dimensions; expected ${EMBEDDING_DIMENSIONS} (model ${EMBEDDING_MODEL}).`,
    );
  }
  return vector;
}

function extractVectors(result: unknown): number[][] {
  if (!result || typeof result !== "object") {
    throw new EmbeddingError("The embedding model returned no data.");
  }
  const record = result as EmbeddingResult;

  if (Array.isArray(record.data)) {
    if (record.data.length === 0) {
      throw new EmbeddingError("The embedding model returned an empty result.");
    }
    return record.data.map((entry, index) => {
      if (!isNumberArray(entry)) {
        throw new EmbeddingError(`Embedding ${index} is not a numeric vector.`);
      }
      return assertDimensions(entry, `Embedding ${index}`);
    });
  }

  if (isNumberArray(record.shape)) {
    return [assertDimensions(record.shape, "Embedding")];
  }

  throw new EmbeddingError("The embedding model returned an unrecognised shape.");
}

/** Embed one or more texts with the same model. Order is preserved. */
export async function embedTexts(
  texts: string[],
  env: EmbeddingEnv,
): Promise<number[][]> {
  if (texts.length === 0) return [];

  const clean = texts.map((text) => text.trim());
  if (clean.some((text) => text.length === 0)) {
    throw new EmbeddingError("Cannot embed an empty text.");
  }

  if (env.EMBEDDINGS_MODE === "test") {
    return clean.map((text) => assertDimensions(embedDeterministic(text), "Test embedding"));
  }

  if (!env.AI || typeof env.AI.run !== "function") {
    throw new EmbeddingError(
      "The AI binding is not configured. Bind Workers AI (AI) to embed text.",
    );
  }

  let result: unknown;
  try {
    result = await env.AI.run(EMBEDDING_MODEL, { text: clean });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new EmbeddingError(`The embedding model failed: ${detail}`);
  }

  const vectors = extractVectors(result);
  if (vectors.length !== clean.length) {
    throw new EmbeddingError(
      `The embedding model returned ${vectors.length} vector(s) for ${clean.length} input(s).`,
    );
  }
  return vectors;
}

/** Embed a single question or passage. */
export async function embedText(text: string, env: EmbeddingEnv): Promise<number[]> {
  const [vector] = await embedTexts([text], env);
  if (!vector) {
    throw new EmbeddingError("The embedding model returned no vector.");
  }
  return vector;
}

/** Format a vector for a pgvector parameter (`[1,2,3]`). */
export function toPgvector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
