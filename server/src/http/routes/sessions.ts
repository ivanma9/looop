import { ChaosConfig, InterruptBody, type SessionView } from "@looop/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { recordInterruption } from "../../agent/orchestrator";
import type { SessionStore } from "../../agent/session-store";
import type { ModelClient } from "../../llm/types";

export const badRequest = (reply: FastifyReply, message: string) => reply.code(400).send({ error: "invalid_request", message });
export const sessionMissing = (reply: FastifyReply) =>
  reply.code(404).send({ error: "session_not_found", message: "That session doesn't exist (the server may have restarted)." });

export function sessionRoutes(
  app: FastifyInstance,
  opts: { store: SessionStore; model: ModelClient; voice: "simulated" | "realtime" },
) {
  const { store } = opts;

  app.post("/api/sessions", async () => ({ sessionId: await store.create() }));

  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    const session = await store.get(req.params.id);
    if (!session) return sessionMissing(reply);
    const customer = session.state.customer;
    const view: SessionView = {
      id: session.id,
      customer: customer && { customerId: customer.customerId, name: customer.name, tier: customer.tier, contractStatus: customer.contractStatus },
      escalatedTicketId: session.state.escalatedTicketId,
      transcript: session.transcript,
      chaos: session.state.chaos,
      models: { agent: opts.model.model, agentMocked: opts.model.mocked, voice: opts.voice },
    };
    return view;
  });

  app.put<{ Params: { id: string } }>("/api/sessions/:id/chaos", async (req, reply) => {
    const parsed = ChaosConfig.safeParse(req.body ?? {});
    if (!parsed.success) return badRequest(reply, parsed.error.message);
    if (!(await store.setChaos(req.params.id, parsed.data))) return sessionMissing(reply);
    return parsed.data;
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/interrupt", async (req, reply) => {
    if (!(await store.get(req.params.id))) return sessionMissing(reply);
    // Nothing to record without a body (the client has no message to cut off): accepted, no change.
    if (req.body === undefined) return reply.code(204).send();
    const parsed = InterruptBody.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error.message);
    const outcome = await recordInterruption(store, req.params.id, parsed.data);
    if (outcome === "not_found") return reply.code(404).send({ error: "message_not_found", message: "That message isn't in this session." });
    if (outcome === "rejected") {
      return reply.code(409).send({ error: "interrupt_rejected", message: "Only the start of the latest answer can be marked as heard." });
    }
    return reply.code(204).send();
  });
}
