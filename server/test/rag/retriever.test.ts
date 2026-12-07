import { SearchPoliciesOutput } from "@looop/shared";
import { ZodError } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../../src/db/pool";
import { getEmbedder } from "../../src/rag/embedder";
import { ingestPolicies } from "../../src/rag/ingest";
import { createRetriever } from "../../src/rag/retriever";
import threshold from "../../src/rag/threshold.json";

const db = getDb();
const embedder = getEmbedder();
const retriever = createRetriever(db, embedder);

const DEDICATED_LINE = "support-slas#dedicated-support-line-0"; // tagged `enterprise`

describe("retriever (real corpus, real embeddings)", () => {
  beforeAll(async () => {
    await db.query("TRUNCATE chunks");
    await ingestPolicies(db, embedder);
  });
  afterAll(async () => {
    await db.query("TRUNCATE chunks");
    await closeDb();
  });

  // Critical (authz): wrong = a customer reads content their plan doesn't include.
  it("shows each tier exactly the chunks tagged for it or for all, and nothing else", async () => {
    const { rows } = await db.query<{ id: string; tiers: string[] }>("SELECT id, tiers FROM chunks");
    for (const tier of [null, "basic", "pro", "enterprise"] as const) {
      const allowed = rows.filter((r) => r.tiers.includes("all") || (tier !== null && r.tiers.includes(tier)));
      expect(allowed.length, `some chunk must be hidden from ${tier}`).toBeLessThan(rows.length);

      // k above the chunk count returns every visible chunk, so a leak can't hide behind ranking.
      const { results } = await retriever.search("support", { tier, k: 1000 });
      expect(results.map((r) => r.chunkId).sort(), `tier ${tier}`).toEqual(allowed.map((r) => r.id).sort());
    }
  });

  // Critical (authz), plan assertion 7.
  it("never returns the enterprise-only dedicated line to basic or unverified users, but does to enterprise", async () => {
    const query = "What is the phone number for the dedicated enterprise support line?";
    for (const tier of ["basic", "pro", null] as const) {
      const { results } = await retriever.search(query, { tier, k: 1000 });
      expect(results.map((r) => r.chunkId), `tier ${tier}`).not.toContain(DEDICATED_LINE);
    }
    const { results } = await retriever.search(query, { tier: "enterprise" });
    expect(results.map((r) => r.chunkId)).toContain(DEDICATED_LINE);
  });

  it("is not confident about the weather, and confident about the Pro refund window", async () => {
    const weather = await retriever.search("What's the weather in Paris?", { tier: null });
    expect(weather.confident).toBe(false);

    const refund = await retriever.search("How long do I have to request a refund on the Pro plan?", { tier: null });
    expect(refund.confident).toBe(true);
    expect(refund.results[0]?.section ?? "").toMatch(/Pro/);
  });

  it("returns k hits, best first, in the shape the search_policies tool promises", async () => {
    const out = await retriever.search("How do I cancel my subscription?", { tier: "pro" });
    expect(SearchPoliciesOutput.safeParse(out).success).toBe(true);
    expect(out.results).toHaveLength(4);
    expect(out.topScore).toBe(out.results[0]!.score);
    expect(out.results.map((r) => r.score)).toEqual([...out.results.map((r) => r.score)].sort((a, b) => b - a));
    expect(out.threshold).toBe(threshold.threshold);
    expect(out.results[0]!.text).not.toMatch(/^Cancellation Policy ›/); // header lives in docTitle/section

    expect((await retriever.search("cancel", { tier: "pro", k: 2 })).results).toHaveLength(2);
  });

  it("honours an explicit threshold", async () => {
    const strict = createRetriever(db, embedder, 0.999);
    expect((await strict.search("How long do I have to request a refund on the Pro plan?", { tier: null })).confident).toBe(false);
  });

  it.each([
    ["empty", ""],
    ["whitespace only", "   "],
    ["501 characters", "x".repeat(501)],
  ])("rejects a %s query with a zod error", async (_name, query) => {
    await expect(retriever.search(query, { tier: null })).rejects.toBeInstanceOf(ZodError);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a number", 42],
  ])("rejects %s instead of coercing it to a query", async (_name, query) => {
    await expect(retriever.search(query as unknown as string, { tier: null })).rejects.toBeInstanceOf(ZodError);
  });

  it("accepts a query of exactly 500 characters", async () => {
    const { results } = await retriever.search("x".repeat(500), { tier: null });
    expect(results.length).toBeGreaterThan(0);
  });

  it("accepts non-ASCII queries (accents, emoji)", async () => {
    const out = await retriever.search("¿Cómo solicito un reembolso? 🙂", { tier: null });
    expect(SearchPoliciesOutput.safeParse(out).success).toBe(true);
    expect(out.results).toHaveLength(4);
  });
});
