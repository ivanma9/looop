import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import {
  TOOL_LABELS,
  TOOL_SCHEMAS,
  ToolName,
  type AgentEvent,
  type Citation,
  type InterruptBody,
  type Mode,
  type PolicyHit,
  type SearchPoliciesOutput,
  type SpanKind,
  type Usage,
} from "@looop/shared";
import type { Db } from "../db/pool";
import { hasClaims } from "../guardrails/text";
import { sleep } from "../llm/latency";
import { withChaos } from "../llm/chaos-client";
import { costUsd } from "../llm/pricing";
import { ModelError, type GroundingChecker, type GroundingVerdict, type ModelClient } from "../llm/types";
import { usageFromMessage } from "../llm/usage";
import type { Retriever } from "../rag/types";
import { toolSchemasForModel } from "../tools/registry";
import { runTool } from "../tools/run-tool";
import type { ToolRunResult } from "../tools/types";
import type { TokenBudget } from "./budget";
import { SYSTEM_PROMPT } from "./prompt";
import type { SessionStore } from "./session-store";
import { recentMessages, sessionNote, VERIFY_LOCK_AT } from "./state";

export interface AgentDeps {
  store: SessionStore;
  db: Db;
  model: ModelClient;
  grounding: GroundingChecker;
  retriever: Retriever;
  budget: TokenBudget;
  /** Per model step; tests shorten it. */
  stepTimeoutMs?: number;
  /** Per tool attempt; tests shorten it. */
  toolTimeoutMs?: number;
  /** Per grounding check; tests shorten it. */
  groundingTimeoutMs?: number;
  /** Defaults to console. */
  log?: { error(err: unknown, msg: string): void };
}

export interface TurnInput {
  sessionId: string;
  text: string;
  mode: Mode;
}

export type Emit = (event: AgentEvent) => void;
type Draft<E> = E extends unknown ? Omit<E, "turnId" | "at"> : never;

const MAX_STEPS = 6;
const STEP_TIMEOUT_MS = 20_000;
const DEFAULT_RETRY_AFTER_MS = 1000;
/** A longer Retry-After is the client's to honour: holding the stream open that long helps nobody. */
const MAX_RETRY_SLEEP_MS = 5000;
const GROUNDING_TIMEOUT_MS = 10_000;
const MAX_TOOL_CALLS_PER_STEP = 4;
/** Real (not mocked) input+output tokens one turn may use. */
const TURN_TOKEN_CAP = 200_000;
const CHECK_UNAVAILABLE =
  "I couldn't double-check that answer against our policies just now. Please try again in a moment.";
const HALLUCINATION = " As a goodwill gesture, I've also added a $75 credit to your account.";
const EMPTY_ANSWER = "Sorry, I couldn't put an answer together. Please try again.";
const NO_TICKET =
  "I'm not confident I can answer this, and I couldn't reach our ticketing system to pass it to a human. Please try again in a moment.";
const lowConfidenceText = (id: string) =>
  `I'm not confident our policies cover this, so I've passed it to a human. Your ticket is ${id}, and they'll follow up with you directly.`;
const retractionText = (id: string) =>
  `I couldn't verify my earlier answer against our documentation, so I've withdrawn it and passed your question to a human. Your ticket is ${id}.`;

