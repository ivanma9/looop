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

  it("embeds nothing without calling the model", async () => {
    expect(await embedder.embed([])).toEqual([]);
  });
});
