import type Anthropic from "@anthropic-ai/sdk";
import { ChaosConfig, type TranscriptMessage } from "@looop/shared";
import type { SessionState } from "../tools/types";

/** Tool-visible state plus what only the orchestrator needs. */
export interface AgentSessionState extends SessionState {
  /** A voice answer the user cut off; shown to the model once, on the next turn. */
  interruptedAnswer?: { spokenText: string };
  /** A drafted answer that was withdrawn; shown to the model once. History is append-only, so the draft itself stays in it. */
  retractedAnswer?: { reason: string };
  /** A draft that was never checked (the check failed, or the client left first); shown to the model once. It was not shown to the customer as an answer. */
  uncheckedAnswer?: { reason: string };
  /** Failed identity checks (`no_match`) in this session; at VERIFY_LOCK_AT, verification is locked. */
  verifyNoMatch?: number;
}

export const VERIFY_LOCK_AT = 5;
const KEEP_USER_TURNS = 10;

const isUserText = (m: Anthropic.Beta.BetaMessageParam) =>
  m.role === "user" && (typeof m.content === "string" || !m.content.some((b) => b.type === "tool_result"));

/** The part of the history sent to the model: the last 10 user turns, cut at a user text message so tool_use/tool_result pairs stay whole. */
export function recentMessages(messages: Anthropic.Beta.BetaMessageParam[]): Anthropic.Beta.BetaMessageParam[] {
  const starts = messages.flatMap((m, i) => (isUserText(m) ? [i] : []));
  const from = starts.at(-KEEP_USER_TURNS) ?? 0;
  return from === 0 ? messages : messages.slice(from);
}

export interface Session {
  id: string;
  state: AgentSessionState;
  history: Anthropic.Beta.BetaMessageParam[];
  transcript: TranscriptMessage[];
}

export const newState = (): AgentSessionState => ({
  customer: null,
  escalatedTicketId: null,
  chaos: ChaosConfig.parse({}),
});

/** The JSON the model reads as the trailing system message. Rebuilt every step so a fresh verification shows up at once. */
export function sessionNote(
  state: AgentSessionState,
  once: {
    interrupted?: AgentSessionState["interruptedAnswer"];
    retracted?: AgentSessionState["retractedAnswer"];
    unchecked?: AgentSessionState["uncheckedAnswer"];
  } = {},
): string {
  return JSON.stringify({
    customer: state.customer,
    escalated: state.escalatedTicketId !== null,
    ...(once.interrupted && { interruptedAnswer: once.interrupted }),
    ...(once.retracted && { retractedAnswer: once.retracted }),
    ...(once.unchecked && { uncheckedAnswer: once.unchecked }),
    ...((state.verifyNoMatch ?? 0) >= VERIFY_LOCK_AT && { verificationLocked: true }),
  });
}
