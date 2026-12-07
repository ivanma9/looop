# Customer Support AI Agent — Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** A working local build of the customer-support agent (streaming chat, simulated voice, RAG + guardrails, chained tools, observability drawer) in a few hours, with model calls mocked at realistic latency until API keys arrive.

**Architecture:** npm workspaces: `shared/` (zod contracts), `server/` (Fastify + agent orchestrator + tools + RAG on Postgres/pgvector), `web/` (Next.js). One orchestrator serves chat and voice; every step is an event streamed to the browser over SSE. Model access sits behind a `ModelClient` interface: a mock planner today, Claude (`claude-opus-5-5`) when `ANTHROPIC_API_KEY` is set.

**Tech stack:** Node 22 (nvm), TypeScript, zod 4, Fastify 5, pg + pgvector (Docker `pgvector/pgvector:pg17`), `@huggingface/transformers` (all-MiniLM-L6-v2, 384-dim), `@anthropic-ai/sdk`, Next.js 16 + Tailwind, Vitest.

Requirements: `docs/checklist.md`. Contracts: `shared/src/*.ts` (source of truth — read before coding).

---

## Decisions and trade-offs (for the README)

| Decision | Chosen | Trade-off accepted |
|---|---|---|
| Brain | One Claude agent loop for chat and voice | Voice gets an extra hop (Realtime → agent) in exchange for one set of guardrails and one memory |
| Loop | Hand-written state machine around the Messages API (not Tool Runner / Managed Agents) | More code we own; in return: mockable client, per-step events, guards enforced in code, low per-turn latency |
| Until keys arrive | Mock planner with realistic latency + token/cost estimates | Mock only understands the demo intents; free-form questions get a polite fallback |
| Voice now | Fully simulated (scripted transcript, synthetic waveform, Realtime-like timing); Realtime path written behind the same interface | Nothing you say is heard until the OpenAI key arrives |
| Embeddings | Local all-MiniLM-L6-v2 (transformers.js), kept in prod | Weaker than hosted models; ~23 MB model download + server CPU; zero per-query cost |
| Answer checking | Stream as draft → grounding check → confirm or retract | Extra UI states; nothing unchecked is shown as final. Voice only speaks checked answers |
| Database | Docker Postgres + pgvector locally and in tests; managed Postgres in prod via `DATABASE_URL` | Docker must run for dev and tests |
| Escalation | Low retrieval confidence escalates in code, before the model writes anything | Some borderline questions escalate that a human might have answered |
| Refund limits | Enforced in tool code + DB constraints, never by prompt | — |
| Traces | Kept in memory per session and streamed live | Lost on server restart (shortcut, fine for a demo) |

---

## Environment

Every shell command runs with Node 22: `export PATH="$HOME/.nvm/versions/node/v22.23.4/bin:$PATH"`.
Postgres: `docker compose up -d` → `postgres://postgres:postgres@localhost:5433/support` (dev) and `.../support_test` (tests).
**Subagents never run `npm install` or edit any `package.json`** — all dependencies are pre-installed in Task A. If something is missing, stop and report it.

## Mock fidelity (latency profile)

`server/src/llm/latency.ts` exports profiles; `LATENCY_PROFILE=realistic|off` (tests use `off`). Ranges are uniform random `[min, max]` ms.

| Step | realistic |
|---|---|
| Model time-to-first-token | 500–900 |
| Model output speed | 45–75 tokens/s (≈4 chars/token), streamed in 3–6 char chunks |
| Tool-call input generation | 150–350 |
| `verify_customer` upstream | 180–420 |
| `search_policies` extra (on top of real embedding + query time) | 40–120 |
| `issue_refund` upstream | 400–800 |
| `create_escalation_ticket` upstream | 250–500 |
| Grounding check | 600–1200 |
| Voice (client): end-of-speech detection | 500 |
| Voice: filler phrase starts after | 350–600 |
| Voice: agent speech rate / user speech rate | 2.6 / 2.8 words/s |

