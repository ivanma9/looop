import type { AgentEventOf, Mode } from "@looop/shared";
import { API_BASE } from "./api";
import { streamTurn, TurnHttpError } from "./sse";
import type { ConsoleAction } from "./turn-reducer";
import type { SpokenAnswer } from "./voice/types";

const RATE_LIMIT_FALLBACK_MS = 5_000;
/** Silence (pings count as sound) after which the console says the agent is taking a while. */
export const SLOW_AFTER_MS = 10_000;
/** Silence after which the request is abandoned and reported as a lost connection. */
export const GIVE_UP_AFTER_MS = 60_000;

export interface TurnRun {
  /** What a voice agent should say; null when the turn produced no answer. */
  answer: SpokenAnswer | null;
  /** The server sent turn.finished. */
  finished: boolean;
}

interface RunTurnOptions {
  sessionId: string;
  text: string;
  mode: Mode;
  /** Voice only: when the customer stopped talking. */
  speechEndedAt?: number;
  dispatch: (action: ConsoleAction) => void;
  signal?: AbortSignal;
  stream?: typeof streamTurn;
  now?: () => number;
}

let localMessages = 0;

const isAbort = (error: unknown) => (error as { name?: string } | null)?.name === "AbortError";

/** Sends one user message and feeds the server's event stream into the console, whatever goes wrong on the way. */
export async function runTurn({
  sessionId,
  text,
  mode,
  speechEndedAt,
  dispatch,
  signal,
  stream = streamTurn,
  now = Date.now,
}: RunTurnOptions): Promise<TurnRun> {
  const localId = `local-${++localMessages}`;
  dispatch({ type: "user.submitted", localId, text, mode, at: now(), speechEndedAt });

  let answer: SpokenAnswer | null = null;
  let ticketId: string | null = null;
  let finished = false;
  let turnId: string | null = null;
  let started = false;
  let lastError: AgentEventOf<"error"> | null = null;

  // The caller's signal and the inactivity watchdog both end the request; only the watchdog's counts as a lost connection.
  const link = new AbortController();
  const forward = () => link.abort();
  if (signal?.aborted) link.abort();
  else signal?.addEventListener("abort", forward, { once: true });

  let slow = false;
  let timedOut = false;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let giveUpTimer: ReturnType<typeof setTimeout> | undefined;
  const armGiveUp = () => {
    clearTimeout(giveUpTimer);
    giveUpTimer = setTimeout(() => {
      timedOut = true;
      link.abort();
    }, GIVE_UP_AFTER_MS);
  };
  /** Real data arrived: nothing is slow any more. */
  const touch = () => {
    clearTimeout(slowTimer);
    if (slow) {
      slow = false;
      dispatch({ type: "turn.slow", slow: false });
    }
    slowTimer = setTimeout(() => {
      slow = true;
      dispatch({ type: "turn.slow", slow: true });
    }, SLOW_AFTER_MS);
    armGiveUp();
  };
  touch();

  try {
    for await (const event of stream(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/turns`, { text, mode }, { signal: link.signal, onActivity: armGiveUp })) {
      touch();
      turnId ??= event.turnId;
      if (event.type === "turn.started") started = true;
      else if (event.type === "error") lastError = event;
      // Server and browser clocks can disagree; retry countdowns must run on this machine's clock.
      dispatch({ type: "agent.event", event: event.type === "error" ? { ...event, at: now() } : event });

      if (event.type === "answer.final") answer = { messageId: event.messageId, text: event.text };
      else if (event.type === "answer.retracted") answer = { messageId: event.messageId, text: event.replacement };
      else if (event.type === "escalated") ticketId = event.ticketId;
      else if (event.type === "turn.finished") finished = true;
    }
  } catch (error) {
    // After turn.finished there is nothing left to lose: a late abort or network error changes nothing.
    if (finished) return { answer, finished };
    if (timedOut) dispatch({ type: "connection.lost", at: now(), turnId, localId });
    else if (isAbort(error)) dispatch({ type: "request.aborted", turnId, localId });
    else dispatch(failureFor(error, now(), turnId, localId));
    return { answer: null, finished: false };
  } finally {
    clearTimeout(slowTimer);
    clearTimeout(giveUpTimer);
    signal?.removeEventListener("abort", forward);
  }

  if (!started) {
    // Without turn.started the console has no turn to close, so turn.finished alone would leave it busy.
    dispatch({
      type: "request.failed",
      localId,
      notice: lastError
        ? { code: lastError.code, message: lastError.message, retryable: lastError.retryable, retryAfterMs: lastError.retryAfterMs, at: now() }
        : { code: "connection_lost", message: "", retryable: true, at: now() },
    });
    return { answer: null, finished };
  }
  if (!finished) dispatch({ type: "connection.lost", at: now(), turnId, localId });
  // An escalation may carry no model text; a voice agent still needs something to say.
  return { answer: answer ?? (ticketId ? escalationAnnouncement(ticketId) : null), finished };
}

const escalationAnnouncement = (ticketId: string): SpokenAnswer => ({
  messageId: null,
  text: `I've passed this to a human. Your ticket number is ${ticketId}.`,
});

function failureFor(error: unknown, at: number, turnId: string | null, localId: string): ConsoleAction {
  if (!(error instanceof TurnHttpError)) return { type: "connection.lost", at, turnId, localId };

  const message = error.body?.message;
  if (error.status === 429 && error.body?.error === "budget_exhausted") {
    return failed(localId, { code: "budget_exhausted", message: message ?? "", retryable: false, at });
  }
  if (error.status === 429) {
    return failed(localId, {
      code: "rate_limited",
      message: message ?? "",
      retryable: true,
      retryAfterMs: error.retryAfterMs ?? RATE_LIMIT_FALLBACK_MS,
      at,
    });
  }
  if (error.status === 404) {
    return failed(localId, { code: "session_missing", message: "", retryable: false, at });
  }
  return failed(localId, { code: "internal", message: message ?? "", retryable: error.status >= 500, at });
}

const failed = (localId: string, notice: Extract<ConsoleAction, { type: "request.failed" }>["notice"]): ConsoleAction => ({
  type: "request.failed",
  localId,
  notice,
});
