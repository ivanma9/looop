import { sleep } from "./latency";
import { ModelError } from "./types";

/**
 * Waits `ms` (never less: Node timers can fire a millisecond early) and turns an abort into
 * ModelError('timeout') so callers see the same error a real stalled request would produce.
 */
export async function wait(ms: number, signal: AbortSignal): Promise<void> {
  const end = performance.now() + ms;
  try {
    do {
      await sleep(Math.ceil(end - performance.now()), signal);
    } while (performance.now() < end);
  } catch (err) {
    if (signal.aborted) throw new ModelError("timeout", "Request aborted");
    throw err;
  }
}
