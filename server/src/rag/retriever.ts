import { SearchPoliciesInput } from "@looop/shared";
import { toVector, type Db } from "../db/pool";
import calibrated from "./threshold.json";
import type { Embedder, Retriever } from "./types";

interface Row {
  id: string;
  doc_id: string;
  doc_title: string;
  section: string;
  content: string;
  score: number;
}

// The default threshold is calibrated for one embedding model: re-run `npm run eval:guardrail` after changing it.
export function createRetriever(db: Db, embedder: Embedder, threshold: number = calibrated.threshold): Retriever {
  return {
    async search(rawQuery, { tier, k = 4 }) {
      const { query } = SearchPoliciesInput.parse({ query: rawQuery });
      const [vector] = await embedder.embed([query]);

      // The tier filter is the access control: a chunk tagged for other tiers never reaches the model.
      const { rows } = await db.query<Row>(
        `SELECT id, doc_id, doc_title, section, content, 1 - (embedding <=> $1::vector) AS score
           FROM chunks
          WHERE tiers && $2::text[]
          ORDER BY embedding <=> $1::vector
          LIMIT $3`,
        [toVector(vector!), tier ? ["all", tier] : ["all"], k],
      );

      const results = rows.map((r) => ({
        chunkId: r.id,
        docId: r.doc_id,
        docTitle: r.doc_title,
        section: r.section,
        // The "{docTitle} › {section}" header is only there to be embedded; hits carry both as fields.
        text: r.content.slice(r.content.indexOf("\n\n") + 2),
        score: r.score,
      }));
      const topScore = results[0]?.score ?? 0;
      return { results, topScore, threshold, confident: results.length > 0 && topScore >= threshold };
    },
  };
}
