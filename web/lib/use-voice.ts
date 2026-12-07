"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState, type Dispatch, type RefObject } from "react";
import { fetchRealtimeToken } from "./api";
import type { ConsoleAction } from "./turn-reducer";
import { createRealtimeTransport } from "./voice/realtime";
import { createSimulatedTransport } from "./voice/simulated";
import { VoiceTransportError, type SpokenAnswer, type VoiceBridge, type VoiceState, type VoiceTransport, type VoiceTurnMeta } from "./voice/types";

export interface VoiceController {
  /** `off` outside voice mode, `failed` when the transport could not come up. */
  status: "off" | "starting" | "ready" | "failed";
  kind: VoiceTransport["kind"] | null;
  state: VoiceState;
  error: string | null;
  /** Loudness of whoever is speaking (0..1), read by the waveform every frame. */
  levelRef: RefObject<number>;
  say: (text: string) => void;
  interrupt: () => void;
}

interface Options {
  /** Voice mode is on and a session exists. */
  active: boolean;
  /** The server says it can mint Realtime tokens; otherwise the token request would only answer 501. */
  realtime: boolean;
  runTurn: (text: string, meta?: VoiceTurnMeta) => Promise<SpokenAnswer | null>;
  reportInterrupt: (messageId: string, spokenText: string) => void;
  dispatch: Dispatch<ConsoleAction>;
  /** The realtime connection could not be kept alive; the app should fall back to text. */
  onGiveUp: (reason: string) => void;
}

/** Runs the right voice transport while voice mode is on: realtime when the server mints a token, simulated otherwise. */
export function useVoice({ active, realtime, runTurn, reportInterrupt, dispatch, onGiveUp }: Options): VoiceController {
  const [transport, setTransport] = useState<VoiceTransport | null>(null);
  const [state, setState] = useState<VoiceState>("idle");
  const [error, setError] = useState<string | null>(null);
  const levelRef = useRef(0);

  // Effect events: the running transport always calls the latest handlers without being restarted.
  const onRunTurn = useEffectEvent(runTurn);
  const onReportInterrupt = useEffectEvent(reportInterrupt);
  const onGaveUp = useEffectEvent(onGiveUp);

  useEffect(() => {
    if (!active) return;
    const bridge: VoiceBridge = {
      runTurn: (text, meta) => onRunTurn(text, meta),
      reportInterrupt: (messageId, spokenText) => onReportInterrupt(messageId, spokenText),
    };
    let disposed = false;
    let current: VoiceTransport | null = null;
    let unsubscribe: (() => void)[] = [];

    const release = () => {
      unsubscribe.forEach((off) => off());
      unsubscribe = [];
      current?.stop();
      current = null;
      setTransport(null);
      // Nothing speaks any more, so no answer may stay hidden and later answers are plain text.
      dispatch({ type: "voice.settled" });
    };

    const attach = async (attempt: number) => {
      let next: VoiceTransport;
      try {
        // Any failure to mint a token means simulated voice.
        const token = realtime ? await fetchRealtimeToken().catch(() => null) : null;
        next = token ? createRealtimeTransport({ token, bridge }) : createSimulatedTransport(bridge);
        await next.start();
      } catch (failure) {
        if (!disposed) setError(failure instanceof VoiceTransportError ? failure.message : "Voice could not start.");
        return;
      }
      if (disposed) {
        next.stop();
        return;
      }

      current = next;
      dispatch({ type: "voice.live" });
      unsubscribe = [
        next.on("state", setState),
        next.on("level", (level) => {
          levelRef.current = level;
        }),
        next.on("latency", (mark) => dispatch({ type: "voice.latency", ...mark })),
        next.on("userTranscript", ({ text, final }) => dispatch({ type: "voice.user", text: final ? null : text })),
        next.on("agentTranscript", ({ messageId, text, final }) => {
          dispatch({ type: "voice.agent", speaking: final ? null : { messageId, text } });
          if (final && messageId) dispatch({ type: "voice.spoken", messageId });
        }),
        next.on("error", (problem) => {
          release();
          // One reconnect, then fall back to text.
          if (problem.code === "connection_lost" && attempt === 0) void attach(1);
          else {
            setError(problem.message);
            onGaveUp(problem.message);
          }
        }),
      ];
      setError(null);
      setTransport(next);
    };
    void attach(0);

    return () => {
      disposed = true;
      release();
      levelRef.current = 0;
      setState("idle");
      setError(null);
    };
  }, [active, realtime, dispatch]);

  const say = useCallback((text: string) => transport?.say(text), [transport]);
  const interrupt = useCallback(() => transport?.interrupt(), [transport]);

  return {
    status: !active ? "off" : error ? "failed" : transport ? "ready" : "starting",
    kind: transport?.kind ?? null,
    state,
    error,
    levelRef,
    say,
    interrupt,
  };
}
