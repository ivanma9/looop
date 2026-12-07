import { describe, expect, it } from "vitest";
import { getEmbedder } from "../../src/rag/embedder";

const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);

describe("getEmbedder", () => {
  const embedder = getEmbedder();

  it("is a lazy singleton for all-MiniLM-L6-v2 (384 dims)", () => {
    expect(getEmbedder()).toBe(embedder);
    expect(embedder).toMatchObject({ model: "Xenova/all-MiniLM-L6-v2", dim: 384 });
  });

  it("returns one unit-length 384-dim vector per input, in input order", async () => {
    const vectors = await embedder.embed(["How do I get a refund?", "What's the weather in Paris?"]);
    expect(vectors).toHaveLength(2);
    for (const v of vectors) {
      expect(v).toHaveLength(384);
      expect(Math.hypot(...v)).toBeCloseTo(1, 4);
    }
  });

  it("puts related sentences closer together than unrelated ones", async () => {
    const vectors = await embedder.embed([
      "How do I get a refund?",
      "I want my money back for this order",
      "What's the weather in Paris?",
    ]);
    expect(vectors).toHaveLength(3);
    const [refund, moneyBack, weather] = vectors as [number[], number[], number[]];
    expect(cosine(refund, moneyBack)).toBeGreaterThan(cosine(refund, weather) + 0.2);
  });

  it("gives a bulk-embedded text the same vector as embedding it alone, in input order", async () => {
    const texts = [...Array.from({ length: 9 }, (_, i) => `filler sentence ${i}`), "What's the weather in Paris?", "How do I get a refund?"];
    const bulk = await embedder.embed(texts);
    expect(bulk).toHaveLength(11);
    // Ingest (bulk) and retrieval (one query) must produce identical vectors for identical text.
    expect(bulk[10]).toEqual((await embedder.embed([texts[10]!]))[0]);
    expect(bulk[9]).toEqual((await embedder.embed([texts[9]!]))[0]);
  });

  it("embeds nothing without calling the model", async () => {
    expect(await embedder.embed([])).toEqual([]);
  });
});
