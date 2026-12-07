import type { AgentEvent, SessionView } from "@looop/shared";
import { describe, expect, it } from "vitest";
import { applyEvent, consoleReducer, initialConsoleState, type ConsoleState } from "../lib/turn-reducer";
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

    const state = consoleReducer(midStream, { type: "connection.lost", at: 9_000 });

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
  const speaking = play(started({ mode: "voice" }), final({ text: "Your refund of $120 was issued today." }));

  it("truncates an interrupted answer to what was heard and marks it interrupted", () => {
    const state = consoleReducer(speaking, { type: "voice.interrupted", messageId: "a1", spokenText: "Your refund of $120" });

    expect(assistant(state)[0]).toMatchObject({ status: "interrupted", text: "Your refund of $120" });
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
