import type { AgentEvent } from "@looop/shared";
import { describe, expect, it, vi } from "vitest";
import { createSseParser, parseAgentEvent, readAgentEvents, streamTurn, TurnHttpError } from "../lib/sse";

const status: AgentEvent = { type: "status", turnId: "t1", at: 1, label: "Checking the account…" };
const wire = (event: AgentEvent) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

function byteStream(bytes: Uint8Array, cuts: number[]): ReadableStream<Uint8Array> {
  const edges = [0, ...cuts, bytes.length];
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < edges.length - 1; i++) controller.enqueue(bytes.slice(edges[i], edges[i + 1]));
      controller.close();
    },
  });
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe("createSseParser", () => {
  it("emits a frame split across two chunks exactly once, intact", () => {
    const parser = createSseParser();
    const text = wire(status);

    const first = parser.push(text.slice(0, 31));
    const second = parser.push(text.slice(31));

    expect(first).toEqual([]);
    expect(second).toHaveLength(1);
    expect(parseAgentEvent(second[0])).toEqual(status);
    expect(parser.flush()).toEqual([]);
  });

  it("emits every frame when several arrive in one chunk", () => {
    const frames = createSseParser().push(wire(status) + wire({ ...status, label: "Next" }));

    expect(frames.map((f) => f.event)).toEqual(["status", "status"]);
  });

  it("accepts CRLF line endings, even when the CR and LF land in different chunks", () => {
    const parser = createSseParser();
    const text = wire(status).replaceAll("\n", "\r\n");

    // Cut between the CR and the LF of the final line ending.
    const frames = [...parser.push(text.slice(0, -1)), ...parser.push(text.slice(-1))];

    expect(frames).toHaveLength(1);
    expect(frames[0].event).toBe("status");
  });

  it("joins multi-line data with a newline", () => {
    const [frame] = createSseParser().push("event: x\ndata: one\ndata: two\n\n");

    expect(frame.data).toBe("one\ntwo");
  });

  it("ignores comment keep-alives and unknown fields", () => {
    const frames = createSseParser().push(`: keep-alive\n\nid: 7\nretry: 100\nevent: status\ndata: {}\n\n`);

    expect(frames).toEqual([{ event: "status", data: "{}" }]);
  });

  it("holds back an incomplete trailing frame", () => {
    const parser = createSseParser();

    expect(parser.push("event: status\ndata: {")).toEqual([]);
  });
});

describe("parseAgentEvent", () => {
  it("validates a known event against the shared schema", () => {
    expect(parseAgentEvent({ event: "status", data: JSON.stringify(status) })).toEqual(status);
  });

  it("ignores event types it does not know", () => {
    expect(parseAgentEvent({ event: "ping", data: JSON.stringify({ type: "ping", turnId: "t1", at: 1 }) })).toBeNull();
  });

  it("ignores malformed JSON", () => {
    expect(parseAgentEvent({ event: "status", data: "{not json" })).toBeNull();
  });

  it("ignores a known type whose payload breaks the schema", () => {
    expect(parseAgentEvent({ event: "status", data: JSON.stringify({ type: "status", turnId: "t1" }) })).toBeNull();
  });
});

describe("readAgentEvents", () => {
  it("decodes events from a byte stream cut at arbitrary points, including inside a multi-byte character", () => {
    const bytes = new TextEncoder().encode(wire(status) + wire({ ...status, label: "Prüfe Konto… ✓" }));
    const ellipsis = new TextEncoder().encode("…");
    const insideEllipsis = bytes.findIndex((b, i) => b === ellipsis[0] && bytes[i + 1] === ellipsis[1]) + 1;

    return expect(collect(readAgentEvents(byteStream(bytes, [7, insideEllipsis, bytes.length - 3])))).resolves.toEqual([
      status,
      { ...status, label: "Prüfe Konto… ✓" },
    ]);
  });

  it("skips frames it cannot use and keeps reading", async () => {
    const text = `event: ping\ndata: {}\n\n${wire(status)}event: status\ndata: oops\n\n${wire({ ...status, label: "Done" })}`;
    const bytes = new TextEncoder().encode(text);

    const events = await collect(readAgentEvents(byteStream(bytes, [])));

    expect(events.map((e) => (e.type === "status" ? e.label : e.type))).toEqual(["Checking the account…", "Done"]);
  });

  it("parses a final frame the server never terminated with a blank line", async () => {
    const bytes = new TextEncoder().encode(wire(status).trimEnd());

    expect(await collect(readAgentEvents(byteStream(bytes, [])))).toEqual([status]);
  });
});

describe("readAgentEvents activity", () => {
  it("reports every chunk, including comment-only keep-alive pings that carry no event", async () => {
    const bytes = new TextEncoder().encode(`: ping\n\n: ping\n\n${wire(status)}`);
    const onActivity = vi.fn();

    const events = await collect(readAgentEvents(byteStream(bytes, [8, 16]), onActivity));

    expect(events).toEqual([status]);
    expect(onActivity).toHaveBeenCalledTimes(3);
  });
});

describe("streamTurn", () => {
  const body = { text: "hello", mode: "text" } as const;
  const respond = (init: ResponseInit, payload: BodyInit | null) => async () => new Response(payload, init);

  it("POSTs the turn as JSON and yields the streamed events", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchImpl: typeof fetch = async (url, init) => {
      seen = { url: String(url), init: init ?? {} };
      return new Response(wire(status), { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const events = await collect(streamTurn("http://api.test/api/sessions/s1/turns", body, { fetchImpl }));

    expect(events).toEqual([status]);
    expect(seen?.url).toBe("http://api.test/api/sessions/s1/turns");
    expect(seen?.init.method).toBe("POST");
    expect(JSON.parse(String(seen?.init.body))).toEqual(body);
    expect(new Headers(seen?.init.headers).get("content-type")).toBe("application/json");
  });

  it("tells the caller about activity, so a quiet connection can be told from a stalled one", async () => {
    const onActivity = vi.fn();
    const fetchImpl: typeof fetch = async () => new Response(`: ping\n\n${wire(status)}`, { status: 200 });

    await collect(streamTurn("http://api.test/t", body, { fetchImpl, onActivity }));

    expect(onActivity).toHaveBeenCalled();
  });

  it("throws TurnHttpError carrying the server's error body on a 429", async () => {
    const fetchImpl = respond(
      { status: 429, headers: { "content-type": "application/json" } },
      JSON.stringify({ error: "rate_limited", message: "Slow down", retryAfterMs: 4_000 }),
    );

    const failure = await collect(streamTurn("http://api.test/t", body, { fetchImpl })).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(TurnHttpError);
    expect(failure).toMatchObject({ status: 429, retryAfterMs: 4_000, body: { error: "rate_limited" } });
  });

  it("falls back to the Retry-After header when the body has no wait time", async () => {
    const fetchImpl = respond(
      { status: 429, headers: { "content-type": "application/json", "retry-after": "7" } },
      JSON.stringify({ error: "Too Many Requests" }),
    );

    const failure = await collect(streamTurn("http://api.test/t", body, { fetchImpl })).catch((e: unknown) => e);

    expect(failure).toMatchObject({ status: 429, retryAfterMs: 7_000 });
  });

  it("throws TurnHttpError with a null body when the error response is not JSON", async () => {
    const fetchImpl = respond({ status: 502 }, "<html>Bad gateway</html>");

    const failure = await collect(streamTurn("http://api.test/t", body, { fetchImpl })).catch((e: unknown) => e);

    expect(failure).toMatchObject({ status: 502, body: null, retryAfterMs: null });
  });
});
