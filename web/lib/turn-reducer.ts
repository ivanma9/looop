import {
  TOOL_LABELS,
  VerifyCustomerOutput,
  type AgentEvent,
  type AgentEventOf,
  type Citation,
  type ErrorCode,
  type Mode,
  type SessionView,
  type SpanKind,
  type ToolName,
  type Usage,
} from "@looop/shared";

// --- View model --------------------------------------------------------------

export type MessageStatus = "draft" | "checking" | "final" | "retracted" | "interrupted" | "failed";

export interface ChatMessage {
  id: string;
  /** Stable React key: unlike `id`, it does not change when the server confirms a pending message. */
  key: string;
  role: "user" | "assistant";
  text: string;
  mode: Mode;
  at: number;
  status: MessageStatus;
  citations: Citation[];
  confidence: number | null;
  /** False when the answer was not backed by policy; the bubble must not claim it was checked. */
  grounded: boolean;
  /** What the grounding check pulled, and why. */
  retraction: { reason: string; draft: string } | null;
  turnId: string | null;
  /** A user message shown before the server confirms the turn. */
  pending: boolean;
  /** A voice answer that must not be shown before the agent speaks it. */
  withheld: boolean;
  /** Arrived during this page's lifetime, as opposed to restored from the server. */
  fresh: boolean;
  /** Voice only: when the customer stopped talking, the origin of the "speech end → first audio" metric. */
  speechEndedAt: number | null;
}

export type StepStatus = "running" | "done" | "failed";

export interface Step {
  callId: string;
  tool: ToolName;
  label: string;
  status: StepStatus;
  startedAt: number;
  durationMs: number | null;
  attempts: number | null;
  error: string | null;
  input: unknown;
  output: unknown;
}

export interface RetrievalSummary {
  query: string;
  hits: { chunkId: string; docId: string; docTitle: string; section: string; score: number }[];
  topScore: number;
  threshold: number;
  confident: boolean;
}

export interface TraceSpan {
  spanId: string;
  kind: SpanKind;
  name: string;
  startedAt: number;
  durationMs: number;
  usage: Usage | null;
  costUsd: number | null;
  detail: unknown;
}

export interface TurnMetrics {
  totalMs: number;
  firstTokenMs: number | null;
  usage: Usage;
  costUsd: number;
  confidence: number | null;
  outcome: "answered" | "escalated" | "failed";
}

export interface Turn {
  id: string;
  mode: Mode;
  userText: string;
  startedAt: number;
  status: "running" | "finished";
  statusLabel: string | null;
  steps: Step[];
  retrieval: RetrievalSummary | null;
  spans: TraceSpan[];
  metrics: TurnMetrics | null;
  /** Voice only: links the turn to `ConsoleState.voiceLatency`. */
  speechEndedAt: number | null;
}

/** Milliseconds from the end of the customer's speech to the first sound of each kind of agent audio. */
export interface VoiceLatency {
  fillerMs: number | null;
  answerMs: number | null;
}

const CHECK_UNAVAILABLE = "check_unavailable";

/** Headline for a withdrawn answer: a draft that could not be checked is not one that failed the check. */
export function retractionLabel(reason: string | undefined): string {
  return reason === CHECK_UNAVAILABLE ? "Not shown: couldn't double-check this answer" : "Retracted: not supported by policy";
}

/** What the customer waited before hearing anything: the filler if there was one, else the answer. */
export function firstAudioMs(latency: VoiceLatency | undefined): number | null {
  const heard = [latency?.fillerMs, latency?.answerMs].filter((ms): ms is number => typeof ms === "number");
  return heard.length === 0 ? null : Math.min(...heard);
}

export type NoticeCode = ErrorCode | "connection_lost" | "session_missing" | "voice_unavailable";

export interface Notice {
  code: NoticeCode;
  message: string;
  retryable: boolean;
  retryAfterMs: number | null;
  /** `at + retryAfterMs`: when a rate-limited request may be sent again. */
  retryAt: number | null;
  at: number;
}

export type NoticeInput = Omit<Notice, "retryAfterMs" | "retryAt"> & { retryAfterMs?: number | null };

export interface Escalation {
  ticketId: string;
  reason: string;
}

export type SessionCustomer = NonNullable<SessionView["customer"]>;

export interface SessionTotals {
  turns: number;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  /** True when any turn's token counts were estimated (mocked model). */
  estimated: boolean;
}

