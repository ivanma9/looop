import type Anthropic from "@anthropic-ai/sdk";
import type { PolicyHit, Usage } from "@looop/shared";

export interface ModelRequest {
  system: string;
  /** Persisted history plus this turn so far. Never mutated by the client. */
  messages: Anthropic.Beta.BetaMessageParam[];
  /** JSON session state (verified customer, escalation). Sent as a trailing system message; the orchestrator stores it with the reply it produced. */
  sessionNote: string;
  tools: Anthropic.Beta.BetaTool[];
  signal: AbortSignal;
  onText(delta: string): void;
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

export interface Evidence {
  chunks: PolicyHit[];
  toolOutputs: unknown[];
  /** Server-written statements about the session (see `sessionFacts`). The lexical checker ignores them. */
  sessionFacts?: string[];
}

export interface GroundingChecker {
  check(answer: string, evidence: Evidence, signal: AbortSignal): Promise<GroundingVerdict>;
}
