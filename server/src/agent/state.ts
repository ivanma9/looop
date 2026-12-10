import type Anthropic from "@anthropic-ai/sdk";
import { ChaosConfig, ToolName, type PolicyHit, type TranscriptMessage } from "@looop/shared";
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

/** Error results for calls the server rejected or skipped without running them (see orchestrator.ts). */
const NEVER_RAN = new Set([
  "invalid_input",
  "unknown_tool",
  "skipped_escalating",
  "step limit reached",
  "turn token limit reached",
  "skipped: too many tool calls in one step",
]);

/**
 * Grounding evidence from the tool results in `messages`: what the model could read when it wrote its reply.
 * Only server-written tool results count, never customer or assistant text. A real call that failed this turn is a
 * failure record (it backs "the system errored", never the action); earlier turns' failures support nothing,
 * and neither does a search that was not confident: that turn escalated instead of answering.
 * A tool input is model-written, so the only one kept is the email and order a verification confirmed.
 * Actions from before the latest customer message are marked `earlierTurn`: they back "it was done", not "I just did it".
 */
export function toolEvidence(messages: Anthropic.Beta.BetaMessageParam[]): { chunks: PolicyHit[]; toolOutputs: unknown[] } {
  const calls = new Map<string, Anthropic.Beta.BetaToolUseBlockParam>();
  const chunks: PolicyHit[] = [];
  const toolOutputs: unknown[] = [];
  const thisTurn = messages.findLastIndex(isUserText);
  for (const [i, m] of messages.entries()) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (m.role === "assistant" && b.type === "tool_use") calls.set(b.id, b);
      if (m.role !== "user" || b.type !== "tool_result" || typeof b.content !== "string") continue;
      const call = calls.get(b.tool_use_id);
      let output: unknown;
      try {
        output = JSON.parse(b.content);
      } catch {
        continue;
      }
      if (!call || !output || typeof output !== "object") continue;
      const o = output as Record<string, unknown>;
      if (b.is_error) {
        // This turn's failure is a fact the reply may report ("the system errored twice"); a failed refund may still have
        // committed, so it is only "unconfirmed". The model's own malformed call is not a failure of ours.
        // A name or a call that never ran is model text, not a server result.
        if (i > thisTurn && ToolName.safeParse(call.name).success && !NEVER_RAN.has(o.error as string)) {
          toolOutputs.push({ tool: call.name, status: call.name === "issue_refund" ? "unconfirmed" : "failed", error: o.error, attempts: o.attempts });
        }
        continue;
      }
      if (call.name === "search_policies") {
        if (o.confident !== true || !Array.isArray(o.results)) continue;
        // The same chunk often comes back on several turns: send the checker one copy.
        for (const hit of o.results as PolicyHit[]) if (!chunks.some((c) => c.chunkId === hit.chunkId)) chunks.push(hit);
      } else if (i < thisTurn && (call.name === "issue_refund" || call.name === "create_escalation_ticket")) {
        toolOutputs.push({ earlierTurn: true, ...o });
      } else {
        toolOutputs.push(o);
        if (call.name === "verify_customer" && o.verified === true) toolOutputs.push({ verifiedWith: call.input });
      }
    }
  }
  return { chunks, toolOutputs };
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

type OnceNotes = {
  interrupted?: AgentSessionState["interruptedAnswer"];
  retracted?: AgentSessionState["retractedAnswer"];
  unchecked?: AgentSessionState["uncheckedAnswer"];
};

const verificationLocked = (state: AgentSessionState) => (state.verifyNoMatch ?? 0) >= VERIFY_LOCK_AT;

/**
 * What the session note told the agent, in server wording, so the grounding check can tell a restatement from an invention.
 * Never add customer- or model-written text (such as the interrupted answer): the checker treats these as true.
 */
export function sessionFacts(state: AgentSessionState, once: OnceNotes = {}): string[] {
  const { customer, escalatedTicketId } = state;
  return [
    customer && `This session is verified as ${JSON.stringify(customer.name)}: the customer gave an email and order number that matched that account.`,
    escalatedTicketId &&
      `This conversation is already escalated to a human, ticket ${escalatedTicketId}. A human will follow up with the customer directly. No further refunds or account actions can be taken in this conversation.`,
    verificationLocked(state) && "Identity checks are locked in this conversation only, not on any account. The assistant can offer to pass it to a human.",
    once.retracted && "The assistant's previous answer was withdrawn because it could not be verified.",
    once.unchecked && "The assistant's previous draft could not be checked, so it was not confirmed as an answer.",
  ].filter((fact): fact is string => !!fact);
}

/** The JSON the model reads as the trailing system message. Rebuilt every step so a fresh verification shows up at once. */
export function sessionNote(state: AgentSessionState, once: OnceNotes = {}): string {
  return JSON.stringify({
    customer: state.customer,
    escalated: state.escalatedTicketId !== null,
    ...(once.interrupted && { interruptedAnswer: once.interrupted }),
    ...(once.retracted && { retractedAnswer: once.retracted }),
    ...(once.unchecked && { uncheckedAnswer: once.unchecked }),
    ...(verificationLocked(state) && { verificationLocked: true }),
  });
}
