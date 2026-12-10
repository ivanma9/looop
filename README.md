# Acme Cloud Support Agent

A customer-support AI agent with streaming chat and live voice. It chains tools (verify the customer → retrieve tier-specific policy → act), grounds every answer in retrieved policy, escalates to a human when it isn't confident, and shows its work in an observability drawer.

> **Model calls are mocked until API keys are added.** The mock planner follows Claude's exact tool-calling and streaming shapes at realistic latency (≈0.7 s to first token, ≈60 tokens/s, 150–800 ms per tool), with token counts and costs estimated at Claude Sonnet 5.5 prices. Retrieval, guardrails, tools, database and UI are all real. Set `ANTHROPIC_API_KEY` to switch the agent to Claude, and `OPENAI_API_KEY` to switch voice from simulated to OpenAI Realtime.

## Quick start

Requires Node 22 (`nvm use`) and Docker.

```bash
npm install
cp .env.example .env
npm run setup   # Postgres + pgvector in Docker, schema, demo data, policy ingest
npm run dev     # server on :8787, web on :3000
```

Open http://localhost:3000, pick a demo customer, and try:

| Try | What it shows |
|---|---|
| "Hi, I'm ava@example.com, order ORD-5001 — I'd like a refund" | verify → policy search → refund, each step streamed live |
| Same as Ava, order ORD-5002 ($480 on Pro) | Refund denied over the $200 Pro cap, offer to escalate |
| "What's the weather in Paris?" | Low retrieval confidence → escalation ticket, no invented answer |
| Fault menu → "Inject hallucination", then ask a policy question | Draft streams, fails the grounding check, gets retracted |
| Fault menu → tool error / timeout / LLM rate limit | Retries, then a graceful error with retry |
| Voice mode, then interrupt the agent mid-answer | Barge-in truncates the transcript to what was "heard" |
| Verify in text, switch to voice, ask for a refund | Same session memory across modes, no re-verification |

```bash
npm test               # server (Postgres) + web
npm run eval:guardrail # re-calibrates the confidence threshold
```

## Architecture

```mermaid
flowchart LR
  subgraph Browser["web/ (Next.js)"]
    Chat[Chat + step indicators]
    Voice[Voice: simulated / Realtime WebRTC]
    Drawer[Observability drawer]
  end
  subgraph Server["server/ (Fastify)"]
    HTTP[HTTP + SSE<br/>rate limits, budget]
    Orch[Orchestrator<br/>state machine + tool loop]
    Model[ModelClient<br/>mock planner / Claude]
    Guard[Guardrails<br/>threshold + grounding]
    Tools[Tools<br/>verify · search · refund · ticket]
    RAG[RAG<br/>chunker · MiniLM · retriever]
  end
  DB[(Postgres + pgvector)]
  Chat -- POST turn / SSE events --> HTTP
  Voice -- consult_support_agent --> HTTP
  HTTP --> Orch
  Orch --> Model
  Orch --> Guard
  Orch --> Tools
  Tools --> RAG
  Tools --> DB
  RAG --> DB
  Orch -- trace spans --> Drawer
```

| Module | Responsibility |
|---|---|
| `shared/` | Zod contracts used by both sides: tool inputs/outputs, the `AgentEvent` stream, API bodies |
| `server/src/agent/` | Orchestrator, system prompt, session store (Postgres jsonb), per-session lock, token budget |
| `server/src/llm/` | `ModelClient` interface; mock planner with latency profiles; Claude client; fault-injection wrapper; usage + pricing |
| `server/src/tools/` | The four tools, each with its own guards; `runTool` adds validation, timeouts, one retry and fault injection |
| `server/src/rag/` | Heading-aware chunker, local embeddings, idempotent ingest, tier-filtered retrieval |
| `server/src/guardrails/` | Grounding checker (lexical now, Claude-based when keyed) |
| `server/src/http/` | Routes, SSE, CORS, rate limits |
| `web/lib/` | SSE client, pure event reducer, voice transports |

### One brain for chat and voice

