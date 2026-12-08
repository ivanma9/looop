import type { Usage } from "@looop/shared";

/** USD per million tokens. */
export const PRICING = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
} as const;

type PricedModel = keyof typeof PRICING;

/** An unpriced model costs 0 rather than failing the turn. */
export function costUsd(model: string, usage: Usage): number {
  const price = PRICING[model as PricedModel] as (typeof PRICING)[PricedModel] | undefined;
  if (!price) return 0;
  return (
    (usage.inputTokens * price.input + usage.outputTokens * price.output + usage.cacheReadTokens * price.cacheRead) /
    1_000_000
  );
}
