import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSimulatedTransport } from "../lib/voice/simulated";
import { countWords, speechDurationMs, speechLevel, spokenPrefix, wordsHeard } from "../lib/voice/speech";
import type { AgentTranscript, SpokenAnswer, UserTranscript, VoiceBridge, VoiceState } from "../lib/voice/types";

describe("speech helpers", () => {
  it("cuts a transcript after N words while keeping the original punctuation and spacing", () => {
    expect(spokenPrefix("Your refund of $120 was issued.", 3)).toBe("Your refund of");
    expect(spokenPrefix("Hi,  I'm here. Thanks!", 2)).toBe("Hi,  I'm");
  });

  it("handles the edges: no words, more words than exist, empty text", () => {
    expect(spokenPrefix("Hello there", 0)).toBe("");
    expect(spokenPrefix("Hello there", 99)).toBe("Hello there");
    expect(spokenPrefix("", 3)).toBe("");
    expect(countWords("  a  b ")).toBe(2);
  });

  it("starts the first word at once, then adds words at the speaking rate, up to the total", () => {
    expect(wordsHeard(0, 2.6, 7)).toBe(1);
    expect(wordsHeard(400, 2.6, 7)).toBe(2);
    expect(wordsHeard(60_000, 2.6, 7)).toBe(7);
    expect(wordsHeard(500, 2.6, 0)).toBe(0);
  });

  it("takes words / rate to finish speaking", () => {
    expect(speechDurationMs(5, 2.6)).toBeCloseTo(1923, 0);
  });

  it("keeps the synthetic loudness in range, quiet between words and loud mid-word", () => {
    const wordMs = 1000 / 2.6;
    const between = speechLevel(wordMs * 3, 2.6, 1);
    const middle = speechLevel(wordMs * 3.5, 2.6, 1);

    expect(middle).toBeGreaterThan(between);
    for (const level of [between, middle, speechLevel(10, 2.6, 0), speechLevel(10, 2.6, 1)]) {
      expect(level).toBeGreaterThanOrEqual(0);
      expect(level).toBeLessThanOrEqual(1);
    }
  });
});

