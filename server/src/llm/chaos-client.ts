import type { ChaosConfig } from "@looop/shared";
import { ModelError, type ModelClient, type ModelRequest } from "./types";

/** Injects the session's LLM faults. Tool faults and hallucination are handled elsewhere. */
export function withChaos(client: ModelClient, getChaos: () => ChaosConfig): ModelClient {
  // A turn is every call sharing one request signal: rate-limit only its first call so the retry succeeds.
  const rateLimited = new WeakSet<AbortSignal>();
  return {
    get model() {
      return client.model;
    },
    get mocked() {
      return client.mocked;
    },
    async createTurn(req: ModelRequest) {
      const { llm } = getChaos();
      if (llm === "timeout") await stall(req.signal);
      if (llm === "rate_limit" && !rateLimited.has(req.signal)) {
        rateLimited.add(req.signal);
        throw new ModelError("rate_limited", "Rate limited (injected)", 2000);
      }
      return client.createTurn(req);
    },
  };
}

/** Never resolves; fails when the caller's timeout aborts the request, as a hung connection would. */
function stall(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const fail = () => reject(new ModelError("timeout", "Model request timed out (injected)"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}
