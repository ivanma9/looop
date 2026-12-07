import type { AgentEventOf, Usage } from "@looop/shared";

/** Small typed builders so each test only spells out what it cares about. */

export const TURN = "turn-1";
const stamp = { turnId: TURN, at: 1_000 };

export const usage = (over: Partial<Usage> = {}): Usage => ({
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 0,
  estimated: true,
  ...over,
});

export const started = (over: Partial<AgentEventOf<"turn.started">> = {}): AgentEventOf<"turn.started"> => ({
  type: "turn.started",
  ...stamp,
  sessionId: "s1",
  mode: "text",
  userText: "I want a refund",
  userMessageId: "u1",
  ...over,
});

export const delta = (text: string, over: Partial<AgentEventOf<"answer.delta">> = {}): AgentEventOf<"answer.delta"> => ({
  type: "answer.delta",
  ...stamp,
  messageId: "a1",
  text,
  ...over,
});

export const checking = (over: Partial<AgentEventOf<"answer.checking">> = {}): AgentEventOf<"answer.checking"> => ({
  type: "answer.checking",
  ...stamp,
  messageId: "a1",
  ...over,
});

export const final = (over: Partial<AgentEventOf<"answer.final">> = {}): AgentEventOf<"answer.final"> => ({
  type: "answer.final",
  ...stamp,
  messageId: "a1",
  text: "Pro customers get 30 days.",
  citations: [{ chunkId: "c1", docTitle: "Refund Policy", section: "Refunds › Pro" }],
  confidence: 0.82,
  grounded: true,
  ...over,
});

export const retracted = (over: Partial<AgentEventOf<"answer.retracted">> = {}): AgentEventOf<"answer.retracted"> => ({
  type: "answer.retracted",
  ...stamp,
  messageId: "a1",
  reason: "unsupported claim",
  replacement: "I can't confirm that, so I've asked a human to follow up.",
  ...over,
});

export const toolStarted = (over: Partial<AgentEventOf<"tool.started">> = {}): AgentEventOf<"tool.started"> => ({
  type: "tool.started",
  ...stamp,
  callId: "call-1",
  tool: "issue_refund",
  label: "Processing refund…",
  input: { orderId: "ORD-5001" },
  ...over,
});

export const toolFinished = (over: Partial<AgentEventOf<"tool.finished">> = {}): AgentEventOf<"tool.finished"> => ({
  type: "tool.finished",
  ...stamp,
  callId: "call-1",
  tool: "issue_refund",
  label: "Refund processed",
  ok: true,
  durationMs: 420,
  attempts: 1,
  ...over,
});

export const escalated = (over: Partial<AgentEventOf<"escalated">> = {}): AgentEventOf<"escalated"> => ({
  type: "escalated",
  ...stamp,
  ticketId: "T-8F2K1Q",
  reason: "low retrieval confidence",
  ...over,
});

export const errorEvent = (over: Partial<AgentEventOf<"error">> = {}): AgentEventOf<"error"> => ({
  type: "error",
  ...stamp,
  code: "llm_timeout",
  message: "The model took too long.",
  retryable: true,
  ...over,
});

export const span = (over: Partial<AgentEventOf<"trace.span">> = {}): AgentEventOf<"trace.span"> => ({
  type: "trace.span",
  ...stamp,
  spanId: "sp1",
  kind: "llm",
  name: "claude-opus-5-5",
  startedAt: 1_100,
  durationMs: 700,
  detail: { prompt: "…" },
  ...over,
});

export const finished = (over: Partial<AgentEventOf<"turn.finished">> = {}): AgentEventOf<"turn.finished"> => ({
  type: "turn.finished",
  ...stamp,
  outcome: "answered",
  latency: { totalMs: 2_400, firstTokenMs: 640 },
  usage: usage(),
  costUsd: 0.0021,
  confidence: 0.82,
  ...over,
});