Token usage in mock mode: `ceil(chars / 4)` for input (system + messages + tools JSON) and output; `estimated: true`. Pricing (`server/src/llm/pricing.ts`): `claude-opus-5-5` $4 in / $20 out / $0.20 cache-read per MTok. Realtime pricing: not filled until the key arrives — the drawer shows "simulated".

---

## Task A — Foundation (main session, sequential)

Files: root `package.json` (workspaces, scripts), `.nvmrc`, `.gitignore`, `.env.example`, `docker-compose.yml`, `docker/initdb.sql`, `tsconfig.base.json`, `shared/` (contracts), `server/` skeleton (`src/config.ts`, `src/db/{pool,schema.sql,migrate}.ts`, `vitest.config.ts`, `test/helpers/db.ts`), `web/` from `create-next-app`.
Done when: `docker compose up -d`, `npm run db:migrate`, `npm test` (empty suites pass), `npm run dev -w web` serves the default page. Commit `chore: scaffold monorepo, contracts and db`.

---

## Task B1 — Policy corpus + RAG (subagent, parallel)

**Files:** `server/src/data/policies/*.md` (8–10 docs), `server/src/rag/{chunker,embedder,store,retriever,ingest}.ts`, `server/src/rag/threshold.json`, `server/scripts/eval-guardrail.ts`, `server/src/data/eval-queries.json`, `server/test/rag/*.test.ts`.

**Corpus:** fictional SaaS "Acme Cloud". Docs: refund policy, cancellation, billing & invoices, support SLAs, account security, escalation policy, data & privacy, troubleshooting (login, sync, performance). Front-matter: `title`, `type: policy|troubleshooting`. A section restricted to tiers carries `<!-- tiers: pro, enterprise -->` on the line after its heading; untagged sections apply to all tiers. Numbers must match `server/src/data/tier-rules.ts` (B2): refund caps basic $50 / pro $200 / enterprise $1,000; windows 14 / 30 / 60 days; first-response SLA 72h / 24h / 4h. At least one enterprise-only section (dedicated support line) and one table.

**Chunker** (`chunkDocument(docId, markdown) → Chunk[]`): split at H2/H3; target ≤ 900 chars with 120-char overlap when a section is split; never split inside a markdown table; each chunk's `content` starts with `"{docTitle} › {section}\n\n"`; `tiers` from the tag or `['all']`; `contentHash` = sha256 of content.

**Embedder:** `@huggingface/transformers` `pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2')`, mean pooling + normalize, dim 384, model cache in `server/.cache/models` (git-ignored). Lazy singleton.

**Store/ingest:** `npm run ingest -w server` — idempotent: upsert by chunk id, skip unchanged hashes, delete chunks of removed sections.

**Retriever** (`search(query, { tier, k=4 }) → SearchPoliciesOutput`): cosine via pgvector `<=>`; filter `tiers && ARRAY['all', tier]` (tier null → `'all'` only); `confident = topScore >= threshold` (threshold from `threshold.json`).

**Eval script:** labeled in-scope / out-of-scope / edge queries (≥ 15 each) → scores; pick the threshold that maximizes F1 of in-scope vs out-of-scope; write `threshold.json` `{ model, threshold, precision, recall, f1, evaluatedAt }`; print a table.

**Test assertions** (watch each fail first):
1. A doc with H2 "Refunds" + H3 "Pro" yields chunks whose `section` values are `"Refunds"` and `"Refunds › Pro"`.
2. Chunk content begins with `"Refund Policy › Refunds\n\n"`.
3. A section with a 12-row table longer than 900 chars stays one chunk containing every table row.
4. A long prose section splits into ≥ 2 chunks, consecutive chunks share ≥ 100 chars.
5. `<!-- tiers: enterprise -->` → `tiers = ['enterprise']`; untagged → `['all']`.
6. Same input twice → identical ids and hashes (determinism).
7. (DB) after ingest, a `basic` search for the enterprise-only topic never returns that chunk; an `enterprise` search does.
8. (DB) running ingest twice leaves the chunk count unchanged and re-embeds nothing (embed call count 0 on second run).
9. (DB) "What's the weather in Paris?" → `confident === false`; "How long do I have to request a refund on the Pro plan?" → `confident === true` and top hit section mentions Pro.
10. Query validation: `""`, `"   "`, 501 chars → zod error from `SearchPoliciesInput`.

