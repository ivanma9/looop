import type Anthropic from "@anthropic-ai/sdk";
import type { Usage } from "@looop/shared";
import { describe, expect, it } from "vitest";
import { PRICING, costUsd } from "../../src/llm/pricing";
import { estimateTokens, usageFromMessage } from "../../src/llm/usage";

const usage = (over: Partial<Usage> = {}): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  estimated: false,
  ...over,
});

describe("estimateTokens", () => {
  it("is ceil(chars / 4)", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("x".repeat(401))).toBe(101);
  });
});

describe("costUsd", () => {
  it("prices 1M input + 1M output tokens on claude-opus-5-5 at $24.00", () => {
    const cost = costUsd("claude-opus-5-5", usage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }));
    expect(cost).toBeCloseTo(24, 10);
  });

  it("prices cache reads at $0.20 per million", () => {
    expect(costUsd("claude-opus-5-5", usage({ cacheReadTokens: 1_000_000 }))).toBeCloseTo(0.2, 10);
  });

  it("prices claude-sonnet-5-5 at $12.00 per 1M input + 1M output and $0.10 per 1M cache reads", () => {
    const cost = costUsd("claude-sonnet-5-5", usage({ inputTokens: 1_000_000, outputTokens: 1_000_000 }));
    expect(cost).toBeCloseTo(12, 10);
    expect(costUsd("claude-sonnet-5-5", usage({ cacheReadTokens: 1_000_000 }))).toBeCloseTo(0.1, 10);
  });

  it("publishes the price table in USD per million tokens", () => {
    expect(PRICING["claude-opus-5-5"]).toEqual({ input: 4, output: 20, cacheRead: 0.2 });
  });

  it("costs nothing for zero usage and for a model without a price", () => {
    expect(costUsd("claude-opus-5-5", usage())).toBe(0);
    expect(costUsd("some-unpriced-model", usage({ inputTokens: 5_000, outputTokens: 5_000 }))).toBe(0);
  });
});

const message = (u: Partial<Anthropic.Beta.BetaUsage>) =>
  ({ usage: { input_tokens: 0, output_tokens: 0, ...u } }) as Anthropic.Beta.BetaMessage;

describe("usageFromMessage", () => {
  it("maps SDK usage fields and carries the mocked flag as `estimated`", () => {
    const msg = message({ input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 900 });
    expect(usageFromMessage(msg, false)).toEqual({
      inputTokens: 120,
      outputTokens: 40,
      cacheReadTokens: 900,
      estimated: false,
    });
    expect(usageFromMessage(msg, true).estimated).toBe(true);
  });

  it("treats null cache fields as zero and bills cache writes as input", () => {
    const nulls = message({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: null, cache_creation_input_tokens: null });
    expect(usageFromMessage(nulls, false)).toMatchObject({ inputTokens: 10, cacheReadTokens: 0 });

    const written = message({ input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 300 });
    expect(usageFromMessage(written, false).inputTokens).toBe(310);
  });
});
