import type { AgentEvent, SessionView } from "@looop/shared";
import { describe, expect, it } from "vitest";
import { applyEvent, consoleReducer, firstAudioMs, initialConsoleState, retractionLabel, type ConsoleAction, type ConsoleState } from "../lib/turn-reducer";
import {
  checking,
  delta,
  errorEvent,
  escalated,
  final,
  finished,
  retracted,
  span,
  started,
  toolFinished,
  toolStarted,
  usage,
} from "./factories";

const play = (...events: AgentEvent[]): ConsoleState => events.reduce(applyEvent, initialConsoleState);
const assistant = (state: ConsoleState) => state.messages.filter((m) => m.role === "assistant");
const liveVoice: ConsoleState = { ...initialConsoleState, voiceLive: true };
const submit = (state: ConsoleState, localId: string, text: string, extra: Partial<Extract<ConsoleAction, { type: "user.submitted" }>> = {}) =>
  consoleReducer(state, { type: "user.submitted", localId, text, mode: "text", at: 1, ...extra });

describe("answer lifecycle", () => {
  it("collapses deltas and the final event into one final assistant message with citations", () => {
    const state = play(started(), delta("Pro customers "), delta("get "), delta("30 days"), final());

    expect(assistant(state)).toHaveLength(1);
    const [message] = assistant(state);
    expect(message.status).toBe("final");
    expect(message.text).toBe("Pro customers get 30 days.");
    expect(message.citations).toEqual([{ chunkId: "c1", docTitle: "Refund Policy", section: "Refunds › Pro" }]);
    expect(message.confidence).toBe(0.82);
  });

  it("streams deltas into a draft that is not yet final", () => {
    const state = play(started(), delta("Pro customers "), delta("get "));

    expect(assistant(state)[0]).toMatchObject({ status: "draft", text: "Pro customers get " });
  });

  it("marks the draft as being checked", () => {
    const state = play(started(), delta("Pro customers get 30 days."), checking());

    expect(assistant(state)[0].status).toBe("checking");
    expect(state.announcement).toMatch(/checking/i);
  });

  it("replaces a retracted draft with the replacement and remembers what was pulled", () => {
    const state = play(started(), delta("You also get a $75 credit."), retracted());

    const [message] = assistant(state);
    expect(message.status).toBe("retracted");
    expect(message.text).toBe("I can't confirm that, so I've asked a human to follow up.");
    expect(message.retraction).toEqual({ reason: "unsupported claim", draft: "You also get a $75 credit." });
  });

  it("ignores a late delta once the answer is final", () => {
    const state = play(started(), delta("Pro customers "), final(), delta(" and then some"));

    expect(assistant(state)[0].text).toBe("Pro customers get 30 days.");
  });

  it("keeps an unchecked draft from looking final when the turn ends without a verdict", () => {
    const state = play(started(), delta("Half an answer"), finished({ outcome: "failed" }));

    expect(assistant(state)[0].status).toBe("failed");
  });
});

describe("tool steps", () => {
  it("marks a step failed with its attempt count", () => {
    const state = play(started(), toolStarted(), toolFinished({ ok: false, attempts: 2, error: "timeout" }));

    const [step] = state.turns[0].steps;
    expect(step).toMatchObject({ status: "failed", attempts: 2, error: "timeout" });
  });

  it("marks a step done with its duration", () => {
    const state = play(started(), toolStarted(), toolFinished({ durationMs: 420 }));

    expect(state.turns[0].steps[0]).toMatchObject({ status: "done", durationMs: 420, attempts: 1 });
  });

  it("shows a step as running between started and finished", () => {
    const state = play(started(), toolStarted());

    expect(state.turns[0].steps[0]).toMatchObject({ status: "running", durationMs: null });
    expect(state.announcement).toBe("Processing refund…");
  });

  it("keeps the turn's status line on whatever the agent did last", () => {
    const running = play(started(), toolStarted());
    expect(running.turns[0].statusLabel).toBe("Processing refund…");

    const done = applyEvent(running, toolFinished());
    expect(done.turns[0].statusLabel).toBe("Refund processed");
  });

  it("never leaves a spinner running after the turn ends", () => {
    const state = play(started(), toolStarted(), finished({ outcome: "failed" }));

    expect(state.turns[0].steps[0].status).toBe("failed");
  });

  it("learns who is verified from a successful verify_customer result", () => {
    const state = play(
      started(),
      toolStarted({ tool: "verify_customer", callId: "v1" }),
      toolFinished({
        tool: "verify_customer",
        callId: "v1",
        output: {
          verified: true,
          customerId: "C-1001",
          name: "Ava Chen",
          tier: "pro",
          contractStatus: "active",
          orders: [],
        },
      }),
    );

    expect(state.customer).toEqual({ customerId: "C-1001", name: "Ava Chen", tier: "pro", contractStatus: "active" });
  });

  it("does not treat a no_match verification as a signed-in customer", () => {
    const state = play(
      started(),
      toolFinished({ tool: "verify_customer", output: { verified: false, reason: "no_match" } }),
    );

    expect(state.customer).toBeNull();
  });
});

