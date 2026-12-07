"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ChaosConfig, DemoCustomer, Mode, SessionView } from "@looop/shared";
import { API_BASE, getDemoCustomers, postInterrupt, putChaos } from "./api";
import { NO_CHAOS } from "./chaos";
import { runTurn } from "./run-turn";
import { openSession, rememberSessionId, startNewSession, type OpenedSession } from "./session";
import { consoleReducer, initialConsoleState } from "./turn-reducer";
import type { SpokenAnswer } from "./voice/types";

export type Boot =
  | { status: "booting" }
  | { status: "unreachable"; message: string }
  | { status: "ready"; sessionId: string; models: SessionView["models"] };

export type CustomersState = { status: "loading" } | { status: "error" } | { status: "ready"; customers: DemoCustomer[] };

const RECONNECT_MS = 5_000;

// React StrictMode runs effects twice in development; sharing one request keeps that from creating two sessions.
let opening: Promise<OpenedSession> | null = null;
function openOnce(open: () => Promise<OpenedSession>): Promise<OpenedSession> {
  return (opening ??= open().finally(() => {
    opening = null;
  }));
}

/** Owns the conversation: session lifecycle, sending messages, retries, fault injection and the demo customers. */
export function useConsole() {
  const [state, dispatch] = useReducer(consoleReducer, initialConsoleState);
  const [boot, setBoot] = useState<Boot>({ status: "booting" });
  const [chaos, setChaos] = useState<ChaosConfig>(NO_CHAOS);
  const [customers, setCustomers] = useState<CustomersState>({ status: "loading" });

  const sessionId = useRef<string | null>(null);
  const lastMessage = useRef<{ text: string; mode: Mode } | null>(null);
  const requests = useRef<AbortController | null>(null);
  const chaosNow = useRef<ChaosConfig>(NO_CHAOS);
  const chaosSaves = useRef<Promise<unknown>>(Promise.resolve());

  const loadCustomers = useCallback(async () => {
    setCustomers({ status: "loading" });
    try {
      setCustomers({ status: "ready", customers: await getDemoCustomers() });
    } catch {
      setCustomers({ status: "error" });
    }
  }, []);

  const connect = useCallback(
    (open: () => Promise<OpenedSession>) => {
      openOnce(open).then(
        (opened) => {
          sessionId.current = opened.sessionId;
          chaosNow.current = opened.view.chaos;
          setChaos(opened.view.chaos);
          dispatch({ type: "session.hydrated", view: opened.view });
          setBoot({ status: "ready", sessionId: opened.sessionId, models: opened.view.models });
          void loadCustomers();
        },
        (error: unknown) => setBoot({ status: "unreachable", message: error instanceof Error ? error.message : String(error) }),
      );
    },
    [loadCustomers],
  );

  useEffect(() => connect(openSession), [connect]);

  // While the server is down, keep knocking so the page comes alive as soon as it starts.
  useEffect(() => {
    if (boot.status !== "unreachable") return;
    const timer = setInterval(() => connect(openSession), RECONNECT_MS);
    return () => clearInterval(timer);
  }, [boot.status, connect]);

  useEffect(
    () => () => {
      requests.current?.abort();
      // StrictMode remounts this component; the next message needs a controller that is not already aborted.
      requests.current = null;
    },
    [],
  );

  const send = useCallback(async (text: string, mode: Mode): Promise<SpokenAnswer | null> => {
    const message = text.trim();
    if (!sessionId.current || !message) return null;
    lastMessage.current = { text: message, mode };
    requests.current ??= new AbortController();
    const { answer } = await runTurn({ sessionId: sessionId.current, text: message, mode, dispatch, signal: requests.current.signal });
    return answer;
  }, []);

  /** Resends the last message after a failure. */
  const retry = useCallback(() => {
    const last = lastMessage.current;
    if (last) void send(last.text, last.mode);
  }, [send]);

  const retryConnection = useCallback(() => {
    setBoot({ status: "booting" });
    connect(openSession);
  }, [connect]);

  const newSession = useCallback(() => {
    requests.current?.abort();
    requests.current = null;
    rememberSessionId(null);
    sessionId.current = null;
    lastMessage.current = null;
    dispatch({ type: "session.reset" });
    setBoot({ status: "booting" });
    connect(startNewSession);
  }, [connect]);

  const updateChaos = useCallback((next: ChaosConfig) => {
    const id = sessionId.current;
    if (!id) return;
    const previous = chaosNow.current;
    chaosNow.current = next;
    setChaos(next);
    // One save at a time, so the server always ends up with the last choice.
    chaosSaves.current = chaosSaves.current.then(() =>
      putChaos(id, next).catch(() => {
        chaosNow.current = previous;
        setChaos(previous);
        dispatch({
          type: "request.failed",
          notice: { code: "internal", message: "Could not update fault injection.", retryable: false, at: Date.now() },
        });
      }),
    );
  }, []);

  /** Voice barge-in: what the customer heard replaces the full answer in the thread and in the server's history. */
  const reportInterrupt = useCallback((messageId: string, spokenText: string) => {
    dispatch({ type: "voice.interrupted", messageId, spokenText });
    if (sessionId.current) {
      postInterrupt(sessionId.current, { messageId, spokenText }).catch((error: unknown) =>
        console.warn("Could not tell the server what was heard:", error),
      );
    }
  }, []);

  return {
    state,
    dispatch,
    boot,
    apiBase: API_BASE,
    chaos,
    customers,
    send,
    retry,
    retryConnection,
    newSession,
    updateChaos,
    reportInterrupt,
    reloadCustomers: loadCustomers,
  };
}
