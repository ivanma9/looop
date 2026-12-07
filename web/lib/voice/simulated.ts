import { createEmitter } from "./emitter";
import { countWords, speechDurationMs, speechLevel, spokenPrefix, wordsHeard } from "./speech";
import type { VoiceBridge, VoiceEvents, VoiceState, VoiceTransport } from "./types";

// Timings from the plan's "Mock fidelity" table: they mimic what OpenAI Realtime feels like.
export const USER_WORDS_PER_SECOND = 2.8;
export const AGENT_WORDS_PER_SECOND = 2.6;
export const END_OF_SPEECH_MS = 500;
export const FILLER_TEXT = "One moment, let me check.";
export const FILLER_DELAY_MS = { min: 350, max: 600 } as const;
const TICK_MS = 40;

interface Speech {
  /** Resolves true when every word was spoken, false if stopped first. */
  finished: Promise<boolean>;
  /** Stops at once and returns the words heard so far. */
  stop(): string;
}

/** A scripted voice: no microphone, no audio. It only produces transcripts, a waveform level and state changes. */
export function createSimulatedTransport(bridge: VoiceBridge, options: { random?: () => number } = {}): VoiceTransport {
  const random = options.random ?? Math.random;
  const bus = createEmitter<VoiceEvents>();

  let running = false;
  let state: VoiceState = "idle";
  // Bumped by every barge-in: whatever conversation was in flight notices it is stale and walks away.
  let epoch = 0;
  let userSpeech: Speech | null = null;
  let agentSpeech: { speech: Speech; messageId: string | null } | null = null;

  const setState = (next: VoiceState) => {
    if (next === state) return;
    state = next;
    bus.emit("state", next);
  };

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  function speak(text: string, wordsPerSecond: number, onWords: (heard: string) => void): Speech {
    const total = countWords(text);
    const startedAt = Date.now();
    let heard = 0;
    let settle: (completed: boolean) => void = () => undefined;
    const finished = new Promise<boolean>((resolve) => (settle = resolve));

    const tick = () => {
      const elapsed = Date.now() - startedAt;
      const words = wordsHeard(elapsed, wordsPerSecond, total);
      if (words !== heard) {
        heard = words;
        onWords(spokenPrefix(text, words));
      }
      bus.emit("level", speechLevel(elapsed, wordsPerSecond, random()));
      if (elapsed >= speechDurationMs(total, wordsPerSecond)) {
        clearInterval(timer);
        bus.emit("level", 0);
        settle(true);
      }
    };
    const timer = setInterval(tick, TICK_MS);
    tick();

    return {
      finished,
      stop() {
        clearInterval(timer);
        bus.emit("level", 0);
        settle(false);
        return spokenPrefix(text, wordsHeard(Date.now() - startedAt, wordsPerSecond, total));
      },
    };
  }

  /** Speaks as the agent. Returns false if the user cut it off (bargeIn has already reported that). */
  async function speakAsAgent(text: string, messageId: string | null, onStart: () => void): Promise<boolean> {
    setState("agent_speaking");
    onStart();
    const speech = speak(text, AGENT_WORDS_PER_SECOND, (heard) =>
      bus.emit("agentTranscript", { messageId, text: heard, final: false }),
    );
    agentSpeech = { speech, messageId };
    if (!(await speech.finished)) return false;
    agentSpeech = null;
    bus.emit("agentTranscript", { messageId, text, final: true });
    return true;
  }

  function bargeIn() {
    epoch += 1;
    userSpeech?.stop();
    userSpeech = null;
    if (agentSpeech) {
      const { speech, messageId } = agentSpeech;
      agentSpeech = null;
      const heard = speech.stop();
      bus.emit("agentTranscript", { messageId, text: heard, final: true, interrupted: true });
      if (messageId) bridge.reportInterrupt(messageId, heard);
    }
    setState("idle");
  }

  async function converse(text: string) {
    const mine = epoch;
    const stale = () => mine !== epoch;

    setState("user_speaking");
    userSpeech = speak(text, USER_WORDS_PER_SECOND, (heard) => bus.emit("userTranscript", { text: heard, final: false }));
    if (!(await userSpeech.finished) || stale()) return;
    const speechEndedAt = Date.now();
    userSpeech = null;
    await sleep(END_OF_SPEECH_MS);
    if (stale()) return;

    bus.emit("userTranscript", { text, final: true });
    setState("thinking");

    // The backend starts the moment end-of-speech is detected; the filler covers its latency.
    let answerReady = false;
    const answerPending = bridge.runTurn(text, { speechEndedAt }).then(
      (answer) => ((answerReady = true), answer),
      () => ((answerReady = true), null),
    );

    const mark = (kind: "filler" | "answer") => () => bus.emit("latency", { speechEndedAt, kind, at: Date.now() });

    await sleep(FILLER_DELAY_MS.min + random() * (FILLER_DELAY_MS.max - FILLER_DELAY_MS.min));
    // A filler that would start after the answer is ready only delays it.
    if (!stale() && !answerReady && (await speakAsAgent(FILLER_TEXT, null, mark("filler"))) && !answerReady) setState("thinking");

    const answer = await answerPending;
    if (stale()) {
      // Leaving voice mode is a mode switch, not a barge-in: only a real one tells the server nothing was heard.
      if (running && answer?.messageId) bridge.reportInterrupt(answer.messageId, "");
      return;
    }
    if (!answer) return setState("idle");
    if (await speakAsAgent(answer.text, answer.messageId, mark("answer"))) setState("idle");
  }

  return {
    kind: "simulated",
    start: async () => {
      running = true;
    },
    // A mode switch, not a barge-in: whatever was in flight walks away without telling the server anything.
    stop() {
      running = false;
      epoch += 1;
      userSpeech?.stop();
      userSpeech = null;
      agentSpeech?.speech.stop();
      agentSpeech = null;
      setState("idle");
    },
    say(text) {
      const utterance = text.trim();
      if (!running || !utterance) return;
      bargeIn();
      void converse(utterance);
    },
    interrupt: bargeIn,
    on: bus.on,
  };
}
