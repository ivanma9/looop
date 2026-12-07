export type VoiceState = "idle" | "user_speaking" | "thinking" | "agent_speaking";

export interface UserTranscript {
  text: string;
  final: boolean;
}

export interface AgentTranscript {
  /** The backend message being spoken; null for filler that never reaches the session history. */
  messageId: string | null;
  text: string;
  final: boolean;
  interrupted?: boolean;
}

export type VoiceErrorCode = "mic_denied" | "connection_failed" | "connection_lost";

export interface VoiceError {
  code: VoiceErrorCode;
  message: string;
}

/** Thrown by `start()` when the transport cannot come up (the mic is blocked, the call is refused). */
export class VoiceTransportError extends Error {
  constructor(
    readonly code: VoiceErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Where in a voice exchange the first sound of the agent was heard, measured from the end of the customer's speech. */
export interface VoiceLatencyMark {
  /** When the customer stopped talking; it also identifies the turn (see `VoiceTurnMeta`). */
  speechEndedAt: number;
  /** `filler` is "One moment, let me check."; `answer` is the backend answer read out. */
  kind: "filler" | "answer";
  /** When that audio started. */
  at: number;
}

export interface VoiceTurnMeta {
  speechEndedAt: number;
}

export interface VoiceEvents {
  state: VoiceState;
  userTranscript: UserTranscript;
  agentTranscript: AgentTranscript;
  /** Loudness of whoever is speaking, 0..1. */
  level: number;
  latency: VoiceLatencyMark;
  error: VoiceError;
}

/** What the agent says out loud once a backend turn has finished. */
export interface SpokenAnswer {
  messageId: string | null;
  text: string;
}

/** The transport's only way into the app: it never touches React state or the HTTP API itself. */
export interface VoiceBridge {
  /** Runs one backend turn in voice mode and resolves with the text to speak (null if the turn failed). */
  runTurn(text: string, meta?: VoiceTurnMeta): Promise<SpokenAnswer | null>;
  /** Tells the backend what the user actually heard before cutting the agent off. */
  reportInterrupt(messageId: string, spokenText: string): void;
}

export interface VoiceTransport {
  readonly kind: "simulated" | "realtime";
  /** Rejects with a VoiceTransportError if the transport cannot come up. */
  start(): Promise<void>;
  stop(): void;
  /** Simulated input: "speak" this text as the user. The realtime transport sends it as typed input. */
  say(text: string): void;
  /** Cuts the agent off (or abandons a pending answer) at once. */
  interrupt(): void;
  on<K extends keyof VoiceEvents>(event: K, handler: (payload: VoiceEvents[K]) => void): () => void;
}