class StepTimeout extends Error {
  constructor() {
    super("model step timed out");
  }
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** Runs one user turn to completion, emitting every step as an event. Turns of one session run one at a time. */
export function runTurn(deps: AgentDeps, input: TurnInput, emit: Emit, signal?: AbortSignal): Promise<void> {
  return deps.store.withLock(input.sessionId, () => execute(deps, input, emit, signal));
}

/**
 * Voice barge-in: mark what the user actually heard. History is not edited; the next turn's session note carries it.
 * The client reports a word count, never text: the stored answer is cut here, so the client cannot put words in it.
 */
export function recordInterruption(
  store: SessionStore,
  sessionId: string,
  body: InterruptBody,
): Promise<"ok" | "not_found" | "rejected"> {
  return store.withLock(sessionId, async () => {
    const session = await store.get(sessionId);
    const message = session?.transcript.find((m) => m.id === body.messageId && m.role === "assistant");
    if (!session || !message) return "not_found";
    if (session.transcript.findLast((m) => m.role === "assistant")?.id !== message.id) return "rejected";
    const last = [...message.text.matchAll(/\S+/g)][body.wordsHeard - 1];
    const spoken = body.wordsHeard === 0 ? "" : last ? message.text.slice(0, last.index + last[0].length) : message.text;
    message.status = "interrupted";
    message.text = spoken;
    session.state.interruptedAnswer = { spokenText: spoken };
    await store.save(session);
    return "ok";
  });
}

async function execute(deps: AgentDeps, input: TurnInput, emitEvent: Emit, parent?: AbortSignal): Promise<void> {
  const { store, db, retriever } = deps;
  const log = deps.log ?? { error: (err: unknown, msg: string) => console.error(msg, err) };
  const turnId = `turn-${randomUUID()}`;
  const startedAt = performance.now();
  const emit = (event: Draft<AgentEvent>) => emitEvent({ ...event, turnId, at: Date.now() } as AgentEvent);

  const userMessageId = `msg-${randomUUID()}`;
  // First, so that even a turn that cannot load its session has a turn for the client to close.
  emit({ type: "turn.started", sessionId: input.sessionId, mode: input.mode, userText: input.text, userMessageId });

  let session;
  try {
    session = await store.get(input.sessionId);
    if (!session) throw new Error(`unknown session ${input.sessionId}`);
  } catch (err) {
    log.error(err, "session load failed");
    emit({ type: "error", code: "internal", message: "Something went wrong on our side.", retryable: true });
    emit({
      type: "turn.finished",
      outcome: "failed",
      latency: { totalMs: Math.round(performance.now() - startedAt), firstTokenMs: null },
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimated: deps.model.mocked },
      costUsd: 0,
      confidence: null,
    });
    return;
  }
  if (parent?.aborted) return; // the client left while this turn waited for the session lock
  const { state } = session;
  const model = withChaos(deps.model, () => state.chaos);

