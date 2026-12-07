import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { TokenBudget } from "../agent/budget";
import type { AgentDeps } from "../agent/orchestrator";
import { SessionStore } from "../agent/session-store";
import { config } from "../config";
import type { Db } from "../db/pool";
import type { GroundingChecker, ModelClient } from "../llm/types";
import type { Retriever } from "../rag/types";
import { demoRoutes } from "./routes/demo";
import { realtimeRoutes } from "./routes/realtime";
import { sessionRoutes } from "./routes/sessions";
import { turnRoutes } from "./routes/turns";

export interface AppDeps {
  db: Db;
  model: ModelClient;
  grounding: GroundingChecker;
  retriever: Retriever;
  budget?: TokenBudget;
  webOrigin?: string;
  /** Enables the Realtime token endpoint. Defaults to OPENAI_API_KEY. */
  openaiKey?: string;
  realtimeModel?: string;
  /** Moment the demo data was seeded; order dates in the demo customer list are relative to it. */
  seededAt?: Date;
  stepTimeoutMs?: number;
  toolTimeoutMs?: number;
  turnsPerMinute?: number;
  /** Proxy hops to trust; defaults to TRUST_PROXY. */
  trustProxy?: number;
}

/** Fastify 5 treats a plain number as "trust nobody", so the hop count becomes an explicit function: trust the first N hops from the socket. */
const trustHops = (n: number) => (n > 0 ? (_addr: string, hop: number) => hop < n : false);

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const webOrigin = deps.webOrigin ?? config.WEB_ORIGIN;
  const openaiKey = "openaiKey" in deps ? deps.openaiKey : config.OPENAI_API_KEY;
  const store = new SessionStore(deps.db);
  const app = Fastify({
    logger: config.NODE_ENV === "test" ? false : { level: "info" },
    trustProxy: trustHops(deps.trustProxy ?? config.TRUST_PROXY),
  });
  const agent: AgentDeps = {
    log: app.log,
    store,
    db: deps.db,
    model: deps.model,
    grounding: deps.grounding,
    retriever: deps.retriever,
    budget: deps.budget ?? new TokenBudget(config.DAILY_TOKEN_BUDGET),
    stepTimeoutMs: deps.stepTimeoutMs,
    toolTimeoutMs: deps.toolTimeoutMs,
  };

  // An empty body is valid for the endpoints that take none, even when the client says it is JSON.
  // Fastify's own parser keeps the __proto__ / constructor poisoning protection.
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    if (body === "") return done(null, undefined);
    parseJson(req, body as string, (err, parsed) =>
      err ? done(Object.assign(new Error("Body is not valid JSON."), { statusCode: 400 }), undefined) : done(null, parsed),
    );
  });

  app.setErrorHandler((error: { statusCode?: number; message: string; retryAfterMs?: number }, req, reply) => {
    const status = error.statusCode ?? 500;
    if (status === 429) return reply.code(429).send({ error: "rate_limited", message: error.message, retryAfterMs: error.retryAfterMs });
    if (status < 500) return reply.code(status).send({ error: "invalid_request", message: error.message });
    req.log.error(error, "request failed");
    return reply.code(500).send({ error: "internal", message: "Something went wrong on our side." });
  });

  await app.register(cors, {
    origin: webOrigin,
    methods: ["GET", "POST", "PUT", "OPTIONS"],
    allowedHeaders: ["content-type"],
    exposedHeaders: ["Retry-After"],
  });
  // shortcut: keyed by socket IP; behind a proxy set trustProxy so clients aren't all one address.
  await app.register(rateLimit, {
    max: 60,
    timeWindow: "1 minute",
    errorResponseBuilder: (_req, ctx) =>
      Object.assign(new Error(`Too many requests. Try again in ${Math.ceil(ctx.ttl / 1000)}s.`), { statusCode: 429, retryAfterMs: ctx.ttl }),
  });

  app.get("/health", { config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await deps.db.query("SELECT 1");
      return { ok: true };
    } catch (err) {
      app.log.error(err, "health check failed");
      return reply.code(503).send({ ok: false });
    }
  });
  sessionRoutes(app, { store, model: deps.model, voice: openaiKey ? "realtime" : "simulated" });
  turnRoutes(app, { agent, webOrigin, turnsPerMinute: deps.turnsPerMinute ?? 15 });
  const clock = { now: deps.seededAt ?? new Date() };
  demoRoutes(app, { db: deps.db, clock, resetsPerMinute: 5 });
  realtimeRoutes(app, { openaiKey, model: deps.realtimeModel ?? config.REALTIME_MODEL });
  return app;
}
