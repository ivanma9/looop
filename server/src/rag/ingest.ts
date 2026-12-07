import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { closeDb, getDb, toVector, type Db } from "../db/pool";
import { chunkDocument } from "./chunker";
import { getEmbedder } from "./embedder";
import type { Embedder } from "./types";

const POLICIES_DIR = fileURLToPath(new URL("../data/policies/", import.meta.url));

const UPSERT = `
  INSERT INTO chunks (id, doc_id, doc_title, section, doc_type, tiers, content, content_hash, embedding)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::vector)
  ON CONFLICT (id) DO UPDATE SET doc_id = $2, doc_title = $3, section = $4, doc_type = $5,
    tiers = $6, content = $7, content_hash = $8, embedding = $9::vector`;

export interface IngestResult {
  inserted: number;
  updated: number;
  unchanged: number;
  deleted: number;
  embedded: number;
}

/** Makes the `chunks` table mirror the markdown files in `dir`, embedding only what changed. */
export async function ingestPolicies(db: Db, embedder: Embedder, dir = POLICIES_DIR): Promise<IngestResult> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
  // A wrong path would otherwise read as "every section was removed" and empty the table.
  if (files.length === 0) throw new Error(`no policy documents (*.md) found in ${dir}`);
  const chunks = (
    await Promise.all(files.map(async (f) => chunkDocument(f.slice(0, -3), await readFile(join(dir, f), "utf8"))))
  ).flat();

  const { rows } = await db.query<{ id: string; content_hash: string; tiers: string[]; doc_type: string }>(
    "SELECT id, content_hash, tiers, doc_type FROM chunks",
  );
  const existing = new Map(rows.map((r) => [r.id, r]));
  const wanted = new Set(chunks.map((c) => c.id));

  const toEmbed = chunks.filter((c) => existing.get(c.id)?.content_hash !== c.contentHash);
  // Tiers and type aren't part of the hash, but a changed tier tag must take effect without waiting for a text edit.
  const retagged = chunks.filter((c) => {
    const old = existing.get(c.id);
    return old?.content_hash === c.contentHash && (old.doc_type !== c.docType || old.tiers.join() !== c.tiers.join());
  });
  const stale = rows.filter((r) => !wanted.has(r.id)).map((r) => r.id);

  // Embed before opening the transaction so a model failure leaves the table untouched.
  const vectors = toEmbed.length ? await embedder.embed(toEmbed.map((c) => c.content)) : [];

  // shortcut: two ingests running at once can race; take an advisory lock if ingest ever runs on every server start.
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    if (stale.length) await client.query("DELETE FROM chunks WHERE id = ANY($1)", [stale]);
    for (const [i, c] of toEmbed.entries()) {
      await client.query(UPSERT, [c.id, c.docId, c.docTitle, c.section, c.docType, c.tiers, c.content, c.contentHash, toVector(vectors[i]!)]);
    }
    for (const c of retagged) {
      await client.query("UPDATE chunks SET tiers = $2, doc_type = $3 WHERE id = $1", [c.id, c.tiers, c.docType]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  const inserted = toEmbed.filter((c) => !existing.has(c.id)).length;
  return {
    inserted,
    updated: toEmbed.length - inserted + retagged.length,
    unchanged: chunks.length - toEmbed.length - retagged.length,
    deleted: stale.length,
    embedded: toEmbed.length,
  };
}

// CLI: `npm run ingest`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  ingestPolicies(getDb(), getEmbedder())
    .then((result) => console.log("ingested policies", result))
    .finally(closeDb);
}