describe("simulated voice transport", () => {
  const UTTERANCE = "Hi, I'm ava@example.com, order ORD-5001."; // 5 words → 1.79 s at 2.8 words/s
  const ANSWER: SpokenAnswer = { messageId: "a1", text: "Your refund of $120 was issued today." }; // 7 words → 2.69 s at 2.6 words/s

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  function harness(random: () => number = () => 0) {
    const states: VoiceState[] = [];
    const user: UserTranscript[] = [];
    const agent: AgentTranscript[] = [];
    const levels: number[] = [];
    let settleTurn: (answer: SpokenAnswer | null) => void = () => undefined;
    const bridge: VoiceBridge = {
      runTurn: vi.fn(() => new Promise<SpokenAnswer | null>((resolve) => (settleTurn = resolve))),
      reportInterrupt: vi.fn(),
    };
    const transport = createSimulatedTransport(bridge, { random });
    transport.on("state", (s) => states.push(s));
    transport.on("userTranscript", (t) => user.push(t));
    transport.on("agentTranscript", (t) => agent.push(t));
    transport.on("level", (l) => levels.push(l));

    return {
      transport,
      bridge,
      states,
      user,
      agent,
      levels,
      answerWith: (answer: SpokenAnswer | null) => settleTurn(answer),
      lastUser: () => user.at(-1),
      lastAgent: () => agent.at(-1),
      /** Advances in small steps until the agent starts speaking `messageId`. */
      async untilSpeaking(messageId: string | null) {
        for (let i = 0; i < 2_000 && agent.at(-1)?.messageId !== messageId; i++) await advance(10);
      },
    };
  }

  it("plays one voice turn on the documented clock", async () => {
    const h = harness();
    await h.transport.start();

    h.transport.say(UTTERANCE);
    expect(h.states).toEqual(["user_speaking"]);
    expect(h.lastUser()).toEqual({ text: "Hi,", final: false });

    await advance(1_000); // 2.8 words/s: the fourth word has not started yet
    expect(h.lastUser()).toEqual({ text: "Hi, I'm ava@example.com,", final: false });

    await advance(1_400); // speech ends ≈1.8 s, then 500 ms of silence before the turn is submitted
    expect(h.lastUser()).toEqual({ text: UTTERANCE, final: true });
    expect(h.states.at(-1)).toBe("thinking");
    expect(h.bridge.runTurn).toHaveBeenCalledExactlyOnceWith(UTTERANCE, expect.anything());
    expect(h.agent).toEqual([]);

    await advance(300); // filler starts 350 ms after end-of-speech detection
    expect(h.lastAgent()).toEqual({ messageId: null, text: "One", final: false });

    h.answerWith(ANSWER); // ready while the filler is still being spoken
    await advance(1_000);
    expect(h.lastAgent()?.messageId).toBeNull();

    await h.untilSpeaking("a1");
    expect(h.lastAgent()).toEqual({ messageId: "a1", text: "Your", final: false });

    await advance(3_000);
    expect(h.lastAgent()).toEqual({ messageId: "a1", text: ANSWER.text, final: true });
    expect(h.states).toEqual(["user_speaking", "thinking", "agent_speaking", "idle"]);
    expect(h.bridge.reportInterrupt).not.toHaveBeenCalled();
    expect(h.levels.at(-1)).toBe(0);
    expect(h.levels.every((l) => l >= 0 && l <= 1)).toBe(true);
  });

  it("waits out the full filler delay range", async () => {
    const h = harness(() => 1); // slowest filler: 600 ms
    await h.transport.start();
    h.transport.say(UTTERANCE);

    await advance(2_300 + 590);
    expect(h.agent).toEqual([]);

    await advance(30);
    expect(h.lastAgent()?.messageId).toBeNull();
    expect(h.states.at(-1)).toBe("agent_speaking");
  });

  it("goes back to thinking if the answer is not ready when the filler ends", async () => {
    const h = harness();
    await h.transport.start();
    h.transport.say(UTTERANCE);

    await advance(5_500); // filler (1.9 s) is over; the backend is still working
    expect(h.states).toEqual(["user_speaking", "thinking", "agent_speaking", "thinking"]);

    h.answerWith(ANSWER);
    await advance(100);
    expect(h.lastAgent()).toEqual({ messageId: "a1", text: "Your", final: false });
  });

  it("stops at once when interrupted and reports exactly the words that were heard", async () => {
    const h = harness();
    await h.transport.start();
    h.transport.say(UTTERANCE);
    await advance(2_400);
    h.answerWith(ANSWER);
    await h.untilSpeaking("a1");

    await advance(1_200); // 2.6 words/s → four words have started
    h.transport.interrupt();

    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "Your refund of $120");
    expect(h.lastAgent()).toEqual({ messageId: "a1", text: "Your refund of $120", final: true, interrupted: true });
    expect(h.states.at(-1)).toBe("idle");

    const settled = h.agent.length;
    await advance(10_000);
    expect(h.agent).toHaveLength(settled);
    expect(h.levels.at(-1)).toBe(0);
  });

  it("treats a new utterance while the agent speaks as an interruption, then handles the new utterance", async () => {
    const h = harness();
    await h.transport.start();
    h.transport.say(UTTERANCE);
    await advance(2_400);
    h.answerWith(ANSWER);
    await h.untilSpeaking("a1");
    await advance(600);

    h.transport.say("Actually, what's my SLA?");

    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "Your refund");
    expect(h.states.at(-1)).toBe("user_speaking");
    expect(h.lastUser()).toEqual({ text: "Actually,", final: false });

    await advance(10_000);
    expect(h.bridge.runTurn).toHaveBeenLastCalledWith("Actually, what's my SLA?", expect.anything());
  });

  it("never speaks an answer the user interrupted while it was still being prepared", async () => {
    const h = harness();
    await h.transport.start();
    h.transport.say(UTTERANCE);
    await advance(2_400);
    expect(h.states.at(-1)).toBe("thinking");

    h.transport.interrupt();
    expect(h.states.at(-1)).toBe("idle");

    h.answerWith(ANSWER);
    await advance(10_000);

    expect(h.agent).toEqual([]);
    expect(h.states).toEqual(["user_speaking", "thinking", "idle"]);
    // The history must say the user heard none of it.
    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "");
  });

  it("falls back to idle without speaking when the backend turn fails", async () => {
    const h = harness();
    await h.transport.start();
    h.transport.say(UTTERANCE);
    await advance(2_400);

    h.answerWith(null);
    await advance(10_000);

    expect(h.agent.filter((t) => t.messageId !== null)).toEqual([]);
    expect(h.states.at(-1)).toBe("idle");
  });

  it("ignores blank input and input before start()", async () => {
    const h = harness();

    h.transport.say(UTTERANCE);
    await h.transport.start();
    h.transport.say("   ");
    await advance(5_000);

    expect(h.states).toEqual([]);
    expect(h.bridge.runTurn).not.toHaveBeenCalled();
  });

  it("goes quiet when stopped mid-sentence", async () => {
    const h = harness();
    await h.transport.start();
    h.transport.say(UTTERANCE);
    await advance(500);

    h.transport.stop();
    const seen = h.user.length;
    await advance(10_000);

    expect(h.user).toHaveLength(seen);
    expect(h.states.at(-1)).toBe("idle");
    expect(h.bridge.runTurn).not.toHaveBeenCalled();
  });

  it("leaving voice mode is a mode switch: stopping never reports an interruption, even for an answer still being prepared", async () => {
    const h = harness();
    await h.transport.start();
    h.transport.say(UTTERANCE);
    await advance(2_400);

    h.transport.stop();
    h.answerWith(ANSWER);
    await advance(10_000);

    expect(h.bridge.reportInterrupt).not.toHaveBeenCalled();
    expect(h.agent).toEqual([]);
  });

  it("does not report an interruption when stopped in the middle of speaking the answer", async () => {
    const h = harness();
    await h.transport.start();
    h.transport.say(UTTERANCE);
    await advance(2_400);
    h.answerWith(ANSWER);
    await h.untilSpeaking("a1");

    h.transport.stop();
    await advance(10_000);

    expect(h.bridge.reportInterrupt).not.toHaveBeenCalled();
  });

  it("skips the filler when the answer is already back", async () => {
    const h = harness();
    await h.transport.start();
    h.transport.say(UTTERANCE);
    await advance(2_300); // the backend turn has just started
    h.answerWith(ANSWER);

    await advance(10_000);

    expect(h.agent.some((t) => t.messageId === null)).toBe(false);
    expect(h.lastAgent()).toEqual({ messageId: "a1", text: ANSWER.text, final: true });
  });

  describe("latency from the end of speech", () => {
    it("hands the end-of-speech time to the backend turn and reports filler and answer audio against it", async () => {
      const h = harness();
      const latency: { speechEndedAt: number; kind: string; at: number }[] = [];
      h.transport.on("latency", (l) => latency.push(l));
      await h.transport.start();
      const spokenAt = Date.now();
      h.transport.say(UTTERANCE);
      await advance(2_400);

      const [, meta] = vi.mocked(h.bridge.runTurn).mock.calls[0];
      expect(meta!.speechEndedAt).toBeGreaterThanOrEqual(spokenAt + 1_786);
      expect(meta!.speechEndedAt).toBeLessThan(spokenAt + 1_900);

      await advance(300); // the filler starts 500 ms + 350 ms after the customer stopped
      h.answerWith(ANSWER);
      await h.untilSpeaking("a1");
      await advance(10);

      expect(latency.map((l) => [l.kind, l.speechEndedAt])).toEqual([
        ["filler", meta!.speechEndedAt],
        ["answer", meta!.speechEndedAt],
      ]);
      expect(latency[0].at - meta!.speechEndedAt).toBe(850);
      expect(latency[1].at).toBeGreaterThan(latency[0].at);
    });
  });
});
