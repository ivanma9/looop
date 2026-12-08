import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config";
import { ModelError, noteToAppend, type ModelClient, type ModelRequest } from "./types";

const DEFAULT_RETRY_AFTER_MS = 2000;

/**
 * The request for one agent step. Thinking is left at the model's default (adaptive), so there is deliberately
 * no `thinking`, `budget_tokens` or `temperature`, and no forced `tool_choice` (it returns a 400).
 */
export function buildParams(req: ModelRequest) {
  return {
    model: config.CLAUDE_MODEL,
    max_tokens: 4096,
    system: req.system,
    tools: req.tools.map((tool) => ({ ...tool, eager_input_streaming: true })),
    // The session state rides as a system message. The orchestrator saves it with the reply, so history is only
    // ever appended to: a thinking block is rejected if anything before it changes.
    messages: [...req.messages, ...noteToAppend(req.messages, req.sessionNote)],
    output_config: { effort: config.CLAUDE_EFFORT },
    // Not on claude-sonnet-5-5: its fallback model rejects mid-conversation system messages.
    ...(config.CLAUDE_MODEL !== "claude-sonnet-5-5" && {
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default" as const,
    }),
  } satisfies Anthropic.Beta.MessageCreateParamsNonStreaming;
}

/** SDK errors become ModelErrors; anything else (a bug in our code) is returned as is. */
export function mapError(err: unknown, signal: AbortSignal): unknown {
  if (err instanceof ModelError) return err;
  if (err instanceof Anthropic.RateLimitError) {
    return new ModelError("rate_limited", err.message, retryAfterMs(err.headers));
  }
  if (signal.aborted || err instanceof Anthropic.APIConnectionTimeoutError || err instanceof Anthropic.APIUserAbortError) {
    return new ModelError("timeout", "The model request timed out or was aborted");
  }
  if (err instanceof Anthropic.APIError) return new ModelError("unavailable", err.message);
  return err;
}

function retryAfterMs(headers: Headers | undefined): number {
  const seconds = Number.parseFloat(headers?.get("retry-after") ?? "");
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : DEFAULT_RETRY_AFTER_MS;
}

/** Rejects responses the orchestrator must not act on. */
export function assertUsable(message: Anthropic.Beta.BetaMessage): void {
  if (message.stop_reason === "refusal") {
    throw new ModelError("refusal", message.stop_details?.explanation ?? "The model declined to respond");
  }
  if (message.stop_reason === "max_tokens" && message.content.some((block) => block.type === "tool_use")) {
    throw new ModelError("unavailable", "truncated tool input");
  }
}

/** Real Claude behind the ModelClient interface. Used only when ANTHROPIC_API_KEY is set. */
export class ClaudeModelClient implements ModelClient {
  readonly model = config.CLAUDE_MODEL;
  readonly mocked = false;

  constructor(private readonly sdk: Anthropic = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY })) {}

  async createTurn(req: ModelRequest): Promise<Anthropic.Beta.BetaMessage> {
    try {
      const stream = this.sdk.beta.messages.stream(buildParams(req), { signal: req.signal });
      stream.on("text", (delta) => req.onText(delta));
      // Returned whole, thinking and fallback blocks included: the orchestrator persists all of `content`.
      const message = await stream.finalMessage();
      assertUsable(message);
      return message;
    } catch (err) {
      throw mapError(err, req.signal);
    }
  }
}
