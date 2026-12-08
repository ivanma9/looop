import type Anthropic from "@anthropic-ai/sdk";
import type { PolicyHit, Usage } from "@looop/shared";

export interface ModelRequest {
  system: string;
  /** The recent history (saved session notes included) plus this turn so far. Never mutated by the client. */
  messages: Anthropic.Beta.BetaMessageParam[];
  /** JSON session state (verified customer, escalation). Added as a system message by `noteToAppend`. */
  sessionNote: string;
  tools: Anthropic.Beta.BetaTool[];
  signal: AbortSignal;
  onText(delta: string): void;
}

/** The system message that goes after `messages`: none when the last note in them already says the same. */
export function noteToAppend(messages: Anthropic.Beta.BetaMessageParam[], note: string): Anthropic.Beta.BetaMessageParam[] {
  return messages.findLast((m) => m.role === "system")?.content === note ? [] : [{ role: "system", content: note }];
}

export interface ModelClient {
  readonly model: string;
  readonly mocked: boolean;
  createTurn(req: ModelRequest): Promise<Anthropic.Beta.BetaMessage>;
}

export type ModelErrorKind = "timeout" | "rate_limited" | "unavailable" | "refusal";

export class ModelError extends Error {
  constructor(
    readonly kind: ModelErrorKind,
    message: string,
    readonly retryAfterMs?: number,
    /** Real tokens a call spent before it failed (e.g. a grounding verdict that could not be used). */
    readonly usage?: Usage,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

export interface GroundingVerdict {
  grounded: boolean;
  /** Supported claims / claims; 1 when the answer makes no claims. */
  ratio: number;
  unsupported: string[];
  /** Tokens the check itself spent; only a model-backed checker has any. */
  usage?: Usage;
}

export interface GroundingChecker {
  check(
    answer: string,
    evidence: { chunks: PolicyHit[]; toolOutputs: unknown[] },
    signal: AbortSignal,
  ): Promise<GroundingVerdict>;
}
