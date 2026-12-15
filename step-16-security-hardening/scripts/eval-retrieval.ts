/**
 * Retrieval eval for search by meaning.
 *
 * Usage:
 *   npm run eval:retrieval                         # test embedder, in-memory corpus (CI/default)
 *   EMBEDDINGS_MODE=real npm run eval:retrieval   # real bge-m3 embedder, same in-memory corpus
 *   npm run eval:abstention                        # supplementary abstention edge cases (separate dataset)
 *
 * Reports two numbers:
 *   - found-in-top-3: how often the expected passage appears in the top 3
 *   - correct abstentions: how often an off-topic question abstains
 *
 * Exits non-zero if the CURRENT (unchanged) threshold fails the minimums.
 * The in-memory mode uses the deterministic test embedder so CI needs no
 * network and no database. This eval uses an in-memory POLICIES corpus, not Neon.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { embedDeterministic, EMBEDDING_MODEL } from "../src/embed.ts";
import { splitIntoPassages } from "../src/passages.ts";

type ExpectDoc = { document: string; line_start: number };
type Question = { company: string; question: string; expect: ExpectDoc | "abstain" };
type EvalFile = { questions: Question[] };

const TOP_K = 3;
const SIMILARITY_THRESHOLD = 0.25; // production/eval current threshold (UNCHANGED)
const MIN_FOUND_PER_COMPANY = 4; // at least 4 of 5 answerable questions per company
const EXPECTED_ANSWERABLE_PER_COMPANY = 5;
const MIN_FOUND_RATE = 0.8; // overall minimum (8/10 answerable questions)
const MIN_ABSTAIN_RATE = 1.0;
const MIN_ABSTAIN_QUESTIONS = 1; // safeguard: eval must include at least one abstention question
const CANDIDATE_THRESHOLDS = [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7];
const DEFAULT_DATASET = "../evals/retrieval.json";
const KNOWN_COMPANIES = new Set(["acme", "bolt"]);
const SUPPLEMENTARY_ABSTAIN_TOTAL = 8;
const SUPPLEMENTARY_ABSTAIN_PER_COMPANY = 4;

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function parseKind(value: string | undefined): "baseline" | "abstention" {
  if (value === undefined || value === "baseline") return "baseline";
  if (value === "abstention") return "abstention";
  throw new Error(`Invalid --kind "${value}". Expected "baseline" or "abstention".`);
}

function validateSupplementaryDataset(questions: Question[]): void {
  if (questions.length !== SUPPLEMENTARY_ABSTAIN_TOTAL) {
    throw new Error(`Supplementary abstention dataset must contain exactly ${SUPPLEMENTARY_ABSTAIN_TOTAL} questions (got ${questions.length}).`);
  }
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  for (const q of questions) {
    if (!KNOWN_COMPANIES.has(q.company)) {
      throw new Error(`Unknown company "${q.company}" in supplementary dataset. Expected acme or bolt.`);
    }
    if (typeof q.question !== "string" || q.question.trim().length === 0) {
      throw new Error("Supplementary dataset contains an empty question string.");
    }
    if (q.expect !== "abstain") {
      throw new Error(`Supplementary dataset question must expect "abstain" (company ${q.company}: "${q.question}").`);
    }
    const key = `${q.company}::${q.question.trim().toLowerCase()}`;
    if (seen.has(key)) {
      throw new Error(`Duplicate supplementary question for ${q.company}: "${q.question}".`);
    }
    seen.add(key);
    counts.set(q.company, (counts.get(q.company) ?? 0) + 1);
  }
  for (const company of ["acme", "bolt"]) {
    const count = counts.get(company) ?? 0;
    if (count !== SUPPLEMENTARY_ABSTAIN_PER_COMPANY) {
      throw new Error(`Supplementary dataset must contain exactly ${SUPPLEMENTARY_ABSTAIN_PER_COMPANY} questions for ${company} (got ${count}).`);
    }
  }
}

const POLICIES: Record<string, Record<string, string>> = {
  acme: {
    "discounts.md": ["Discounts","1. New customers may receive up to 10% discount on their first order.","2. Orders above 100000 PKR need manager approval before any discount is applied.","3. No discount applies to clearance items."].join("\n"),
    "returns.md": ["Returns","1. Unopened items may be returned within 14 days for a full refund.","2. Opened items are not eligible for return unless the product is faulty.","3. Refunds are issued to the original payment method within 5 business days."].join("\n"),
    "credit-terms.md": ["Credit terms","1. Approved credit customers must pay within 30 days of the invoice date.","2. Late payments may pause new credit orders until the balance is cleared."].join("\n"),
  },
  bolt: {
    "discounts.md": ["Discounts","1. New customers may receive up to 5% discount on their first order.","2. Orders above 100000 PKR need manager approval before any discount is applied.","3. No discount applies to clearance items."].join("\n"),
    "returns.md": ["Returns","1. Unopened items may be returned within 7 days for a full refund.","2. Opened items are not eligible for return unless the product is faulty.","3. Refunds are issued to the original payment method within 5 business days."].join("\n"),
    "credit-terms.md": ["Credit terms","1. Approved credit customers must pay within 15 days of the invoice date.","2. Late payments may pause new credit orders until the balance is cleared."].join("\n"),
  },
};

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { const av = a[i] ?? 0; const bv = b[i] ?? 0; dot += av * bv; na += av * av; nb += bv * bv; }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

async function embedReal(texts: string[]): Promise<number[][]> {
  const token = process.env.WORKERS_AI_API_TOKEN;
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) throw new Error("Set WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, or use EMBEDDINGS_MODE=test.");
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ text: texts }),
  });
  if (!response.ok) throw new Error(`Workers AI error ${response.status}: ${await response.text()}`);
  const payload = (await response.json()) as { result?: { data?: number[][] } };
  const data = payload.result?.data;
  if (!data || data.length !== texts.length) throw new Error("Unexpected embedding response.");
  return data;
}

async function embed(texts: string[], mode: string): Promise<number[][]> {
  if (mode === "test") return texts.map((t) => embedDeterministic(t));
  return embedReal(texts);
}

type Hit = { document: string; line_start: number; similarity: number; content: string };
type ScoredQuestion = { q: Question; top: Hit[] }; // top-K by similarity, before threshold
type CompanyScore = { found: number; total: number; abstainCorrect: number; abstainTotal: number };
type EvalResult = {
  threshold: number;
  overall: CompanyScore;
  byCompany: Record<string, CompanyScore>;
  foundRate: number;
  abstainRate: number;
};

async function scoreQuestion(company: string, question: string, mode: string): Promise<Hit[]> {
  const docs = POLICIES[company];
  if (!docs) throw new Error(`Unknown company ${company}`);
  const corpus: Hit[] = [];
  for (const [title, content] of Object.entries(docs)) {
    for (const p of splitIntoPassages(content)) {
      corpus.push({ document: title, line_start: p.lineStart, similarity: 0, content: p.content });
    }
  }
  const [qVec, ...pVecs] = await embed([question, ...corpus.map((c) => c.content)], mode);
  return corpus
    .map((c, i) => ({ ...c, similarity: cosine(qVec!, pVecs[i]!) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, TOP_K);
}

function emptyScore(): CompanyScore {
  return { found: 0, total: 0, abstainCorrect: 0, abstainTotal: 0 };
}

function evaluate(threshold: number, scored: ScoredQuestion[]): EvalResult {
  const byCompany: Record<string, CompanyScore> = {};
  const overall = emptyScore();
  for (const { q, top } of scored) {
    const bucket = (byCompany[q.company] ??= emptyScore());
    const matches = top.filter((m) => m.similarity >= threshold);
    const abstained = matches.length === 0;
    if (q.expect === "abstain") {
      bucket.abstainTotal += 1; overall.abstainTotal += 1;
      if (abstained) { bucket.abstainCorrect += 1; overall.abstainCorrect += 1; }
    } else {
      bucket.total += 1; overall.total += 1;
      const expected = q.expect;
      const hit = matches.some((m) => m.document === expected.document && m.line_start === expected.line_start);
      if (hit) { bucket.found += 1; overall.found += 1; }
    }
  }
  return {
    threshold,
    overall,
    byCompany,
    foundRate: overall.total === 0 ? 1 : overall.found / overall.total,
    abstainRate: overall.abstainTotal === 0 ? 1 : overall.abstainCorrect / overall.abstainTotal,
  };
}

function fmt(score: CompanyScore): string {
  const foundPct = score.total === 0 ? "100.0" : ((score.found / score.total) * 100).toFixed(1);
  const abstPct = score.abstainTotal === 0 ? "100.0" : ((score.abstainCorrect / score.abstainTotal) * 100).toFixed(1);
  return `retrieval ${score.found}/${score.total} (${foundPct}%) | abstention ${score.abstainCorrect}/${score.abstainTotal} (${abstPct}%)`;
}

function preview(text: string, max = 120): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

function meetsMinimums(result: EvalResult): boolean {
  if (result.overall.abstainTotal < MIN_ABSTAIN_QUESTIONS) return false;
  if (result.abstainRate < MIN_ABSTAIN_RATE) return false;
  if (result.foundRate < MIN_FOUND_RATE) return false;
  for (const company of ["acme", "bolt"]) {
    const score = result.byCompany[company];
    if (!score) return false;
    if (score.total !== EXPECTED_ANSWERABLE_PER_COMPANY) return false;
    if (score.found < MIN_FOUND_PER_COMPANY) return false;
  }
  return true;
}

function meetsAbstentionMinimums(result: EvalResult): boolean {
  // Supplementary edge cases: abstention-only. Must include >=1 abstention per company and 100% abstention overall.
  if (result.overall.total !== 0) return false;
  if (result.overall.abstainTotal < 1) return false;
  if (result.abstainRate < MIN_ABSTAIN_RATE) return false;
  for (const company of ["acme", "bolt"]) {
    const score = result.byCompany[company];
    if (!score) return false;
    if (score.abstainTotal < 1) return false;
    if (score.total !== 0) return false;
  }
  return true;
}

async function main(): Promise<void> {
  const mode = process.env.EMBEDDINGS_MODE === "real" ? "real" : "test";
  const kind = parseKind(argValue("kind"));
  const dataset = argValue("dataset") ?? DEFAULT_DATASET;
  const evalPath = resolve(dirname(fileURLToPath(import.meta.url)), dataset);
  const evalFile = JSON.parse(readFileSync(evalPath, "utf8")) as EvalFile;
  const questions = evalFile.questions;

  if (kind === "abstention") {
    validateSupplementaryDataset(questions);
  }

  console.log(`mode: ${mode}`);
  console.log(`kind: ${kind}`);
  console.log(`dataset: ${dataset}`);
  console.log("corpus: in-memory POLICIES constant (not querying Neon)\n");

  // Score once per question; reuse these scores for diagnostics and every threshold.
  const scored: ScoredQuestion[] = [];
  for (const q of questions) {
    scored.push({ q, top: await scoreQuestion(q.company, q.question, mode) });
  }

  // Diagnostic: top-3 similarities for every question, including abstentions.
  console.log("== Per-question top 3 (before threshold) ==");
  for (const { q, top } of scored) {
    const expectedLabel = q.expect === "abstain" ? "abstain" : `${q.expect.document}:${q.expect.line_start}`;
    console.log(`\n[${q.company}] ${q.question}`);
    console.log(`  expected: ${expectedLabel}`);
    for (const [i, hit] of top.entries()) {
      const isExpected = q.expect !== "abstain" && hit.document === q.expect.document && hit.line_start === q.expect.line_start;
      const mark = isExpected ? " *expected*" : "";
      console.log(`  ${i + 1}. ${hit.similarity.toFixed(4)}  ${hit.document}:${hit.line_start}${mark}  | ${preview(hit.content)}`);
    }
  }

  // Threshold sweep over already-computed scores (no production threshold change).
  console.log("\n== Threshold sweep (in-memory, scores reused) ==");
  const rows = CANDIDATE_THRESHOLDS.map((t) => evaluate(t, scored));
  for (const r of rows) {
    const companies = Object.keys(r.byCompany).sort().map((name) => {
      const s = r.byCompany[name]!;
      return `${name} ${s.found}/${s.total} (${((s.found / Math.max(s.total, 1)) * 100).toFixed(1)}%)`;
    }).join(", ");
    console.log(
      `threshold ${r.threshold.toFixed(2)} | overall ${fmt(r.overall)} | ${companies}`,
    );
  }

  if (kind === "baseline") {
    // Selection: 100% abstention + acme/bolt each 5/5 answerable with >=4 found,
    // then highest retrieval accuracy; higher threshold is only a tie-breaker.
    const eligible = rows.filter(meetsMinimums);
    const best = eligible.sort((a, b) => b.foundRate - a.foundRate || b.threshold - a.threshold)[0];
    console.log("\n== Recommendation (evaluation only; production threshold NOT changed) ==");
    if (best) {
      const companies = Object.keys(best.byCompany).sort().map((name) => {
        const s = best.byCompany[name]!;
        return `${name} ${s.found}/${s.total}`;
      }).join(", ");
      console.log(`Best threshold: ${best.threshold.toFixed(2)} (highest retrieval among 100%-abstention, min-4/5-per-company candidates; tie-break = higher threshold)`);
      console.log(`  overall: ${fmt(best.overall)}`);
      console.log(`  by company: ${companies}`);
    } else {
      console.log("No candidate met 100% abstention and >=4/5 retrieval for both acme and bolt (5 answerable each). Inspect per-question scores above.");
    }
  } else {
    console.log("\n== Supplementary abstention edge cases (evaluation only; production threshold NOT changed) ==");
    console.log("No threshold recommendation from this dataset; baseline retrieval.json remains the pass/fail source of truth.");
  }

  // Current production/eval threshold remains 0.25; report its outcome explicitly.
  const current = evaluate(SIMILARITY_THRESHOLD, scored);
  console.log(`\n== Current threshold (unchanged: ${SIMILARITY_THRESHOLD.toFixed(2)}) ==`);
  console.log(`  overall: ${fmt(current.overall)}`);
  for (const name of Object.keys(current.byCompany).sort()) {
    const s = current.byCompany[name]!;
    console.log(`  ${name}: ${fmt(s)}`);
  }
  if (kind === "baseline") {
    if (!meetsMinimums(current)) {
      console.error("Retrieval eval FAILED at current threshold (needs >=1 abstention question, 100% abstention overall, overall >=80% retrieval, and >=4/5 retrieval for both acme and bolt with 5 answerable each).");
      process.exit(1);
    }
    console.log("Retrieval eval PASSED at current threshold.");
  } else {
    // Supplementary dataset: report abstention by company/overall; pass only on 100% abstention.
    if (!meetsAbstentionMinimums(current)) {
      console.error("Supplementary abstention eval FAILED (needs 100% abstention overall, >=1 abstention question per company, and no answerable questions in this dataset).");
      process.exit(1);
    }
    console.log("Supplementary abstention eval PASSED at current threshold (100% abstention).");
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
