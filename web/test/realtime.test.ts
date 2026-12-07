import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRealtimeTransport } from "../lib/voice/realtime";
import { VoiceTransportError, type AgentTranscript, type SpokenAnswer, type VoiceBridge, type VoiceState } from "../lib/voice/types";

// The browser APIs the transport leans on, replaced by just enough fakes to drive it like OpenAI would.

type Listener = (event: unknown) => void;

class Listeners {
  private handlers = new Map<string, Listener[]>();
  addEventListener(type: string, handler: Listener) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
  }
  emit(type: string, event: unknown = {}) {
    this.handlers.get(type)?.forEach((handler) => handler(event));
  }
}

class FakeChannel extends Listeners {
  readyState = "open";
  sent: Record<string, unknown>[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = "closed";
  }
}

class FakePeer extends Listeners {
  static last: FakePeer;
  channel = new FakeChannel();
  label = "";
  remote: unknown;
  addTrack = vi.fn();
  close = vi.fn();
  constructor() {
    super();
    FakePeer.last = this;
  }
  createDataChannel(label: string) {
    this.label = label;
    return this.channel;
  }
  createOffer = async () => ({ type: "offer", sdp: "v=0 offer" });
  setLocalDescription = async () => undefined;
  setRemoteDescription = async (description: unknown) => {
    this.remote = description;
  };
}

const TOKEN = { value: "ek_test", model: "gpt-realtime-2.1" };
const ANSWER: SpokenAnswer = { messageId: "a1", text: "Pro plans get a first reply within 24 hours." };