describe("escalation and errors", () => {
  it("records the escalation ticket", () => {
    const state = play(started(), escalated());

    expect(state.escalation?.ticketId).toBe("T-8F2K1Q");
  });

  it("turns a rate limit into a notice that can be retried at at + retryAfterMs", () => {
    const state = play(
      started(),
      errorEvent({ code: "rate_limited", retryAfterMs: 2_000, at: 5_000, message: "Slow down." }),
    );

    expect(state.notice).toMatchObject({ code: "rate_limited", retryable: true, retryAfterMs: 2_000, retryAt: 7_000 });
  });

  it("keeps retryAt null when the server gives no wait time", () => {
    const state = play(started(), errorEvent());

    expect(state.notice).toMatchObject({ code: "llm_timeout", retryAt: null });
  });

  it("clears the previous notice when a new turn starts", () => {
    const failed = play(started(), errorEvent());
    const next = applyEvent(failed, started({ turnId: "turn-2", userMessageId: "u2" }));

    expect(next.notice).toBeNull();
  });
});

describe("metrics", () => {
  it("builds a metrics row from turn.finished", () => {
    const state = play(
      started(),
      finished({
        latency: { totalMs: 2_400, firstTokenMs: 640 },
        usage: usage({ inputTokens: 120, outputTokens: 40 }),
        costUsd: 0.0021,
        confidence: 0.82,
      }),
    );

    expect(state.turns[0].status).toBe("finished");
    expect(state.turns[0].metrics).toEqual({
      totalMs: 2_400,
      firstTokenMs: 640,
      usage: { inputTokens: 120, outputTokens: 40, cacheReadTokens: 0, estimated: true },
      costUsd: 0.0021,
      confidence: 0.82,
      outcome: "answered",
    });
  });

  it("sums session totals across two turns", () => {
    const state = play(
      started(),
      finished({ latency: { totalMs: 1_000, firstTokenMs: 500 }, usage: usage({ inputTokens: 100, outputTokens: 50 }), costUsd: 0.001 }),
      started({ turnId: "turn-2", userMessageId: "u2" }),
      finished({
        turnId: "turn-2",
        latency: { totalMs: 3_000, firstTokenMs: null },
        usage: usage({ inputTokens: 200, outputTokens: 80, cacheReadTokens: 30, estimated: false }),
        costUsd: 0.002,
      }),
    );

    expect(state.totals).toMatchObject({ turns: 2, totalMs: 4_000, inputTokens: 300, outputTokens: 130, cacheReadTokens: 30 });
    expect(state.totals.costUsd).toBeCloseTo(0.003, 6);
    // One estimated turn is enough to call the whole session's figures estimates.
    expect(state.totals.estimated).toBe(true);
  });

  it("stores trace spans on their turn", () => {
    const state = play(started(), span(), span({ spanId: "sp2", kind: "tool", name: "verify_customer" }));

    expect(state.turns[0].spans.map((s) => s.spanId)).toEqual(["sp1", "sp2"]);
  });
});

