import type { AgentEvent } from "@looop/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTurn } from "../lib/run-turn";
import { TurnHttpError } from "../lib/sse";
import type { ConsoleAction } from "../lib/turn-reducer";
import { delta, errorEvent, escalated, final, finished, retracted, started } from "./factories";

type StreamOptions = { signal?: AbortSignal; onActivity?: () => void };

function setup(stream: (url: string, body: { text: string; mode: string }, options: StreamOptions) => AsyncGenerator<AgentEvent>, sessionId = "s1") {
  const actions: ConsoleAction[] = [];
  const urls: string[] = [];
  const run = (text = "I want a refund", signal?: AbortSignal) =>
    runTurn({
      sessionId,
      signal,
      text,
      mode: "voice",
      dispatch: (a) => actions.push(a),
      now: () => 50_000,
      stream: ((url: string, body: { text: string; mode: string }, options: StreamOptions) => {
        urls.push(url);
        return stream(url, body, options);
      }) as never,
    });
  return { actions, urls, run };
}

async function* emit(...events: AgentEvent[]): AsyncGenerator<AgentEvent> {
  for (const event of events) yield event;
}

async function* failWith(error: unknown, ...before: AgentEvent[]): AsyncGenerator<AgentEvent> {
  for (const event of before) yield event;
  throw error;
}

describe("runTurn", () => {
  it("shows the user's message first, forwards every event, and returns the answer to speak", async () => {
    const { actions, urls, run } = setup(() => emit(started(), delta("Your refund"), final({ text: "Your refund was issued." }), finished()));

    const result = await run();

    expect(actions[0]).toMatchObject({ type: "user.submitted", text: "I want a refund", mode: "voice", at: 50_000 });
    expect(actions.slice(1).map((a) => (a.type === "agent.event" ? a.event.type : a.type))).toEqual([
      "turn.started",
      "answer.delta",
      "answer.final",
      "turn.finished",
    ]);
    expect(result).toEqual({ finished: true, answer: { messageId: "a1", text: "Your refund was issued." } });
    expect(urls[0]).toMatch(/\/api\/sessions\/s1\/turns$/);
  });

  it("speaks the replacement when the draft was retracted", async () => {
    const { run } = setup(() => emit(started(), delta("bad"), retracted(), escalated(), finished({ outcome: "escalated" })));

    expect((await run()).answer).toEqual({ messageId: "a1", text: "I can't confirm that, so I've asked a human to follow up." });
  });

  it("falls back to announcing the ticket when an escalated turn carries no answer text", async () => {
    const { run } = setup(() => emit(started(), escalated(), finished({ outcome: "escalated" })));

    const { answer } = await run();

    expect(answer?.messageId).toBeNull();
    expect(answer?.text).toContain("T-8F2K1Q");
  });

  it("returns no answer for a failed turn", async () => {
    const { run } = setup(() => emit(started(), errorEvent(), finished({ outcome: "failed" })));

    expect((await run()).answer).toBeNull();
  });

  it("stamps error events with this browser's clock so retry countdowns ignore clock skew", async () => {
    const { actions, run } = setup(() =>
      emit(started(), errorEvent({ code: "rate_limited", retryAfterMs: 2_000, at: 999_999 }), finished({ outcome: "failed" })),
    );

    await run();

    const error = actions.find((a) => a.type === "agent.event" && a.event.type === "error");
    expect(error).toMatchObject({ event: { at: 50_000, retryAfterMs: 2_000 } });
  });

  it("reports a lost connection when the stream ends without turn.finished", async () => {
    const { actions, run } = setup(() => emit(started(), delta("Let me che")));

    const result = await run();

    expect(actions.at(-1)).toEqual({ type: "connection.lost", at: 50_000, turnId: "turn-1", localId: expect.any(String) });
    expect(result.finished).toBe(false);
  });

  it("reports a lost connection when the network drops mid-stream", async () => {
    const { actions, run } = setup(() => failWith(new TypeError("network error"), started()));

    await run();

    expect(actions.at(-1)).toEqual({ type: "connection.lost", at: 50_000, turnId: "turn-1", localId: expect.any(String) });
  });

  it("maps a 429 to a retryable rate-limit notice using the server's wait time", async () => {
    const { actions, run } = setup(() =>
      failWith(new TurnHttpError(429, { error: "rate_limited", message: "Slow down" }, 4_000)),
    );

    await run();

    expect(actions.at(-1)).toEqual({
      type: "request.failed",
      localId: expect.any(String),
      notice: { code: "rate_limited", message: "Slow down", retryable: true, retryAfterMs: 4_000, at: 50_000 },
    });
  });

  it("does not offer a retry once the daily budget is spent", async () => {
    const { actions, run } = setup(() =>
      failWith(new TurnHttpError(429, { error: "budget_exhausted", message: "Budget used up" }, null)),
    );

    await run();

    expect(actions.at(-1)).toMatchObject({ type: "request.failed", notice: { code: "budget_exhausted", retryable: false } });
  });

  it("tells the user the session is gone on a 404", async () => {
    const { actions, run } = setup(() => failWith(new TurnHttpError(404, { error: "not_found" }, null)));

    await run();

    expect(actions.at(-1)).toMatchObject({ type: "request.failed", notice: { code: "session_missing", retryable: false } });
  });

  it("treats a server error as retryable and a rejected message as not", async () => {
    const server = setup(() => failWith(new TurnHttpError(500, null, null)));
    const rejected = setup(() => failWith(new TurnHttpError(400, { error: "invalid_body" }, null)));

    await server.run();
    await rejected.run();

    expect(server.actions.at(-1)).toMatchObject({ notice: { code: "internal", retryable: true } });
    expect(rejected.actions.at(-1)).toMatchObject({ notice: { code: "internal", retryable: false } });
  });

  it("settles quietly when the request is aborted (unmount, new session): no notice, no answer", async () => {
    const { actions, run } = setup(() => failWith(new DOMException("aborted", "AbortError"), started(), final()));

    const result = await run();

    expect(actions.map((a) => a.type)).toEqual(["user.submitted", "agent.event", "agent.event", "request.aborted"]);
    expect(actions.at(-1)).toEqual({ type: "request.aborted", turnId: "turn-1", localId: expect.any(String) });
    expect(result).toEqual({ answer: null, finished: false });
  });

  it("does not report an abort that lands after the turn already finished", async () => {
    const { actions, run } = setup(() => failWith(new DOMException("aborted", "AbortError"), started(), final(), finished()));

    await run();

    expect(actions.map((a) => a.type)).not.toContain("request.aborted");
  });

  it("fails the request with its own localId when the stream ends without ever starting the turn", async () => {
    const { actions, run } = setup(() => emit(errorEvent({ code: "internal", message: "boom", retryable: true }), finished({ outcome: "failed" })));

    const result = await run();

    const submitted = actions[0] as Extract<ConsoleAction, { type: "user.submitted" }>;
    expect(actions.at(-1)).toEqual({
      type: "request.failed",
      localId: submitted.localId,
      notice: { code: "internal", message: "boom", retryable: true, retryAfterMs: undefined, at: 50_000 },
    });
    expect(result.answer).toBeNull();
  });

  it("puts the session id in the URL safely encoded", async () => {
    const { urls, run } = setup(() => emit(started(), finished()), "s/1 ?x");

    await run();

    expect(urls[0]).toMatch(/\/api\/sessions\/s%2F1%20%3Fx\/turns$/);
  });
});