export interface ConsoleState {
  messages: ChatMessage[];
  turns: Turn[];
  /** A message has been sent and its turn has not finished or failed yet (`inflight > 0`). */
  busy: boolean;
  /** Requests started and not yet finished, failed or aborted; a counter so one turn ending cannot free another. */
  inflight: number;
  /** The running turn has sent nothing for a while. */
  slow: boolean;
  /** A live voice transport owns voice turns: it will speak their answers, so they are held back until then. */
  voiceLive: boolean;
  /** Keyed by `Turn.speechEndedAt`. Kept apart from turns because audio can start before turn.started arrives. */
  voiceLatency: Record<number, VoiceLatency>;
  escalation: Escalation | null;
  customer: SessionCustomer | null;
  notice: Notice | null;
  /** Plain text for the aria-live region. */
  announcement: string;
  totals: SessionTotals;
  /** Live captions while someone is "speaking" in voice mode. */
  voice: { user: string | null; agent: { messageId: string | null; text: string } | null };
}

export type ConsoleAction =
  | { type: "agent.event"; event: AgentEvent }
  | { type: "user.submitted"; localId: string; text: string; mode: Mode; at: number; speechEndedAt?: number }
  /** A turn request failed (`localId` is its optimistic message); for anything else that is not a turn (fault injection, voice) use notice.shown. */
  | { type: "request.failed"; localId: string; notice: NoticeInput }
  /** The stream ended or died without turn.finished; `turnId` is the turn it was carrying, if it got that far. */
  | { type: "connection.lost"; at: number; turnId: string | null; localId: string }
  /** The caller gave up on a request (Stop, a newer utterance, unmount). */
  | { type: "request.aborted"; turnId: string | null; localId: string }
  | { type: "turn.slow"; slow: boolean }
  | { type: "notice.shown"; notice: NoticeInput }
  | { type: "notice.dismissed" }
  | { type: "session.hydrated"; view: SessionView }
  | { type: "session.reset" }
  | { type: "voice.user"; text: string | null }
  | { type: "voice.agent"; speaking: { messageId: string | null; text: string } | null }
  | { type: "voice.interrupted"; messageId: string; spokenText: string }
  /** The agent finished speaking this answer: show it even if no caption ever did. */
  | { type: "voice.spoken"; messageId: string }
  /** A voice transport is up and will speak voice answers. */
  | { type: "voice.live" }
  /** Voice went quiet or was switched off: nothing may stay hidden. */
  | { type: "voice.settled" }
  | { type: "voice.latency"; speechEndedAt: number; kind: "filler" | "answer"; at: number };

export const initialConsoleState: ConsoleState = {
  messages: [],
  turns: [],
  busy: false,
  inflight: 0,
  slow: false,
  voiceLive: false,
  voiceLatency: {},
  escalation: null,
  customer: null,
  notice: null,
  announcement: "",
  totals: { turns: 0, totalMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, estimated: false },
  voice: { user: null, agent: null },
};

// --- Reducer -----------------------------------------------------------------

export function consoleReducer(state: ConsoleState, action: ConsoleAction): ConsoleState {
  switch (action.type) {
    case "agent.event":
      return applyEvent(state, action.event);

    case "user.submitted": {
      const speechEndedAt = action.speechEndedAt ?? null;
      // A retry of a message that never reached the server revives its bubble instead of stacking a second one.
      const last = state.messages.at(-1);
      const revive = last?.role === "user" && last.status === "failed" && last.turnId === null && last.text === action.text;
      const messages = revive
        ? state.messages.map((m) => (m === last ? { ...m, id: action.localId, pending: true, status: "final" as const, mode: action.mode, at: action.at, speechEndedAt } : m))
        : [
            ...state.messages,
            newMessage({ id: action.localId, role: "user", text: action.text, mode: action.mode, at: action.at, pending: true, speechEndedAt }),
          ];
      return { ...state, inflight: state.inflight + 1, busy: true, notice: null, announcement: "Message sent.", messages };
    }

    case "request.failed":
      return failRequest(state, action.localId, action.notice);

    case "connection.lost":
      return failRequest(action.turnId ? closeTurn(state, action.turnId, null) : state, action.localId, {
        code: "connection_lost",
        message: "",
        retryable: true,
        at: action.at,
      });

    case "request.aborted":
      return endRequest(action.turnId ? closeTurn(state, action.turnId, null) : state, action.localId);

    case "turn.slow":
      return { ...state, slow: action.slow };

    case "notice.shown":
      return { ...state, notice: buildNotice(action.notice) };

    case "notice.dismissed":
      return { ...state, notice: null };

    case "session.hydrated":
      return hydrate(action.view);

    case "session.reset":
      return initialConsoleState;

    case "voice.user":
      return { ...state, voice: { ...state.voice, user: action.text } };

    case "voice.agent": {
      const spoken = action.speaking?.messageId;
      const next = spoken ? updateMessage(state, spoken, (m) => ({ ...m, withheld: false })) : state;
      return { ...next, voice: { ...next.voice, agent: action.speaking } };
    }

    case "voice.spoken":
      return updateMessage(state, action.messageId, (m) => ({ ...m, withheld: false }));

    case "voice.interrupted":
      return {
        ...updateMessage(state, action.messageId, (m) => ({
          ...m,
          text: action.spokenText,
          status: "interrupted",
          withheld: false,
        })),
        voice: { ...state.voice, agent: null },
      };

    case "voice.live":
      return { ...state, voiceLive: true };

    case "voice.settled":
      return {
        ...state,
        voiceLive: false,
        messages: state.messages.map((m) => (m.withheld ? { ...m, withheld: false } : m)),
        voice: { user: null, agent: null },
      };

    case "voice.latency": {
      const key = action.kind === "filler" ? "fillerMs" : "answerMs";
      const known = state.voiceLatency[action.speechEndedAt] ?? { fillerMs: null, answerMs: null };
      if (known[key] !== null) return state;
      const ms = Math.max(0, action.at - action.speechEndedAt);
      return { ...state, voiceLatency: { ...state.voiceLatency, [action.speechEndedAt]: { ...known, [key]: ms } } };
    }
  }
}

