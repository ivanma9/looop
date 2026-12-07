import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../../src/db/pool";
import { getEmbedder } from "../../src/rag/embedder";
import { ingestPolicies } from "../../src/rag/ingest";
import type { Embedder } from "../../src/rag/types";

const db = getDb();
const countChunks = async () => Number((await db.query("SELECT count(*) AS n FROM chunks")).rows[0].n);

// Fake unit vectors for the bookkeeping tests: they are about rows, not about the model.
const fake: Embedder = {
  model: "fake",
  dim: 384,
  embed: async (texts) => texts.map((t) => Array.from({ length: 384 }, (_, i) => (i === t.length % 384 ? 1 : 0))),
};

/** Runs `fn` with a temp dir holding one policy file, `faq.md`, that `write(body)` (re)creates. */
async function withFaq(fn: (dir: string, write: (body: string) => void) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "policies-"));
  const write = (body: string) =>
    writeFileSync(join(dir, "faq.md"), `---\ntitle: FAQ\ntype: policy\n---\n\n${body}`);
  try {
    await fn(dir, write);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("ingestPolicies", () => {
  beforeAll(async () => {
    await db.query("TRUNCATE chunks");
  });
  afterAll(async () => {
    await db.query("TRUNCATE chunks");
    await closeDb();
  });

  it("is idempotent: a second run keeps the chunk count and embeds nothing", async () => {
    const real = getEmbedder();
    let embedCalls = 0;
    const counting: Embedder = {
      model: real.model,
      dim: real.dim,
      embed: (texts) => {
        embedCalls++;
        return real.embed(texts);
      },
    };

    const first = await ingestPolicies(db, counting);
    const total = await countChunks();
    expect(total).toBeGreaterThanOrEqual(40);
    expect(first).toEqual({ inserted: total, updated: 0, unchanged: 0, deleted: 0, embedded: total });

    embedCalls = 0;
    const second = await ingestPolicies(db, counting);
    expect(await countChunks()).toBe(total);
    expect(embedCalls).toBe(0);
    expect(second).toEqual({ inserted: 0, updated: 0, unchanged: total, deleted: 0, embedded: 0 });
  });

  it("re-embeds edited sections, applies tier-tag changes without re-embedding, and deletes removed sections", async () => {
    await withFaq(async (dir, write) => {
      await db.query("TRUNCATE chunks");
      write("## One\n\nFirst section.\n\n## Two\n<!-- tiers: pro -->\n\nSecond section.\n\n## Three\n\nThird section.");
      expect(await ingestPolicies(db, fake, dir)).toEqual({ inserted: 3, updated: 0, unchanged: 0, deleted: 0, embedded: 3 });

      // One: text edited. Two: same text, wider tier tag. Three: removed.
      write("## One\n\nFirst section, reworded.\n\n## Two\n<!-- tiers: pro, enterprise -->\n\nSecond section.");
      expect(await ingestPolicies(db, fake, dir)).toEqual({ inserted: 0, updated: 2, unchanged: 0, deleted: 1, embedded: 1 });

      const { rows } = await db.query("SELECT id, tiers, content FROM chunks ORDER BY id");
      expect(rows.map((r) => [r.id, r.tiers])).toEqual([
        ["faq#one-0", ["all"]],
        ["faq#two-0", ["pro", "enterprise"]],
      ]);
      expect(rows[0].content).toContain("reworded");
    });
  });

  it("refuses a directory without policy documents instead of wiping the table", async () => {
    await withFaq(async (dir, write) => {
      await db.query("TRUNCATE chunks");
      write("## One\n\nFirst section.");
      await ingestPolicies(db, fake, dir);
      rmSync(join(dir, "faq.md"));

      await expect(ingestPolicies(db, fake, dir)).rejects.toThrow(/no policy documents/);
      expect(await countChunks()).toBe(1);
    });
  });
});
