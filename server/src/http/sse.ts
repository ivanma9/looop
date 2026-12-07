import type { AgentEvent } from "@looop/shared";
import type { FastifyReply } from "fastify";

const PING_MS = 15_000;

export interface SseStream {
  send(event: AgentEvent): void;
  end(): void;
  /** Aborts when the client disconnects before the stream ends. */
  signal: AbortSignal;
}

/** Takes over the raw response, so the CORS and streaming headers are ours to set. */
export function openSse(reply: FastifyReply, allowOrigin: string): SseStream {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": allowOrigin,
    Vary: "Origin",
    "X-Accel-Buffering": "no", // nginx-style proxies would otherwise buffer the stream
  });
  res.flushHeaders();

  const gone = new AbortController();
  // A comment frame keeps proxies from closing an idle stream and feeds the web client's inactivity timer.
  const ping = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(": ping\n\n");
  }, PING_MS);
  res.on("close", () => {
    clearInterval(ping);
    if (!res.writableEnded) gone.abort(new Error("client disconnected"));
  });

  return {
    signal: gone.signal,
    send(event) {
      if (!res.writableEnded && !res.destroyed) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    },
    end() {
      clearInterval(ping);
      if (!res.writableEnded) res.end();
    },
  };
}
