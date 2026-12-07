import type Anthropic from "@anthropic-ai/sdk";
import type { Usage } from "@looop/shared";

export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export function usageFromMessage(msg: Anthropic.Beta.BetaMessage, mocked: boolean): Usage {
  const u = msg.usage;
  return {
    // Cache writes are billed like input, so they ride along with it.
    inputTokens: u.input_tokens + (u.cache_creation_input_tokens ?? 0),
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    estimated: mocked,
  };
}
