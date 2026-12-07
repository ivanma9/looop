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
      // shortcut: one forward pass for the whole batch (~70 chunks); split into batches of ~32 once the corpus is much bigger.
      const output = await (await extractor)(texts, { pooling: "mean", normalize: true });
      return output.tolist() as number[][];
    },
  };
  return instance;
}