describe("runTurn watchdog", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** Starts a turn whose server then goes quiet; `touch()` plays a ping arriving. */
  function hung() {
    let touch: () => void = () => undefined;
    const harness = setup(async function* (_url, _body, options) {
      touch = () => options.onActivity?.();
      yield started();
      await new Promise<never>((_, reject) =>
        options.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }),
      );
    });
    return { ...harness, touch: () => touch() };
  }

  const kinds = (actions: ConsoleAction[]) => actions.map((a) => (a.type === "agent.event" ? a.event.type : a.type));

  it("shows the slow hint after 10 s of silence", async () => {
    const h = hung();
    void h.run();

    await vi.advanceTimersByTimeAsync(9_900);
    expect(kinds(h.actions)).not.toContain("turn.slow");

    await vi.advanceTimersByTimeAsync(200);
    expect(h.actions.at(-1)).toEqual({ type: "turn.slow", slow: true });
  });

  it("a ping neither delays the hint nor clears it: only real data does", async () => {
    const h = hung();
    void h.run();

    await vi.advanceTimersByTimeAsync(9_000);
    h.touch();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.actions.at(-1)).toEqual({ type: "turn.slow", slow: true });

    h.touch();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(kinds(h.actions).filter((k) => k === "turn.slow")).toHaveLength(1); // never cleared
  });

  it("gives up after 60 s of silence: aborts the request and reports a lost connection with retry", async () => {
    const h = hung();
    const done = h.run();

    await vi.advanceTimersByTimeAsync(59_000);
    h.touch(); // a ping at 59 s buys another full minute
    await vi.advanceTimersByTimeAsync(59_000);
    expect(kinds(h.actions)).not.toContain("connection.lost");

    await vi.advanceTimersByTimeAsync(2_000);
    const result = await done;

    expect(h.actions.at(-1)).toEqual({ type: "connection.lost", at: 50_000, turnId: "turn-1", localId: expect.any(String) });
    expect(kinds(h.actions)).not.toContain("request.aborted");
    expect(result).toEqual({ answer: null, finished: false });
  });

  it("stops the timers once the turn is over", async () => {
    const { actions, run } = setup(() => emit(started(), final(), finished()));

    await run();
    const settled = actions.length;
    await vi.advanceTimersByTimeAsync(120_000);

    expect(actions).toHaveLength(settled);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the timers when the caller aborts", async () => {
    const h = hung();
    const controller = new AbortController();
    const done = h.run("hi", controller.signal);
    await vi.advanceTimersByTimeAsync(100);

    controller.abort();
    await done;

    expect(h.actions.at(-1)).toEqual({ type: "request.aborted", turnId: "turn-1", localId: expect.any(String) });
    expect(vi.getTimerCount()).toBe(0);
  });
});
