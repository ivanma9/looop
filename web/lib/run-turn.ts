import type { Mode } from "@looop/shared";
import { API_BASE } from "./api";
import { streamTurn, TurnHttpError } from "./sse";
import type { ConsoleAction } from "./turn-reducer";
import type { SpokenAnswer } from "./voice/types";

const RATE_LIMIT_FALLBACK_MS = 5_000;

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
  dispatch: (action: ConsoleAction) => void;
  signal?: AbortSignal;
  stream?: typeof streamTurn;
  now?: () => number;
}

let localMessages = 0;

/** Sends one user message and feeds the server's event stream into the console, whatever goes wrong on the way. */
export async function runTurn({
  sessionId,
  text,
  mode,
  dispatch,
  signal,
  stream = streamTurn,
  now = Date.now,
}: RunTurnOptions): Promise<TurnRun> {
  dispatch({ type: "user.submitted", localId: `local-${++localMessages}`, text, mode, at: now() });

  let answer: SpokenAnswer | null = null;
  let ticketId: string | null = null;
  let finished = false;

  try {
    for await (const event of stream(`${API_BASE}/api/sessions/${sessionId}/turns`, { text, mode }, { signal })) {
      // Server and browser clocks can disagree; retry countdowns must run on this machine's clock.
      dispatch({ type: "agent.event", event: event.type === "error" ? { ...event, at: now() } : event });

      if (event.type === "answer.final") answer = { messageId: event.messageId, text: event.text };
      else if (event.type === "answer.retracted") answer = { messageId: event.messageId, text: event.replacement };
      else if (event.type === "escalated") ticketId = event.ticketId;
      else if (event.type === "turn.finished") finished = true;
    }
  } catch (error) {
    if ((error as { name?: string } | null)?.name === "AbortError") return { answer, finished };
    dispatch(failureFor(error, now()));
    return { answer: null, finished: false };
  }

  if (!finished) dispatch({ type: "connection.lost", at: now() });
  // An escalation may carry no model text; a voice agent still needs something to say.
  return { answer: answer ?? (ticketId ? escalationAnnouncement(ticketId) : null), finished };
}

const escalationAnnouncement = (ticketId: string): SpokenAnswer => ({
  messageId: null,
  text: `I've passed this to a human. Your ticket number is ${ticketId}.`,
});

function failureFor(error: unknown, at: number): ConsoleAction {
  if (!(error instanceof TurnHttpError)) return { type: "connection.lost", at };

  const message = error.body?.message;
  if (error.status === 429 && error.body?.error === "budget_exhausted") {
    return failed({ code: "budget_exhausted", message: message ?? "", retryable: false, at });
  }
  if (error.status === 429) {
    return failed({
      code: "rate_limited",
      message: message ?? "",
      retryable: true,
      retryAfterMs: error.retryAfterMs ?? RATE_LIMIT_FALLBACK_MS,
      at,
    });
  }
  if (error.status === 404) {
    return failed({ code: "session_missing", message: "", retryable: false, at });
  }
  return failed({ code: "internal", message: message ?? "", retryable: error.status >= 500, at });
}

const failed = (notice: Extract<ConsoleAction, { type: "request.failed" }>["notice"]): ConsoleAction => ({
  type: "request.failed",
  notice,
});