Chat and voice run through the same orchestrator, tools, guardrails and session. Text turns POST to `/api/sessions/:id/turns` and read the SSE stream. In voice mode with OpenAI Realtime, the voice model only handles speech: it has a single tool, `consult_support_agent`, which runs the same backend turn, and it speaks the checked answer. Without a key, a simulated transport reproduces Realtime-like timing, waveform, filler phrase and barge-in. Memory carries across modes because both write to one session.

### A turn, step by step

1. The user's message is appended to the session; `turn.started`.
2. The model streams a draft (`answer.delta`) and requests tools. Every tool call is validated against its schema, checked against session preconditions, run with a timeout and one retry, and streamed as `tool.started` / `tool.finished`.
3. If retrieval comes back below the confidence threshold, the loop stops: a ticket is created in code and the user gets a fixed escalation message. The model never answers below the threshold.
4. When the model finishes, the draft is checked against the retrieved policy and tool outputs in the history the model was sent (this turn and the earlier turns in its 10-turn window), never against customer or assistant text. It is then either confirmed (`answer.final`, with citations) or retracted and escalated (`answer.retracted`).
5. `turn.finished` reports latency, time to first token, tokens, cost and a confidence score. Every model call, tool call, retrieval and guardrail decision is also emitted as a `trace.span` for the drawer.

## RAG and chunking

The corpus is 10 policy and troubleshooting docs for a fictional SaaS, "Acme Cloud" (`server/src/data/policies/`), split into 72 chunks.

- **Split on structure, not on size.** Chunks follow H2/H3 headings, because support questions map to policy sections. Sections over 900 characters split on paragraph and sentence boundaries, with 120 characters of overlap.
- **Tables never split.** A rate table cut in half answers wrong, so a table stays whole with its lead-in sentence.
- **Context header.** Each chunk is embedded with `Doc title › Section`, so a short section like "Pro" still carries the context "Refund Policy › Refunds › Pro".
- **Tier metadata.** A `<!-- tiers: enterprise -->` tag marks restricted sections, and subsections inherit their parent's tag. Retrieval filters on the verified customer's tier, so a Basic customer never sees Enterprise-only terms (tested for every tier).
- **Idempotent ingest.** Chunks are keyed by content hash: unchanged chunks aren't re-embedded, a changed tier tag updates without re-embedding, and removed sections are deleted. An empty docs folder fails instead of wiping the index.
- **Local embeddings.** `all-MiniLM-L6-v2` (384 dimensions, quantized, about 23 MB) runs in the server via transformers.js: no key, no per-query cost, about 3 ms per warm query. It's weaker than hosted models but enough for a corpus this size. Search is exact, with no ANN index, which is fine below a few thousand chunks.

## Guardrails and confidence

| Layer | What it stops |
|---|---|
| Similarity threshold (0.305, calibrated) | Off-topic questions reaching the model. Escalation happens in code, before any generation |
| Grounding check whenever a tool ran, policy was retrieved, or the draft makes a claim | Claims, especially numbers, that aren't supported by the retrieved policy or the tool results. The draft is retracted and escalated |
| Tool guards in code + DB constraints | Refunds without verification, for another customer's order, over the tier cap, outside the window, on an inactive contract, or twice |
| Schema validation on every tool call | Malformed or injected tool arguments; the model can't set idempotency keys or customer ids |

**Calibration.** `npm run eval:guardrail` scores 29 in-scope, 25 out-of-scope and 27 edge queries, then picks the threshold with the best F1:

| Set | n | Similarity scores (min / median / max) |
|---|---|---|
| In-scope | 29 | 0.356 / 0.659 / 0.843 |
| Out-of-scope | 25 | 0.057 / 0.126 / 0.255 |

The threshold sits in the gap between the two, with about a 0.10 margin, and gives F1 = 1.0 on this set. That is in-sample (the corpus and queries were written together), so treat it as optimistic. The threshold judges *topic*, not answerability: "Who is the CEO of Acme Cloud?" scores 0.43 and passes, which is why the grounding check and the code-level tool guards exist.

**Confidence score.** Each turn reports the mean of the retrieval margin, `(top score − threshold) / (1 − threshold)`, and the grounding ratio, the share of supported claims.