describe("stray events", () => {
  it("ignores events for an unknown turn, even after another turn has finished", () => {
    const done = play(started(), final(), finished());
    const ghost = { turnId: "turn-404" };

    for (const event of [
      delta("ghost", { ...ghost, messageId: "ghost-1" }),
      toolStarted(ghost),
      escalated(ghost),
      errorEvent(ghost),
      span(ghost),
      finished(ghost),
    ]) {
      expect(applyEvent(done, event)).toBe(done);
    }
  });

  it("ignores any event for a turn that already finished", () => {
    const done = play(started(), final(), finished());

    for (const event of [delta("late"), toolStarted(), escalated(), errorEvent(), span()]) {
      expect(applyEvent(done, event)).toBe(done);
    }
  });
});

describe("user submission", () => {
  it("swaps the optimistic user message for the confirmed one instead of duplicating it", () => {
    const sent = consoleReducer(initialConsoleState, {
      type: "user.submitted",
      localId: "local-1",
      text: "I want a refund",
      mode: "text",
      at: 900,
    });
    expect(sent.busy).toBe(true);
    expect(sent.messages).toHaveLength(1);

    const confirmed = applyEvent(sent, started());

    expect(confirmed.messages).toHaveLength(1);
    // The React key survives the swap, so the bubble is not remounted (no flicker).
    expect(confirmed.messages[0]).toMatchObject({ id: "u1", key: "local-1", pending: false, turnId: "turn-1", role: "user" });
  });

  it("frees the composer when a turn finishes", () => {
    const sent = consoleReducer(initialConsoleState, {
      type: "user.submitted",
      localId: "local-1",
      text: "hi",
      mode: "text",
      at: 900,
    });

    expect(applyEvent(applyEvent(sent, started({ userText: "hi" })), finished()).busy).toBe(false);
  });
});

describe("failures outside the event stream", () => {
  it("closes the running turn and shows a connection-lost notice", () => {
    const midStream = play(started(), toolStarted(), delta("Let me che"));

    const state = consoleReducer(midStream, { type: "connection.lost", at: 9_000, turnId: "turn-1", localId: "l1" });

    expect(state.notice).toMatchObject({ code: "connection_lost", retryable: true });
    expect(state.busy).toBe(false);
    expect(state.turns[0].status).toBe("finished");
    expect(state.turns[0].steps[0].status).toBe("failed");
    expect(assistant(state)[0].status).toBe("failed");
    // Anything the server still sends for that turn must not revive it.
    expect(applyEvent(state, final())).toBe(state);
  });

  it("shows request failures such as a 429 as a notice and frees the composer", () => {
    const sent = consoleReducer(initialConsoleState, {
      type: "user.submitted",
      localId: "l1",
      text: "hi",
      mode: "text",
      at: 1,
    });

    const state = consoleReducer(sent, {
      type: "request.failed",
      localId: "l1",
      notice: { code: "rate_limited", message: "Too many turns.", retryable: true, retryAfterMs: 4_000, at: 100 },
    });

    expect(state.busy).toBe(false);
    expect(state.notice).toMatchObject({ code: "rate_limited", retryAt: 4_100 });
  });
});

describe("session restore", () => {
  const view: SessionView = {
    id: "s1",
    customer: { customerId: "C-1001", name: "Ava Chen", tier: "pro", contractStatus: "active" },
    escalatedTicketId: "T-8F2K1Q",
    transcript: [
      { id: "m1", role: "user", text: "Refund please", mode: "text", at: 1, status: "final", citations: [] },
      { id: "m2", role: "assistant", text: "Done.", mode: "voice", at: 2, status: "interrupted", citations: [] },
    ],
    chaos: { tools: {}, llm: null, hallucinate: false },
    models: { agent: "claude-opus-5-5", agentMocked: true, voice: "simulated" },
  };

  it("rebuilds the thread, customer and escalation from the server transcript", () => {
    const state = consoleReducer(initialConsoleState, { type: "session.hydrated", view });

    expect(state.messages.map((m) => [m.id, m.role, m.status, m.mode])).toEqual([
      ["m1", "user", "final", "text"],
      ["m2", "assistant", "interrupted", "voice"],
    ]);
    expect(state.customer?.name).toBe("Ava Chen");
    expect(state.escalation?.ticketId).toBe("T-8F2K1Q");
  });

  it("marks restored messages as old so only live answers play the settle animation", () => {
    const restored = consoleReducer(initialConsoleState, { type: "session.hydrated", view });
    expect(restored.messages.every((m) => !m.fresh)).toBe(true);

    expect(assistant(play(started(), final()))[0].fresh).toBe(true);
  });
});

