import type { SearchPoliciesOutput, Tier } from "@looop/shared";

export interface Embedder {
  readonly model: string;
  readonly dim: number;
  /** Unit-length vectors, one per input, in input order. */
  embed(texts: string[]): Promise<number[][]>;
}

export interface Retriever {
  /** `tier: null` (customer not verified yet) only sees chunks that apply to all tiers. */
  search(query: string, opts: { tier: Tier | null; k?: number }): Promise<SearchPoliciesOutput>;
}

export interface Chunk {
  id: string; // `${docId}#${slug(section)}-${index}`
  docId: string;
  docTitle: string;
  section: string; // "Refunds" or "Refunds › Pro"
  docType: "policy" | "troubleshooting";
  tiers: string[]; // ["all"] or a subset of Tier values
  content: string; // starts with "{docTitle} › {section}\n\n"
  contentHash: string; // sha256(content), hex
}
