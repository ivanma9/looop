import type { RealtimeTokenResponse } from "@looop/shared";
import { z } from "zod";
import { createEmitter } from "./emitter";
import { countWords, spokenPrefix, wordsHeard } from "./speech";
import {
  VoiceTransportError,
  type SpokenAnswer,
  type VoiceBridge,
  type VoiceEvents,
  type VoiceState,
  type VoiceTransport,
} from "./types";

/**
 * OpenAI Realtime over WebRTC. It only ever talks: every account or policy question is handed to the
 * one backend agent through the `consult_support_agent` function tool, so guardrails and memory stay in one place.
 *
 * Event names below were checked against the Realtime docs (guides: realtime-conversations, realtime-webrtc;
 * reference: /api/reference/resources/realtime/{client,server}-events). Anything still unverified carries a TODO.
 * This path cannot run until an OPENAI_API_KEY exists: nothing here has been exercised against the live API yet.
 */

const REALTIME_CALLS_URL = "https://api.openai.com/v1/realtime/calls";
const TOOL_NAME = "consult_support_agent";
// Used only to estimate how much of an answer was heard before a barge-in (see estimateHeard).
const SPEECH_WORDS_PER_SECOND = 2.6;

const INSTRUCTIONS = [
  "You are the voice of Acme Cloud's customer support. You know nothing about accounts, orders, refunds, plans, SLAs or policies yourself.",
  `For every customer request about an account, order, refund, plan or policy, first say a short filler such as "One moment, let me check.", then call ${TOOL_NAME} with the customer's request in their own words.`,
  "When the tool answers, read its answer back faithfully. Do not add, remove or change any fact, number, date or promise.",
  "You may answer greetings and small talk yourself, briefly. Keep every spoken reply short.",
].join(" ");

const SESSION_UPDATE = {
  type: "session.update",
  session: {
    type: "realtime",
    instructions: INSTRUCTIONS,
    tools: [
      {
        type: "function",
        name: TOOL_NAME,
        description: "Ask Acme's support agent about the customer's account, orders, refunds, plans or policies. It returns the answer to read out.",
        parameters: {
          type: "object",
          properties: { question: { type: "string", description: "The customer's request, in their own words." } },
          required: ["question"],
        },
      },
    ],
    tool_choice: "auto",
    // TODO(verify): `gpt-transcribe` is named in the realtime-transcription guide, whose examples use a
    // `type: "transcription"` session. Confirm it is accepted here, in a conversational `type: "realtime"` session.
    audio: { input: { transcription: { model: "gpt-transcribe" } } },
  },
} as const;

/** The server events this transport reacts to; everything else on the data channel is ignored. */
const ServerEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input_audio_buffer.speech_started") }),
  z.object({ type: z.literal("input_audio_buffer.speech_stopped") }),
  z.object({ type: z.literal("conversation.item.input_audio_transcription.delta"), item_id: z.string(), delta: z.string().optional() }),
  z.object({ type: z.literal("conversation.item.input_audio_transcription.completed"), item_id: z.string(), transcript: z.string() }),
  z.object({ type: z.literal("response.created") }),
  z.object({ type: z.literal("response.done") }),
  z.object({ type: z.literal("response.output_audio_transcript.delta"), item_id: z.string(), delta: z.string() }),
  z.object({ type: z.literal("response.output_audio_transcript.done"), item_id: z.string(), transcript: z.string() }),
  z.object({ type: z.literal("response.function_call_arguments.done"), call_id: z.string(), name: z.string(), arguments: z.string() }),
  z.object({ type: z.literal("output_audio_buffer.started") }),
  z.object({ type: z.literal("output_audio_buffer.stopped") }),
  z.object({ type: z.literal("output_audio_buffer.cleared") }),
  z.object({ type: z.literal("error"), error: z.object({ message: z.string().optional() }) }),
]);
type ServerEvent = z.infer<typeof ServerEvent>;

const ConsultArguments = z.object({ question: z.string().trim().min(1) });

interface AgentSpeech {
  itemId: string;
  /** Backend message this speech relays; null for filler and small talk that never reach the session history. */
  messageId: string | null;
  transcript: string;
}