---

## Task B2 — Domain data + tools (subagent, parallel)

**Files:** `server/src/data/{customers,tier-rules}.ts`, `server/src/db/seed.ts`, `server/src/tools/{types,verify-customer,search-policies,issue-refund,create-ticket,registry,run-tool}.ts`, `server/test/tools/*.test.ts`.

**Seed (relative dates at seed time):**

| Customer | Email | Tier | Contract | Orders |
|---|---|---|---|---|
| C-1001 Ava Chen | ava@example.com | pro | active | ORD-5001 $120 (10 d ago), ORD-5002 $480 (5 d) |
| C-1002 Ben Ortiz | ben@example.com | basic | active | ORD-5003 $35 (20 d), ORD-5004 $29 (3 d) |
| C-1003 Chloe Park | chloe@example.com | enterprise | active | ORD-5005 $900 (40 d) |
| C-1004 Dev Patel | dev@example.com | pro | expired | ORD-5006 $99 (7 d) |
| C-1005 Emma Rossi | emma@example.com | basic | past_due | ORD-5007 $19 (2 d) |
| C-1006 Finn Walsh | finn@example.com | enterprise | active | ORD-5008 $1,500 (10 d) |

**Tool rules** (types from `shared/src/tools.ts`; `ToolContext` in `server/src/tools/types.ts`):
- `verify_customer`: match email (case-insensitive) **and** an order owned by that customer → verified with tier, contract, orders; else `{ verified: false, reason: 'no_match' }` (same reply for unknown email and wrong order — no account enumeration).
- `search_policies`: delegates to `ctx.retriever.search(query, { tier: ctx.session.customer?.tier ?? null })`.
- `issue_refund` checks in this order: session escalated → `session_escalated`; not verified → `not_verified`; order missing → `order_not_found`; order not owned by the verified customer → `not_owner`; contract not active → `contract_inactive`; older than tier window → `outside_window`; amount > min(order amount, tier cap) → `over_cap`; existing refund for the order → same idempotency key returns the original `issued` result, otherwise `already_refunded`. Insert inside a transaction; the DB unique index on `refunds(order_id)` is the last line of defence. Idempotency key = `${sessionId}:${orderId}` (set by code, never by the model).
- `create_escalation_ticket`: inserts a ticket (`T-` + 6 chars), returns `{ ticketId, status: 'open' }`.
- `runTool(name, rawInput, ctx)`: zod-validate input (invalid → `{ ok: false, error: 'invalid_input' }`), apply chaos (`error` → throw, `timeout` → wait past the 8 s tool timeout, `slow` → +3 s), simulated upstream latency, timeout via `AbortSignal`, **one retry** on thrown errors/timeouts, validate output; returns `{ ok, output?, error?, durationMs, attempts }`. Refund retries are safe because of the idempotency key.

**Critical test assertions — refund (break the guard, paste the failure, restore):**
1. Unverified session refunding ORD-5001 → `denied / not_verified`, no row written.
2. Session verified as Ben (C-1002) refunding Ava's ORD-5001 → `denied / not_owner` (IDOR).
3. Ava refunding $250 on ORD-5002 ($480 order, pro cap $200) → `denied / over_cap`.
4. Ben refunding ORD-5003 (20 d old, basic window 14 d) → `denied / outside_window`.
5. Dev (expired) refunding ORD-5006 → `denied / contract_inactive`; Emma (past_due) → same.
6. Ava refunding $120 on ORD-5001 → `issued`, exactly one row in `refunds`.
7. Replay with the same session (same idempotency key) → same `refundId`, still one row.
8. A second session (verified Ava) refunding ORD-5001 again → `denied / already_refunded`.
9. Two concurrent refunds for ORD-5004 from two sessions (`Promise.all`) → exactly one `issued`, one `already_refunded`, one row.
10. Escalated session → `denied / session_escalated`.
11. Missing order ORD-9999 → `denied / order_not_found`.