/** Folds one server event into the UI model. Pure: same input, same output, no clock reads. */
export function applyEvent(state: ConsoleState, event: AgentEvent): ConsoleState {
  if (event.type === "turn.started") return startTurn(state, event);

  const turn = state.turns.find((t) => t.id === event.turnId);
  // Late or foreign events (another tab's turn, a stream that outlived turn.finished) must not mutate history.
  if (!turn || turn.status === "finished") return state;

  switch (event.type) {
    case "status":
      return announce(updateTurn(state, turn.id, (t) => ({ ...t, statusLabel: event.label })), event.label);

    case "tool.started": {
      if (turn.steps.some((s) => s.callId === event.callId)) return state;
      const step: Step = {
        callId: event.callId,
        tool: event.tool,
        label: event.label || TOOL_LABELS[event.tool].running,
        status: "running",
        startedAt: event.at,
        durationMs: null,
        attempts: null,
        error: null,
        input: event.input,
        output: undefined,
      };
      return announce(updateTurn(state, turn.id, (t) => ({ ...t, statusLabel: step.label, steps: [...t.steps, step] })), step.label);
    }

    case "tool.finished": {
      const outcome = event.ok ? "done" : "failed";
      const label = event.label || TOOL_LABELS[event.tool][outcome];
      const finishedStep = (base: Step): Step => ({
        ...base,
        label,
        status: outcome,
        durationMs: event.durationMs,
        attempts: event.attempts,
        error: event.error ?? null,
        output: event.output,
      });
      const known = turn.steps.some((s) => s.callId === event.callId);
      const next = updateTurn(state, turn.id, (t) => ({
        ...t,
        statusLabel: label,
        steps: known
          ? t.steps.map((s) => (s.callId === event.callId ? finishedStep(s) : s))
          : [...t.steps, finishedStep(runningStep(event))],
      }));
      return announce({ ...next, customer: verifiedCustomer(event) ?? next.customer }, label);
    }

    case "retrieval": {
      const retrieval: RetrievalSummary = {
        query: event.query,
        hits: event.hits,
        topScore: event.topScore,
        threshold: event.threshold,
        confident: event.confident,
      };
      return announce(
        updateTurn(state, turn.id, (t) => ({ ...t, retrieval })),
        event.confident ? "Found a relevant policy." : "No policy matched with enough confidence.",
      );
    }

    case "answer.delta": {
      const existing = state.messages.find((m) => m.id === event.messageId);
      if (existing && existing.status !== "draft") return state;
      return upsertAssistant(state, turn, event, (m) => ({ ...m, text: m.text + event.text, status: "draft" }));
    }

    case "answer.checking":
      if (isSettled(state, event.messageId)) return state;
      return announce(
        upsertAssistant(state, turn, event, (m) => ({ ...m, status: "checking" })),
        "Checking the answer against policy.",
      );

    case "answer.final":
      if (isSettled(state, event.messageId)) return state;
      return announce(
        upsertAssistant(state, turn, event, (m) => ({
          ...m,
          text: event.text,
          status: "final",
          citations: event.citations,
          confidence: event.confidence,
          grounded: event.grounded,
        })),
        `Reply: ${truncate(event.text, 400)}`,
      );

    case "answer.retracted":
      if (isSettled(state, event.messageId)) return state;
      return announce(
        upsertAssistant(state, turn, event, (m) => ({
          ...m,
          text: event.replacement,
          status: "retracted",
          retraction: { reason: event.reason, draft: m.text },
        })),
        `${event.reason === CHECK_UNAVAILABLE ? "Reply not shown: couldn't double-check this answer" : `Reply retracted: ${event.reason}`}. ${truncate(event.replacement, 300)}`,
      );

    case "escalated":
      return announce(
        { ...state, escalation: { ticketId: event.ticketId, reason: event.reason } },
        `Escalated to a human. Ticket ${event.ticketId}.`,
      );

    case "error":
      // The notice is a role="alert"; announcing the message here as well would read it twice.
      return {
        ...state,
        notice: buildNotice({
          code: event.code,
          message: event.message,
          retryable: event.retryable,
          retryAfterMs: event.retryAfterMs,
          at: event.at,
        }),
      };

    case "trace.span": {
      if (turn.spans.some((existing) => existing.spanId === event.spanId)) return state;
      const span: TraceSpan = {
        spanId: event.spanId,
        kind: event.kind,
        name: event.name,
        startedAt: event.startedAt,
        durationMs: event.durationMs,
        usage: event.usage ?? null,
        costUsd: event.costUsd ?? null,
        detail: event.detail,
      };
      return updateTurn(state, turn.id, (t) => ({ ...t, spans: [...t.spans, span] }));
    }

    case "turn.finished": {
      const metrics: TurnMetrics = {
        totalMs: event.latency.totalMs,
        firstTokenMs: event.latency.firstTokenMs,
        usage: event.usage,
        costUsd: event.costUsd,
        confidence: event.confidence,
        outcome: event.outcome,
      };
      const closed = closeTurn(state, turn.id, metrics);
      const t = state.totals;
      return {
        ...settleOne(closed),
        // Safety net: only an answer a live transport is about to speak may stay hidden once the turn is over.
        messages: closed.messages.map((m) =>
          m.turnId === turn.id && m.withheld && !(state.voiceLive && (m.status === "final" || m.status === "retracted"))
            ? { ...m, withheld: false }
            : m,
        ),
        totals: {
          turns: t.turns + 1,
          totalMs: t.totalMs + metrics.totalMs,
          inputTokens: t.inputTokens + event.usage.inputTokens,
          outputTokens: t.outputTokens + event.usage.outputTokens,
          cacheReadTokens: t.cacheReadTokens + event.usage.cacheReadTokens,
          costUsd: t.costUsd + event.costUsd,
          estimated: t.estimated || event.usage.estimated,
        },
      };
    }
  }
}