export function createRealtimeTransport(options: { token: RealtimeTokenResponse; bridge: VoiceBridge }): VoiceTransport {
  const { token, bridge } = options;
  const bus = createEmitter<VoiceEvents>();

  let peer: RTCPeerConnection | null = null;
  let channel: RTCDataChannel | null = null;
  let mic: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let remoteAudio: HTMLAudioElement | null = null;
  const analysers: { mic: AnalyserNode | null; remote: AnalyserNode | null } = { mic: null, remote: null };
  let levelFrame = 0;
  let stopped = false;

  let state: VoiceState = "idle";
  let userTranscript = "";
  let agent: AgentSpeech | null = null;
  let agentAudioStartedAt: number | null = null;
  /** The backend answer the model is about to read out, so its transcript can be tied to that message. */
  let relaying: SpokenAnswer | null = null;
  let responsesInFlight = 0;
  const responseSettled: (() => void)[] = [];

  const setState = (next: VoiceState) => {
    if (next === state) return;
    state = next;
    bus.emit("state", next);
  };

  const send = (event: unknown) => {
    if (channel?.readyState === "open") channel.send(JSON.stringify(event));
  };

  // --- Connection ------------------------------------------------------------

  async function connect() {
    peer = new RTCPeerConnection();
    remoteAudio = new Audio();
    remoteAudio.autoplay = true;
    peer.addEventListener("track", (event) => {
      const [stream] = event.streams;
      if (!stream || !remoteAudio) return;
      remoteAudio.srcObject = stream;
      if (audioContext) analysers.remote = analyse(audioContext, stream);
    });
    peer.addEventListener("connectionstatechange", () => {
      if (!stopped && (peer?.connectionState === "failed" || peer?.connectionState === "closed")) {
        bus.emit("error", { code: "connection_lost", message: "The voice connection dropped." });
      }
    });

    const microphone = mic;
    if (microphone) for (const track of microphone.getAudioTracks()) peer.addTrack(track, microphone);

    channel = peer.createDataChannel("oai-events");
    channel.addEventListener("open", () => send(SESSION_UPDATE));
    channel.addEventListener("message", (message) => handleServerEvent(message.data));

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const response = await fetch(REALTIME_CALLS_URL, {
      method: "POST",
      body: offer.sdp,
      headers: { Authorization: `Bearer ${token.value}`, "Content-Type": "application/sdp" },
    });
    if (!response.ok) throw new VoiceTransportError("connection_failed", `OpenAI refused the call (HTTP ${response.status}).`);
    await peer.setRemoteDescription({ type: "answer", sdp: await response.text() });
  }

  function startLevelMeter() {
    const readLevel = (node: AnalyserNode | null) => {
      if (!node) return 0;
      const samples = new Uint8Array(node.fftSize);
      node.getByteTimeDomainData(samples);
      let energy = 0;
      for (const sample of samples) energy += ((sample - 128) / 128) ** 2;
      return Math.sqrt(energy / samples.length);
    };
    const poll = () => {
      // Whoever is louder drives the waveform; ×3 because speech RMS rarely exceeds ~0.3.
      bus.emit("level", Math.min(1, Math.max(readLevel(analysers.mic), readLevel(analysers.remote)) * 3));
      levelFrame = requestAnimationFrame(poll);
    };
    poll();
  }

  function teardown() {
    stopped = true;
    cancelAnimationFrame(levelFrame);
    channel?.close();
    peer?.close();
    mic?.getTracks().forEach((track) => track.stop());
    void audioContext?.close();
    if (remoteAudio) {
      remoteAudio.pause();
      remoteAudio.srcObject = null;
    }
    channel = peer = mic = audioContext = remoteAudio = null;
    analysers.mic = analysers.remote = null;
  }

  // --- Server events -----------------------------------------------------------

  function handleServerEvent(raw: unknown) {
    let json: unknown;
    try {
      json = JSON.parse(String(raw));
    } catch {
      return;
    }
    const parsed = ServerEvent.safeParse(json);
    if (!parsed.success) return;
    const event: ServerEvent = parsed.data;

    switch (event.type) {
      case "input_audio_buffer.speech_started":
        // Barge-in: the server already truncates the audio it had not played yet (WebRTC does this on its own).
        if (state === "agent_speaking") markAgentInterrupted();
        userTranscript = "";
        setState("user_speaking");
        break;
      case "input_audio_buffer.speech_stopped":
        setState("thinking");
        break;
      case "conversation.item.input_audio_transcription.delta":
        userTranscript += event.delta ?? "";
        bus.emit("userTranscript", { text: userTranscript, final: false });
        break;
      case "conversation.item.input_audio_transcription.completed":
        userTranscript = "";
        bus.emit("userTranscript", { text: event.transcript, final: true });
        break;
      case "response.created":
        responsesInFlight += 1;
        break;
      case "response.done":
        responsesInFlight = Math.max(0, responsesInFlight - 1);
        if (responsesInFlight === 0) responseSettled.splice(0).forEach((resolve) => resolve());
        break;
      case "response.output_audio_transcript.delta":
        if (agent?.itemId !== event.item_id) agent = { itemId: event.item_id, messageId: relaying?.messageId ?? null, transcript: "" };
        agent.transcript += event.delta;
        bus.emit("agentTranscript", { messageId: agent.messageId, text: agent.transcript, final: false });
        break;
      case "response.output_audio_transcript.done":
        // An item already cut off by a barge-in must not be "finalised" with text the user never heard.
        if (agent?.itemId === event.item_id) {
          bus.emit("agentTranscript", { messageId: agent.messageId, text: event.transcript, final: true });
          // The relayed answer has been read out; later small talk must not be attributed to it.
          if (agent.messageId !== null && relaying?.messageId === agent.messageId) relaying = null;
          agent = null;
        }
        break;
      case "output_audio_buffer.started":
        agentAudioStartedAt = Date.now();
        setState("agent_speaking");
        break;
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared":
        agentAudioStartedAt = null;
        // After a barge-in the user is already speaking; only the agent's own state may fall back to idle.
        if (state === "agent_speaking") setState("idle");
        break;
      case "response.function_call_arguments.done":
        void consultSupportAgent(event);
        break;
      case "error":
        console.warn("Realtime error:", event.error.message);
        break;
    }
  }

  /** Hands the model's function call to the backend agent and gives the model the answer to read out. */
  async function consultSupportAgent(call: { call_id: string; name: string; arguments: string }) {
    if (call.name !== TOOL_NAME) return;
    let args: z.infer<typeof ConsultArguments> | null = null;
    try {
      args = ConsultArguments.parse(JSON.parse(call.arguments));
    } catch {
      // The model sent malformed arguments; answer the call anyway so the conversation does not stall.
    }

    const answer = args ? await bridge.runTurn(args.question) : null;
    send({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: call.call_id,
        output: JSON.stringify(
          answer ? { answer: answer.text } : { error: "The support agent is unavailable. Tell the customer you cannot check right now and to try again." },
        ),
      },
    });
    // A new response cannot start while another is still active.
    if (responsesInFlight > 0) await new Promise<void>((resolve) => responseSettled.push(resolve));
    relaying = answer;
    send({ type: "response.create" });
  }

  // --- Barge-in ----------------------------------------------------------------

  /**
   * What the user heard of the current answer. The transcript arrives faster than the audio plays, so the
   * words are estimated from how long playback has run.
   * TODO(verify): replace with the server-truncated item (`conversation.item.retrieve`) once its shape is confirmed.
   */
  function estimateHeard(speech: AgentSpeech): string {
    if (agentAudioStartedAt === null) return "";
    const words = wordsHeard(Date.now() - agentAudioStartedAt, SPEECH_WORDS_PER_SECOND, countWords(speech.transcript));
    return spokenPrefix(speech.transcript, words);
  }

  function markAgentInterrupted() {
    if (!agent) return;
    const speech = agent;
    agent = null;
    const heard = estimateHeard(speech);
    bus.emit("agentTranscript", { messageId: speech.messageId, text: heard, final: true, interrupted: true });
    if (speech.messageId) bridge.reportInterrupt(speech.messageId, heard);
    agentAudioStartedAt = null;
    relaying = null;
  }

  function interrupt() {
    send({ type: "response.cancel" });
    send({ type: "output_audio_buffer.clear" });
    markAgentInterrupted();
    setState("idle");
  }

  return {
    kind: "realtime",

    async start() {
      stopped = false;
      try {
        mic = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        throw new VoiceTransportError("mic_denied", "Microphone access is blocked. Allow it in the browser, or use text.");
      }
      try {
        audioContext = new AudioContext();
        void audioContext.resume();
        analysers.mic = analyse(audioContext, mic);
        await connect();
        startLevelMeter();
      } catch (error) {
        teardown();
        throw error instanceof VoiceTransportError
          ? error
          : new VoiceTransportError("connection_failed", "Could not reach OpenAI Realtime.");
      }
    },

    stop() {
      teardown();
      setState("idle");
    },

    /** Typed input for the voice agent, handy when no one can speak. */
    say(text) {
      const utterance = text.trim();
      if (!utterance) return;
      if (state === "agent_speaking") interrupt();
      send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: utterance }] } });
      send({ type: "response.create" });
      setState("thinking");
    },

    interrupt,
    on: bus.on,
  };
}

function analyse(context: AudioContext, stream: MediaStream): AnalyserNode {
  const analyser = context.createAnalyser();
  analyser.fftSize = 256;
  context.createMediaStreamSource(stream).connect(analyser);
  return analyser;
}