**Other assertions:** verify with right email + wrong customer's order → `no_match`; email in different case → verified; `IssueRefundInput` rejects amount `0`, `-5`, `12.5`, missing reason, whitespace reason; `runTool` with chaos `error` makes 2 attempts then `ok: false`; chaos `timeout` → `ok: false, error: 'timeout'` with `attempts: 2` (use a short timeout override in tests); invalid input never calls the tool.

---

## Task B3 — LLM layer: mock planner, Claude client, grounding (subagent, parallel)

**Files:** `server/src/llm/{types,latency,pricing,usage,mock-client,claude-client,chaos-client}.ts`, `server/src/guardrails/{grounding,claude-grounding}.ts`, `server/test/llm/*.test.ts`.

**Interfaces** (`server/src/llm/types.ts`):
```ts
export interface ModelRequest {
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];   // persisted history + this turn
  sessionNote: string;                           // JSON session state; sent as a trailing system message
  tools: Anthropic.Beta.BetaTool[];
  signal: AbortSignal;
  onText(delta: string): void;
}
export interface ModelClient { readonly model: string; readonly mocked: boolean; createTurn(req: ModelRequest): Promise<Anthropic.Beta.BetaMessage>; }
export class ModelError extends Error { constructor(readonly kind: 'timeout'|'rate_limited'|'unavailable'|'refusal', message: string, readonly retryAfterMs?: number) { super(message); } }
export interface GroundingChecker { check(answer: string, evidence: { chunks: PolicyHit[]; toolOutputs: unknown[] }, signal: AbortSignal): Promise<{ grounded: boolean; ratio: number; unsupported: string[] }>; }
```

**Mock planner** (`MockModelClient`) decides from the latest user text, the tool results since it, and `sessionNote` (`{ customer: {name,tier,contractStatus,orders}|null, escalated }`):
- Intents by keywords: `refund` (refund, money back, charged, reimburse), `question` (anything else with a "?" or policy/troubleshooting words), `greeting`, `identify` (message has an email and an `ORD-####`).
- Not verified + email and order in text → `tool_use verify_customer`.
- Refund intent, not verified, details missing → text asking for email + order number (no tool).
- Refund intent, verified, no `search_policies` this turn → `search_policies("refund policy {tier} plan")`; then `issue_refund(orderId from text or the single eligible order, amount from text "$X" else full order amount, reason)`; then a final answer quoting the policy line and the refund result.
- Question → `search_policies(user text)` → final answer: one or two sentences lifted from the top hit + "(Source: {docTitle} › {section})".
- Before each `tool_use`, stream a short preamble ("Let me check that for you."). Tool `input` must validate against the shared schemas.
- Greeting / unknown with nothing to search → short help text listing what it can do.
- Respects the latency profile (TTFT, tokens/s, tool-input delay) and the abort signal; returns a `BetaMessage`-shaped object (cast) with `model: 'claude-opus-5-5'`, estimated `usage`.

**Claude client** (`ClaudeModelClient`, used when `ANTHROPIC_API_KEY` is set; not runnable until then): `client.beta.messages.stream({ model: 'claude-opus-5-5', max_tokens: 4096, system, tools (each with eager_input_streaming: true), messages: [...messages, { role: 'system', content: sessionNote }], output_config: { effort: env.CLAUDE_EFFORT ?? 'medium' }, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })`, `stream.on('text', onText)`, `await stream.finalMessage()`. Map SDK errors: `Anthropic.RateLimitError` → `rate_limited` (retry-after header), `APIConnectionTimeoutError`/abort → `timeout`, other `APIError` → `unavailable`; `stop_reason === 'refusal'` → `refusal`. No `tool_choice` forcing (400 on this model). Keep thinking/fallback blocks: the orchestrator appends the full `content`.

