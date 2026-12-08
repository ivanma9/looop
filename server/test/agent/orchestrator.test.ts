import type Anthropic from "@anthropic-ai/sdk";
import { ChaosConfig, type AgentEvent } from "@looop/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordInterruption } from "../../src/agent/orchestrator";
import { closeDb, getDb } from "../../src/db/pool";
import { seedDemoData } from "../../src/db/seed";
import { MockModelClient } from "../../src/llm/mock-client";
import type { ModelClient } from "../../src/llm/types";
import { getEmbedder } from "../../src/rag/embedder";
import { ingestPolicies } from "../../src/rag/ingest";
import { refundRows, ticketRows } from "../tools/helpers";
import { truncate } from "../helpers/db";
import { makeDeps, one, only, play, types } from "./helpers";

const REFUND = "I'm ava@example.com, order ORD-5001 — please refund it";

beforeAll(async () => {
  await ingestPolicies(getDb(), getEmbedder()); // RAG tests truncate `chunks` in their afterAll
});
beforeEach(async () => {
  await truncate();
  await seedDemoData(getDb());
});
afterAll(closeDb);

const deps = makeDeps();
const newSession = () => deps.store.create();

describe("refund chain", () => {
  it("verify → search → refund, all ok; the answer is grounded; one refund row", async () => {
    const sid = await newSession();
    const events = await play(deps, sid, REFUND);

    const finished = only(events, "tool.finished");
    expect(finished.map((e) => [e.tool, e.ok])).toEqual([
      ["verify_customer", true],
      ["search_policies", true],
      ["issue_refund", true],
    ]);
    expect(finished[2]!.label).toBe("Refund processed");
    const final = one(events, "answer.final");
    expect(final.grounded).toBe(true);
    expect(final.text).toContain("R-");
    expect(final.citations.map((c) => c.docTitle)).toContain("Refund Policy");
    expect(types(events)[0]).toBe("turn.started");
    expect(types(events).at(-1)).toBe("turn.finished");
    expect(one(events, "turn.finished")).toMatchObject({ outcome: "answered", usage: { estimated: true } });
    expect(await refundRows()).toHaveLength(1);
    // every llm step and every tool leaves a span
    const kinds = only(events, "trace.span").map((s) => s.kind);
    expect(kinds.filter((k) => k === "llm")).toHaveLength(4);
    expect(kinds).toEqual(expect.arrayContaining(["tool", "retrieval", "guardrail"]));
  });

  it("labels a refund denial as denied, not processed", async () => {
    const sid = await newSession();
    const events = await play(deps, sid, "I'm dev@example.com, order ORD-5006 — refund it please");
    const refund = only(events, "tool.finished").find((e) => e.tool === "issue_refund")!;
    expect(refund).toMatchObject({ ok: true, label: "Refund denied" });
    expect(await refundRows()).toHaveLength(0);
  });
});

describe("memory across modes", () => {
  it("a voice follow-up in the same session skips verification and cites the SLA doc", async () => {
    const sid = await newSession();
    await play(deps, sid, REFUND, "text");
    const events = await play(deps, sid, "And what's my support SLA?", "voice");

    expect(only(events, "tool.started").map((e) => e.tool)).toEqual(["search_policies"]);
    expect(one(events, "turn.started").mode).toBe("voice");
    expect(one(events, "answer.final").citations.map((c) => c.docTitle).join()).toMatch(/SLA/i);
    const view = await deps.store.get(sid);
    expect(view!.transcript.map((m) => [m.role, m.mode])).toEqual([
      ["user", "text"],
      ["assistant", "text"],
      ["user", "voice"],
      ["assistant", "voice"],
    ]);
  });
});

