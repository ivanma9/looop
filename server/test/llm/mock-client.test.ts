import type Anthropic from "@anthropic-ai/sdk";
import { RefundDenialReason, TOOL_SCHEMAS, type ToolName } from "@looop/shared";
import { describe, expect, it } from "vitest";
import { LexicalGroundingChecker } from "../../src/guardrails/grounding";
import { config } from "../../src/config";
import { MockModelClient } from "../../src/llm/mock-client";
import { ModelError } from "../../src/llm/types";
import { estimateTokens, usageFromMessage } from "../../src/llm/usage";
import {
  AVA,
  CANCEL_HIT,
  EMMA,
  ISSUED,
  REFUND_HIT,
  SLA_HIT,
  conversation,
  noteCustomer,
  request,
  run,
  searchOutput,
  step,
  type Msg,
  type Note,
} from "./fixtures";

const client = new MockModelClient(); // vitest sets LATENCY_PROFILE=off

const REFUND_TEXT = "I'm ava@example.com, order ORD-5001, I want a refund";
const SLA_QUESTION = "What's the SLA on the enterprise plan?";
const WINDOW_QUESTION = "How long do I have to request a refund on the Pro plan?";

const verifyStep = step("verify_customer", { email: "ava@example.com", orderId: "ORD-5001" }, AVA);
const searchStep = step("search_policies", { query: "refund policy pro plan" }, searchOutput([REFUND_HIT]));
const refundStep = step("issue_refund", { orderId: "ORD-5001", amountCents: 12000, reason: "x" }, ISSUED);
const ava: Note = { customer: noteCustomer(AVA) };

/** Plays a whole turn against the mock, answering each tool call with canned output. */
async function simulate(
  text: string,
  { note = {}, outputs = {} }: { note?: Note; outputs?: Partial<Record<ToolName, unknown>> } = {},
) {
  const results: Record<string, unknown> = {
    verify_customer: AVA,
    search_policies: searchOutput([REFUND_HIT]),
    issue_refund: ISSUED,
    ...outputs,
  };
  const messages: Msg[] = [{ role: "user", content: text }];
  const calls: Array<{ name: string; input: unknown }> = [];
  const toolOutputs: unknown[] = [];
  for (let i = 0; i < 6; i++) {
    const { req } = request(messages, note);
    const message = await client.createTurn(req);
    const toolUse = message.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    const said = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    if (!toolUse) {
      const search = results.search_policies as ReturnType<typeof searchOutput>;
      return { calls, final: said, evidence: { chunks: search.results, toolOutputs } };
    }
    calls.push({ name: toolUse.name, input: toolUse.input });
    toolOutputs.push(results[toolUse.name]);
    messages.push({
      role: "assistant",
      content: [
        { type: "text", text: said },
        { type: "tool_use", id: toolUse.id, name: toolUse.name, input: toolUse.input },
      ],
    });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUse.id, content: JSON.stringify(results[toolUse.name]) }],
    });
  }
  throw new Error("the mock never finished the turn");
}