**Chaos wrapper** (`withChaos(client, () => chaos)`): `llm: 'timeout'` → wait until aborted; `llm: 'rate_limit'` → throw `rate_limited` (retryAfterMs 2000) on the first call of each turn.

**Grounding — lexical (default):** split the answer into sentences; a sentence is a *claim* if it has a number, `$`, `%`, a duration (days/hours), or a policy word (refund, cancel, sla, credit, eligible, window, cap, invoice). A claim is supported if every number in it appears in the evidence text and ≥ 60% of its content words (no stopwords) appear in the evidence. `ratio` = supported claims / claims (1 when none). `grounded = unsupported.length === 0`.
**Grounding — Claude** (when key set): `client.messages.parse` with `zodOutputFormat` → `{ supported: boolean, unsupported_sentences: string[] }`; refusal/parse failure → not grounded (fail closed). Untested until key.

**Test assertions:**
1. Mock, unverified, "I'm ava@example.com, order ORD-5001, I want a refund" → first turn is `tool_use verify_customer {email:'ava@example.com', orderId:'ORD-5001'}`.
2. Feeding back a verified result → next turn `tool_use search_policies`; after that `tool_use issue_refund {orderId:'ORD-5001', amountCents:12000}`; after the refund result → `end_turn` text containing the refund id.
3. "What's the SLA on the enterprise plan?" with no customer → `search_policies` with that text.
4. Every `tool_use.input` from the mock passes the matching shared zod schema.
5. With `LATENCY_PROFILE=realistic`, the first `onText` fires ≥ 500 ms after the call; with `off`, < 50 ms.
6. Abort mid-stream → rejects with `ModelError('timeout')` within 50 ms.
7. Chaos `rate_limit` → first call throws `rate_limited` with `retryAfterMs 2000`.
8. Grounding: answer "Pro customers can request refunds within 30 days." vs a chunk saying "30 days" for Pro → grounded; "You'll also get a $75 credit." → not grounded, sentence listed; "Thanks for reaching out!" → no claims, grounded, ratio 1; refund id/amount present only in tool output → grounded.
9. Usage: estimated tokens = ceil(chars/4); cost for 1,000,000 input + 1,000,000 output on `claude-opus-5-5` = $24.00.

---

## Task B4 — Web UI (subagent, parallel)

**Files:** `web/app/page.tsx`, `web/app/layout.tsx`, `web/components/{Chat,MessageBubble,StepIndicators,ObservabilityDrawer,ChaosMenu,CustomerPicker,VoicePanel,Waveform,ErrorNotice}.tsx`, `web/lib/{api,sse,turn-reducer}.ts`, `web/lib/voice/{types,simulated,realtime}.ts`, `web/test/*.test.ts`.