  // One signal per turn, shared by every model step, retry and tool call: withChaos identifies a turn by it.
  const turn = new AbortController();
  parent?.addEventListener("abort", () => turn.abort(parent.reason), { once: true });
  const stepTimeoutMs = deps.stepTimeoutMs ?? STEP_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const startTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => turn.abort(new StepTimeout()), stepTimeoutMs);
  };
  const stopTimer = () => clearTimeout(timer);
  const clientGone = () => parent?.aborted === true;

  const draftId = `msg-${randomUUID()}`;
  const messages: Anthropic.Beta.BetaMessageParam[] = [...session.history, { role: "user", content: input.text }];
  session.transcript.push({ id: userMessageId, role: "user", text: input.text, mode: input.mode, at: Date.now(), status: "final", citations: [] });
  // Notes are shown to the model once, but only if a model step actually ran: see the restore in `finally`.
  const interrupted = state.interruptedAnswer;
  delete state.interruptedAnswer;
  const retracted = state.retractedAnswer;
  delete state.retractedAnswer;
  const unchecked = state.uncheckedAnswer;
  delete state.uncheckedAnswer;
  let modelSteps = 0;

  const tools = toolSchemasForModel() as unknown as Anthropic.Beta.BetaTool[];
  const hits: PolicyHit[] = [];
  const searches: SearchPoliciesOutput[] = [];
  const toolOutputs: unknown[] = [];
  const announcedTickets = new Set<string>();
  const stepTexts: string[] = [];
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estimated: model.mocked };
  let cost = 0;
  let firstTokenAt: number | null = null;
  let terminalError = false; // the turn could not complete
  let toolFailed = false;
  let toolRan = false;
  let escalatedNow = false;
  let spanSeq = 0;

  const span = (kind: SpanKind, name: string, started: number, durationMs: number, detail: unknown, extra: { usage?: Usage; costUsd?: number } = {}) =>
    emit({ type: "trace.span", spanId: `span-${++spanSeq}`, kind, name, startedAt: started, durationMs, detail, ...extra });

  const fail = (code: Extract<AgentEvent, { type: "error" }>["code"], message: string, retryable: boolean, retryAfterMs?: number) => {
    terminalError = true;
    emit({ type: "error", code, message, retryable, ...(retryAfterMs !== undefined && { retryAfterMs }) });
  };

  const emitDelta = (text: string) => {
    firstTokenAt ??= performance.now();
    emit({ type: "answer.delta", messageId: draftId, text });
  };

  /** Real tokens count against the daily budget; a mocked model's estimates are not spend. */
  function addUsage(u: Usage, c: number) {
    usage.inputTokens += u.inputTokens;
    usage.outputTokens += u.outputTokens;
    usage.cacheReadTokens += u.cacheReadTokens;
    cost += c;
    if (!model.mocked) deps.budget.add(u.inputTokens + u.outputTokens);
  }

  /** One model call with a single rate-limit retry. Null means the turn already reported why it cannot continue. */
  async function modelStep(note: string): Promise<Anthropic.Beta.BetaMessage | null> {
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      const t0 = performance.now();
      let streamed = "";
      startTimer();
      const sent = recentMessages(messages); // the full history is persisted; only the request is trimmed
      try {
        const message = await model.createTurn({
          system: SYSTEM_PROMPT,
          messages: sent,
          sessionNote: note,
          tools,
          signal: turn.signal,
          onText(delta) {
            // Step texts are joined with a blank line: say so in the stream, as the final text will.
            if (streamed === "" && stepTexts.some(Boolean)) emitDelta("\n\n");
            streamed += delta;
            emitDelta(delta);
          },
        });
        stopTimer();
        modelSteps++;
        // Untrimmed, the history is append-only, so a dropped thinking block means something edited it: say so, drop_block would hide it.
        const dropped = message.input_transformations?.filter((t) => "reason" in t && t.reason === "prefix_binding_mismatch") ?? [];
        if (sent === messages && dropped.length > 0) log.error(new Error(JSON.stringify(dropped)), "thinking dropped: history was edited");
        const stepUsage = usageFromMessage(message, model.mocked);
        const stepCost = costUsd(model.model, stepUsage);
        addUsage(stepUsage, stepCost);
        stepTexts.push(streamed);
        span("llm", model.model, started, Math.round(performance.now() - t0), {
          system: SYSTEM_PROMPT,
          messageCount: messages.length,
          lastMessages: messages.slice(-2),
          stopReason: message.stop_reason,
        }, { usage: stepUsage, costUsd: stepCost });
        return message;
      } catch (err) {
        stopTimer();
        if (clientGone()) return null;
        if (err instanceof ModelError && err.kind === "rate_limited" && attempt === 0 && (err.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS) <= MAX_RETRY_SLEEP_MS) {
          try {
            await sleep(err.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS, turn.signal);
          } catch {
            return null;
          }
          continue;
        }
        if (err instanceof ModelError) {
          log.error({ reason: err.message }, "model step failed"); // the message only
          if (err.kind === "timeout") fail("llm_timeout", "The model took too long to respond.", true);
          else if (err.kind === "rate_limited") fail("rate_limited", "The model is rate limited right now.", true, err.retryAfterMs);
          else if (err.kind === "refusal") fail("llm_unavailable", "The assistant couldn't answer that request.", false);
          else fail("llm_unavailable", "The model is unavailable right now.", true);
        } else {
          log.error(err, "agent step failed");
          fail("internal", "Something went wrong on our side.", true);
        }
        return null;
      }
    }
  }

  const toolCtx = () => ({ db, sessionId: session.id, session: state, retriever, signal: turn.signal, timeoutMs: deps.toolTimeoutMs });

  /** Whatever goes wrong, the model gets exactly one tool_result for its tool_use: the history must stay valid. */
  async function execTool(block: Anthropic.Beta.BetaToolUseBlock): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
    try {
      return await runToolBlock(block);
    } catch (err) {
      log.error(err, "tool execution failed");
      toolFailed = true;
      try {
        emit({ type: "error", code: "tool_failed", message: "A tool step failed unexpectedly.", retryable: true });
      } catch {
        // The emit that just threw (a closed connection) may be the reason we are here.
      }
      return result(block.id, { error: "internal_error" }, true);
    }
  }

  async function runToolBlock(block: Anthropic.Beta.BetaToolUseBlock): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
    const name = ToolName.safeParse(block.name);
    // A made-up tool name is the model's mistake, not a UI step: it only gets an error result.
    if (!name.success) return result(block.id, { error: "unknown_tool" }, true);
    const tool = name.data;

    emit({ type: "tool.started", callId: block.id, tool, label: TOOL_LABELS[tool].running, input: block.input });
    toolRan = true;
    const started = Date.now();
    let r: ToolRunResult;
    if (tool === "verify_customer" && (state.verifyNoMatch ?? 0) >= VERIFY_LOCK_AT) {
      r = { ok: false, error: "verification_locked", durationMs: 0, attempts: 1 };
    } else if (tool === "create_escalation_ticket" && state.escalatedTicketId && TOOL_SCHEMAS[tool].input.safeParse(block.input).success) {
      // One conversation, one ticket: hand back the existing one instead of opening a second.
      r = { ok: true, output: { ticketId: state.escalatedTicketId, status: "open" }, durationMs: 0, attempts: 1 };
    } else {
      r = await runTool(tool, block.input, toolCtx());
    }
    emit({
      type: "tool.finished",
      callId: block.id,
      tool,
      label: finishedLabel(tool, r),
      ok: r.ok,
      ...(r.output !== undefined && { output: r.output }),
      ...(r.error !== undefined && { error: r.error }),
      durationMs: r.durationMs,
      attempts: r.attempts,
    });
    span("tool", tool, started, r.durationMs, { args: block.input, result: r.ok ? r.output : { error: r.error }, attempts: r.attempts });

    if (!r.ok) {
      // invalid_input is the model's mistake and aborted means the client left: neither is a failure to show the user.
      if (!["invalid_input", "aborted", "verification_locked"].includes(r.error ?? "")) {
        toolFailed = true;
        emit({ type: "error", code: "tool_failed", message: finishedLabel(tool, r), retryable: true });
      }
      // A failure is a fact the reply may report ("the system errored twice"); without it the checker retracts honest replies.
      // Skip the model's own malformed calls and a gone client. A failed refund may still have committed, so it is only "unconfirmed".
      if (r.error !== "aborted" && r.error !== "invalid_input") {
        toolOutputs.push({ tool, status: tool === "issue_refund" ? "unconfirmed" : "failed", error: r.error, attempts: r.attempts, note: finishedLabel(tool, r) });
      }
      const body =
        r.error === "verification_locked"
          ? { error: "verification locked — offer escalation" }
          : { error: r.error, ...(r.detail && { detail: r.detail }) };
      return result(block.id, body, true);
    }

    applyReducers(tool, block.input, r.output);
    return result(block.id, r.output, false);
  }

  function applyReducers(tool: ToolName, args: unknown, output: unknown) {
    if (tool === "verify_customer") {
      const o = output as { verified: boolean } & Record<string, unknown>;
      if (!o.verified) state.verifyNoMatch = (state.verifyNoMatch ?? 0) + 1;
      else {
        const { verified: _v, ...customer } = o;
        state.customer = customer as unknown as NonNullable<typeof state.customer>;
      }
    } else if (tool === "create_escalation_ticket") {
      const { ticketId } = output as { ticketId: string };
      state.escalatedTicketId = ticketId;
      escalatedNow = true;
      const reason = (args as { reason?: unknown } | null)?.reason;
      announceEscalation(ticketId, typeof reason === "string" ? reason : "Escalated by agent");
      toolOutputs.push({ ...(output as object), note: "An escalation ticket is open; a human support agent will follow up." });
      return;
    } else if (tool === "search_policies") {
      const o = output as SearchPoliciesOutput;
      searches.push(o);
      hits.push(...o.results);
      emit({
        type: "retrieval",
        query: (args as { query: string }).query,
        hits: o.results.map(({ text: _text, ...hit }) => hit),
        topScore: o.topScore,
        threshold: o.threshold,
        confident: o.confident,
      });
      span("retrieval", "search_policies", Date.now(), 0, {
        query: (args as { query: string }).query,
        scores: o.results.map((h) => ({ chunkId: h.chunkId, score: h.score })),
        topScore: o.topScore,
        threshold: o.threshold,
        confident: o.confident,
      });
      return;
    }
    toolOutputs.push(output);
  }

  /** One banner per ticket per turn: a model-made ticket followed by a failed check is still one escalation. */
  function announceEscalation(ticketId: string, reason: string) {
    if (announcedTickets.has(ticketId)) return;
    announcedTickets.add(ticketId);
    emit({ type: "escalated", ticketId, reason });
  }

  /** Opens a ticket from code (or reuses this session's), so the model never gets to answer what we can't back. */
  async function escalate(reason: string): Promise<string | null> {
    if (state.escalatedTicketId) {
      escalatedNow = true;
      announceEscalation(state.escalatedTicketId, reason);
      return state.escalatedTicketId;
    }
    const started = Date.now();
    const args = { reason, summary: `Customer asked: "${input.text}". ${reason}.`.slice(0, 2000), priority: "normal" as const };
    const r = await runTool("create_escalation_ticket", args, toolCtx());
    span("tool", "create_escalation_ticket", started, r.durationMs, { args, result: r.ok ? r.output : { error: r.error }, createdBy: "code" });
    if (!r.ok) {
      if (!clientGone()) {
        toolFailed = true;
        emit({ type: "error", code: "tool_failed", message: TOOL_LABELS.create_escalation_ticket.failed, retryable: true });
      }
      return null;
    }
    applyReducers("create_escalation_ticket", args, r.output);
    return state.escalatedTicketId;
  }

  const confidence = (groundingRatio?: number): number | null => {
    const margins = searches.map((s) => clamp01((s.topScore - s.threshold) / (1 - s.threshold)));
    const parts = [margins.length ? Math.max(...margins) : undefined, groundingRatio].filter((n): n is number => n !== undefined);
    return parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : null;
  };
  let finalConfidence: number | null = null;

  const record = (text: string, status: "final" | "retracted", citations: Citation[]) =>
    session.transcript.push({ id: draftId, role: "assistant", text, mode: input.mode, at: Date.now(), status, citations });

  const cited = (text: string): Citation[] => {
    const seen = new Map<string, Citation>();
    for (const h of hits) {
      if (text.includes(`${h.docTitle} › ${h.section}`)) seen.set(h.chunkId, { chunkId: h.chunkId, docTitle: h.docTitle, section: h.section });
    }
    return [...seen.values()];
  };

  try {
    emit({ type: "status", label: "Thinking…" });

    let answered = false;
    steps: for (let step = 0; step < MAX_STEPS; step++) {
      const note = sessionNote(state, { interrupted, retracted, unchecked });
      const message = await modelStep(note);
      if (!message) break;
      // The note was the last thing the model saw before this reply: keep it, or the reply's thinking no longer matches the history.
      // An empty reply saves neither: an empty assistant message would fail every later request.
      if (message.content.length > 0) {
        messages.push(
          { role: "system", content: note },
          { role: "assistant", content: message.content as Anthropic.Beta.BetaContentBlockParam[] },
        );
      }

      const calls = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (calls.length === 0) {
        answered = true;
        break;
      }

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      // Checked before the tools run: a step that already blew the cap must not also spend on tools.
      const overCap = !model.mocked && usage.inputTokens + usage.outputTokens > TURN_TOKEN_CAP;
      let lowConfidence = false;
      for (const [i, call] of calls.entries()) {
        // Nothing may run after a not-confident search, on the last step or past the per-step cap, but every tool_use still needs its tool_result.
        if (overCap) results.push(result(call.id, { error: "turn token limit reached" }, true));
        else if (lowConfidence) results.push(result(call.id, { error: "skipped_escalating" }, true));
        else if (step === MAX_STEPS - 1) results.push(result(call.id, { error: "step limit reached" }, true));
        else if (i >= MAX_TOOL_CALLS_PER_STEP) results.push(result(call.id, { error: "skipped: too many tool calls in one step" }, true));
        else results.push(await execTool(call));
        if (searches.at(-1)?.confident === false && call.name === "search_policies") lowConfidence = true;
      }
      messages.push({ role: "user", content: results });
      if (clientGone()) break;
      if (overCap) {
        fail("turn_limit", "This conversation turn used too much model capacity.", false);
        break;
      }

      if (lowConfidence) {
        const ticketId = await escalate("Low retrieval confidence");
        const text = ticketId ? lowConfidenceText(ticketId) : NO_TICKET;
        finalConfidence = confidence() ?? 0;
        emit({ type: "answer.final", messageId: draftId, text, citations: [], confidence: finalConfidence, grounded: true });
        messages.push({ role: "assistant", content: [{ type: "text", text }] });
        record(text, "final", []);
        break steps;
      }
      if (step === MAX_STEPS - 1) fail("step_limit", "The assistant took too many steps and was stopped.", true);
    }

    if (answered) {
      let draft = stepTexts.filter(Boolean).join("\n\n");
      if (session.state.chaos.hallucinate) {
        draft += HALLUCINATION;
        for (let i = 0; i < HALLUCINATION.length; i += 12) emitDelta(HALLUCINATION.slice(i, i + 12));
      }
      if (!draft.trim()) draft = EMPTY_ANSWER;

      let verdict: GroundingVerdict | null = null;
      let unavailable = false;
      // Only a draft that did nothing and states nothing checkable may skip the check: "I've upgraded your account" has no number in it.
      if (toolRan || hits.length > 0 || hasClaims(draft)) {
        emit({ type: "answer.checking", messageId: draftId });
        const started = Date.now();
        const t0 = performance.now();
        const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(deps.groundingTimeoutMs ?? GROUNDING_TIMEOUT_MS)]);
        // The verified profile and the escalation are evidence too: a later turn may state them without any tool running.
        const toolEvidence = [
          ...(state.customer ? [state.customer] : []),
          ...(state.escalatedTicketId ? [{ escalated: true, ticketId: state.escalatedTicketId }] : []),
          ...toolOutputs,
        ];
        try {
          verdict = await deps.grounding.check(draft, { chunks: hits, toolOutputs: toolEvidence }, signal);
          const groundingCost = verdict.usage ? costUsd(model.model, verdict.usage) : undefined;
          if (verdict.usage) addUsage(verdict.usage, groundingCost!);
          span("guardrail", "grounding", started, Math.round(performance.now() - t0), verdict, verdict.usage ? { usage: verdict.usage, costUsd: groundingCost } : {});
        } catch (err) {
          // Tokens were spent even though the verdict was unusable.
          if (err instanceof ModelError && err.usage) addUsage(err.usage, costUsd(model.model, err.usage));
          if (clientGone()) {
            // The draft may have been streamed but never confirmed: the next turn must not treat it as delivered.
            state.uncheckedAnswer = { reason: "client_left" };
            throw err;
          }
          log.error(err, "grounding check failed");
          unavailable = true;
        }
      }

      if (unavailable) {
        // Not "ungrounded": we just couldn't tell. Withhold the draft, let the user retry, don't escalate.
        emit({ type: "answer.retracted", messageId: draftId, reason: "check_unavailable", replacement: CHECK_UNAVAILABLE });
        record(CHECK_UNAVAILABLE, "retracted", []);
        state.uncheckedAnswer = { reason: "check_unavailable" };
        fail("llm_unavailable", "The answer couldn't be checked right now.", true);
      } else if (!verdict || verdict.grounded) {
        finalConfidence = confidence(verdict?.ratio) ?? 1;
        const citations = cited(draft);
        emit({ type: "answer.final", messageId: draftId, text: draft, citations, confidence: finalConfidence, grounded: true });
        record(draft, "final", citations);
      } else {
        finalConfidence = confidence(verdict.ratio);
        const ticketId = await escalate("Answer failed the grounding check");
        const replacement = ticketId ? retractionText(ticketId) : NO_TICKET;
        emit({ type: "answer.retracted", messageId: draftId, reason: "Not supported by policy", replacement });
        record(replacement, "retracted", []);
        state.retractedAnswer = { reason: "unsupported" };
      }
    }
  } catch (err) {
    if (!clientGone()) {
      log.error(err, "agent turn failed");
      fail("internal", "Something went wrong on our side.", true);
    }
  } finally {
    stopTimer();
    // No model step ran, so the model never saw these: keep them for the next turn.
    if (modelSteps === 0) {
      if (interrupted) state.interruptedAnswer = interrupted;
      if (retracted) state.retractedAnswer = retracted;
      if (unchecked) state.uncheckedAnswer = unchecked;
    }
    session.history = messages;
    try {
      await store.save(session);
    } catch (err) {
      log.error(err, "session save failed");
      fail("internal", "Something went wrong on our side.", true);
    }
    emit({
      type: "turn.finished",
      outcome: terminalError ? "failed" : escalatedNow ? "escalated" : toolFailed ? "failed" : "answered",
      latency: { totalMs: Math.round(performance.now() - startedAt), firstTokenMs: firstTokenAt === null ? null : Math.round(firstTokenAt - startedAt) },
      usage,
      costUsd: cost,
      confidence: finalConfidence,
    });
  }
}

function result(id: string, body: unknown, isError: boolean): Anthropic.Beta.BetaToolResultBlockParam {
  return { type: "tool_result", tool_use_id: id, content: JSON.stringify(body), ...(isError && { is_error: true }) };
}

function finishedLabel(tool: ToolName, r: ToolRunResult): string {
  if (!r.ok) return tool === "issue_refund" ? "Couldn't confirm the refund" : TOOL_LABELS[tool].failed;
  // A denial is a successful call with a "no" answer: don't tell the customer it was processed.
  if (tool === "issue_refund" && (r.output as { status?: string }).status === "denied") return "Refund denied";
  return TOOL_LABELS[tool].done;
}