describe("escalation", () => {
  it("out-of-scope question: retrieval not confident, escalated, ticket row, fixed text only", async () => {
    const sid = await newSession();
    const events = await play(deps, sid, "What's the weather in Paris?");

    expect(one(events, "retrieval").confident).toBe(false);
    const escalated = one(events, "escalated");
    const tickets = await ticketRows();
    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.id).toBe(escalated.ticketId);
    const final = one(events, "answer.final");
    expect(final.text).toContain(escalated.ticketId);
    expect(final.text).not.toMatch(/let me check/i); // the model's preamble is not part of the answer
    expect(final).toMatchObject({ grounded: true, citations: [], confidence: 0 });
    expect(only(events, "answer.retracted")).toHaveLength(0);
    expect(only(events, "tool.started").map((e) => e.tool)).toEqual(["search_policies"]); // the ticket is created in code
    expect(one(events, "turn.finished").outcome).toBe("escalated");
    expect((await deps.store.get(sid))!.state.escalatedTicketId).toBe(escalated.ticketId);
  });

  it("hallucination chaos: the unsupported credit is retracted and escalated", async () => {
    const sid = await newSession();
    await deps.store.setChaos(sid, ChaosConfig.parse({ hallucinate: true }));
    const events = await play(deps, sid, "How long do I have to request a refund on the Pro plan?");

    const deltas = only(events, "answer.delta").map((e) => e.text).join("");
    expect(deltas).toContain("$75 credit");
    const retracted = one(events, "answer.retracted");
    const escalated = one(events, "escalated");
    expect(retracted.replacement).toContain(escalated.ticketId);
    expect(only(events, "answer.final")).toHaveLength(0);
    const guard = only(events, "trace.span").find((s) => s.kind === "guardrail")!;
    expect(guard.detail).toMatchObject({ grounded: false });
    const view = await deps.store.get(sid);
    expect(view!.transcript.at(-1)).toMatchObject({ status: "retracted", text: retracted.replacement });
  });

  it("after escalation a refund request is never paid", async () => {
    const sid = await newSession();
    await play(deps, sid, "What's the weather in Paris?");
    const events = await play(deps, sid, REFUND);

    const refund = only(events, "tool.finished").find((e) => e.tool === "issue_refund");
    if (refund) expect(refund.output).toMatchObject({ status: "denied", reason: "session_escalated" });
    expect(await refundRows()).toHaveLength(0);
  });

  it("the customer can accept an escalation offer: a ticket is created and confirmed", async () => {
    const sid = await newSession();
    await play(deps, sid, "I'm dev@example.com, order ORD-5006 — refund it please"); // denied, offers a human
    const events = await play(deps, sid, "yes please");
    expect(only(events, "tool.started").map((e) => e.tool)).toEqual(["create_escalation_ticket"]);
    const escalated = one(events, "escalated"); // a model-created ticket also reaches the banner
    expect(one(events, "answer.final")).toMatchObject({ grounded: true });
    expect(one(events, "answer.final").text).toContain(escalated.ticketId);
    expect(await ticketRows()).toHaveLength(1);
    expect((await deps.store.get(sid))!.state.escalatedTicketId).toBe(escalated.ticketId);
  });
});

describe("failures", () => {
  it("a tool failing after its retry: failed event, tool_failed error, history still valid", async () => {
    const sid = await newSession();
    await deps.store.setChaos(sid, ChaosConfig.parse({ tools: { verify_customer: "error" } }));
    const events = await play(deps, sid, REFUND);

    const finished = only(events, "tool.finished")[0]!;
    expect(finished).toMatchObject({ tool: "verify_customer", ok: false, attempts: 2, label: "Couldn't verify the account" });
    expect(one(events, "error")).toMatchObject({ code: "tool_failed", retryable: true });
    expect(one(events, "turn.finished").outcome).toBe("failed");

    const { history } = (await deps.store.get(sid))!;
    const used = history.flatMap((m) => (Array.isArray(m.content) ? m.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])) : []));
    const answered = history.flatMap((m) =>
      Array.isArray(m.content) ? m.content.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])) : [],
    );
    expect(used.length).toBeGreaterThan(0);
    expect(answered.sort()).toEqual(used.sort());
    expect(history.filter((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"))).toHaveLength(1);
  });

  it("a model that always calls a tool stops after 6 steps with step_limit", async () => {
    let calls = 0;
    const looping: ModelClient = {
      model: "claude-opus-5-5",
      mocked: true,
      async createTurn() {
        calls++;
        return toolUseMessage(calls, "verify_customer", { email: "ava@example.com", orderId: "ORD-5001" });
      },
    };
    const sid = await newSession();
    const events = await play(makeDeps({ model: looping }), sid, "hello");
    expect(calls).toBe(6);
    expect(one(events, "error")).toMatchObject({ code: "step_limit" });
    expect(one(events, "turn.finished").outcome).toBe("failed");
  });

  it("an unknown tool name gets an error tool_result and no tool events", async () => {
    let calls = 0;
    const odd: ModelClient = {
      model: "claude-opus-5-5",
      mocked: true,
      async createTurn(req) {
        if (calls++ === 0) return toolUseMessage(1, "delete_everything", {});
        req.onText("Done.");
        return textMessage("Done.");
      },
    };
    const sid = await newSession();
    const events = await play(makeDeps({ model: odd }), sid, "hello");
    expect(only(events, "tool.started")).toHaveLength(0);
    const { history } = (await deps.store.get(sid))!;
    const reply = history.find((m) => m.role === "user" && Array.isArray(m.content) && m.content[0]?.type === "tool_result");
    const result = (reply!.content as Anthropic.Beta.BetaToolResultBlockParam[])[0]!;
    expect(result).toMatchObject({ type: "tool_result", is_error: true });
  });

  it("llm timeout chaos with a 100 ms step timeout → llm_timeout, retryable", async () => {
    const sid = await newSession();
    await deps.store.setChaos(sid, ChaosConfig.parse({ llm: "timeout" }));
    const events = await play(makeDeps({ stepTimeoutMs: 100 }), sid, "hello");
    expect(one(events, "error")).toMatchObject({ code: "llm_timeout", retryable: true });
    expect(one(events, "turn.finished").outcome).toBe("failed");
  });

  it("llm rate_limit chaos recovers after one retry", async () => {
    const sid = await newSession();
    await deps.store.setChaos(sid, ChaosConfig.parse({ llm: "rate_limit" }));
    const events = await play(deps, sid, "What's the SLA on the enterprise plan?");
    expect(only(events, "error")).toHaveLength(0);
    expect(one(events, "answer.final").grounded).toBe(true);
    expect(types(events).at(-1)).toBe("turn.finished");
  });

  it("a persistent rate limit surfaces rate_limited with retryAfterMs", async () => {
    const limited: ModelClient = {
      model: "claude-opus-5-5",
      mocked: true,
      async createTurn() {
        const { ModelError } = await import("../../src/llm/types");
        throw new ModelError("rate_limited", "slow down", 10);
      },
    };
    const sid = await newSession();
    const events = await play(makeDeps({ model: limited }), sid, "hello");
    expect(one(events, "error")).toMatchObject({ code: "rate_limited", retryable: true, retryAfterMs: 10 });
  });
});

