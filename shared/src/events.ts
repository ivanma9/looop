import { z } from "zod";
import { Mode } from "./domain";
import { PolicyHit, ToolName } from "./tools";

/**
 * Everything the agent does during a turn is one of these events.
 * Wire format (SSE): `event: <type>\ndata: <JSON event>\n\n`.
 * Timestamps (`at`, `startedAt`) are epoch milliseconds.
 */

export const Citation = z.object({
  chunkId: z.string(),
  docTitle: z.string(),
  section: z.string(),
});
export type Citation = z.infer<typeof Citation>;

export const ErrorCode = z.enum([
  "llm_timeout",
  "rate_limited",
  "llm_unavailable",
  "tool_failed",
  "budget_exhausted",
  "step_limit",
  "turn_limit",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const SpanKind = z.enum(["llm", "tool", "retrieval", "guardrail"]);
export type SpanKind = z.infer<typeof SpanKind>;

export const Usage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  estimated: z.boolean(), // true when the model call was mocked
});
export type Usage = z.infer<typeof Usage>;

const base = { turnId: z.string(), at: z.number() };

export const AgentEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("turn.started"),
    ...base,
    sessionId: z.string(),
    mode: Mode,
    userText: z.string(),
    userMessageId: z.string(),
  }),
  z.object({ type: z.literal("status"), ...base, label: z.string() }),
  z.object({
    type: z.literal("tool.started"),
    ...base,
    callId: z.string(),
    tool: ToolName,
    label: z.string(),
    input: z.unknown(),
  }),
  z.object({
    type: z.literal("tool.finished"),
    ...base,
    callId: z.string(),
    tool: ToolName,
    label: z.string(),
    ok: z.boolean(),
    output: z.unknown().optional(),
    error: z.string().optional(),
    durationMs: z.number(),
    attempts: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("retrieval"),
    ...base,
    query: z.string(),
    hits: z.array(PolicyHit.omit({ text: true })),
    topScore: z.number(),
    threshold: z.number(),
    confident: z.boolean(),
  }),
  /** Draft answer text, streamed before the grounding check. */
  z.object({ type: z.literal("answer.delta"), ...base, messageId: z.string(), text: z.string() }),
  z.object({ type: z.literal("answer.checking"), ...base, messageId: z.string() }),
  z.object({
    type: z.literal("answer.final"),
    ...base,
    messageId: z.string(),
    text: z.string(),
    citations: z.array(Citation),
    confidence: z.number().min(0).max(1),
    grounded: z.boolean(),
  }),
  /** The draft failed the grounding check; `replacement` is what the user should see instead. */
  z.object({
    type: z.literal("answer.retracted"),
    ...base,
    messageId: z.string(),
    reason: z.string(),
    replacement: z.string(),
  }),
  z.object({ type: z.literal("escalated"), ...base, ticketId: z.string(), reason: z.string() }),
  z.object({
    type: z.literal("error"),
    ...base,
    code: ErrorCode,
    message: z.string(),
    retryable: z.boolean(),
    retryAfterMs: z.number().optional(),
  }),
  z.object({
    type: z.literal("trace.span"),
    ...base,
    spanId: z.string(),
    kind: SpanKind,
    name: z.string(),
    startedAt: z.number(),
    durationMs: z.number(),
    usage: Usage.optional(),
    costUsd: z.number().optional(),
    detail: z.unknown(), // prompt/messages, tool args/results, retrieval scores, guardrail verdict
  }),
  z.object({
    type: z.literal("turn.finished"),
    ...base,
    outcome: z.enum(["answered", "escalated", "failed"]),
    latency: z.object({ totalMs: z.number(), firstTokenMs: z.number().nullable() }),
    usage: Usage,
    costUsd: z.number(),
    confidence: z.number().min(0).max(1).nullable(),
  }),
]);
export type AgentEvent = z.infer<typeof AgentEvent>;
export type AgentEventType = AgentEvent["type"];
export type AgentEventOf<T extends AgentEventType> = Extract<AgentEvent, { type: T }>;