describe("voice", () => {
  // A live voice transport owns the turn, so its answer waits to be spoken.
  const speaking = [started({ mode: "voice" }), final({ text: "Your refund of $120 was issued today." })].reduce(applyEvent, liveVoice);

  it("truncates an interrupted answer to what was heard and marks it interrupted", () => {
    const state = consoleReducer(speaking, { type: "voice.interrupted", messageId: "a1", spokenText: "Your refund of $120" });

    expect(assistant(state)[0]).toMatchObject({ status: "interrupted", text: "Your refund of $120" });
  });

  it("reveals an answer once its audio finished, even if no caption ever showed it", () => {
    const state = consoleReducer(speaking, { type: "voice.spoken", messageId: "a1" });

    expect(assistant(state)[0]).toMatchObject({ withheld: false, status: "final", text: "Your refund of $120 was issued today." });
  });

  it("withholds a voice answer's text until the agent starts to speak it", () => {
    const withheld = assistant(speaking)[0];
    expect(withheld.withheld).toBe(true);

    const speakingNow = consoleReducer(speaking, { type: "voice.agent", speaking: { messageId: "a1", text: "Your" } });
    expect(assistant(speakingNow)[0].withheld).toBe(false);
  });

  it("shows text answers immediately", () => {
    expect(assistant(play(started(), final()))[0].withheld).toBe(false);
  });

  it("reveals every withheld answer once voice goes quiet, so nothing stays hidden after a failure", () => {
    const quiet = consoleReducer(speaking, { type: "voice.settled" });

    expect(assistant(quiet)[0].withheld).toBe(false);
  });

  it("reveals an answer that was interrupted before it was spoken", () => {
    const state = consoleReducer(speaking, { type: "voice.interrupted", messageId: "a1", spokenText: "" });

    expect(assistant(state)[0]).toMatchObject({ withheld: false, status: "interrupted", text: "" });
  });

  it("tracks the live captions while someone is speaking", () => {
    const user = consoleReducer(initialConsoleState, { type: "voice.user", text: "Hi, I'm" });
    const agent = consoleReducer(user, { type: "voice.agent", speaking: { messageId: "a1", text: "Your refund" } });

    expect(agent.voice).toEqual({ user: "Hi, I'm", agent: { messageId: "a1", text: "Your refund" } });
    expect(consoleReducer(agent, { type: "voice.agent", speaking: null }).voice.agent).toBeNull();
  });
});

