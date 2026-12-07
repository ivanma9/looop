import type Anthropic from "@anthropic-ai/sdk";
import { RefundDenialReason, Tier, VerifyCustomerInput, type ToolName } from "@looop/shared";
import { z } from "zod";
import { contentWords, splitSentences } from "../guardrails/text";
import type { ModelRequest } from "./types";

/** What the mock model does on one step: say something, then optionally call a tool. */
export interface Plan {
  text: string;
  tool?: { name: ToolName; input: unknown };
}

// Every non-retrieval reply below avoids numbers, $, %, durations and policy words (refund, window, cap...),
// so the grounding check has nothing to flag in text that was never meant to be backed by a policy.
const HELP =
  "Hi! I'm Acme Cloud's support assistant. I can look up your account, answer questions about our plans and policies, and help with money-back requests. What can I do for you today?";
const OFFER = "Would you like me to pass this to a human agent?";
const NO_MATCH = "I couldn't match that email address and order number to an account. Could you double-check them?";
const WHICH_ORDER = "Which order is this about? Please send me the order number.";
const ESCALATED =
  "This conversation has already been passed to a human agent, so I can't take any further actions myself. They'll follow up with you directly.";
const TOOL_FAILED =
  "Sorry, I ran into a problem reaching one of our systems. Please try again in a moment, or I can pass this to a human agent.";
const NO_ANSWER =
  "I couldn't find anything about that in our documentation, so I'd rather not guess. I can pass this to a human agent if you'd like.";

const PREAMBLE: Record<ToolName, string> = {
  verify_customer: "Let me verify your account first.",
  search_policies: "Let me check that for you.",
  issue_refund: "Thanks, I'm processing that now.",
  create_escalation_ticket: "I'll pass this along now.",
};

// Only already_refunded names a policy word; it is backed by the denial reason itself.
const DENIAL: Record<RefundDenialReason, string> = {
  session_escalated: ESCALATED,
  not_verified: "I need to verify your account before I can take any action on it.",
  order_not_found: "I couldn't find that order on your account.",
  not_owner: "That order isn't linked to the account I verified, so I can't act on it.",
  contract_inactive: "Your contract isn't active right now, so I can't process this request.",
  outside_window: "That order is past the allowed period for your plan.",
  over_cap: "That amount is more than your plan allows.",
  already_refunded: "That order has already been refunded.",
};

// A fixed summary: the stored reason should not carry the user's raw text (emails, injected instructions).
const REFUND_REASON = "Customer requested a refund in the support chat";
const MAX_REFUND_CENTS = 10_000_000; // IssueRefundInput.amountCents max
const MAX_TEXT = 2_000; // CreateTurnBody.text max; also keeps the regexes below linear in practice

// --- reading the conversation ----------------------------------------------------------------

// The planner reads only the fields it uses, so a partial tool result (a hand-built fixture) still works.
const Customer = z.object({
  name: z.string().default(""),
  tier: Tier,
  orders: z.array(z.object({ id: z.string(), amountCents: z.number() })).default([]),
});
const VerifyResult = z.discriminatedUnion("verified", [
  Customer.extend({ verified: z.literal(true) }),
  z.object({ verified: z.literal(false) }),
]);
const Hit = z.object({ docTitle: z.string(), section: z.string(), text: z.string(), score: z.number().default(0) });
type Hit = z.infer<typeof Hit>;
const SearchResult = z.object({ confident: z.boolean().default(true), results: z.array(Hit).default([]) });
const RefundResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("issued"), refundId: z.string(), orderId: z.string(), amountCents: z.number() }),
  z.object({ status: z.literal("denied"), reason: RefundDenialReason }),
]);
const TicketResult = z.object({ ticketId: z.string() });
type Search = z.infer<typeof SearchResult>;
type Refund = z.infer<typeof RefundResult>;

type Result<T> = T | null | undefined; // undefined: not called this turn; null: the call failed
interface Ran {
  verify: Result<z.infer<typeof VerifyResult>>;
  search: Result<Search>;
  refund: Result<Refund>;
  ticket: Result<z.infer<typeof TicketResult>>;
}

const Note = z.object({ customer: Customer.nullable().default(null), escalated: z.boolean().default(false) });

