import { CreateTurnBody } from "@looop/shared";
import type { FastifyInstance } from "fastify";
import { runTurn, type AgentDeps } from "../../agent/orchestrator";
import { openSse } from "../sse";
import { badRequest, sessionMissing } from "./sessions";

export function turnRoutes(app: FastifyInstance, opts: { agent: AgentDeps; webOrigin: string; turnsPerMinute: number }) {
  const { agent } = opts;

  app.post<{ Params: { id: string } }>(
    "/api/sessions/:id/turns",
    { config: { rateLimit: { max: opts.turnsPerMinute, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = CreateTurnBody.safeParse(req.body);
      if (!body.success) return badRequest(reply, body.error.issues.map((i) => i.message).join("; "));
      if (!(await agent.store.get(req.params.id))) return sessionMissing(reply);
      if (agent.budget.exhausted()) {
        const retryAfterMs = agent.budget.msUntilReset();
        return reply
          .code(429)
          .header("Retry-After", Math.ceil(retryAfterMs / 1000))
          .send({ error: "budget_exhausted", message: "The demo's daily model budget is used up. Try again tomorrow.", retryAfterMs });
      }

      const stream = openSse(reply, opts.webOrigin);
      try {
        await runTurn(agent, { sessionId: req.params.id, ...body.data }, stream.send, stream.signal);
      } catch (err) {
        req.log.error(err, "turn failed");
      } finally {
        stream.end();
      }
    },
  );
}