**Draft, then confirm.** Chat streams the draft immediately in a muted "checking against policy" state, and it only becomes an answer once the check passes. This keeps the streaming feel without showing unchecked text as final. Voice only ever speaks checked answers.

## Resilience

- **Fault injection per session** (the fault menu): tool error, timeout or slowness; LLM timeout or rate limit; an injected hallucination. Each one produces a visible, recoverable UI state.
- **Model calls:** a 20 s step timeout, one retry on rate limits that honors `retry-after`, a maximum of 6 steps per turn, and a refusal mapped to a graceful message.
- **Tools:** an 8 s timeout and one retry. Refund retries are safe because the idempotency key is set by code and a unique index allows one refund per order. Concurrency is tested with 15 simultaneous sessions.
- **History stays valid on failure:** every `tool_use` gets a `tool_result`, and full assistant content is preserved.
- **Abuse and cost:** per-IP rate limits (60 requests/min, 15 turns/min) and a daily token budget that returns `429 budget_exhausted`. CORS is locked to the web origin. The OpenAI key never reaches the browser, since voice uses short-lived client secrets.

## Key trade-offs

| Decision | Chosen | Trade-off accepted |
|---|---|---|
| Brain | One Claude agent loop for chat and voice | Voice adds a hop (Realtime → agent) for one set of guardrails and one memory |
| Loop | Hand-written state machine on the Messages API, instead of Tool Runner or Managed Agents | More code to own; in return a mockable client, per-step events, guards enforced in code, and low latency |
| Until keys | Mock planner at realistic latency | It only understands the demo intents |
| Voice now | Fully simulated, with the Realtime path behind the same interface | Nothing spoken is heard until the OpenAI key arrives |
| Embeddings | Local MiniLM, kept in production | Weaker than hosted embeddings, plus a ~23 MB model and server CPU |
| Answer checking | Stream as draft, then confirm or retract | More UI states |
| Escalation | In code when retrieval isn't confident | Some borderline questions escalate that a human could have answered |
| Database | Postgres + pgvector everywhere (Docker locally) | Docker is required for development and tests |
| Single instance | In-process session lock, token budget and traces | Scaling out needs Redis-style shared state |

## Testing

637 tests (453 server, 184 web), driven by the plan's assertions and written test-first. The critical refund guards were each proven by breaking the guard and watching a real refund get written:

| Case | Expected |
|---|---|
| Unverified session | denied, `not_verified` |
| Verified as Ben, refunding Ava's order (IDOR) | denied, `not_owner` |
| $250 on a $480 Pro order (cap $200) | denied, `over_cap` |
| 20-day-old Basic order (14-day window) | denied, `outside_window` |
| Expired or past-due contract | denied, `contract_inactive` |
| Concurrent refunds on one order | exactly one issued, one row |

## Configuration

See `.env.example`. Everything is optional locally. `ANTHROPIC_API_KEY` switches the agent to `claude-sonnet-5-5`, with adaptive thinking, effort set by `CLAUDE_EFFORT`. Server-side refusal fallback is on for other `CLAUDE_MODEL` values, not for `claude-sonnet-5-5`. `OPENAI_API_KEY` switches voice to `gpt-realtime-2.1` over WebRTC. `LATENCY_PROFILE=off` removes the simulated delays.

## Deploy

- **Database:** Neon Postgres. The server creates the `vector` extension, schema, demo data and policy embeddings on every start, so no manual migration step.
- **Server:** Render free tier, from the `render.yaml` Blueprint. Enter `DATABASE_URL` (Neon, `sslmode=require`) in the dashboard; `WEB_ORIGIN` and `TRUST_PROXY=1` are preset. Leave the API keys unset to run mocked. The free tier sleeps after 15 idle minutes, so the first request after that takes about a minute.
- **Web:** Vercel, project root directory `web`, with `NEXT_PUBLIC_API_URL` set to the Render URL.

## Known limits

- The mock planner covers refunds, policy and troubleshooting questions, identity and escalation; anything else gets a help message.
- The Realtime voice path and the Claude client are written against current docs but haven't run live yet.
- Rate limits, session locks, the token budget and traces are per process, so scaling out needs shared state.
- The demo reset endpoint is unauthenticated by design, for reviewers.