- `lib/sse.ts`: POST + `fetch` stream reader parsing `event:`/`data:` frames into `AgentEvent` (validated with the shared schema; unknown → ignored).
- `lib/turn-reducer.ts` (pure): `applyEvent(state, event)` builds the UI model — messages, per-turn steps, draft vs final vs retracted bubbles, escalation banner, errors, trace spans, per-turn and session metrics.
- Chat: streaming draft bubble (muted, "Checking against policy…" badge) → final (citations listed) or retracted (replaced text, "Retracted — not supported by policy" note). Step indicators: running spinner / done ✓ with duration / failed ✗ with attempts. Escalation banner with ticket id; input stays usable.
- Error notice: rate limit with countdown + retry; timeout / tool failure / unavailable with retry (resends the last user text); connection lost mid-stream.
- Observability drawer (collapsible, right side; bottom sheet on narrow screens): per turn — total latency, time to first token, tokens in/out (marked "estimated" when mocked), cost, confidence; expandable spans (llm / tool / retrieval / guardrail) with JSON detail; session totals.
- Chaos menu: per-tool error/timeout/slow, LLM timeout/rate-limit, "inject hallucination" → `PUT /api/sessions/:id/chaos`.
- Customer picker: `GET /api/demo/customers` → click inserts "Hi, I'm {email}, order {orderId}."
- Voice: `VoiceTransport` interface (`start`, `stop`, `say(text)` for simulated input, `interrupt()`, events: `state`, `userTranscript`, `agentTranscript`, `level` 0..1). Simulated transport: user picks a suggested utterance or types it → user "speaks" (transcript word by word at 2.8 w/s, synthetic waveform) → 500 ms end-of-speech → filler "One moment, let me check." → backend turn with `mode: 'voice'` (step indicators shown) → agent "speaks" `answer.final` text at 2.6 w/s with waveform. Interrupt (mic button or new utterance while the agent speaks): stop at once, truncate the transcript to the words "spoken", mark "interrupted", `POST /interrupt { messageId, wordsHeard }` (the server cuts its own stored answer to that many words). Realtime transport: written to the documented API (`POST /api/realtime/token` → `{ value }`; SDP to `https://api.openai.com/v1/realtime/calls`, `Content-Type: application/sdp`; data channel `oai-events`; model `gpt-realtime-2.1`); verify event names against the OpenAI Realtime API reference before writing; chosen only when the token endpoint returns 200.
- Accessibility: status updates in an `aria-live="polite"` region; all controls keyboard-reachable; visible focus.

**Test assertions (reducer, pure):**
1. `answer.delta` ×3 then `answer.final` → one assistant message, status `final`, text from `answer.final`, citations set.
2. `answer.delta` then `answer.retracted` → status `retracted`, text = replacement.
3. `tool.started` then `tool.finished {ok:false, attempts:2}` → step status `failed`, attempts 2.
4. `escalated` → `state.escalation.ticketId` set.
5. `error {code:'rate_limited', retryAfterMs:2000}` → notice with `retryAt = at + 2000`.
6. `turn.finished` → metrics row with totalMs, firstTokenMs, tokens, cost; session totals summed across two turns.
7. Events for an unknown turnId after `turn.finished` don't crash and are ignored.
8. SSE parser: a frame split across two chunks is parsed once, correctly.

---

## Task C — Orchestrator + HTTP server (subagent, after B1–B3)

**Files:** `server/src/agent/{orchestrator,prompt,session-store,state}.ts`, `server/src/http/{app,sse}.ts`, `server/src/http/routes/{sessions,turns,chaos,demo,realtime,health}.ts`, `server/src/index.ts`, `server/test/agent/*.test.ts`, `server/test/http/*.test.ts`.

