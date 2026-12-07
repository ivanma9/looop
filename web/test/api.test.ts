import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, createSession, fetchRealtimeToken, getSession, postInterrupt, putChaos } from "../lib/api";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function stubFetch(response: () => Response) {
  const fetchMock = vi.fn<typeof fetch>(async () => response());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("fetchRealtimeToken", () => {
  it("returns null when the server says voice is simulated (501)", async () => {
    stubFetch(() => json({ error: "voice_simulated" }, 501));

    expect(await fetchRealtimeToken()).toBeNull();
  });

  it("returns the validated token on 200", async () => {
    stubFetch(() => json({ value: "ek_123", model: "gpt-realtime-2.1" }));

    expect(await fetchRealtimeToken()).toEqual({ value: "ek_123", model: "gpt-realtime-2.1" });
  });

  it("throws for any other failure so the caller can fall back to simulated voice", async () => {
    stubFetch(() => json({ error: "upstream" }, 502));

    await expect(fetchRealtimeToken()).rejects.toMatchObject({ status: 502 });
  });

  it("rejects a 200 whose body is not a token", async () => {
    stubFetch(() => json({ nope: true }));

    await expect(fetchRealtimeToken()).rejects.toThrow();
  });
});

describe("requests", () => {
  it("creates a session without declaring a JSON body it does not send (Fastify rejects that)", async () => {
    const fetchMock = stubFetch(() => json({ sessionId: "s1" }));

    expect(await createSession()).toEqual({ sessionId: "s1" });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/sessions$/);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).has("content-type")).toBe(false);
  });

  it("sends the chaos config as JSON with PUT", async () => {
    const fetchMock = stubFetch(() => new Response(null, { status: 204 }));
    const config = { tools: { issue_refund: "error" as const }, llm: null, hallucinate: false };

    await putChaos("s1", config);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/sessions\/s1\/chaos$/);
    expect(init?.method).toBe("PUT");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual(config);
  });

  it("surfaces the server's message and status on a non-2xx", async () => {
    stubFetch(() => json({ error: "not_found", message: "No such session" }, 404));

    const failure = await getSession("nope").catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(ApiRequestError);
    expect(failure).toMatchObject({ status: 404, message: "No such session" });
  });

  it("rejects a response that breaks the shared contract instead of passing it on", async () => {
    stubFetch(() => json({ id: "s1" }));

    await expect(getSession("s1")).rejects.toThrow();
  });

  it("encodes the session id in every path it builds", async () => {
    const fetchMock = stubFetch(() => json({ id: "x" }, 500));
    const id = "a/b c?d";

    await getSession(id).catch(() => undefined);
    await putChaos(id, { tools: {}, llm: null, hallucinate: false }).catch(() => undefined);
    await postInterrupt(id, { messageId: "m1", wordsHeard: 0 }).catch(() => undefined);

    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/api/sessions/a%2Fb%20c%3Fd",
      "/api/sessions/a%2Fb%20c%3Fd/chaos",
      "/api/sessions/a%2Fb%20c%3Fd/interrupt",
    ]);
  });
});
