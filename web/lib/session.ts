import type { SessionView } from "@looop/shared";
import { z } from "zod";
import { ApiRequestError, createSession, getSession } from "./api";

const STORAGE_KEY = "looop.sessionId";

export interface OpenedSession {
  sessionId: string;
  view: SessionView;
}

export function storedSessionId(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function rememberSessionId(id: string | null): void {
  try {
    if (id) localStorage.setItem(STORAGE_KEY, id);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage blocked (private mode): the conversation just won't survive a reload.
  }
}

export async function startNewSession(): Promise<OpenedSession> {
  const { sessionId } = await createSession();
  rememberSessionId(sessionId);
  return { sessionId, view: await getSession(sessionId) };
}

/** Resumes the remembered conversation, or starts a new one if there is none or the server forgot it. */
export async function openSession(): Promise<OpenedSession> {
  const remembered = storedSessionId();
  if (remembered) {
    try {
      return { sessionId: remembered, view: await getSession(remembered) };
    } catch (error) {
      // 404 means the server restarted and lost the session; a view that breaks the contract (an older server's
      // shape) can never load. Both are fixed by starting over. Anything else (offline, 5xx) must surface.
      const gone = error instanceof ApiRequestError && error.status === 404;
      if (!gone && !(error instanceof z.ZodError)) throw error;
      rememberSessionId(null);
    }
  }
  return startNewSession();
}
