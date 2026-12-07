import type { AgentEvent, InterruptBody } from "@looop/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoordinator } from "../lib/voice-coordinator";
import { consoleReducer, initialConsoleState, type ConsoleAction, type ConsoleState } from "../lib/turn-reducer";
import { createSimulatedTransport } from "../lib/voice/simulated";
import { delta, final, finished, started } from "./factories";

/** An event stream the test feeds by hand, like a server that answers when it feels like it. */
function channel() {
  const queue: (AgentEvent | "end")[] = [];
  let wake: () => void = () => undefined;
  return {
    push(event: AgentEvent) {
      queue.push(event);
      wake();
    },
    end() {
      queue.push("end");
      wake();
    },
    async *stream(_url: string, _body: unknown, options: { signal?: AbortSignal } = {}): AsyncGenerator<AgentEvent> {
      for (;;) {
        if (options.signal?.aborted) throw new DOMException("aborted", "AbortError");
        const next = queue.shift();
        if (next === "end") return;
        if (next) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          options.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  };
}

function harness() {
  let state: ConsoleState = initialConsoleState;
  const dispatch = (action: ConsoleAction) => {
    state = consoleReducer(state, action);
  };
  const interrupts: InterruptBody[] = [];
  const channels: ReturnType<typeof channel>[] = [];
  const bodies: { text: string; mode: string }[] = [];
  const coordinator = createCoordinator({
    getSessionId: () => "s1",
    dispatch,
    interrupt: async (_id, body) => void interrupts.push(body),
    stream: ((url: string, body: { text: string; mode: string }, options: { signal?: AbortSignal }) => {
      bodies.push(body);
      const next = channels[bodies.length - 1] ?? channel();
      channels[bodies.length - 1] = next;
      return next.stream(url, body, options);
    }) as never,
  });
  return {
    coordinator,
    dispatch,
    interrupts,
    bodies,
    state: () => state,
    /** The nth turn's stream, created on demand. */
    stream: (n: number) => (channels[n] ??= channel()),
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const answers = (state: ConsoleState) => state.messages.filter((m) => m.role === "assistant");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("switching to text while the agent is thinking", () => {
  it("shows the answer as normal text and never tells the server the customer interrupted", async () => {
    const h = harness();
    h.dispatch({ type: "voice.live" });
    // The real simulated transport, wired the way use-voice wires it.
    const transport = createSimulatedTransport(
      { runTurn: (text, meta) => h.coordinator.send(text, "voice", meta), reportInterrupt: h.coordinator.reportInterrupt },
      { random: () => 0 },
    );
    await transport.start();
    transport.say("Hi, I'm ava@example.com, order ORD-5001.");
    await vi.advanceTimersByTimeAsync(2_400);
    h.stream(0).push(started({ mode: "voice" }));
    await flush();
    expect(h.state().busy).toBe(true);

    // The customer flips to text: use-voice stops the transport and settles voice.
    transport.stop();
    h.dispatch({ type: "voice.settled" });
    h.stream(0).push(delta("Your refund"));
    h.stream(0).push(final({ text: "Your refund was issued." }));
    h.stream(0).push(finished());
    h.stream(0).end();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(answers(h.state())[0]).toMatchObject({ text: "Your refund was issued.", status: "final", withheld: false });
    expect(h.interrupts).toEqual([]);
    expect(h.state().busy).toBe(false);
  });
});

describe("retrying a failed voice turn", () => {
  async function failedVoiceTurn() {
    const h = harness();
    h.dispatch({ type: "voice.live" });
    const sending = h.coordinator.send("What is my SLA?", "voice");
    h.stream(0).end(); // the stream ends without turn.finished
    await sending;
    expect(h.state().notice).toMatchObject({ code: "connection_lost" });
    return h;
  }

  it("goes through the live voice agent when a transport is up", async () => {
    const h = await failedVoiceTurn();
    const say = vi.fn();

    h.coordinator.retry(say);

    expect(say).toHaveBeenCalledExactlyOnceWith("What is my SLA?");
    expect(h.bodies).toHaveLength(1);
  });

  it("is sent as a text turn when voice is off, and the answer is shown", async () => {
    const h = await failedVoiceTurn();

    h.coordinator.retry(null);
    h.stream(1).push(started({ userText: "What is my SLA?", mode: "text" }));
    h.stream(1).push(final({ text: "24 hours." }));
    h.stream(1).push(finished());
    h.stream(1).end();
    await flush();

    expect(h.bodies[1]).toEqual({ text: "What is my SLA?", mode: "text" });
    expect(answers(h.state())[0]).toMatchObject({ text: "24 hours.", withheld: false });
    // The failed bubble was reused, not duplicated.
    expect(h.state().messages.filter((m) => m.role === "user")).toHaveLength(1);
  });

  it("is ignored while another turn is running", async () => {
    const h = await failedVoiceTurn();
    void h.coordinator.send("Another question", "text");
    const say = vi.fn();

    h.coordinator.retry(say);
    h.coordinator.retry(null);

    expect(say).not.toHaveBeenCalled();
    expect(h.bodies).toHaveLength(2);
  });
});

describe("a voice answer nobody is speaking", () => {
  it("is visible once the turn finishes", async () => {
    const h = harness(); // no live transport
    const run = h.coordinator.send("hi", "voice");
    h.stream(0).push(started({ mode: "voice", userText: "hi" }));
    h.stream(0).push(final({ text: "Hello." }));
    h.stream(0).push(finished());
    h.stream(0).end();

    expect(await run).toEqual({ messageId: "a1", text: "Hello." });
    expect(answers(h.state())[0].withheld).toBe(false);
  });
});

describe("one turn at a time", () => {
  it("ignores a text message sent while another turn is running", async () => {
    const h = harness();
    void h.coordinator.send("first", "text");
    await flush();

    const second = await h.coordinator.send("second", "text");

    expect(second).toBeNull();
    expect(h.bodies).toHaveLength(1);
  });

  it("aborts the turn in flight when the customer speaks again, then runs the new one", async () => {
    const h = harness();
    const first = h.coordinator.send("first", "voice");
    h.stream(0).push(started({ turnId: "t1", userText: "first", mode: "voice" }));
    await flush();

    const second = h.coordinator.send("second", "voice");
    await flush();

    expect(await first).toBeNull();
    expect(h.state().turns[0].status).toBe("finished");
    expect(h.state().busy).toBe(true); // the second turn is still counted
    h.stream(1).push(started({ turnId: "t2", userText: "second", userMessageId: "u2", mode: "voice" }));
    h.stream(1).push(finished({ turnId: "t2" }));
    h.stream(1).end();
    await second;
    expect(h.state().busy).toBe(false);
  });

  it("a superseded turn's late abort leaves the new utterance in place: one bubble, speech end kept", async () => {
    const h = harness();
    const first = h.coordinator.send("first", "voice", { speechEndedAt: 111 });
    h.stream(0).push(started({ turnId: "t1", userText: "first", userMessageId: "u1", mode: "voice" }));
    await flush();

    const second = h.coordinator.send("second", "voice", { speechEndedAt: 222 });
    await flush();
    h.stream(1).push(started({ turnId: "t2", userText: "second", userMessageId: "u2", mode: "voice" }));
    h.stream(1).push(final({ turnId: "t2", messageId: "a2", text: "Second answer." }));
    h.stream(1).push(finished({ turnId: "t2" }));
    h.stream(1).end();
    await Promise.all([first, second]);

    expect(h.state().messages.map((m) => [m.role, m.text, m.status])).toEqual([
      ["user", "first", "final"],
      ["user", "second", "final"],
      ["assistant", "Second answer.", "final"],
    ]);
    expect(h.state().turns.find((t) => t.id === "t2")?.speechEndedAt).toBe(222);
    expect(h.state().busy).toBe(false);
  });

  it("stop() aborts the running turn and frees the composer", async () => {
    const h = harness();
    const run = h.coordinator.send("first", "text");
    h.stream(0).push(started({ userText: "first" }));
    await flush();

    h.coordinator.stop();
    await run;

    expect(h.state().busy).toBe(false);
    expect(h.state().turns[0].status).toBe("finished");
    expect(h.state().notice).toBeNull();
  });

  it("does nothing without a session or with a blank message", async () => {
    const h = harness();

    expect(await h.coordinator.send("   ", "text")).toBeNull();
    expect(h.bodies).toHaveLength(0);
  });
});

describe("telling the server what the customer heard", () => {
  it("sends how many words were heard, never the text", async () => {
    const h = harness();
    h.dispatch({ type: "voice.live" });

    h.coordinator.reportInterrupt("a1", "Your  refund of");
    h.coordinator.reportInterrupt("a2", "");
    await flush();

    expect(h.interrupts).toEqual([
      { messageId: "a1", wordsHeard: 3 },
      { messageId: "a2", wordsHeard: 0 },
    ]);
  });

  it("caps the count at what the server accepts", async () => {
    const h = harness();

    h.coordinator.reportInterrupt("a1", "word ".repeat(2_500));
    await flush();

    expect(h.interrupts[0].wordsHeard).toBe(2_000);
  });

  it("also updates the thread right away", () => {
    const h = harness();

    h.coordinator.reportInterrupt("a1", "Your refund");

    expect(h.state().voice.agent).toBeNull();
  });
});