describe("reducer guards", () => {
  it("announces a check_unavailable retraction in human words, not the raw code", () => {
    const state = play(started(), delta("Refunds take 30 days."), retracted({ reason: "check_unavailable", replacement: "Please try again." }));
    expect(state.announcement).toMatch(/couldn't double-check/i);
    expect(state.announcement).not.toContain("check_unavailable");
    expect(retractionLabel("check_unavailable")).toBe("Not shown: couldn't double-check this answer");
    expect(retractionLabel("unsupported claim")).toBe("Retracted: not supported by policy");
  });

  it("ignores checking, a second final and a retraction once the answer is final", () => {
    const done = play(started(), delta("Pro customers get 30 days."), final());

    for (const late of [checking(), final({ text: "Something else." }), retracted()]) {
      expect(assistant(applyEvent(done, late))[0]).toMatchObject({ status: "final", text: "Pro customers get 30 days." });
    }
  });

  it("ignores a late final after the answer was retracted", () => {
    const state = applyEvent(play(started(), delta("bad"), retracted()), final({ text: "Original." }));

    expect(assistant(state)[0]).toMatchObject({ status: "retracted" });
  });

  it("shows a tool step once when the same callId is announced twice", () => {
    const state = play(started(), toolStarted(), toolStarted());

    expect(state.turns[0].steps).toHaveLength(1);
  });

  it("stores a trace span once when the same spanId arrives twice", () => {
    const state = play(started(), span(), span({ durationMs: 999 }));

    expect(state.turns[0].spans).toHaveLength(1);
    expect(state.turns[0].spans[0].durationMs).toBe(700);
  });
});

describe("notices that are not turn failures", () => {
  it("shows a notice without freeing the composer or touching the pending message", () => {
    const sending = submit(initialConsoleState, "l1", "hi");

    const state = consoleReducer(sending, {
      type: "notice.shown",
      notice: { code: "internal", message: "Could not update fault injection.", retryable: false, at: 5 },
    });

    expect(state.notice).toMatchObject({ code: "internal" });
    expect(state.busy).toBe(true);
    expect(state.messages[0]).toMatchObject({ pending: true, status: "final" });
  });
});

describe("concurrent turns", () => {
  const two = () => {
    let state = submit(initialConsoleState, "l1", "first");
    state = applyEvent(state, started({ turnId: "t1", userText: "first", userMessageId: "u1" }));
    state = submit(state, "l2", "second");
    return applyEvent(state, started({ turnId: "t2", userText: "second", userMessageId: "u2" }));
  };

  it("stays busy until the last turn finishes", () => {
    const afterFirst = applyEvent(two(), finished({ turnId: "t1" }));
    expect(afterFirst.busy).toBe(true);

    expect(applyEvent(afterFirst, finished({ turnId: "t2" })).busy).toBe(false);
  });

  it("does not let one failed request free the composer while another turn runs", () => {
    const state = consoleReducer(two(), {
      type: "request.failed",
      localId: "l1",
      notice: { code: "internal", message: "", retryable: true, at: 9 },
    });

    expect(state.busy).toBe(true);
  });

  it("closes only the aborted turn and frees the composer once nothing else runs", () => {
    const aborted = consoleReducer(two(), { type: "request.aborted", turnId: "t1", localId: "l1" });

    expect(aborted.turns.map((t) => t.status)).toEqual(["finished", "running"]);
    expect(aborted.busy).toBe(true);
    expect(consoleReducer(aborted, { type: "request.aborted", turnId: "t2", localId: "l2" }).busy).toBe(false);
  });

  it("frees the composer when a request is aborted before its turn started", () => {
    const state = consoleReducer(submit(initialConsoleState, "l1", "hi"), { type: "request.aborted", turnId: null, localId: "l1" });

    expect(state.busy).toBe(false);
    expect(state.messages[0]).toMatchObject({ pending: false, status: "failed" });
  });

  it("marks only the request's own pending message as not sent, never a newer utterance", () => {
    // Supersede: the old turn's abort lands after the new utterance was submitted.
    const state = submit(submit(initialConsoleState, "l1", "first"), "l2", "second");

    const aborted = consoleReducer(state, { type: "request.aborted", turnId: null, localId: "l1" });
    expect(aborted.messages.map((m) => [m.text, m.status, m.pending])).toEqual([
      ["first", "failed", false],
      ["second", "final", true],
    ]);
    const lost = consoleReducer(state, { type: "connection.lost", at: 1, turnId: null, localId: "l1" });
    expect(lost.messages[1]).toMatchObject({ status: "final", pending: true });
    const failed = consoleReducer(state, { type: "request.failed", localId: "l1", notice: { code: "internal", message: "", retryable: true, at: 1 } });
    expect(failed.messages[1]).toMatchObject({ status: "final", pending: true });
  });

  it("never counts below zero", () => {
    expect(consoleReducer(initialConsoleState, { type: "request.aborted", turnId: null, localId: "l1" }).busy).toBe(false);
  });
});

describe("a message that never reached the server", () => {
  const failed = () =>
    consoleReducer(submit(initialConsoleState, "l1", "I want a refund"), {
      type: "request.failed",
      localId: "l1",
      notice: { code: "internal", message: "", retryable: true, at: 3 },
    });

  it("is marked as not sent", () => {
    expect(failed().messages[0]).toMatchObject({ role: "user", pending: false, status: "failed" });
  });

  it("is reused by a retry instead of adding a duplicate", () => {
    const retried = submit(failed(), "l2", "I want a refund");

    expect(retried.messages).toHaveLength(1);
    expect(retried.messages[0]).toMatchObject({ pending: true, status: "final", key: "l1" });
    expect(applyEvent(retried, started()).messages).toHaveLength(1);
  });

  it("does not swallow a different message", () => {
    expect(submit(failed(), "l2", "Something else").messages).toHaveLength(2);
  });

  it("keeps a message the server did receive, even if the connection dropped later", () => {
    const dropped = consoleReducer(play(started(), delta("Let me")), { type: "connection.lost", at: 9, turnId: "turn-1", localId: "l1" });

    expect(dropped.messages[0]).toMatchObject({ status: "final", turnId: "turn-1" });
  });
});

describe("withholding voice answers", () => {
  it("shows a voice answer at once when no live transport owns the turn", () => {
    const state = play(started({ mode: "voice" }), delta("Your refund"), final());

    expect(assistant(state)[0].withheld).toBe(false);
  });

  it("stops withholding when the transport goes away mid-turn", () => {
    const thinking = [started({ mode: "voice" })].reduce(applyEvent, liveVoice);
    const left = consoleReducer(thinking, { type: "voice.settled" });

    expect(assistant(applyEvent(left, final())).every((m) => !m.withheld)).toBe(true);
  });

  it("keeps a finished answer hidden while a live transport is about to speak it", () => {
    const state = applyEvent(speakingReady(), finished());

    expect(assistant(state)[0].withheld).toBe(true);
  });

  it("releases at turn.finished whatever no transport can speak", () => {
    const failedTurn = [started({ mode: "voice" }), delta("Let me che"), errorEvent(), finished({ outcome: "failed" })].reduce(applyEvent, liveVoice);

    expect(assistant(failedTurn).every((m) => !m.withheld)).toBe(true);
  });

  it("releases an answer at turn.finished when the transport is gone", () => {
    const state = [started({ mode: "voice" }), final(), finished()].reduce(applyEvent, initialConsoleState);

    expect(assistant(state)[0].withheld).toBe(false);
  });

  function speakingReady() {
    return [started({ mode: "voice" }), final({ text: "Your refund was issued." })].reduce(applyEvent, liveVoice);
  }
});

describe("voice latency", () => {
  const spoken = () =>
    [started({ mode: "voice" })].reduce(
      applyEvent,
      submit(liveVoice, "l1", "I want a refund", { mode: "voice", speechEndedAt: 5_000 }),
    );

  it("links the turn to the moment the customer stopped talking", () => {
    expect(spoken().turns[0].speechEndedAt).toBe(5_000);
  });

  it("measures speech end to filler and to answer audio, keeping the first reading of each", () => {
    let state = consoleReducer(spoken(), { type: "voice.latency", speechEndedAt: 5_000, kind: "filler", at: 5_850 });
    state = consoleReducer(state, { type: "voice.latency", speechEndedAt: 5_000, kind: "answer", at: 9_000 });
    state = consoleReducer(state, { type: "voice.latency", speechEndedAt: 5_000, kind: "answer", at: 9_500 });

    expect(state.voiceLatency[5_000]).toEqual({ fillerMs: 850, answerMs: 4_000 });
    expect(firstAudioMs(state.voiceLatency[5_000])).toBe(850);
  });

  it("uses the answer when no filler was spoken, and nothing when no audio played", () => {
    expect(firstAudioMs({ fillerMs: null, answerMs: 4_000 })).toBe(4_000);
    expect(firstAudioMs({ fillerMs: null, answerMs: null })).toBeNull();
  });

  it("does not report a negative wait if clocks disagree", () => {
    const state = consoleReducer(initialConsoleState, { type: "voice.latency", speechEndedAt: 5_000, kind: "filler", at: 4_900 });

    expect(state.voiceLatency[5_000].fillerMs).toBe(0);
  });
});

describe("slow streams", () => {
  it("flags a stalled turn and clears the flag when it ends or fails", () => {
    const slow = consoleReducer(submit(initialConsoleState, "l1", "hi"), { type: "turn.slow", slow: true });
    expect(slow.slow).toBe(true);

    expect(consoleReducer(slow, { type: "turn.slow", slow: false }).slow).toBe(false);
    expect(applyEvent(applyEvent(slow, started({ userText: "hi" })), finished()).slow).toBe(false);
    expect(consoleReducer(slow, { type: "connection.lost", at: 1, turnId: null, localId: "l1" }).slow).toBe(false);
    expect(consoleReducer(slow, { type: "request.aborted", turnId: null, localId: "l1" }).slow).toBe(false);
  });
});
