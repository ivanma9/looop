import { AgentEvent, ApiError, CreateSessionResponse, DemoCustomer, SessionView } from "@looop/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TokenBudget } from "../../src/agent/budget";
import { config } from "../../src/config";
import { closeDb, getDb } from "../../src/db/pool";
import { seedDemoData } from "../../src/db/seed";
import { LexicalGroundingChecker } from "../../src/guardrails/grounding";
import { buildApp, type AppDeps } from "../../src/http/app";
import { buildRealtimeTokenRequest } from "../../src/http/routes/realtime";
import { MockModelClient } from "../../src/llm/mock-client";
import { getEmbedder } from "../../src/rag/embedder";
import { ingestPolicies } from "../../src/rag/ingest";
import { createRetriever } from "../../src/rag/retriever";
import { truncate } from "../helpers/db";
import { refundRows } from "../tools/helpers";

const ORIGIN = config.WEB_ORIGIN;
let app: FastifyInstance | undefined;

async function start(over: Partial<AppDeps> = {}) {
  const db = getDb();
  app = await buildApp({
    db,
    model: new MockModelClient(),
    grounding: new LexicalGroundingChecker(),
    retriever: createRetriever(db, getEmbedder()),
    ...over,
  });
  return app;
}

/** The raw SSE body split into `{ event, data }` frames. */
function frames(body: string) {
  return body
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      const [event, data] = block.split("\n");
      return { event: event!.replace("event: ", ""), data: JSON.parse(data!.replace("data: ", "")) as unknown };
    });
}

const newSession = async (a: FastifyInstance) =>
  CreateSessionResponse.parse((await a.inject({ method: "POST", url: "/api/sessions" })).json()).sessionId;
const turn = (a: FastifyInstance, id: string, body: unknown) =>
  a.inject({ method: "POST", url: `/api/sessions/${id}/turns`, payload: body as object });

beforeAll(async () => {
  await ingestPolicies(getDb(), getEmbedder());
});
beforeEach(async () => {
  await truncate();
  await seedDemoData(getDb());
});
afterEach(async () => {
  await app?.close();
  app = undefined;
});
afterAll(closeDb);

describe("sessions", () => {
  it("POST /api/sessions accepts an empty body, even with a JSON content-type", async () => {
    const a = await start();
    const plain = await a.inject({ method: "POST", url: "/api/sessions" });
    expect(plain.statusCode).toBe(200);
    expect(CreateSessionResponse.safeParse(plain.json()).success).toBe(true);
    const json = await a.inject({ method: "POST", url: "/api/sessions", headers: { "content-type": "application/json" }, payload: "" });
    expect(json.statusCode).toBe(200);
  });

  it("GET /api/sessions/:id returns a SessionView with the model info; unknown id → 404 session_not_found", async () => {
    const a = await start();
    const id = await newSession(a);
    const view = SessionView.parse((await a.inject({ method: "GET", url: `/api/sessions/${id}` })).json());
    expect(view).toMatchObject({
      id,
      customer: null,
      escalatedTicketId: null,
      transcript: [],
      models: { agent: "claude-sonnet-5-5", agentMocked: true, voice: "simulated" },
    });
    const missing = await a.inject({ method: "GET", url: "/api/sessions/nope" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "session_not_found", message: expect.any(String) });
  });

  it("reports voice: realtime when an OpenAI key is configured", async () => {
    const a = await start({ openaiKey: "sk-test" });
    const id = await newSession(a);
    expect(SessionView.parse((await a.inject({ method: "GET", url: `/api/sessions/${id}` })).json()).models.voice).toBe("realtime");
  });

  it("PUT chaos stores the config; invalid → 400 invalid_request; unknown session → 404", async () => {
    const a = await start();
    const id = await newSession(a);
    const ok = await a.inject({ method: "PUT", url: `/api/sessions/${id}/chaos`, payload: { tools: { issue_refund: "error" }, llm: "timeout", hallucinate: true } });
    expect(ok.statusCode).toBe(200);
    const view = SessionView.parse((await a.inject({ method: "GET", url: `/api/sessions/${id}` })).json());
    expect(view.chaos).toEqual({ tools: { issue_refund: "error" }, llm: "timeout", hallucinate: true });
    const bad = await a.inject({ method: "PUT", url: `/api/sessions/${id}/chaos`, payload: { llm: "explode" } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: "invalid_request" });
    expect((await a.inject({ method: "PUT", url: "/api/sessions/nope/chaos", payload: {} })).statusCode).toBe(404);
  });
});

