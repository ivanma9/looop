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
  /** A message has been sent and its turn has not finished or failed yet. */
  busy: boolean;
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
  | { type: "user.submitted"; localId: string; text: string; mode: Mode; at: number }
  | { type: "request.failed"; notice: NoticeInput }
  | { type: "connection.lost"; at: number }
  | { type: "notice.dismissed" }
  | { type: "session.hydrated"; view: SessionView }
  | { type: "session.reset" }
  | { type: "voice.user"; text: string | null }
  | { type: "voice.agent"; speaking: { messageId: string | null; text: string } | null }
  | { type: "voice.interrupted"; messageId: string; spokenText: string }
  /** Voice went quiet or was switched off: nothing may stay hidden. */
  | { type: "voice.settled" };

export const initialConsoleState: ConsoleState = {
  messages: [],
  turns: [],
  busy: false,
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

    case "user.submitted":
      return {
        ...state,
        busy: true,
        notice: null,
        announcement: "Message sent.",
        messages: [
          ...state.messages,
          newMessage({ id: action.localId, role: "user", text: action.text, mode: action.mode, at: action.at, pending: true }),
        ],
      };

    case "request.failed":
      return failRequest(state, action.notice);

    case "connection.lost": {
      const closed = state.turns.reduce((acc, t) => (t.status === "running" ? closeTurn(acc, t.id, null) : acc), state);
      return failRequest(closed, {
        code: "connection_lost",
        message: "",
        retryable: true,
        at: action.at,
      });
    }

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

    case "voice.settled":
      return {
        ...state,
        messages: state.messages.map((m) => (m.withheld ? { ...m, withheld: false } : m)),
        voice: { user: null, agent: null },
      };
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
      return announce(
        upsertAssistant(state, turn, event, (m) => ({ ...m, status: "checking" })),
        "Checking the answer against policy.",
      );

    case "answer.final":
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
      return announce(
        upsertAssistant(state, turn, event, (m) => ({
          ...m,
          text: event.replacement,
          status: "retracted",
          retraction: { reason: event.reason, draft: m.text },
        })),
        `Reply retracted: ${event.reason}. ${truncate(event.replacement, 300)}`,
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
        ...closed,
        busy: false,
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
      : state.messages.map((m, i) => (i === optimistic ? { ...confirmed, key: m.key } : m));

  return { ...state, messages, turns: [...state.turns, turn], busy: true, notice: null, announcement: "Working on your request." };
}

function failRequest(state: ConsoleState, input: NoticeInput): ConsoleState {
  return {
    ...state,
    busy: false,
    // An error the server already reported for this turn is more specific than the transport-level one.
    notice: state.notice && input.code === "connection_lost" ? state.notice : buildNotice(input),
    messages: state.messages.map((m) => (m.pending ? { ...m, pending: false } : m)),
  };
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
    messages: state.messages.map((m) =>
      m.turnId === turnId && m.role === "assistant" && (m.status === "draft" || m.status === "checking")
        ? { ...m, status: "failed" }
        : m,
    ),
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
    // A spoken answer is revealed as it is spoken, not before.
    withheld: turn.mode === "voice",
  });
  return { ...state, messages: [...state.messages, update(fresh)] };
}
