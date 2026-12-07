import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSession, rememberSessionId, startNewSession, storedSessionId } from "../lib/session";

const view = (id: string) => ({
  id,
  customer: null,
  escalatedTicketId: null,
  transcript: [],
  chaos: { tools: {}, llm: null, hallucinate: false },
  models: { agent: "claude-opus-5-5", agentMocked: true, voice: "simulated" },
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let storage: Map<string, string>;
let calls: string[];

function stubServer(routes: Record<string, () => Response>) {
  calls = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${new URL(String(url)).pathname}`;
    calls.push(key);
    const route = routes[key];
    if (!route) throw new TypeError(`Failed to fetch (${key})`);
    return route();
  });
}

beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("openSession", () => {
  it("resumes the remembered session when the server still has it", async () => {
    rememberSessionId("s-old");
    stubServer({ "GET /api/sessions/s-old": () => json(view("s-old")) });

    const opened = await openSession();

    expect(opened.sessionId).toBe("s-old");
    expect(calls).toEqual(["GET /api/sessions/s-old"]);
  });

  it("starts a fresh session when the remembered one is gone (server restarted)", async () => {
    rememberSessionId("s-old");
    stubServer({
      "GET /api/sessions/s-old": () => json({ error: "not_found" }, 404),
      "POST /api/sessions": () => json({ sessionId: "s-new" }),
      "GET /api/sessions/s-new": () => json(view("s-new")),
    });

    const opened = await openSession();

    expect(opened.sessionId).toBe("s-new");
    expect(storedSessionId()).toBe("s-new");
  });

  it("drops a remembered session whose view no longer matches the contract and starts a new one", async () => {
    rememberSessionId("s-old");
    stubServer({
      "GET /api/sessions/s-old": () => json({ id: "s-old", unexpected: true }),
      "POST /api/sessions": () => json({ sessionId: "s-new" }),
      "GET /api/sessions/s-new": () => json(view("s-new")),
    });

    const opened = await openSession();

    expect(opened.sessionId).toBe("s-new");
    expect(storedSessionId()).toBe("s-new");
  });

  it("creates and remembers a session on the first visit", async () => {
    stubServer({
      "POST /api/sessions": () => json({ sessionId: "s1" }),
      "GET /api/sessions/s1": () => json(view("s1")),
    });

    await openSession();

    expect(storedSessionId()).toBe("s1");
  });

  it("keeps the remembered session and reports failure when the server cannot be reached", async () => {
    rememberSessionId("s-old");
    stubServer({});

    await expect(openSession()).rejects.toThrow(TypeError);
    expect(storedSessionId()).toBe("s-old");
  });

  it("still works when storage is unavailable (private mode)", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    });
    stubServer({
      "POST /api/sessions": () => json({ sessionId: "s1" }),
      "GET /api/sessions/s1": () => json(view("s1")),
    });

    expect((await openSession()).sessionId).toBe("s1");
    expect(storedSessionId()).toBeNull();
  });
});

describe("startNewSession", () => {
  it("replaces the remembered session", async () => {
    rememberSessionId("s-old");
    stubServer({
      "POST /api/sessions": () => json({ sessionId: "s2" }),
      "GET /api/sessions/s2": () => json(view("s2")),
    });

    await startNewSession();

    expect(storedSessionId()).toBe("s2");
  });
});