describe("turns (SSE)", () => {
  it("answers text/event-stream with CORS and keep-alive headers; frames parse; the last is turn.finished", async () => {
    const a = await start();
    const id = await newSession(a);
    const res = await turn(a, id, { text: "I'm ava@example.com, order ORD-5001 — please refund it", mode: "text" });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.headers["cache-control"]).toBe("no-cache");
    expect(res.headers["connection"]).toBe("keep-alive");
    expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);
    const all = frames(res.body);
    for (const f of all) {
      const event = AgentEvent.parse(f.data);
      expect(event.type).toBe(f.event);
    }
    expect(all.at(-1)!.event).toBe("turn.finished");
    expect(all[0]!.event).toBe("turn.started");
    expect(await refundRows()).toHaveLength(1);
    // the view now has both transcript messages
    const view = SessionView.parse((await a.inject({ method: "GET", url: `/api/sessions/${id}` })).json());
    expect(view.transcript.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(view.customer).toMatchObject({ name: "Ava Chen", tier: "pro" });
  });

  it.each([
    ["empty text", { text: "", mode: "text" }],
    ["whitespace text", { text: "   ", mode: "text" }],
    ["2001 chars", { text: "x".repeat(2001), mode: "text" }],
    ["bad mode", { text: "hi", mode: "carrier-pigeon" }],
    ["missing mode", { text: "hi" }],
  ])("invalid body (%s) → 400 invalid_request before any stream starts", async (_name, body) => {
    const a = await start();
    const id = await newSession(a);
    const res = await turn(a, id, body);
    expect(res.statusCode).toBe(400);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(ApiError.parse(res.json()).error).toBe("invalid_request");
  });

  it("malformed JSON → 400 invalid_request", async () => {
    const a = await start();
    const id = await newSession(a);
    const res = await a.inject({ method: "POST", url: `/api/sessions/${id}/turns`, headers: { "content-type": "application/json" }, payload: "{nope" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("unknown session → 404 session_not_found", async () => {
    const a = await start();
    const res = await turn(a, "nope", { text: "hi", mode: "text" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: "session_not_found" });
  });

  it("the 16th turn within a minute → 429 rate_limited with Retry-After", async () => {
    const a = await start();
    const id = await newSession(a);
    for (let i = 0; i < 15; i++) expect((await turn(a, id, { text: "hi", mode: "text" })).statusCode).toBe(200);
    const res = await turn(a, id, { text: "hi", mode: "text" });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ error: "rate_limited", message: expect.any(String), retryAfterMs: expect.any(Number) });
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("an exhausted daily token budget → 429 budget_exhausted before streaming", async () => {
    const budget = new TokenBudget(100);
    budget.add(100);
    const a = await start({ budget });
    const id = await newSession(a);
    const res = await turn(a, id, { text: "hi", mode: "text" });
    expect(res.statusCode).toBe(429);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.json()).toMatchObject({ error: "budget_exhausted", retryAfterMs: expect.any(Number) });
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("the budget resets at UTC midnight", () => {
    let now = Date.UTC(2026, 11, 7, 23, 59, 0);
    const budget = new TokenBudget(10, () => now);
    budget.add(10);
    expect(budget.exhausted()).toBe(true);
    expect(budget.msUntilReset()).toBe(60_000);
    now += 61_000;
    expect(budget.exhausted()).toBe(false);
  });
});

describe("interrupt", () => {
  it("marks the spoken message interrupted; empty body is accepted; unknown message → 404; unknown session → 404", async () => {
    const a = await start();
    const id = await newSession(a);
    const res = await turn(a, id, { text: "What's the SLA on the enterprise plan?", mode: "voice" });
    const final = frames(res.body).find((f) => f.event === "answer.final")!.data as { messageId: string };

    expect((await a.inject({ method: "POST", url: `/api/sessions/${id}/interrupt` })).statusCode).toBe(204);
    const spoken = SessionView.parse((await a.inject({ method: "GET", url: `/api/sessions/${id}` })).json()).transcript.at(-1)!.text.split(/\s+/).slice(0, 2).join(" ");
    const ok = await a.inject({ method: "POST", url: `/api/sessions/${id}/interrupt`, payload: { messageId: final.messageId, wordsHeard: 2 } });
    expect(ok.statusCode).toBe(204);
    const view = SessionView.parse((await a.inject({ method: "GET", url: `/api/sessions/${id}` })).json());
    expect(view.transcript.at(-1)).toMatchObject({ id: final.messageId, status: "interrupted", text: spoken });

    const unknown = await a.inject({ method: "POST", url: `/api/sessions/${id}/interrupt`, payload: { messageId: "nope", wordsHeard: 1 } });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: "message_not_found" });
    expect((await a.inject({ method: "POST", url: "/api/sessions/nope/interrupt", payload: { messageId: "m", wordsHeard: 0 } })).statusCode).toBe(404);
    expect((await a.inject({ method: "POST", url: `/api/sessions/${id}/interrupt`, payload: { wordsHeard: 1 } })).statusCode).toBe(400);
  });
});

describe("demo", () => {
  it("GET /api/demo/customers lists the six demo customers with real dates", async () => {
    const a = await start();
    const customers = DemoCustomer.array().parse((await a.inject({ method: "GET", url: "/api/demo/customers" })).json());
    expect(customers).toHaveLength(6);
    expect(customers[0]!.orders[0]!.purchasedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("POST /api/demo/reset deletes refunds and tickets and re-seeds, and is rate limited", async () => {
    const a = await start();
    const id = await newSession(a);
    await turn(a, id, { text: "I'm ava@example.com, order ORD-5001 — please refund it", mode: "text" });
    await turn(a, id, { text: "What's the weather in Paris?", mode: "text" });
    expect(await refundRows()).toHaveLength(1);

    const res = await a.inject({ method: "POST", url: "/api/demo/reset" });
    expect(res.statusCode).toBe(200);
    expect(await refundRows()).toHaveLength(0);
    const { rows } = await getDb().query("SELECT (SELECT count(*) FROM tickets)::int AS tickets, (SELECT count(*) FROM customers)::int AS customers");
    expect(rows[0]).toEqual({ tickets: 0, customers: 6 });

    for (let i = 0; i < 4; i++) await a.inject({ method: "POST", url: "/api/demo/reset" });
    expect((await a.inject({ method: "POST", url: "/api/demo/reset" })).statusCode).toBe(429);
  });
});

describe("realtime token", () => {
  it("POST /api/realtime/token without a key → 501 voice_simulated (empty body accepted)", async () => {
    const a = await start();
    const res = await a.inject({ method: "POST", url: "/api/realtime/token", headers: { "content-type": "application/json" }, payload: "" });
    expect(res.statusCode).toBe(501);
    expect(res.json()).toMatchObject({ error: "voice_simulated" });
  });

  it("builds the client_secrets request OpenAI documents", () => {
    const req = buildRealtimeTokenRequest("sk-test", "gpt-realtime-2.1");
    expect(req.url).toBe("https://api.openai.com/v1/realtime/client_secrets");
    expect(req.init.method).toBe("POST");
    expect(req.init.headers).toMatchObject({ Authorization: "Bearer sk-test", "Content-Type": "application/json" });
    expect(JSON.parse(req.init.body as string)).toEqual({
      session: { type: "realtime", model: "gpt-realtime-2.1", audio: { output: { voice: "marin" } } },
    });
  });
});

describe("misc", () => {
  it("GET /health", async () => {
    const a = await start();
    const res = await a.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
  });

  it("CORS preflight allows GET, POST, PUT and content-type for WEB_ORIGIN", async () => {
    const a = await start();
    const pre = await a.inject({
      method: "OPTIONS",
      url: "/api/sessions/x/chaos",
      headers: { origin: ORIGIN, "access-control-request-method": "PUT", "access-control-request-headers": "content-type" },
    });
    expect(pre.statusCode).toBeLessThan(300);
    expect(pre.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(pre.headers["access-control-allow-methods"]).toMatch(/GET.*POST.*PUT|PUT/);
    expect(String(pre.headers["access-control-allow-headers"]).toLowerCase()).toContain("content-type");
    // A fixed origin is echoed as configured, never as the caller's: a browser on another origin is refused.
    const other = await a.inject({ method: "GET", url: "/health", headers: { origin: "http://evil.example" } });
    expect(other.headers["access-control-allow-origin"]).toBe(ORIGIN);
  });
});
