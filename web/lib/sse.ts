import { AgentEvent, ApiError, type CreateTurnBody } from "@looop/shared";

export interface SseFrame {
  event: string;
  data: string;
}

/**
 * Incremental parser for the `text/event-stream` wire format.
 * Chunks may split a frame anywhere, including between the CR and LF of a line ending.
 */
export function createSseParser(): { push(chunk: string): SseFrame[]; flush(): SseFrame[] } {
  let buffer = "";

  return {
    push(chunk) {
      buffer += chunk;
      // A trailing CR may be the first half of a CRLF; wait for the next chunk before normalising it.
      const heldCr = buffer.endsWith("\r") ? "\r" : "";
      const text = (heldCr ? buffer.slice(0, -1) : buffer).replace(/\r\n?/g, "\n");

      const frames: SseFrame[] = [];
      let start = 0;
      for (let end = text.indexOf("\n\n"); end !== -1; end = text.indexOf("\n\n", start)) {
        const frame = parseFrame(text.slice(start, end));
        if (frame) frames.push(frame);
        start = end + 2;
      }
      buffer = text.slice(start) + heldCr;
      return frames;
    },

    // Being liberal at end-of-stream: a last frame missing its blank line is still dispatched.
    // Truncated JSON is rejected later by parseAgentEvent.
    flush() {
      const frame = parseFrame(buffer.replace(/\r\n?/g, "\n").trim());
      buffer = "";
      return frame ? [frame] : [];
    },
  };
}

function parseFrame(block: string): SseFrame | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return data.length > 0 ? { event, data: data.join("\n") } : null;
}

/** Validates a frame against the shared contract. Unknown or malformed frames are dropped, not fatal. */
export function parseAgentEvent(frame: SseFrame): AgentEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(frame.data);
  } catch {
    return null;
  }
  const parsed = AgentEvent.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** `onActivity` fires for every chunk of bytes, comment-only keep-alive pings included, so silence can be told from a stall. */
export async function* readAgentEvents(body: ReadableStream<Uint8Array>, onActivity?: () => void): AsyncGenerator<AgentEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onActivity?.();
      yield* events(parser.push(decoder.decode(value, { stream: true })));
    }
    yield* events([...parser.push(decoder.decode()), ...parser.flush()]);
  } finally {
    // Stops the download if the consumer bails out early (abort, navigation).
    reader.cancel().catch(() => undefined);
  }
}

function* events(frames: SseFrame[]): Generator<AgentEvent> {
  for (const frame of frames) {
    const event = parseAgentEvent(frame);
    if (event) yield event;
  }
}

/** A non-2xx answer from the turns endpoint, with whatever structured detail the server sent. */
export class TurnHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiError | null,
    readonly retryAfterMs: number | null,
  ) {
    super(body?.message ?? `Turn request failed with HTTP ${status}`);
  }
}

export async function* streamTurn(
  url: string,
  body: CreateTurnBody,
  { signal, fetchImpl = fetch, onActivity }: { signal?: AbortSignal; fetchImpl?: typeof fetch; onActivity?: () => void } = {},
): AsyncGenerator<AgentEvent> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw await toHttpError(response);
  if (!response.body) throw new Error("The server sent no response body.");
  onActivity?.();
  yield* readAgentEvents(response.body, onActivity);
}

async function toHttpError(response: Response): Promise<TurnHttpError> {
  const parsed = ApiError.safeParse(await response.json().catch(() => null));
  const body = parsed.success ? parsed.data : null;
  const header = Number(response.headers.get("retry-after"));
  const retryAfterMs = body?.retryAfterMs ?? (header > 0 ? header * 1000 : null);
  return new TurnHttpError(response.status, body, retryAfterMs);
}
