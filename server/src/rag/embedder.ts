import { env, pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers";
import { config } from "../config";
import type { Embedder } from "./types";

const MODEL = "Xenova/all-MiniLM-L6-v2";

let instance: Embedder | undefined;

export function getEmbedder(): Embedder {
  if (instance) return instance;
  env.cacheDir = config.MODEL_CACHE_DIR;

  let extractor: Promise<FeatureExtractionPipeline> | undefined;
  const load = () =>
    // q8 is the ~23 MB model; the fp32 default is ~90 MB. A failed load (offline first run) must not stick.
    pipeline("feature-extraction", MODEL, { dtype: "q8" }).catch((error) => {
      extractor = undefined;
      throw error;
    });

  instance = {
    model: MODEL,
    dim: 384,
    async embed(texts) {
      if (texts.length === 0) return [];
      extractor ??= load();
      const extract = await extractor;
      // One text per pass: one pass over all ~70 chunks peaks at ~740 MB (past a 512 MB host), and q8 ranges are
      // per batch, so batching would make a stored vector depend on its neighbours instead of matching the query path.
      const vectors: number[][] = [];
      for (const text of texts) vectors.push(...((await extract([text], { pooling: "mean", normalize: true })).tolist() as number[][]));
      return vectors;
    },
  };
  return instance;
}
