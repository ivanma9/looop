import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Tier } from "@looop/shared";
import { z } from "zod";
import { closeDb, getDb } from "../src/db/pool";
import { getEmbedder } from "../src/rag/embedder";
import { createRetriever } from "../src/rag/retriever";

const QUERIES = new URL("../src/data/eval-queries.json", import.meta.url);
const THRESHOLD_FILE = new URL("../src/rag/threshold.json", import.meta.url);

// "edge" queries are shown but not scored: their right answer is a judgement call.
const EvalQueries = z.array(
  z.object({ query: z.string(), label: z.enum(["in_scope", "out_of_scope", "edge"]), tier: Tier.optional() }),
);

export interface Scored {
  label: "in_scope" | "out_of_scope";
  score: number;
}

export interface Calibration {
  threshold: number;
  precision: number;
  recall: number;
  f1: number;
}

/**
 * Tries a threshold between every pair of neighbouring scores ("answer" means score >= threshold)
 * and keeps the best F1 of in-scope vs out-of-scope. On a tie the higher threshold wins:
 * escalating a borderline question is cheaper than answering one the policies don't cover.
 */
export function pickThreshold(scored: Scored[]): Calibration {
  const scores = [...new Set(scored.map((s) => s.score))].sort((a, b) => a - b);
  if (scores.length < 2) throw new Error("need at least two distinct scores to calibrate a threshold");

  let best: Calibration | undefined;
  for (let i = 1; i < scores.length; i++) {
    const threshold = (scores[i - 1]! + scores[i]!) / 2;
    const accepted = scored.filter((s) => s.score >= threshold);
    const tp = accepted.filter((s) => s.label === "in_scope").length;
    const precision = tp / accepted.length;
    const recall = tp / scored.filter((s) => s.label === "in_scope").length;
    const f1 = tp === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    if (!best || f1 >= best.f1) best = { threshold, precision: precision || 0, recall, f1 };
  }
  return best!;
}

async function main(): Promise<void> {
  const db = getDb();
  const embedder = getEmbedder();
  const { rows } = await db.query("SELECT 1 FROM chunks LIMIT 1");
  if (rows.length === 0) throw new Error("the chunks table is empty: run `npm run ingest -w server` first");

  const retriever = createRetriever(db, embedder);
  const queries = EvalQueries.parse(JSON.parse(await readFile(QUERIES, "utf8")));
  const scored: Array<(typeof queries)[number] & { score: number; topHit: string }> = [];
  for (const q of queries) {
    const { topScore, results } = await retriever.search(q.query, { tier: q.tier ?? null, k: 1 });
    scored.push({ ...q, score: topScore, topHit: results[0] ? `${results[0].docTitle} › ${results[0].section}` : "-" });
  }

  const calibration = pickThreshold(scored.filter((q): q is typeof q & Scored => q.label !== "edge"));
  const answers = (score: number) => score >= calibration.threshold;

  console.table(
    [...scored]
      .sort((a, b) => b.score - a.score)
      .map((q) => ({
        label: q.label,
        tier: q.tier ?? "-",
        score: q.score.toFixed(3),
        decision: answers(q.score) ? "answer" : "escalate",
        right: q.label === "edge" ? "" : answers(q.score) === (q.label === "in_scope") ? "yes" : "NO",
        query: q.query.length > 56 ? `${q.query.slice(0, 55)}…` : q.query,
        topHit: q.topHit,
      })),
  );

  const count = (label: string) => scored.filter((q) => q.label === label).length;
  const edgeAnswered = scored.filter((q) => q.label === "edge" && answers(q.score)).length;
  const round = (n: number) => Math.round(n * 10_000) / 10_000;
  const result = {
    model: embedder.model,
    threshold: round(calibration.threshold),
    precision: round(calibration.precision),
    recall: round(calibration.recall),
    f1: round(calibration.f1),
    evaluatedAt: new Date().toISOString(),
  };
  await writeFile(THRESHOLD_FILE, `${JSON.stringify(result, null, 2)}\n`);

  console.log(`queries: ${count("in_scope")} in-scope, ${count("out_of_scope")} out-of-scope, ${count("edge")} edge`);
  console.log(`threshold ${result.threshold}  precision ${result.precision}  recall ${result.recall}  F1 ${result.f1}`);
  console.log(`edge queries at this threshold: ${edgeAnswered} answered, ${count("edge") - edgeAnswered} escalated`);
  console.log(`wrote ${fileURLToPath(THRESHOLD_FILE)}`);
}

// CLI: `npm run eval:guardrail`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().finally(closeDb);
}