describe("planner: identity and the refund chain", () => {
  it("unverified + email + order + refund request → tool_use verify_customer", async () => {
    const { message, toolUse, text, streamed } = await run(client, conversation(REFUND_TEXT));
    expect(message.stop_reason).toBe("tool_use");
    expect(toolUse).toMatchObject({
      name: "verify_customer",
      input: { email: "ava@example.com", orderId: "ORD-5001" },
    });
    expect(text.length).toBeGreaterThan(0); // preamble before the tool call
    expect(streamed).toBe(text);
  });

  it("verified (from the tool result alone) → search_policies with the tier", async () => {
    const { toolUse, message } = await run(client, conversation(REFUND_TEXT, verifyStep));
    expect(message.stop_reason).toBe("tool_use");
    expect(toolUse).toMatchObject({ name: "search_policies", input: { query: "refund policy pro plan" } });
  });

  it("verified (customer already in the session note) → the same search", async () => {
    const { toolUse } = await run(client, conversation(REFUND_TEXT, verifyStep), ava);
    expect(toolUse).toMatchObject({ name: "search_policies", input: { query: "refund policy pro plan" } });
  });

  it("policy found → issue_refund for the whole order when the text names no amount", async () => {
    const { toolUse } = await run(client, conversation(REFUND_TEXT, verifyStep, searchStep), ava);
    expect(toolUse).toMatchObject({
      name: "issue_refund",
      input: { orderId: "ORD-5001", amountCents: 12000, reason: expect.stringMatching(/refund/i) },
    });
  });

  it("refund issued → end_turn with the amount, refund id and a quoted policy line with its source", async () => {
    const { message, toolUse, text } = await run(
      client,
      conversation(REFUND_TEXT, verifyStep, searchStep, refundStep),
      ava,
    );
    expect(message.stop_reason).toBe("end_turn");
    expect(toolUse).toBeUndefined();
    expect(text).toContain("R-7K2M9Q");
    expect(text).toContain("$120.00");
    expect(text).toContain("ORD-5001");
    expect(text).toContain("Refund windows are 14 days for Basic, 30 days for Pro and 60 days for Enterprise.");
    expect(text.endsWith("(Source: Refund Policy › Refunds)")).toBe(true);
  });

  it("keeps the user's words (and email) out of the refund reason that gets stored", async () => {
    const { toolUse } = await run(client, conversation(REFUND_TEXT, verifyStep, searchStep), ava);
    const reason = (toolUse?.input as { reason: string }).reason;
    expect(reason).toMatch(/refund/i);
    expect(reason).not.toContain("ava@example.com");
    expect(reason.length).toBeLessThanOrEqual(500);
  });

  it("only counts tool results from the current turn, not earlier ones", async () => {
    const earlier: Msg[] = [
      ...conversation(REFUND_TEXT, verifyStep, searchStep, refundStep),
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
      { role: "user", content: "And what's my support SLA?" },
    ];
    const { toolUse } = await run(client, earlier, ava);
    expect(toolUse).toMatchObject({ name: "search_policies", input: { query: "And what's my support SLA?" } });
  });

  it("takes the amount from a $ figure in the text and clamps it to the schema maximum", async () => {
    const at = async (text: string) =>
      (await run(client, conversation(text, verifyStep, searchStep), ava)).toolUse?.input as { amountCents: number };
    expect((await at("refund $50 of ORD-5001 please")).amountCents).toBe(5000);
    expect((await at("refund $1,000.50 on ORD-5002")).amountCents).toBe(100050);
    expect((await at("refund $99,999,999.99 on ORD-5001")).amountCents).toBe(10_000_000);
    expect((await at("refund $0 on ORD-5001")).amountCents).toBe(12000); // not a valid amount: whole order
  });

  it("uses the customer's only order when the text names none", async () => {
    const messages = conversation("I want my money back", step("search_policies", { query: "q" }, searchOutput([REFUND_HIT])));
    const { toolUse } = await run(client, messages, { customer: noteCustomer(EMMA) });
    expect(toolUse).toMatchObject({ name: "issue_refund", input: { orderId: "ORD-5007", amountCents: 1900 } });
  });

  it("asks which order when several are on file and none is named (no tool call)", async () => {
    const { toolUse, message, text } = await run(client, conversation("I want my money back"), ava);
    expect(toolUse).toBeUndefined();
    expect(message.stop_reason).toBe("end_turn");
    expect(text).toMatch(/which order/i);
  });

  it("does not issue a refund for an order that is not on the verified account", async () => {
    const { toolUse, text } = await run(client, conversation("refund ORD-5003 please"), ava);
    expect(toolUse).toBeUndefined();
    expect(text).toMatch(/couldn't find that order/i);
  });

  it("re-verifies when the user identifies with an order that is not the verified customer's", async () => {
    const { toolUse } = await run(client, conversation("Hi, I'm ben@example.com, order ORD-5003."), ava);
    expect(toolUse).toMatchObject({ name: "verify_customer", input: { email: "ben@example.com", orderId: "ORD-5003" } });
    const same = await run(client, conversation("Hi, I'm ava@example.com, order ORD-5001."), ava);
    expect(same.toolUse).toBeUndefined();
  });
});

describe("planner: missing details, failed identity, escalation, failures", () => {
  it("refund request without identity details asks for both, without calling a tool", async () => {
    const { toolUse, text } = await run(client, conversation("I want a refund"));
    expect(toolUse).toBeUndefined();
    expect(text).toMatch(/email/i);
    expect(text).toMatch(/order number/i);
  });

  it("asks only for what is missing", async () => {
    const noEmail = await run(client, conversation("refund please, order ORD-5001"));
    expect(noEmail.text).toMatch(/email/i);
    expect(noEmail.text).not.toMatch(/order number/i);
    const noOrder = await run(client, conversation("refund please, I'm ava@example.com"));
    expect(noOrder.text).toMatch(/order number/i);
    expect(noOrder.text).not.toMatch(/email/i);
  });

  it("a failed verification ends the turn with a plain no-match message", async () => {
    const failed = step("verify_customer", { email: "x@example.com", orderId: "ORD-5001" }, { verified: false, reason: "no_match" });
    const { toolUse, message, text } = await run(client, conversation(REFUND_TEXT, failed));
    expect(toolUse).toBeUndefined();
    expect(message.stop_reason).toBe("end_turn");
    expect(text).toMatch(/couldn't match/i);
  });

  it("an identify-only message verifies, then greets the customer by name", async () => {
    const text = "Hi, I'm ava@example.com, order ORD-5001.";
    const first = await run(client, conversation(text));
    expect(first.toolUse).toMatchObject({ name: "verify_customer" });
    const second = await run(client, conversation(text, verifyStep));
    expect(second.toolUse).toBeUndefined();
    expect(second.text).toContain("Ava");
    expect(second.text).toContain("pro");
  });

  it("after escalation a refund request gets no tool call, just the hand-off message", async () => {
    const { toolUse, text } = await run(client, conversation(REFUND_TEXT), { ...ava, escalated: true });
    expect(toolUse).toBeUndefined();
    expect(text).toMatch(/human agent/i);
  });

  it("after escalation it still answers policy questions", async () => {
    const { toolUse } = await run(client, conversation(SLA_QUESTION), { escalated: true });
    expect(toolUse).toMatchObject({ name: "search_policies" });
  });

  it("reads only the fields it needs, so partial hand-built tool results still work", async () => {
    const verified = step("verify_customer", {}, { verified: true, name: "Ava Chen", tier: "pro", orders: [{ id: "ORD-5001", amountCents: 12000 }] });
    const searched = step("search_policies", {}, { results: [{ docTitle: "Refund Policy", section: "Refunds", text: "Refund Policy › Refunds\n\nRefunds are processed in 5 days." }] });
    const refunded = step("issue_refund", {}, { status: "issued", refundId: "R-1", orderId: "ORD-5001", amountCents: 12000 });
    const next = await run(client, conversation(REFUND_TEXT, verified, searched));
    expect(next.toolUse).toMatchObject({ name: "issue_refund", input: { orderId: "ORD-5001", amountCents: 12000 } });
    const done = await run(client, conversation(REFUND_TEXT, verified, searched, refunded));
    expect(done.text).toContain("R-1");
    expect(done.text).toContain("Refunds are processed in 5 days.");
    expect(done.text.endsWith("(Source: Refund Policy › Refunds)")).toBe(true);
  });

  it("a failed tool result ends the turn with an apology instead of looping", async () => {
    const failed = step("search_policies", { query: "q" }, "timeout", { isError: true });
    const { toolUse, text, message } = await run(client, conversation(WINDOW_QUESTION, failed));
    expect(toolUse).toBeUndefined();
    expect(message.stop_reason).toBe("end_turn");
    expect(text).toMatch(/sorry/i);
  });

  it.each(RefundDenialReason.options)("refund denied (%s) → plain words, not the enum code", async (reason) => {
    const denied = step("issue_refund", { orderId: "ORD-5002" }, { status: "denied", reason, detail: "d" });
    const { toolUse, message, text } = await run(client, conversation(REFUND_TEXT, verifyStep, searchStep, denied), ava);
    expect(toolUse).toBeUndefined();
    expect(message.stop_reason).toBe("end_turn");
    expect(text.length).toBeGreaterThan(20);
    expect(text).not.toContain(reason);
    if (reason !== "session_escalated" && reason !== "not_verified") expect(text).toMatch(/human agent/i);
  });

  it("every denial reason gets its own wording", async () => {
    const texts = await Promise.all(
      RefundDenialReason.options.map(async (reason) => {
        const denied = step("issue_refund", { orderId: "ORD-5002" }, { status: "denied", reason, detail: "d" });
        return (await run(client, conversation(REFUND_TEXT, verifyStep, searchStep, denied), ava)).text;
      }),
    );
    expect(new Set(texts).size).toBe(RefundDenialReason.options.length);
  });
});

describe("planner: escalate intent", () => {
  const TICKET = { ticketId: "T-3F9A1C", status: "open" };
  const ticketStep = step("create_escalation_ticket", { reason: "x", summary: "y", priority: "normal" }, TICKET);
  const offered: Msg = { role: "assistant", content: [{ type: "text", text: "That order is past the allowed period for your plan. Would you like me to pass this to a human agent?" }] };

  it.each(["I want to talk to a human", "Can I speak with a person?", "please escalate this", "Let me talk to an agent"])(
    "%s → create_escalation_ticket with a short reason, a fixed summary and normal priority",
    async (text) => {
      const { toolUse } = await run(client, conversation(text), ava);
      expect(toolUse).toMatchObject({ name: "create_escalation_ticket" });
      const input = TOOL_SCHEMAS.create_escalation_ticket.input.parse(toolUse!.input);
      expect(input.priority).toBe("normal");
      expect(JSON.stringify(input)).not.toContain(text); // the user's words stay out of the stored ticket
    },
  );

  it.each(["yes", "Yes please", "please do", "yep"])("%s right after the offer → create_escalation_ticket", async (text) => {
    const { toolUse } = await run(client, [{ role: "user", content: "refund ORD-5003" }, offered, { role: "user", content: text }]);
    expect(toolUse).toMatchObject({ name: "create_escalation_ticket" });
  });

  it("an affirmative with no offer before it is not an escalation", async () => {
    const { toolUse } = await run(client, conversation("yes please"));
    expect(toolUse).toBeUndefined();
  });

  it("after the ticket result → a short confirmation with the ticket id, grounded by the tool output", async () => {
    const { toolUse, text } = await run(client, conversation("talk to a human", ticketStep));
    expect(toolUse).toBeUndefined();
    expect(text).toContain("T-3F9A1C");
    const checked = await new LexicalGroundingChecker().check(text, { chunks: [], toolOutputs: [TICKET] }, new AbortController().signal);
    expect(checked).toMatchObject({ grounded: true, ratio: 1 });
  });

  it("an already-escalated session gets the hand-off message, not a second ticket", async () => {
    const { toolUse, text } = await run(client, conversation("talk to a human"), { escalated: true });
    expect(toolUse).toBeUndefined();
    expect(text).toMatch(/already been passed/i);
  });

  it("a failed ticket call ends the turn with the apology", async () => {
    const { toolUse, text } = await run(client, conversation("talk to a human", step("create_escalation_ticket", {}, "x", { isError: true })));
    expect(toolUse).toBeUndefined();
    expect(text).toMatch(/problem/i);
  });
});

describe("planner: questions", () => {
  it("a policy question with no customer → search_policies with that exact text", async () => {
    const { toolUse, message } = await run(client, conversation(SLA_QUESTION));
    expect(message.stop_reason).toBe("tool_use");
    expect(toolUse).toMatchObject({ name: "search_policies", input: { query: SLA_QUESTION } });
  });

  it("a verified customer's follow-up question skips verification (memory across modes)", async () => {
    const { toolUse } = await run(client, conversation("And what's my support SLA?"), ava);
    expect(toolUse).toMatchObject({ name: "search_policies", input: { query: "And what's my support SLA?" } });
  });

  it("a question that merely mentions refunds is answered, not treated as a refund request", async () => {
    for (const q of [WINDOW_QUESTION, "What is your refund policy", "Am I eligible for a refund on ORD-5001? ava@example.com"]) {
      const { toolUse } = await run(client, conversation(q), ava);
      expect(toolUse).toMatchObject({ name: "search_policies", input: { query: q } });
    }
  });

  it("never reaches issue_refund from a refund question, even for a customer with a single order", async () => {
    // Money moves only on an explicit request: a question about refunds is answered from policy.
    for (const q of ["Am I eligible for a refund?", "What is your refund policy", "How long do I have to request a refund?", "Is there a refund window for my plan?"]) {
      const { calls, final } = await simulate(q, { note: { customer: noteCustomer(EMMA) } });
      expect(calls.map((c) => c.name), q).toEqual(["search_policies"]);
      expect(final, q).toContain("(Source: Refund Policy › Refunds)");
    }
  });

  it("answers with 1–2 sentences lifted verbatim from the top hit plus its source", async () => {
    const { message, text } = await run(
      client,
      conversation(WINDOW_QUESTION, step("search_policies", { query: WINDOW_QUESTION }, searchOutput([REFUND_HIT]))),
    );
    expect(message.stop_reason).toBe("end_turn");
    const [body, source] = text.split(" (Source: ");
    expect(source).toBe("Refund Policy › Refunds)");
    const sentences = body!.split(/(?<=[.!?])\s+/);
    expect(sentences.length).toBeGreaterThanOrEqual(1);
    expect(sentences.length).toBeLessThanOrEqual(2);
    for (const s of sentences) expect(REFUND_HIT.text).toContain(s);
    expect(text).toContain("30 days for Pro");
  });

  it("reads a table row against its header and picks the row the question names", async () => {
    const search = step("search_policies", { query: SLA_QUESTION }, searchOutput([SLA_HIT]));
    const { text } = await run(client, conversation(SLA_QUESTION, search));
    expect(text).toContain("Enterprise - First response: 4 hours");
    expect(text).not.toContain("72 hours");
    expect(text).not.toContain("24 hours");
    expect(text).not.toContain("<!--");
    expect(text.endsWith("(Source: Support SLAs › First response)")).toBe(true);
  });

  it("quotes prose, not markup: bullets, bold, links, code and headings are tidied away", async () => {
    // The second question shares the heading's word ("steps"), which must still not be quoted.
    for (const q of ["How do I cancel my plan?", "What are the steps to cancel?"]) {
      const search = step("search_policies", { query: q }, searchOutput([CANCEL_HIT]));
      const { text } = await run(client, conversation(q, search));
      expect(text, q).toBe("Select Cancel plan and confirm. (Source: Cancellation › How to cancel)");
    }
  });

  it("falls back to the opening sentences when nothing overlaps, still without the chunk's prefix or comments", async () => {
    const q = "Tell me about quarterly zebras?";
    const search = step("search_policies", { query: q }, searchOutput([SLA_HIT]));
    const { text } = await run(client, conversation(q, search));
    expect(text).toBe("Basic - First response: 72 hours. Pro - First response: 24 hours. (Source: Support SLAs › First response)");
  });

  it("prefers the verified customer's own tier when the question names none", async () => {
    const q = "What is my first response time?";
    const search = step("search_policies", { query: q }, searchOutput([SLA_HIT]));
    const { text } = await run(client, conversation(q, search), ava);
    expect(text).toContain("Pro - First response: 24 hours");
    expect(text).not.toContain("72 hours");
  });

  it("says it has nothing rather than guessing when the search is empty or not confident", async () => {
    const unsure = step("search_policies", { query: "q" }, searchOutput([REFUND_HIT], false));
    const empty = step("search_policies", { query: "q" }, searchOutput([]));
    for (const s of [unsure, empty]) {
      const { toolUse, text } = await run(client, conversation(WINDOW_QUESTION, s));
      expect(toolUse).toBeUndefined();
      expect(text).toMatch(/rather not guess/i);
      expect(text).toMatch(/human agent/i);
    }
  });

  it("greetings and unknown input get the short help text, with no tool call", async () => {
    for (const text of ["Hi", "hello there!", "Hi, how are you?", "asdf qwerty", "thanks"]) {
      const r = await run(client, conversation(text));
      expect(r.toolUse, text).toBeUndefined();
      expect(r.text, text).toMatch(/support assistant/i);
    }
  });

  it("stays fast on a huge message (no quadratic regex work) and still validates its tool input", async () => {
    for (const text of ["a".repeat(100_000), `${"x@".repeat(50_000)} refund`, `${"What? ".repeat(20_000)}`]) {
      const t0 = performance.now();
      const { toolUse } = await run(client, conversation(text));
      expect(performance.now() - t0, text.slice(0, 12)).toBeLessThan(300);
      if (toolUse) expect(TOOL_SCHEMAS[toolUse.name as ToolName].input.safeParse(toolUse.input).success).toBe(true);
    }
  });

  it("survives a conversation with no user text and a malformed session note", async () => {
    const { req } = request([], {}, { sessionNote: "not json" });
    const message = await client.createTurn(req);
    expect(message.stop_reason).toBe("end_turn");
    expect(message.content[0]).toMatchObject({ type: "text" });
  });
});

describe("tool inputs match the shared schemas", () => {
  const CHAIN = ["verify_customer", "search_policies", "issue_refund"];
  const cases: Array<[string, string[]]> = [
    [REFUND_TEXT, CHAIN],
    ["please refund ord-5001 — I'm ava@example.com.", CHAIN],
    ["Refund me: (ava@example.com), order ORD-5001, thanks.", CHAIN],
    ["réfund pour AVA@Example.COM commande ORD-5001 🙏 $12,50", ["verify_customer"]],
    ["refund ORD-5001 and ORD-5002, I'm ava@example.com", CHAIN],
    ["refund $0 ava@example.com ORD-5001", CHAIN],
    ["refund $99999999999 ava@example.com ORD-5001", CHAIN],
    [`refund ava@example.com ORD-5001 ${"very ".repeat(400)}`, CHAIN],
    [`${"What is the SLA? ".repeat(150)}`, ["search_policies"]],
    [SLA_QUESTION, ["search_policies"]],
    [WINDOW_QUESTION, ["search_policies"]],
    ["I can't log in", ["search_policies"]],
  ];

  it.each(cases.map(([text, tools]) => [text.slice(0, 50), text, tools] as const))(
    "every tool call for %j validates",
    async (_label, text, tools) => {
      const { calls } = await simulate(text);
      expect(calls.map((c) => c.name)).toEqual(tools);
      for (const { name, input } of calls) {
        const parsed = TOOL_SCHEMAS[name as ToolName].input.safeParse(input);
        expect(parsed.success, `${name}: ${JSON.stringify(input).slice(0, 120)}`).toBe(true);
      }
    },
  );

  it("runs the whole chain verify → search → refund for the main demo path", async () => {
    const { calls, final } = await simulate(REFUND_TEXT);
    expect(calls.map((c) => c.name)).toEqual(["verify_customer", "search_policies", "issue_refund"]);
    expect(final).toContain("R-7K2M9Q");
  });
});

describe("answers are grounded by construction", () => {
  const checker = new LexicalGroundingChecker({ profile: "off" });
  const signal = new AbortController().signal;
  const verdict = (answer: string, evidence: { chunks: (typeof REFUND_HIT)[]; toolOutputs: unknown[] }) =>
    checker.check(answer, evidence, signal);

  it("the refund-issued answer passes the lexical checker", async () => {
    const { final, evidence } = await simulate(REFUND_TEXT);
    expect(await verdict(final, evidence)).toMatchObject({ grounded: true, ratio: 1, unsupported: [] });
  });

  it("…and from the tool output alone, with no policy hit to quote", async () => {
    const { final, evidence } = await simulate(REFUND_TEXT, { outputs: { search_policies: searchOutput([]) } });
    expect(final).toContain("R-7K2M9Q");
    expect(await verdict(final, { chunks: [], toolOutputs: evidence.toolOutputs })).toMatchObject({ grounded: true });
  });

  it.each(RefundDenialReason.options)("a refund denied as %s passes the checker with only the denial as evidence", async (reason) => {
    const denied = { status: "denied", reason, detail: "d" };
    const { final } = await simulate(REFUND_TEXT, { outputs: { issue_refund: denied } });
    expect(await verdict(final, { chunks: [], toolOutputs: [denied] })).toMatchObject({ grounded: true });
  });

  it("question answers (prose and table) pass the checker", async () => {
    for (const [q, hit] of [
      [WINDOW_QUESTION, REFUND_HIT],
      [SLA_QUESTION, SLA_HIT],
    ] as const) {
      const { final, evidence } = await simulate(q, { outputs: { search_policies: searchOutput([hit]) } });
      expect(await verdict(final, evidence), q).toMatchObject({ grounded: true, unsupported: [] });
    }
  });

  it("every canned, non-retrieval reply makes no claims (an empty evidence set still passes)", async () => {
    const replies = [
      (await run(client, conversation("Hi"))).text,
      (await run(client, conversation("I want a refund"))).text,
      (await run(client, conversation("I want my money back"), ava)).text,
      (await run(client, conversation("refund ORD-5003"), ava)).text,
      (await run(client, conversation(REFUND_TEXT), { ...ava, escalated: true })).text,
      (await run(client, conversation(REFUND_TEXT, step("verify_customer", {}, { verified: false, reason: "no_match" })))).text,
      (await run(client, conversation(WINDOW_QUESTION, step("search_policies", { query: "q" }, searchOutput([]))))).text,
      (await run(client, conversation(WINDOW_QUESTION, step("search_policies", { query: "q" }, "x", { isError: true })))).text,
      (await run(client, conversation("Hi, I'm ava@example.com, order ORD-5001.", verifyStep))).text,
      // the preambles streamed before each tool call
      (await run(client, conversation(REFUND_TEXT))).text,
      (await run(client, conversation(REFUND_TEXT, verifyStep))).text,
      (await run(client, conversation(REFUND_TEXT, verifyStep, searchStep), ava)).text,
    ];
    for (const reply of replies) {
      expect(await verdict(reply, { chunks: [], toolOutputs: [] }), reply).toMatchObject({ grounded: true, ratio: 1 });
    }
  });
});

describe("message shape, ids and usage", () => {
  it("returns a Claude-shaped message and numbers tool ids per instance", async () => {
    const fresh = new MockModelClient();
    const a = await run(fresh, conversation(REFUND_TEXT));
    const b = await run(fresh, conversation(SLA_QUESTION));
    expect(a.message).toMatchObject({ type: "message", role: "assistant", model: "claude-sonnet-5-5", stop_reason: "tool_use" });
    expect(a.message.id).toMatch(/^msg_mock_\d+$/);
    expect(a.message.content.map((c) => c.type)).toEqual(["text", "tool_use"]);
    expect(a.toolUse?.id).toBe("toolu_mock_1");
    expect(b.toolUse?.id).toBe("toolu_mock_2");
    expect(fresh).toMatchObject({ model: "claude-sonnet-5-5", mocked: true });
  });

  it("reports the configured model, so traces and costs match what a key would use", async () => {
    const configured = config.CLAUDE_MODEL;
    config.CLAUDE_MODEL = "claude-opus-5-5";
    try {
      const client = new MockModelClient();
      expect(client.model).toBe("claude-opus-5-5");
      expect((await run(client, conversation(SLA_QUESTION))).message.model).toBe("claude-opus-5-5");
    } finally {
      config.CLAUDE_MODEL = configured;
    }
  });

  it("estimates usage as ceil(chars / 4) over what was sent and what came back", async () => {
    const { req } = request(conversation(SLA_QUESTION, step("search_policies", { query: "q" }, searchOutput([SLA_HIT]))));
    const message = await client.createTurn(req);
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const sent = req.system + JSON.stringify(req.messages) + JSON.stringify(req.tools) + req.sessionNote;
    expect(message.usage.input_tokens).toBe(estimateTokens(sent));
    expect(message.usage.output_tokens).toBe(estimateTokens(text));
    expect(usageFromMessage(message, true)).toEqual({
      inputTokens: estimateTokens(sent),
      outputTokens: estimateTokens(text),
      cacheReadTokens: 0,
      estimated: true,
    });
  });

  it("counts the tool call's JSON in output tokens", async () => {
    const { message, text, toolUse } = await run(client, conversation(SLA_QUESTION));
    const chars = text.length + toolUse!.name.length + JSON.stringify(toolUse!.input).length;
    expect(message.usage.output_tokens).toBe(Math.ceil(chars / 4));
  });

  it("streams the same text it returns, in 3–6 character chunks", async () => {
    // Chunk sizes are random, so repeat to make a 1–2 character tail (the usual slip) near-certain to show up.
    for (let round = 0; round < 40; round++) {
      for (const messages of [
        conversation(REFUND_TEXT),
        conversation(WINDOW_QUESTION, step("search_policies", { query: "q" }, searchOutput([REFUND_HIT]))),
        conversation("Hi"),
      ]) {
        const { deltas, text, streamed } = await run(client, messages);
        expect(text.length).toBeGreaterThan(0);
        expect(deltas.length).toBeGreaterThan(0);
        expect(streamed).toBe(text);
        for (const d of deltas) {
          expect(d.length).toBeGreaterThanOrEqual(3);
          expect(d.length).toBeLessThanOrEqual(6);
        }
      }
    }
  });

  it("never mutates the request it was given", async () => {
    const messages = conversation(REFUND_TEXT, verifyStep, searchStep);
    const before = JSON.stringify(messages);
    await run(client, messages, ava);
    expect(JSON.stringify(messages)).toBe(before);
  });
});

describe("latency profile and abort", () => {
  /** When the first token arrives; the request is aborted right after so the test stays short. */
  async function firstTokenMs(profile: "realistic" | "off") {
    const ctl = new AbortController();
    const t0 = performance.now();
    let at = -1;
    const { req } = request(conversation(REFUND_TEXT), {}, {
      signal: ctl.signal,
      onText: () => {
        if (at < 0) {
          at = performance.now() - t0;
          ctl.abort();
        }
      },
    });
    await new MockModelClient({ profile }).createTurn(req).catch(() => undefined);
    return at;
  }

  it("realistic: the first token arrives after the 500–900 ms time-to-first-token", async () => {
    const at = await firstTokenMs("realistic");
    expect(at).toBeGreaterThanOrEqual(500);
    expect(at).toBeLessThan(1_100);
  });

  it("off: the first token arrives immediately", async () => {
    const at = await firstTokenMs("off");
    expect(at).toBeGreaterThanOrEqual(0); // a token did arrive
    expect(at).toBeLessThan(50);
  });

  it("realistic: streams at 45–75 tokens/s and waits for tool-input generation before returning", async () => {
    const t0 = performance.now();
    let first = -1;
    let last = 0;
    let chars = 0;
    const { req } = request(conversation(REFUND_TEXT), {}, {
      onText: (d) => {
        const now = performance.now() - t0;
        if (first < 0) first = now;
        last = now;
        chars += d.length;
      },
    });
    await new MockModelClient({ profile: "realistic" }).createTurn(req);
    const total = performance.now() - t0;
    // 300 chars/s is the fastest allowed stream; the last chunk is emitted before its own pacing delay
    expect((last - first) / 1000).toBeGreaterThanOrEqual((chars - 6) / 300 - 0.005);
    expect((last - first) / 1000).toBeLessThanOrEqual(chars / 180 + 0.3);
    expect(total - last).toBeGreaterThanOrEqual(150); // tool input takes 150–350 ms
    expect(total - last).toBeLessThan(550);
  });

  it("abort mid-stream rejects with ModelError('timeout') within 50 ms", async () => {
    const ctl = new AbortController();
    let calls = 0;
    let abortedAt = 0;
    // The long final answer (~1 s of streaming), so a stream that ignored the abort would visibly run on.
    const { req } = request(conversation(REFUND_TEXT, verifyStep, searchStep, refundStep), ava, {
      signal: ctl.signal,
      onText: () => {
        if (++calls === 4) {
          abortedAt = performance.now();
          ctl.abort();
        }
      },
    });
    const err = await new MockModelClient({ profile: "realistic" }).createTurn(req).then(() => null, (e: unknown) => e);
    const elapsed = performance.now() - abortedAt;
    expect(err).toBeInstanceOf(ModelError);
    expect(err).toMatchObject({ kind: "timeout" });
    expect(elapsed).toBeLessThan(50);
  });

  it("abort before the first token rejects within 50 ms too", async () => {
    const ctl = new AbortController();
    const { req, deltas } = request(conversation(REFUND_TEXT), {}, { signal: ctl.signal });
    const pending = new MockModelClient({ profile: "realistic" }).createTurn(req);
    await new Promise((r) => setTimeout(r, 100));
    const abortedAt = performance.now();
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ name: "ModelError", kind: "timeout" });
    expect(performance.now() - abortedAt).toBeLessThan(50);
    expect(deltas).toEqual([]);
  });

  it("an already-aborted signal rejects without streaming anything", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const { req, deltas } = request(conversation(REFUND_TEXT), {}, { signal: ctl.signal });
    await expect(client.createTurn(req)).rejects.toMatchObject({ name: "ModelError", kind: "timeout" });
    expect(deltas).toEqual([]);
  });
});
