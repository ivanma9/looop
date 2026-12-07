import { InterruptBody, type Mode } from "@looop/shared";
import { countWords } from "./voice/speech";
import { runTurn } from "./run-turn";
import type { streamTurn } from "./sse";
import type { ConsoleAction } from "./turn-reducer";
import type { SpokenAnswer, VoiceTurnMeta } from "./voice/types";

const MAX_WORDS = InterruptBody.shape.wordsHeard.maxValue ?? 2_000;

export interface CoordinatorDeps {
  getSessionId: () => string | null;
  dispatch: (action: ConsoleAction) => void;
  interrupt: (sessionId: string, body: InterruptBody) => Promise<unknown>;
  stream?: typeof streamTurn;
}

/**
 * The rules that tie the console to a voice transport, kept free of React so they can be tested directly:
 * one turn at a time, a newer utterance supersedes the turn in flight, Stop aborts it, a retry goes where
 * the failed message came from, and the server hears what the customer actually heard.
 * (Which voice answers stay hidden is the reducer's call: it follows `voiceLive`.)
 */
export function createCoordinator({ getSessionId, dispatch, interrupt, stream }: CoordinatorDeps) {
  // One controller per running turn, so aborting one never cancels a sibling.
  const running = new Set<AbortController>();
  let last: { text: string; mode: Mode } | null = null;

  const abortRunning = () => {
    for (const controller of running) controller.abort();
    running.clear();
  };

  async function send(text: string, mode: Mode, meta?: VoiceTurnMeta): Promise<SpokenAnswer | null> {
    const message = text.trim();
    const sessionId = getSessionId();
    if (!sessionId || !message) return null;
    if (running.size > 0) {
      if (mode === "text") return null;
      abortRunning();
    }

    last = { text: message, mode };
    const controller = new AbortController();
    running.add(controller);
    try {
      const { answer } = await runTurn({ sessionId, text: message, mode, speechEndedAt: meta?.speechEndedAt, dispatch, signal: controller.signal, stream });
      return answer;
    } finally {
      running.delete(controller);
    }
  }

  return {
    send,

    /** Resends the last message: through the live voice agent if it was spoken and one is up, otherwise as text. */
    retry(say: ((text: string) => void) | null) {
      if (!last || running.size > 0) return;
      if (last.mode === "voice" && say) say(last.text);
      else void send(last.text, "text");
    },

    /** The Stop button, a new session or unmount: whatever runs is abandoned. */
    stop: abortRunning,

    /** Barge-in: what the customer heard replaces the full answer in the thread; the server cuts its own copy by word count. */
    reportInterrupt(messageId: string, spokenText: string) {
      dispatch({ type: "voice.interrupted", messageId, spokenText });
      const sessionId = getSessionId();
      if (!sessionId) return;
      interrupt(sessionId, { messageId, wordsHeard: Math.min(countWords(spokenText), MAX_WORDS) }).catch((error: unknown) =>
        console.warn("Could not tell the server what was heard:", error),
      );
    },
  };
}
