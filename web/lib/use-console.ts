"use client";

import { useCallback, useEffect, useReducer, useState } from "react";
import type { ChaosConfig, DemoCustomer, SessionView } from "@looop/shared";
import { API_BASE, getDemoCustomers, postInterrupt, putChaos } from "./api";
import { createChaosSaver, NO_CHAOS } from "./chaos";
import { openSession, rememberSessionId, startNewSession, type OpenedSession } from "./session";
import { consoleReducer, initialConsoleState } from "./turn-reducer";
import { createCoordinator } from "./voice-coordinator";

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

  // Built once. The session id lives in this closure because both helpers outlive any single render.
  const [{ coordinator, chaosSaver, setSessionId }] = useState(() => {
    let sessionId: string | null = null;
    return {
      setSessionId: (id: string | null) => {
        sessionId = id;
      },
      coordinator: createCoordinator({ getSessionId: () => sessionId, dispatch, interrupt: postInterrupt }),
      chaosSaver: createChaosSaver({
        initial: NO_CHAOS,
        save: (config) => (sessionId ? putChaos(sessionId, config) : Promise.resolve()),
        onChange: setChaos,
        onError: () =>
          dispatch({
            type: "notice.shown",
            notice: { code: "internal", message: "Could not update fault injection.", retryable: false, at: Date.now() },
          }),
      }),
    };
  });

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
          setSessionId(opened.sessionId);
          chaosSaver.reset(opened.view.chaos);
          setChaos(opened.view.chaos);
          dispatch({ type: "session.hydrated", view: opened.view });
          setBoot({ status: "ready", sessionId: opened.sessionId, models: opened.view.models });
          void loadCustomers();
        },
        (error: unknown) => setBoot({ status: "unreachable", message: error instanceof Error ? error.message : String(error) }),
      );
    },
    [loadCustomers, chaosSaver, setSessionId],
  );

  useEffect(() => connect(openSession), [connect]);

  // While the server is down, keep knocking so the page comes alive as soon as it starts.
  useEffect(() => {
    if (boot.status !== "unreachable") return;
    const timer = setInterval(() => connect(openSession), RECONNECT_MS);
    return () => clearInterval(timer);
  }, [boot.status, connect]);

  useEffect(() => () => coordinator.stop(), [coordinator]);

  const retryConnection = useCallback(() => {
    setBoot({ status: "booting" });
    connect(openSession);
  }, [connect]);

  const newSession = useCallback(() => {
    coordinator.stop();
    rememberSessionId(null);
    setSessionId(null);
    dispatch({ type: "session.reset" });
    setBoot({ status: "booting" });
    connect(startNewSession);
  }, [connect, coordinator, setSessionId]);

  const updateChaos = chaosSaver.update;

  return {
    state,
    dispatch,
    boot,
    apiBase: API_BASE,
    chaos,
    customers,
    send: coordinator.send,
    retry: coordinator.retry,
    stop: coordinator.stop,
    retryConnection,
    newSession,
    updateChaos,
    reportInterrupt: coordinator.reportInterrupt,
    reloadCustomers: loadCustomers,
  };
}
