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

    expect(h.bridge.runTurn).toHaveBeenCalledExactlyOnceWith("What is the SLA on Pro?");
    expect(h.channel.sent.at(-1)).toEqual({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ answer: ANSWER.text }) },
    });
    // A response is still active, so asking for the next one now would be rejected.
    expect(h.channel.sent.some((e) => e.type === "response.create")).toBe(false);

    h.serverSays({ type: "response.done" });
    await h.flush();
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

  it("ties the relayed speech to the backend message and relays the transcript", async () => {
    const h = await connected();
    await startAnswering(h);

    expect(h.agent.at(-1)).toEqual({ messageId: "a1", text: ANSWER.text, final: false });
    expect(h.states.at(-1)).toBe("agent_speaking");

    h.serverSays({ type: "response.output_audio_transcript.done", item_id: "item_1", transcript: ANSWER.text });
    expect(h.agent.at(-1)).toEqual({ messageId: "a1", text: ANSWER.text, final: true });
  });

  it("does not blame later small talk on the previous answer", async () => {
    const h = await connected();
    await startAnswering(h);
    h.serverSays({ type: "response.output_audio_transcript.done", item_id: "item_1", transcript: ANSWER.text });

    h.serverSays({ type: "response.output_audio_transcript.delta", item_id: "item_2", delta: "You're welcome." });

    expect(h.agent.at(-1)?.messageId).toBeNull();
  });

  it("on barge-in, marks the answer interrupted and reports only the words played so far", async () => {
    const h = await connected();
    await startAnswering(h);

    await vi.advanceTimersByTimeAsync(1_200); // 2.6 words/s: four words have started
    h.serverSays({ type: "input_audio_buffer.speech_started" });

    expect(h.bridge.reportInterrupt).toHaveBeenCalledExactlyOnceWith("a1", "Pro plans get a");
    expect(h.agent.at(-1)).toEqual({ messageId: "a1", text: "Pro plans get a", final: true, interrupted: true });
    expect(h.states.at(-1)).toBe("user_speaking");

    // The server clears the audio it had queued; that must not flip the state away from the user.
    h.serverSays({ type: "output_audio_buffer.cleared" });
    expect(h.states.at(-1)).toBe("user_speaking");

    // The cut-off answer's transcript finishing late must not "complete" text nobody heard.
    h.serverSays({ type: "response.output_audio_transcript.done", item_id: "item_1", transcript: ANSWER.text });
    expect(h.agent.filter((t) => t.final && !t.interrupted)).toEqual([]);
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