describe("realtime voice transport", () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
  let getUserMedia: ReturnType<typeof vi.fn>;
  let track: { stop: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.useFakeTimers();
    track = { stop: vi.fn() };
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
    getUserMedia = vi.fn(async () => stream);
    fetchMock = vi.fn<typeof fetch>(async () => new Response("v=0 answer"));

    vi.stubGlobal("RTCPeerConnection", FakePeer);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("Audio", class { autoplay = false; srcObject: unknown = null; pause() {} });
    vi.stubGlobal(
      "AudioContext",
      class {
        resume = async () => undefined;
        close = async () => undefined;
        createAnalyser() {
          return { fftSize: 0, getByteTimeDomainData: (samples: Uint8Array) => samples.fill(128) };
        }
        createMediaStreamSource() {
          return { connect() {} };
        }
      },
    );
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function connected(runTurn: VoiceBridge["runTurn"] = async () => ANSWER) {
    const bridge: VoiceBridge = { runTurn: vi.fn(runTurn), reportInterrupt: vi.fn() };
    const transport = createRealtimeTransport({ token: TOKEN, bridge });
    const states: VoiceState[] = [];
    const agent: AgentTranscript[] = [];
    transport.on("state", (s) => states.push(s));
    transport.on("agentTranscript", (t) => agent.push(t));
    await transport.start();
    const channel = FakePeer.last.channel;
    channel.emit("open");
    const serverSays = (event: Record<string, unknown>) => channel.emit("message", { data: JSON.stringify(event) });
    const flush = () => vi.advanceTimersByTimeAsync(0);
    return { transport, bridge, channel, states, agent, serverSays, flush };
  }

  /** The function_call_output item the transport sent back to the model. */
  const functionOutput = (h: Awaited<ReturnType<typeof connected>>) =>
    h.channel.sent.find((e) => e.type === "conversation.item.create")?.item as Record<string, unknown> | undefined;

  /** The model says a filler, calls the tool, gets the answer, and starts reading it out. */
  async function startAnswering(h: Awaited<ReturnType<typeof connected>>) {
    h.serverSays({ type: "response.created" });
    h.serverSays({
      type: "response.function_call_arguments.done",
      call_id: "call_1",
      name: "consult_support_agent",
      arguments: JSON.stringify({ question: "What is the SLA on Pro?" }),
    });
    h.serverSays({ type: "response.done" });
    await h.flush();
    h.serverSays({ type: "response.created" });
    h.serverSays({ type: "output_audio_buffer.started" });
    h.serverSays({ type: "response.output_audio_transcript.delta", item_id: "item_1", delta: ANSWER.text });
  }

  it("calls OpenAI with the ephemeral key and the SDP offer, and applies the answer", async () => {
    await connected();

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://api.openai.com/v1/realtime/calls");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe("v=0 offer");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer ek_test");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/sdp");
    expect(FakePeer.last.label).toBe("oai-events");
    expect(FakePeer.last.remote).toEqual({ type: "answer", sdp: "v=0 answer" });
    expect(FakePeer.last.addTrack).toHaveBeenCalledOnce();
  });

  it("gives the model one tool, consult_support_agent, as soon as the data channel opens", async () => {
    const { channel } = await connected();

    expect(channel.sent[0]).toMatchObject({
      type: "session.update",
      session: {
        type: "realtime",
        tool_choice: "auto",
        tools: [{ type: "function", name: "consult_support_agent", parameters: { required: ["question"] } }],
      },
    });
    expect((channel.sent[0].session as { tools: unknown[] }).tools).toHaveLength(1);
  });

  it("runs the model's function call through the backend and returns the answer once the response has ended", async () => {
    const h = await connected();
    h.serverSays({ type: "response.created" });

    h.serverSays({
      type: "response.function_call_arguments.done",
      call_id: "call_1",
      name: "consult_support_agent",
      arguments: JSON.stringify({ question: "What is the SLA on Pro?" }),
    });
    await h.flush();

    expect(h.bridge.runTurn).toHaveBeenCalledExactlyOnceWith("What is the SLA on Pro?", expect.anything());
    // A response is still active: nothing is sent until it ends.
    expect(h.channel.sent.some((e) => e.type === "response.create")).toBe(false);
    expect(functionOutput(h)).toBeUndefined();

    h.serverSays({ type: "response.done" });
    await h.flush();
    expect(h.channel.sent.at(-2)).toEqual({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ answer: ANSWER.text }) },
    });
    expect(h.channel.sent.at(-1)).toEqual({ type: "response.create" });
  });

  it("ignores function calls for tools it never offered", async () => {
    const h = await connected();

    h.serverSays({ type: "response.function_call_arguments.done", call_id: "c", name: "issue_refund", arguments: "{}" });
    await h.flush();

    expect(h.bridge.runTurn).not.toHaveBeenCalled();
  });

  it("still answers the call when the model sends malformed arguments", async () => {
    const h = await connected();

    h.serverSays({ type: "response.function_call_arguments.done", call_id: "c1", name: "consult_support_agent", arguments: "{oops" });
    await h.flush();

    expect(h.bridge.runTurn).not.toHaveBeenCalled();
    expect(functionOutput(h)).toMatchObject({ type: "function_call_output", call_id: "c1" });
  });

  it("tells the model the agent is unavailable when the backend turn fails", async () => {
    const h = await connected(async () => null);

    h.serverSays({ type: "response.function_call_arguments.done", call_id: "c1", name: "consult_support_agent", arguments: JSON.stringify({ question: "hi" }) });
    await h.flush();

    expect(JSON.parse(String(functionOutput(h)?.output)).error).toMatch(/unavailable/i);
  });

  it("ties the relayed speech to the backend message and paces the captions to the audio", async () => {
    const h = await connected();
    await startAnswering(h);

    expect(h.agent.at(-1)).toEqual({ messageId: "a1", text: "Pro", final: false });
    expect(h.states.at(-1)).toBe("agent_speaking");

    await vi.advanceTimersByTimeAsync(1_200); // 2.6 words/s: four words have started
    expect(h.agent.at(-1)).toEqual({ messageId: "a1", text: "Pro plans get a", final: false });
  });

  it("does not finalise at transcript.done: the audio is still playing until output_audio_buffer.stopped", async () => {
    const h = await connected();
    await startAnswering(h);

    h.serverSays({ type: "response.output_audio_transcript.done", item_id: "item_1", transcript: ANSWER.text });
    h.serverSays({ type: "response.done" });
    await vi.advanceTimersByTimeAsync(500);

    expect(h.agent.some((t) => t.final)).toBe(false);
    expect(h.states.at(-1)).toBe("agent_speaking");

    h.serverSays({ type: "output_audio_buffer.stopped" });
    expect(h.agent.at(-1)).toEqual({ messageId: "a1", text: ANSWER.text, final: true });
    expect(h.states.at(-1)).toBe("idle");

    // Nothing is left to interrupt.
    h.serverSays({ type: "input_audio_buffer.speech_started" });
    expect(h.bridge.reportInterrupt).not.toHaveBeenCalled();
  });

  it("does not blame later small talk on the previous answer", async () => {
    const h = await connected();
    await startAnswering(h);
    h.serverSays({ type: "response.output_audio_transcript.done", item_id: "item_1", transcript: ANSWER.text });
    h.serverSays({ type: "output_audio_buffer.stopped" });

    h.serverSays({ type: "output_audio_buffer.started" });
    h.serverSays({ type: "response.output_audio_transcript.delta", item_id: "item_2", delta: "You're welcome." });

    expect(h.agent.at(-1)?.messageId).toBeNull();
  });

  it("on barge-in after transcript.done and response.done, still reports only the words that were played", async () => {
    const h = await connected();
    await startAnswering(h);
    // The documented order: the text arrives faster than the audio plays.
    h.serverSays({ type: "response.output_audio_transcript.done", item_id: "item_1", transcript: ANSWER.text });
    h.serverSays({ type: "response.done" });
    await vi.advanceTimersByTimeAsync(1_200); // audio continues: four words have started

    h.serverSays({ type: "input_audio_buffer.speech_started" });

    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "Pro plans get a");
    expect(h.agent.at(-1)).toEqual({ messageId: "a1", text: "Pro plans get a", final: true, interrupted: true });
    expect(h.agent.filter((t) => t.final && !t.interrupted)).toEqual([]);
    expect(h.states.at(-1)).toBe("user_speaking");

    // The server clears the audio it had queued; that must not flip the state away from the user, nor report twice.
    h.serverSays({ type: "output_audio_buffer.cleared" });
    expect(h.states.at(-1)).toBe("user_speaking");
    h.serverSays({ type: "output_audio_buffer.stopped" });
    expect(h.bridge.reportInterrupt).toHaveBeenCalledOnce();
    expect(h.agent.filter((t) => t.final && !t.interrupted)).toEqual([]);
  });

  it("treats output_audio_buffer.cleared as the interruption when nothing else announced it", async () => {
    const h = await connected();
    await startAnswering(h);
    h.serverSays({ type: "response.output_audio_transcript.done", item_id: "item_1", transcript: ANSWER.text });
    await vi.advanceTimersByTimeAsync(400);

    h.serverSays({ type: "output_audio_buffer.cleared" });

    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "Pro plans");
    expect(h.states.at(-1)).toBe("idle");
  });

  it("lets the mic button cut in after transcript.done too", async () => {
    const h = await connected();
    await startAnswering(h);
    h.serverSays({ type: "response.output_audio_transcript.done", item_id: "item_1", transcript: ANSWER.text });
    h.serverSays({ type: "response.done" });
    await vi.advanceTimersByTimeAsync(400);

    h.transport.interrupt();

    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "Pro plans");
  });

  it("ignores a late transcript for an item the user already cut off", async () => {
    const h = await connected();
    await startAnswering(h);
    await vi.advanceTimersByTimeAsync(400);
    h.serverSays({ type: "input_audio_buffer.speech_started" });

    h.serverSays({ type: "response.output_audio_transcript.done", item_id: "item_1", transcript: ANSWER.text });

    expect(h.agent.filter((t) => t.final && !t.interrupted)).toEqual([]);
  });

  it("drops the answer when the customer cut in while the backend was still working", async () => {
    let finish: (answer: SpokenAnswer | null) => void = () => undefined;
    const h = await connected(() => new Promise((resolve) => (finish = resolve)));
    h.serverSays({ type: "response.created" });
    h.serverSays({
      type: "response.function_call_arguments.done",
      call_id: "call_1",
      name: "consult_support_agent",
      arguments: JSON.stringify({ question: "What is the SLA on Pro?" }),
    });
    h.serverSays({ type: "response.done" });
    await h.flush();

    h.serverSays({ type: "input_audio_buffer.speech_started" });
    finish(ANSWER);
    await h.flush();

    expect(h.channel.sent.some((e) => e.type === "response.create")).toBe(false);
    expect(JSON.stringify(h.channel.sent)).not.toContain(ANSWER.text);
    // It sits in the history, but the customer heard none of it.
    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "");
  });

  it("does not ask for a response when the customer cut in while the previous one was still ending", async () => {
    const h = await connected();
    h.serverSays({ type: "response.created" });
    h.serverSays({
      type: "response.function_call_arguments.done",
      call_id: "call_1",
      name: "consult_support_agent",
      arguments: JSON.stringify({ question: "What is the SLA on Pro?" }),
    });
    await h.flush(); // the answer is back and waiting for the active response to end

    h.serverSays({ type: "input_audio_buffer.speech_started" });
    h.serverSays({ type: "response.done" });
    await h.flush();

    expect(h.channel.sent.some((e) => e.type === "response.create")).toBe(false);
    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "");
  });

  /** The call is answered and response.create sent, but the answer's first transcript delta has not arrived. */
  async function answerRequested(h: Awaited<ReturnType<typeof connected>>) {
    h.serverSays({ type: "response.created" });
    h.serverSays({ type: "output_audio_buffer.started" });
    h.serverSays({ type: "response.output_audio_transcript.delta", item_id: "filler", delta: "One moment." });
    h.serverSays({
      type: "response.function_call_arguments.done",
      call_id: "call_1",
      name: "consult_support_agent",
      arguments: JSON.stringify({ question: "What is the SLA on Pro?" }),
    });
    h.serverSays({ type: "response.done" });
    await h.flush();
    expect(h.channel.sent.some((e) => e.type === "response.create")).toBe(true);
  }

  it("treats a barge-in before the answer's first delta as stale when nothing is playing", async () => {
    const h = await connected();
    await answerRequested(h);
    h.serverSays({ type: "output_audio_buffer.stopped" });
    h.serverSays({ type: "response.output_audio_transcript.done", item_id: "filler", transcript: "One moment." });

    h.serverSays({ type: "input_audio_buffer.speech_started" });
    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "");

    h.serverSays({ type: "response.created" });
    h.serverSays({ type: "output_audio_buffer.started" });
    h.serverSays({ type: "response.output_audio_transcript.delta", item_id: "item_2", delta: "Yes, I'm here," });
    expect(h.agent.at(-1)?.messageId).toBeNull();
    h.serverSays({ type: "input_audio_buffer.speech_started" });
    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "");
  });

  it("reports the withheld answer when the customer talks over the filler before the answer starts", async () => {
    const h = await connected();
    await answerRequested(h);

    h.serverSays({ type: "input_audio_buffer.speech_started" });

    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "");
    h.serverSays({ type: "response.created" });
    h.serverSays({ type: "response.output_audio_transcript.delta", item_id: "item_2", delta: "Sure." });
    expect(h.agent.at(-1)?.messageId).toBeNull();
  });

  it("waits for the previous response before sending the answer, and sends no answer text if the customer cut in meanwhile", async () => {
    const h = await connected();
    h.serverSays({ type: "response.created" });
    h.serverSays({
      type: "response.function_call_arguments.done",
      call_id: "call_1",
      name: "consult_support_agent",
      arguments: JSON.stringify({ question: "q" }),
    });
    await h.flush();
    expect(functionOutput(h)).toBeUndefined();

    h.serverSays({ type: "input_audio_buffer.speech_started" });
    h.serverSays({ type: "response.done" });
    await h.flush();

    expect(JSON.stringify(h.channel.sent)).not.toContain(ANSWER.text);
    expect(functionOutput(h)).toMatchObject({ type: "function_call_output", call_id: "call_1" });
    expect(String(functionOutput(h)?.output)).toContain("interrupted");
    expect(h.channel.sent.some((e) => e.type === "response.create")).toBe(false);
  });

  it("ignores a function call from a response that was cancelled", async () => {
    const h = await connected();
    h.serverSays({ type: "response.created", response: { id: "resp_1" } });
    h.serverSays({ type: "input_audio_buffer.speech_started" });

    h.serverSays({
      type: "response.function_call_arguments.done",
      response_id: "resp_1",
      call_id: "call_1",
      name: "consult_support_agent",
      arguments: JSON.stringify({ question: "hi" }),
    });
    await h.flush();
    expect(h.bridge.runTurn).not.toHaveBeenCalled();

    h.serverSays({ type: "response.created", response: { id: "resp_2" } });
    h.serverSays({
      type: "response.function_call_arguments.done",
      response_id: "resp_2",
      call_id: "call_2",
      name: "consult_support_agent",
      arguments: JSON.stringify({ question: "hello again" }),
    });
    await h.flush();
    expect(h.bridge.runTurn).toHaveBeenCalledWith("hello again", expect.anything());
  });

  it("ignores a function call from a response the mic button cancelled", async () => {
    const h = await connected();
    h.serverSays({ type: "response.created", response: { id: "resp_1" } });

    h.transport.interrupt();
    h.serverSays({
      type: "response.function_call_arguments.done",
      response_id: "resp_1",
      call_id: "call_1",
      name: "consult_support_agent",
      arguments: JSON.stringify({ question: "hi" }),
    });
    await h.flush();

    expect(h.bridge.runTurn).not.toHaveBeenCalled();
  });

  describe("latency from the end of speech", () => {
    it("measures speech_stopped to the first audio, and hands the same moment to the backend turn", async () => {
      const h = await connected();
      const latency: { speechEndedAt: number; kind: string; at: number }[] = [];
      h.transport.on("latency", (l) => latency.push(l));

      h.serverSays({ type: "input_audio_buffer.speech_started" });
      await vi.advanceTimersByTimeAsync(600);
      h.serverSays({ type: "input_audio_buffer.speech_stopped" });
      const stoppedAt = Date.now();
      await vi.advanceTimersByTimeAsync(700);
      h.serverSays({ type: "response.created" });
      h.serverSays({ type: "output_audio_buffer.started" });

      expect(latency).toEqual([{ speechEndedAt: stoppedAt, kind: "filler", at: stoppedAt + 700 }]);

      h.serverSays({
        type: "response.function_call_arguments.done",
        call_id: "call_1",
        name: "consult_support_agent",
        arguments: JSON.stringify({ question: "What is the SLA on Pro?" }),
      });
      await h.flush();
      expect(h.bridge.runTurn).toHaveBeenCalledWith("What is the SLA on Pro?", { speechEndedAt: stoppedAt });
    });
  });

  it("does not report an interruption when the user starts talking while the agent is silent", async () => {
    const h = await connected();

    h.serverSays({ type: "input_audio_buffer.speech_started" });

    expect(h.bridge.reportInterrupt).not.toHaveBeenCalled();
    expect(h.states).toEqual(["user_speaking"]);
  });

  it("cancels the response and clears queued audio when the mic button interrupts", async () => {
    const h = await connected();
    await startAnswering(h);
    await vi.advanceTimersByTimeAsync(400);

    h.transport.interrupt();

    expect(h.channel.sent.slice(-2)).toEqual([{ type: "response.cancel" }, { type: "output_audio_buffer.clear" }]);
    expect(h.bridge.reportInterrupt).toHaveBeenCalledWith("a1", expect.stringMatching(/^Pro plans/));
    expect(h.states.at(-1)).toBe("idle");
  });

  it("sends typed input to the voice agent as a user message and asks for a reply", async () => {
    const h = await connected();

    h.transport.say("  What is my SLA?  ");

    expect(h.channel.sent.slice(-2)).toEqual([
      { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "What is my SLA?" }] } },
      { type: "response.create" },
    ]);
  });

  it("reports a denied microphone as mic_denied", async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    const transport = createRealtimeTransport({ token: TOKEN, bridge: { runTurn: vi.fn(), reportInterrupt: vi.fn() } });

    await expect(transport.start()).rejects.toMatchObject({ code: "mic_denied" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("releases the microphone when OpenAI refuses the call", async () => {
    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 401 }));
    const transport = createRealtimeTransport({ token: TOKEN, bridge: { runTurn: vi.fn(), reportInterrupt: vi.fn() } });

    const failure = await transport.start().catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(VoiceTransportError);
    expect(failure).toMatchObject({ code: "connection_failed" });
    expect(track.stop).toHaveBeenCalled();
    expect(FakePeer.last.close).toHaveBeenCalled();
  });

  it("reports a dropped connection as connection_lost, but not one it closed itself", async () => {
    const h = await connected();
    const problems: string[] = [];
    h.transport.on("error", (e) => problems.push(e.code));

    Object.assign(FakePeer.last, { connectionState: "failed" });
    FakePeer.last.emit("connectionstatechange");
    expect(problems).toEqual(["connection_lost"]);

    h.transport.stop();
    Object.assign(FakePeer.last, { connectionState: "closed" });
    FakePeer.last.emit("connectionstatechange");
    expect(problems).toEqual(["connection_lost"]);
  });
});
