import type { RealtimeTokenResponse } from "@looop/shared";
import type { FastifyInstance } from "fastify";

export function buildRealtimeTokenRequest(key: string, model: string): { url: string; init: RequestInit } {
  return {
    url: "https://api.openai.com/v1/realtime/client_secrets",
    init: {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ session: { type: "realtime", model, audio: { output: { voice: "marin" } } } }),
    },
  };
}

/** Mints a short-lived client secret so the browser can open the Realtime connection without ever seeing our key. */
export function realtimeRoutes(app: FastifyInstance, opts: { openaiKey?: string; model: string }) {
  app.post("/api/realtime/token", async (_req, reply) => {
    if (!opts.openaiKey) return reply.code(501).send({ error: "voice_simulated", message: "Voice runs in simulated mode." });
    const { url, init } = buildRealtimeTokenRequest(opts.openaiKey, opts.model);
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
      const body = (await response.json().catch(() => null)) as { value?: unknown; expires_at?: unknown } | null;
      if (!response.ok || typeof body?.value !== "string") {
        return reply.code(502).send({ error: "realtime_unavailable", message: "Couldn't start a voice session." });
      }
      const out: RealtimeTokenResponse = {
        value: body.value,
        model: opts.model,
        ...(typeof body.expires_at === "number" && { expiresAt: body.expires_at * 1000 }),
      };
      return out;
    } catch {
      return reply.code(502).send({ error: "realtime_unavailable", message: "Couldn't start a voice session." });
    }
  });
}