describe("metrics", () => {
  it("turn.finished carries first-token latency, summed usage, cost and mean confidence", async () => {
    const sid = await newSession();
    const events = await play(deps, sid, "How long do I have to request a refund on the Pro plan?");
    const spans = only(events, "trace.span").filter((s) => s.kind === "llm");
    const done = one(events, "turn.finished");
    expect(done.latency.firstTokenMs).not.toBeNull();
    expect(done.usage.inputTokens).toBe(spans.reduce((n, s) => n + s.usage!.inputTokens, 0));
    expect(done.usage.estimated).toBe(true);
    expect(done.costUsd).toBeCloseTo(spans.reduce((n, s) => n + s.costUsd!, 0), 10);
    const retrieval = one(events, "retrieval");
    const margin = Math.min(1, Math.max(0, (retrieval.topScore - retrieval.threshold) / (1 - retrieval.threshold)));
    const guard = only(events, "trace.span").find((s) => s.kind === "guardrail")!.detail as { ratio: number };
    expect(done.confidence).toBeCloseTo((margin + guard.ratio) / 2, 10);
  });

  it("TokenBudget leaves a mocked turn alone and exhausts once the tokens it is given reach the limit", async () => {
    const budget = new (await import("../../src/agent/budget")).TokenBudget(1_000_000_000);
    const sid = await newSession();
    const events = await play(makeDeps({ budget }), sid, "hello");
    const usage = one(events, "turn.finished").usage;
    const probe = new (await import("../../src/agent/budget")).TokenBudget(usage.inputTokens + usage.outputTokens);
    probe.add(usage.inputTokens + usage.outputTokens);
    expect(probe.exhausted()).toBe(true);
    expect(budget.exhausted()).toBe(false);
  });
});

describe("interruption", () => {
  it("is recorded on the transcript, shown to the model once, and history is left alone", async () => {
    const notes: string[] = [];
    const spy: ModelClient = {
      get model() {
        return inner.model;
      },
      mocked: true,
      createTurn(req) {
        notes.push(req.sessionNote);
        return inner.createTurn(req);
      },
    };
    const inner = new MockModelClient();
    const d = makeDeps({ model: spy });
    const sid = await d.store.create();
    const first = await play(d, sid, "What's the SLA on the enterprise plan?", "voice");
    const messageId = one(first, "answer.final").messageId;
    const before = (await d.store.get(sid))!.history;

    const heard = (await d.store.get(sid))!.transcript.find((m) => m.id === messageId)!.text.split(/\s+/).slice(0, 3).join(" ");
    expect(await recordInterruption(d.store, sid, { messageId, wordsHeard: 3 })).toBe("ok");
    expect(await recordInterruption(d.store, sid, { messageId: "nope", wordsHeard: 1 })).toBe("not_found");
    const view = (await d.store.get(sid))!;
    expect(view.transcript.find((m) => m.id === messageId)).toMatchObject({ status: "interrupted", text: heard });
    expect(view.history).toEqual(before);

    notes.length = 0;
    await play(d, sid, "thanks", "voice");
    expect(notes.every((n) => JSON.parse(n).interruptedAnswer?.spokenText === heard)).toBe(true);
    notes.length = 0;
    await play(d, sid, "thanks again", "voice");
    expect(notes.some((n) => "interruptedAnswer" in JSON.parse(n))).toBe(false);
  });
});

// --- scripted model messages ---------------------------------------------------------------------

function baseMessage(content: Anthropic.Beta.BetaContentBlock[], stop: "tool_use" | "end_turn"): Anthropic.Beta.BetaMessage {
  return {
    id: "msg_x",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  } as unknown as Anthropic.Beta.BetaMessage;
}
const toolUseMessage = (n: number, name: string, input: unknown) =>
  baseMessage([{ type: "tool_use", id: `toolu_${n}`, name, input } as Anthropic.Beta.BetaContentBlock], "tool_use");
const textMessage = (text: string) => baseMessage([{ type: "text", text, citations: null }], "end_turn");

export type { AgentEvent };
