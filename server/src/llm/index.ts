import { ClaudeGroundingChecker } from "../guardrails/claude-grounding";
import { LexicalGroundingChecker } from "../guardrails/grounding";
import { config } from "../config";
import { ClaudeModelClient } from "./claude-client";
import { MockModelClient } from "./mock-client";
import type { GroundingChecker, ModelClient } from "./types";

/** Real Claude when ANTHROPIC_API_KEY is set, the mock otherwise. */
export function createModelClient(): ModelClient {
  return config.ANTHROPIC_API_KEY ? new ClaudeModelClient() : new MockModelClient();
}

export function createGroundingChecker(): GroundingChecker {
  return config.ANTHROPIC_API_KEY ? new ClaudeGroundingChecker() : new LexicalGroundingChecker();
}