// --- Helpers -----------------------------------------------------------------

function newMessage(init: Pick<ChatMessage, "id" | "role" | "text" | "mode" | "at"> & Partial<ChatMessage>): ChatMessage {
  return {
    key: init.id,
    status: "final",
    citations: [],
    confidence: null,
    grounded: true,
    retraction: null,
    turnId: null,
    pending: false,
    withheld: false,
    fresh: true,
    speechEndedAt: null,
    ...init,
  };
}

function startTurn(state: ConsoleState, event: AgentEventOf<"turn.started">): ConsoleState {
  if (state.turns.some((t) => t.id === event.turnId)) return state;

  const turn: Turn = {
    id: event.turnId,
    mode: event.mode,
    userText: event.userText,
    startedAt: event.at,
    status: "running",
    statusLabel: null,
    steps: [],
    retrieval: null,
    spans: [],
    metrics: null,
    speechEndedAt: null,
  };
  const confirmed = newMessage({
    id: event.userMessageId,
    role: "user",
    text: event.userText,
    mode: event.mode,
    at: event.at,
    turnId: event.turnId,
  });
  // Swap the optimistic bubble for the confirmed one so the thread never shows the same message twice.
  const optimistic = state.messages.findLastIndex((m) => m.pending && m.role === "user" && m.text === event.userText);
  const messages =
    optimistic === -1
      ? [...state.messages, confirmed]
      : state.messages.map((m, i) => (i === optimistic ? { ...confirmed, key: m.key, speechEndedAt: m.speechEndedAt } : m));
  turn.speechEndedAt = optimistic === -1 ? null : state.messages[optimistic].speechEndedAt;

  return { ...state, messages, turns: [...state.turns, turn], notice: null, announcement: "Working on your request." };
}

/** One request is over. The counter, not a flag, decides `busy`, so a turn ending cannot free another that still runs. */
function settleOne(state: ConsoleState): ConsoleState {
  const inflight = Math.max(0, state.inflight - 1);
  return { ...state, inflight, busy: inflight > 0, slow: false };
}