**Orchestrator** `runTurn({ sessionId, text, mode }, emit)`:
1. Per-session mutex (in-process; shortcut: single instance). Load session; append user text to history + transcript; `turn.started`.
2. Loop, max 6 model steps, 20 s per-step timeout: `model.createTurn` (deltas → `answer.delta` on the turn's draft `messageId`); `trace.span(llm)` with usage + cost. Retry `rate_limited` once after `retryAfterMs`, then emit `error`.
3. `tool_use` blocks: validate + preconditions → `runTool` → `tool.started/finished`, `trace.span(tool)`; state reducers (`verify_customer` ok → `session.customer`); every `tool_use` gets a `tool_result` (`is_error: true` on failure) in **one** user message.
4. `search_policies` result with `confident === false` → stop the loop, create a ticket in code, emit `retrieval` + `escalated`, reply with a fixed message ("I'm not confident our policies cover this, so I've passed it to a human — ticket T-…"). The model never answers below the threshold.
5. A tool failing after its retry → graceful text + `error {code:'tool_failed', retryable:true}`; history stays valid.
6. `end_turn` → optional injected hallucination (chaos) appended to the draft → `answer.checking` → grounding against this turn's hits + tool outputs (skipped when nothing was retrieved and the draft has no claims) → `answer.final` (citations = hits cited) or `answer.retracted` + ticket + `escalated`.
7. Save history (full assistant `content`, never just text), transcript, state; `turn.finished` with latency, usage, cost, confidence = mean of retrieval margin and grounding ratio.

**Prompt** (`prompt.ts`): role, tools, rules — verify identity before account actions; call `search_policies` before stating any policy; answer only from retrieved text and cite `docTitle › section`; never promise credits/exceptions; refunds only through `issue_refund`; escalate when unsure. Static (cache-friendly); session state goes in `sessionNote`.

**HTTP:** `POST /api/sessions` → `{ sessionId }`; `GET /api/sessions/:id` → `SessionView`; `POST /api/sessions/:id/turns` (body `CreateTurnBody`) → `text/event-stream` until `turn.finished`; `POST /api/sessions/:id/interrupt`; `PUT /api/sessions/:id/chaos`; `GET /api/demo/customers`; `POST /api/realtime/token` → 501 `{ error: 'voice_simulated' }` without `OPENAI_API_KEY`, else mint via `POST https://api.openai.com/v1/realtime/client_secrets`; `GET /health`. `@fastify/cors` (origin = `WEB_ORIGIN`), `@fastify/rate-limit` (60 req/min per IP; turns 15/min), daily token budget (`DAILY_TOKEN_BUDGET`) → 429 `budget_exhausted`. Zod validation on every body → 400.

**Test assertions** (mock model, `LATENCY_PROFILE=off`, test DB):
1. "I'm ava@example.com, order ORD-5001 — please refund it" → tool events in order verify → search → refund, all ok; `answer.final` grounded; one refund row.
2. Follow-up turn in **voice** mode, same session: "And what's my support SLA?" → no `verify_customer` call (memory carried across modes); answer cites the SLA doc.
3. "What's the weather in Paris?" → `retrieval {confident:false}`, `escalated`, ticket row, no `answer.final` from the model (fixed escalation text only).
4. Chaos `verify_customer: 'error'` → `tool.finished {ok:false, attempts:2}`, `error {code:'tool_failed'}`, session history has a `tool_result` for every `tool_use`.
5. Chaos hallucinate on a policy question → `answer.retracted` + `escalated`.
6. After escalation, a refund request → `issue_refund` denied `session_escalated` (or never attempted) — no refund row.
7. A model that always returns `tool_use` → stops after 6 steps with `error {code:'step_limit'}`.
8. Chaos `llm: 'timeout'` (per-step timeout overridden to 100 ms) → `error {code:'llm_timeout', retryable:true}`.
9. Chaos `llm: 'rate_limit'` → recovers after one retry; `turn.finished` emitted.
10. HTTP: turns endpoint responds `text/event-stream` and the last frame is `turn.finished`; invalid body → 400; 16th turn in a minute → 429; `POST /api/realtime/token` without key → 501.

---

## Task D — Integration and resilience (main session + subagent)

Run server + web together; click through every demo path (refund, policy question, out-of-scope, each chaos toggle, voice with interruption, mode switch). Fix what breaks. Code review (`superpowers:requesting-code-review`) until no Critical/Important issues. Commit `feat: working local build with mocked models [ship]`.

## Task E — Docs and handoff

README (architecture diagram, flows, chunking choices, guardrail design + eval numbers, trade-offs table above, local setup, what changes when keys arrive), `.env.example`, Loom script. Then, with the user: GitHub repo (public/private), keys, deploy (Vercel + always-on host + managed Postgres).

## Execution order

A (main) → B1, B2, B3, B4 in parallel (subagents, separate directories, no installs) → review → C → D → E.
TDD for every task: write the test, run it, paste the failing output (must be the expected assertion failure), implement, run green. Critical refund tests also get the break-the-guard proof.