function readNote(raw: string): z.infer<typeof Note> {
  try {
    const parsed = Note.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // not JSON: treat as an anonymous, non-escalated session
  }
  return { customer: null, escalated: false };
}

type Message = Anthropic.Beta.BetaMessageParam;

function textOf(m: Message): string {
  if (typeof m.content === "string") return m.content.trim();
  return (m.content ?? []).flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
}

function parseResult<S extends z.ZodType>(block: Anthropic.Beta.BetaToolResultBlockParam, schema: S): z.infer<S> | null {
  if (block.is_error) return null;
  const raw =
    typeof block.content === "string"
      ? block.content
      : (block.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The latest user text, and which tools already ran (and how) since it. */
function readTurn(messages: Message[]): { text: string; ran: Ran; offered: boolean } {
  const start = messages.findLastIndex((m) => m.role === "user" && textOf(m) !== "");
  const ran: Ran = { verify: undefined, search: undefined, refund: undefined, ticket: undefined };
  if (start < 0) return { text: "", ran, offered: false };

  const names = new Map<string, string>();
  for (const m of messages.slice(start + 1)) {
    if (typeof m.content === "string" || !m.content) continue;
    for (const b of m.content) {
      if (b.type === "tool_use") names.set(b.id, b.name);
      else if (b.type === "tool_result") {
        switch (names.get(b.tool_use_id)) {
          case "verify_customer":
            ran.verify = parseResult(b, VerifyResult);
            break;
          case "search_policies":
            ran.search = parseResult(b, SearchResult);
            break;
          case "issue_refund":
            ran.refund = parseResult(b, RefundResult);
            break;
          case "create_escalation_ticket":
            ran.ticket = parseResult(b, TicketResult);
            break;
        }
      }
    }
  }
  // Did the assistant's previous message offer a human? Only then is a bare "yes" an escalation.
  const before = messages[start - 1];
  const offered = before?.role === "assistant" && /human agent/i.test(textOf(before));
  return { text: textOf(messages[start]!).slice(0, MAX_TEXT), ran, offered };
}

// --- intent ----------------------------------------------------------------------------------

const EMAIL = /[\w.%+-]+@[a-z\d-]+(?:\.[a-z\d-]+)+/i;
const ORDER = /\bORD-\d{4}\b/i;
const REFUND = /\b(?:refund(?:s|ed|ing)?|money back|reimburs\w*|charged)\b/i;
const POLICY_WORDS = /\b(?:policy|policies|how long|how many|how much|how soon|window|limit|cap|deadline|eligib\w*|allowed|terms)\b/i;
const INFO_QUESTION = /^\s*(?:what|how|when|where|which|who|why|is|are|do|does|can|could|will|would|should|am)\b/i;
const TOPIC =
  /\b(?:policy|policies|sla|plans?|billing|invoices?|cancel\w*|upgrade|downgrade|password|log\s?in|sign\s?in|2fa|sync\w*|slow|performance|errors?|crash\w*|outage|privacy|security|support|pricing|price|subscription|contract|data|account)\b/i;
const WANTS_HUMAN =
  /\bescalat\w*|\b(?:talk|speak|chat|connect|transfer)\b[^.?!]{0,30}\b(?:person|human|agent|representative|someone|manager)\b|\b(?:human|live|real)\s+(?:agent|person)\b/i;
const AFFIRMATIVE = /^\s*(?:yes|yeah|yep|yup|sure|ok(?:ay)?|please do|do it)\b[\s.!,]*(?:please)?[\s.!]*$/i;
const GREETING = /^\s*(?:hi|hello|hey|howdy|yo|good\s+(?:morning|afternoon|evening)|thanks|thank\s+you)\b/i;

const say = (text: string): Plan => ({ text });
const call = (name: ToolName, input: unknown): Plan => ({ text: PREAMBLE[name], tool: { name, input } });

export function planStep(req: ModelRequest): Plan {
  const note = readNote(req.sessionNote);
  const { text, ran, offered } = readTurn(req.messages);
  if (ran.verify === null || ran.search === null || ran.refund === null || ran.ticket === null) return say(TOOL_FAILED);
  if (ran.ticket) return say(ticketConfirmation(ran.ticket.ticketId));

  if (WANTS_HUMAN.test(text) || (offered && AFFIRMATIVE.test(text))) {
    if (note.escalated) return say(ESCALATED);
    return call("create_escalation_ticket", {
      reason: "Customer asked for a human agent",
      // A fixed summary, like REFUND_REASON: no raw user text in the stored ticket.
      summary: `Customer asked to speak to a human agent.${note.customer ? ` Verified as ${note.customer.name} (${note.customer.tier} plan).` : ""}`,
      priority: "normal",
    });
  }

  const verifiedNow = ran.verify?.verified === true ? ran.verify : null;
  const customer = verifiedNow ?? note.customer;
  const email = EMAIL.exec(text)?.[0];
  const orderId = ORDER.exec(text)?.[0].toUpperCase();

  // Identify: the user gave an email and an order that the verified customer (if any) doesn't own.
  if (email && orderId && ran.verify === undefined && !customer?.orders.some((o) => o.id === orderId)) {
    const input = VerifyCustomerInput.safeParse({ email, orderId });
    if (input.success) return call("verify_customer", input.data);
  }
  if (ran.verify?.verified === false) return say(NO_MATCH);

  // A refund request is an action; a question that happens to mention refunds is not.
  const asksPolicy = POLICY_WORDS.test(text) && (text.includes("?") || INFO_QUESTION.test(text));
  const wantsRefund = REFUND.test(text) && !asksPolicy;
  const topical = TOPIC.test(text);
  const greeting = GREETING.test(text) && !topical && !email && !orderId;

  if (wantsRefund) {
    if (note.escalated) return say(ESCALATED);
    if (!customer) return say(askForDetails(email, orderId));
    if (ran.refund) return say(refundAnswer(ran.refund, ran.search, customer.tier));
    const order = findOrder(customer.orders, orderId);
    if (!order) return say(orderId ? `${DENIAL.order_not_found} ${OFFER}` : WHICH_ORDER);
    if (!ran.search) return call("search_policies", { query: `refund policy ${customer.tier} plan` });
    return call("issue_refund", {
      orderId: order.id,
      amountCents: requestedCents(text) ?? order.amountCents,
      reason: REFUND_REASON,
    });
  }

  if (!greeting && (text.includes("?") || topical)) {
    if (!ran.search) return call("search_policies", { query: text.slice(0, 500) });
    return say(questionAnswer(ran.search, text, customer?.tier ?? null));
  }

  if (verifiedNow) {
    return say(`Thanks, ${verifiedNow.name.split(" ")[0]}, you're verified on the ${verifiedNow.tier} plan. What can I help you with?`);
  }
  return say(HELP);
}

// Three short sentences, each backed by the tool output ({ticketId, status: "open"}) so the grounding check passes.
const ticketConfirmation = (id: string) =>
  `I've passed this to a human agent. Your ticket is ${id} and its status is open. They'll follow up with you directly.`;

function askForDetails(email?: string, orderId?: string): string {
  const missing = [!email && "the email address on your account", !orderId && "your order number"].filter(Boolean).join(" and ");
  return `Happy to help with that. Could you share ${missing || "those details"}?${orderId ? "" : " It starts with ORD."}`;
}

/** The order named in the text, else the customer's only order; never a guess between several. */
function findOrder<T extends { id: string }>(orders: T[], orderId: string | undefined): T | undefined {
  if (orderId) return orders.find((o) => o.id === orderId);
  return orders.length === 1 ? orders[0] : undefined;
}

/** The first "$X" in the text, in cents; null when absent or not a valid amount. */
function requestedCents(text: string): number | null {
  const match = /\$\s*(\d[\d,]*(?:\.\d{1,2})?)/.exec(text);
  const cents = match ? Math.round(Number(match[1]!.replace(/,/g, "")) * 100) : 0;
  return cents > 0 ? Math.min(cents, MAX_REFUND_CENTS) : null;
}

// --- answers ---------------------------------------------------------------------------------

function refundAnswer(refund: Refund, search: Result<Search>, tier: Tier): string {
  if (refund.status === "denied") {
    return refund.reason === "session_escalated" || refund.reason === "not_verified"
      ? DENIAL[refund.reason]
      : `${DENIAL[refund.reason]} ${OFFER}`;
  }
  const usd = (refund.amountCents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
  const done = `Done. Your refund of ${usd} for ${refund.orderId} has been issued (refund ID: ${refund.refundId}).`;
  const hits = search?.confident ? search.results : [];
  const hit = hits.find((h) => /refund/i.test(h.docTitle)) ?? topHit(hits);
  const lifted = hit ? lift(hit, `refund window cap ${tier}`, tier, 1) : [];
  return lifted.length ? `${done} Per our policy: ${lifted.join(" ")} ${cite(hit!)}` : done;
}

function questionAnswer(search: Result<Search>, question: string, tier: Tier | null): string {
  const hit = search?.confident ? topHit(search.results) : undefined;
  const lifted = hit ? lift(hit, question, tier, 2) : [];
  return lifted.length ? `${lifted.join(" ")} ${cite(hit!)}` : NO_ANSWER;
}

const cite = (hit: Hit) => `(Source: ${hit.docTitle} › ${hit.section})`;
const topHit = (hits: Hit[]): Hit | undefined => hits.reduce<Hit | undefined>((a, b) => (!a || b.score > a.score ? b : a), undefined);

// --- quoting the policy text -----------------------------------------------------------------

const TIER_STEMS = (["basic", "pro", "enterprise"] as const).map((t) => contentWords(t)[0]!);
const ASKS_QUANTITY = /\bhow (?:long|many|much|soon|often)\b|\bdeadline\b|\blimit\b|\bcap\b|\bwindow\b|\bsla\b|\btime\b/i;
const MAX_LIFT_CHARS = 350;

/**
 * Picks the sentences of `hit` that best match the question and returns them as the policy states them
 * (markdown tidied), so what the mock says is in the evidence by construction. Only sentences scoring
 * as high as the best one are added after it, up to `max`.
 */
function lift(hit: Hit, question: string, tier: Tier | null, max: number): string[] {
  const wanted = new Set(contentWords(question));
  const asksTier = TIER_STEMS.some((t) => wanted.has(t));
  const ownTier = !asksTier && tier ? contentWords(tier)[0] : undefined;
  const wantsNumber = ASKS_QUANTITY.test(question);

  const ranked = bodySentences(hit)
    .map((sentence, index) => {
      const words = new Set(contentWords(sentence));
      const score =
        [...wanted].filter((w) => words.has(w)).length +
        (ownTier && words.has(ownTier) ? 1 : 0) +
        (wantsNumber && /\d/.test(sentence) ? 1 : 0);
      return { sentence, index, score };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const best = ranked[0]?.score ?? 0;
  const chosen: typeof ranked = [];
  let chars = 0;
  for (const r of ranked) {
    if (chosen.length >= max || (chosen.length > 0 && (r.score < best || chars + r.sentence.length > MAX_LIFT_CHARS))) break;
    chosen.push(r);
    chars += r.sentence.length;
  }
  return chosen.sort((a, b) => a.index - b.index).map(({ sentence }) => (/[.!?]$/.test(sentence) ? sentence : `${sentence}.`));
}

const plain = (s: string) => s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\*\*|__|[`*]/g, "").trim();

/** Sentences of a chunk without its "Title › Section" prefix, headings and comments; table rows are read against their header. */
function bodySentences(hit: Hit): string[] {
  const lines = hit.text.split("\n");
  if (lines[0]?.includes("›")) lines.shift();
  const out: string[] = [];
  let header: string[] | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith("|")) header = null;
    if (!line || line.startsWith("<!--") || /^#{1,6}\s/.test(line)) continue;
    if (line.startsWith("|")) {
      const cells = line.replace(/^\||\|$/g, "").split("|").map(plain);
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue; // |---|---|
      if (!header) header = cells;
      else out.push(rowSentence(header, cells));
      continue;
    }
    out.push(...splitSentences(plain(line.replace(/^(?:[-*+]|\d+[.)])\s+/, ""))));
  }
  return out.filter(Boolean);
}

function rowSentence(header: string[], cells: string[]): string {
  const [label = "", ...rest] = cells;
  const facts = rest.map((c, i) => (header[i + 1] ? `${header[i + 1]}: ${c}` : c)).join("; ");
  return facts ? `${label} - ${facts}` : label;
}