/** A request ended without a verdict from the server: its own message, if still unconfirmed, is marked "Not sent". A newer pending message is not its to touch. */
function endRequest(state: ConsoleState, localId: string): ConsoleState {
  const ended = settleOne(state);
  return { ...ended, messages: ended.messages.map((m) => (m.pending && m.id === localId ? { ...m, pending: false, status: "failed" } : m)) };
}

function failRequest(state: ConsoleState, localId: string, input: NoticeInput): ConsoleState {
  return {
    ...endRequest(state, localId),
    // An error the server already reported for this turn is more specific than the transport-level one.
    notice: state.notice && input.code === "connection_lost" ? state.notice : buildNotice(input),
  };
}

/** An answer that reached a final state must not be rewritten by a stray or duplicated event. */
function isSettled(state: ConsoleState, messageId: string): boolean {
  const status = state.messages.find((m) => m.id === messageId)?.status;
  return status === "final" || status === "retracted" || status === "interrupted";
}

function buildNotice(input: NoticeInput): Notice {
  const retryAfterMs = input.retryAfterMs ?? null;
  return { ...input, retryAfterMs, retryAt: retryAfterMs === null ? null : input.at + retryAfterMs };
}

/** Ends a turn: no spinner may keep spinning and no unchecked draft may pass for an answer. */
function closeTurn(state: ConsoleState, turnId: string, metrics: TurnMetrics | null): ConsoleState {
  return {
    ...state,
    turns: state.turns.map((t) =>
      t.id !== turnId
        ? t
        : {
            ...t,
            status: "finished",
            metrics,
            steps: t.steps.map((s) => (s.status === "running" ? { ...s, status: "failed", error: s.error ?? "Did not finish" } : s)),
          },
    ),
    messages: state.messages.map((m) => {
      if (m.turnId !== turnId || m.role !== "assistant") return m;
      const unchecked = m.status === "draft" || m.status === "checking";
      // A turn cut off without its totals will never reach the transport, so nothing of it may stay hidden.
      return unchecked || (metrics === null && m.withheld) ? { ...m, status: unchecked ? "failed" : m.status, withheld: false } : m;
    }),
  };
}

function hydrate(view: SessionView): ConsoleState {
  return {
    ...initialConsoleState,
    customer: view.customer,
    escalation: view.escalatedTicketId ? { ticketId: view.escalatedTicketId, reason: "" } : null,
    messages: view.transcript.map((m) =>
      newMessage({ id: m.id, role: m.role, text: m.text, mode: m.mode, at: m.at, status: m.status, citations: m.citations, fresh: false }),
    ),
  };
}

function runningStep(event: AgentEventOf<"tool.finished">): Step {
  return {
    callId: event.callId,
    tool: event.tool,
    label: event.label,
    status: "running",
    startedAt: event.at,
    durationMs: null,
    attempts: null,
    error: null,
    input: undefined,
    output: undefined,
  };
}

function verifiedCustomer(event: AgentEventOf<"tool.finished">): SessionCustomer | null {
  if (event.tool !== "verify_customer" || !event.ok) return null;
  const parsed = VerifyCustomerOutput.safeParse(event.output);
  if (!parsed.success || !parsed.data.verified) return null;
  const { customerId, name, tier, contractStatus } = parsed.data;
  return { customerId, name, tier, contractStatus };
}

const announce = (state: ConsoleState, announcement: string): ConsoleState => ({ ...state, announcement });

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

function updateTurn(state: ConsoleState, turnId: string, update: (turn: Turn) => Turn): ConsoleState {
  return { ...state, turns: state.turns.map((t) => (t.id === turnId ? update(t) : t)) };
}

function updateMessage(state: ConsoleState, id: string, update: (message: ChatMessage) => ChatMessage): ConsoleState {
  return { ...state, messages: state.messages.map((m) => (m.id === id ? update(m) : m)) };
}

function upsertAssistant(
  state: ConsoleState,
  turn: Turn,
  event: { messageId: string; at: number },
  update: (message: ChatMessage) => ChatMessage,
): ConsoleState {
  if (state.messages.some((m) => m.id === event.messageId)) return updateMessage(state, event.messageId, update);
  const fresh = newMessage({
    id: event.messageId,
    role: "assistant",
    text: "",
    mode: turn.mode,
    at: event.at,
    status: "draft",
    turnId: turn.id,
    // A spoken answer is revealed as it is spoken, not before: but only while a live transport will speak it.
    withheld: turn.mode === "voice" && state.voiceLive,
  });
  return { ...state, messages: [...state.messages, update(fresh)] };
}
